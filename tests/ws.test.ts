process.env.DISCORD_TOKEN ??= 'test';
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';

const { ReplyBroker } = await import('../src/broker.js');
const { startAgentApi } = await import('../src/ws.js');
const { eventLine } = await import('../src/agent-format.js');
type Broker = InstanceType<typeof ReplyBroker>;

const S = 'guild-1';
const TOKEN = 'secret-token';
const utt = (text: string, addressed = true) => ({ speaker: 'Mitra', user_id: 'u1', text, addressed, t_start: 0, t_end: 1 });

function fakeVoice() {
  const spoken: string[] = [];
  const out = {
    spoken,
    // With `hold`, a say starts its first sentence and keeps playing until stopped.
    hold: false,
    stops: [] as (number[] | undefined)[],
    speak(text: string, _turnId: number | null, hooks: import('../src/broker.js').SpeechHooks) {
      spoken.push(text);
      if (out.hold) {
        hooks.sentence(text, 'playing');
        hooks.started();
        return;
      }
      hooks.started();
      hooks.finished();
    },
    playFiller: () => undefined,
    stop(sayIds?: number[]) {
      out.stops.push(sayIds);
    },
  };
  return out;
}

/** A broker (no fillers, no timeout) with a voice session, and the API on a free port. */
async function setup(t: test.TestContext, leaseMs = 60_000) {
  const b: Broker = new ReplyBroker({ fillerDelayMs: 0, stillThinkingMs: 0, turnTimeoutMs: 0, timeoutAction: 'none' });
  const voice = fakeVoice();
  b.openSession(S, ['Mitra'], voice);
  const api = await startAgentApi(b, { port: 0, token: TOKEN, leaseMs });
  t.after(() => api.close());
  const base = `http://127.0.0.1:${api.port}`;
  const post = async (path: string, body: object = {}, token = TOKEN) => {
    const res = await fetch(`${base}${path}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    return { status: res.status, body: (await res.json()) as Record<string, any> };
  };
  return { b, voice, api, base, post, url: `ws://127.0.0.1:${api.port}/?name=test` };
}

/** A WebSocket client that keeps every frame and can wait for one matching a predicate. */
async function client(url: string, token = TOKEN) {
  const ws = new WebSocket(url, { headers: { authorization: `Bearer ${token}` } });
  const frames: Record<string, any>[] = [];
  const waiters: { match: (f: Record<string, any>) => boolean; resolve: (f: Record<string, any>) => void }[] = [];
  ws.on('message', (data) => {
    const f = JSON.parse(data.toString()) as Record<string, any>;
    frames.push(f);
    for (const w of [...waiters]) if (w.match(f)) waiters.splice(waiters.indexOf(w), 1), w.resolve(f);
  });
  const next = (match: (f: Record<string, any>) => boolean) =>
    new Promise<Record<string, any>>((resolve) => {
      const seen = frames.find(match);
      if (seen) resolve(seen);
      else waiters.push({ match, resolve });
    });
  let reqs = 0;
  const request = (body: object) => {
    const req_id = `r${++reqs}`;
    ws.send(JSON.stringify({ req_id, ...body }));
    return next((f) => f.type === 'result' && f.req_id === req_id);
  };
  await new Promise<void>((resolve, reject) => {
    ws.once('open', () => resolve());
    ws.once('error', reject);
  });
  await next((f) => f.type === 'hello' && f.seq === undefined);
  const close = () =>
    new Promise<void>((resolve) => {
      if (ws.readyState === ws.CLOSED) return resolve();
      ws.once('close', () => resolve());
      ws.close();
    });
  return { ws, frames, next, request, close };
}

test('connections need the token and a loopback Host', async (t) => {
  const { url, post, base } = await setup(t);
  const status = await new Promise<number>((resolve) => {
    const ws = new WebSocket(url, { headers: { authorization: 'Bearer wrong' } });
    ws.on('unexpected-response', (_req, res) => resolve(res.statusCode!));
    ws.on('error', () => {});
  });
  assert.equal(status, 401);
  assert.equal((await post('/say', { text: 'hi' }, 'wrong')).status, 401);
  const rebound = await new Promise<number>((resolve) => {
    const ws = new WebSocket(url, { headers: { authorization: `Bearer ${TOKEN}`, host: 'evil.example' } });
    ws.on('unexpected-response', (_req, res) => resolve(res.statusCode!));
    ws.on('error', () => {});
  });
  assert.equal(rebound, 403);
  assert.equal((await fetch(`${base}/health`)).status, 200);
});

test('a connected client streams events, and say by req_id answers the turn', async (t) => {
  const { b, voice, url } = await setup(t);
  const c = await client(url);
  t.after(c.close);
  const { turn_id } = b.utterance(S, utt('friendu hi'), 'wake');
  assert.equal(b.turn(turn_id!)!.status, 'open'); // a client is attached, so it waits
  const ready = await c.next((f) => f.type === 'turn_ready');
  assert.equal(ready.turn_id, turn_id);
  const result = await c.request({ type: 'say', turn_id, text: 'Hey!' });
  assert.deepEqual(result, { type: 'result', req_id: 'r1', ok: true, say_id: 1, delivered: 'voice' });
  assert.deepEqual(voice.spoken, ['Hey!']);
  assert.equal((await c.next((f) => f.type === 'reply')).text, 'Hey!');
  const bad = await c.request({ type: 'pass' });
  assert.equal(bad.ok, false);
  assert.match(bad.error, /turn_id/);
});

test('subscribe replays from a cursor', async (t) => {
  const { b, url } = await setup(t);
  b.connect('other'); // keep turns open without our client
  b.utterance(S, utt('friendu one'), 'wake');
  const c = await client(url);
  t.after(c.close);
  const result = await c.request({ type: 'subscribe', since_seq: 0 });
  assert.equal(result.ok, true);
  const replayed = c.frames.filter((f) => f.seq !== undefined).map((f) => f.type);
  assert.deepEqual(replayed, ['hello', 'utterance', 'turn_ready']);
  assert.equal(result.replayed, 3);
});

test('wait_for_turn long-polls for the next turn, or times out with turn null', async (t) => {
  const { b, url } = await setup(t);
  const c = await client(url);
  t.after(c.close);
  const waiting = c.request({ type: 'wait_for_turn', timeout_ms: 5_000 });
  b.utterance(S, utt('chatter', false));
  const { turn_id } = b.utterance(S, utt('friendu ping'), 'wake');
  const result = await waiting;
  assert.equal(result.ok, true);
  assert.equal(result.turn.turn_id, turn_id);
  assert.equal(result.turn.status, 'open');
  assert.deepEqual(result.events.map((e: any) => e.type), ['utterance', 'utterance', 'turn_ready']);
  assert.equal(result.cursor, result.turn.seq);

  // The connection remembers the cursor, so the same turn isn't handed out again.
  const timedOut = await c.request({ type: 'wait_for_turn', timeout_ms: 50 });
  assert.equal(timedOut.turn, null);
  assert.equal(timedOut.cursor, b.lastSeq);
});

test('disconnecting expires the open turns and ends unfinished streams', async (t) => {
  const { b, voice, url } = await setup(t);
  const c = await client(url);
  const t1 = b.utterance(S, utt('friendu story'), 'wake').turn_id!;
  const opened = await c.request({ type: 'say_chunk', turn_id: t1, text: 'Once upon a' });
  assert.equal(opened.ok, true);
  const t2 = b.utterance(S, utt('friendu another'), 'wake').turn_id!;
  await c.close();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(b.turn(t2)!.status, 'expired');
  assert.deepEqual(voice.spoken, ['Once upon a']); // the stream was finished with what it had
  assert.ok(b.eventsSince(0).some((e) => e.type === 'reply' && e.say_id === opened.say_id));
});

test('say_chunk assembles sentences across chunks', async (t) => {
  const { b, voice, url } = await setup(t);
  const c = await client(url);
  t.after(c.close);
  const turn_id = b.utterance(S, utt('friendu go'), 'wake').turn_id!;
  const { say_id } = await c.request({ type: 'say_chunk', turn_id, text: 'Sure' });
  await c.request({ type: 'say_chunk', say_id, text: ' thing! Here' });
  assert.deepEqual(voice.spoken, ['Sure thing!']);
  await c.request({ type: 'say_chunk', say_id, text: ' goes. Done', final: true });
  assert.deepEqual(voice.spoken, ['Sure thing!', 'Here goes. Done']); // final flushes the rest at once
  const reply = await c.next((f) => f.type === 'reply');
  assert.equal(reply.text, 'Sure thing! Here goes. Done');
});

test('HTTP: wait_for_turn, then say with then_wait answers and returns the next turn', async (t) => {
  const { b, voice, post } = await setup(t, 50);
  const waiting = post('/wait_for_turn', { timeout_ms: 5_000 });
  await new Promise((r) => setTimeout(r, 20)); // the long poll holds the lease, so turns stay open
  const t1 = b.utterance(S, utt('friendu first'), 'wake').turn_id!;
  const first = await waiting;
  assert.equal(first.status, 200);
  assert.equal(first.body.turn.turn_id, t1);

  const answering = post('/say', { turn_id: t1, text: 'One.', then_wait: true, timeout_ms: 5_000 });
  await new Promise((r) => setTimeout(r, 20));
  const t2 = b.utterance(S, utt('friendu second'), 'wake').turn_id!;
  const said = await answering;
  assert.equal(said.body.delivered, 'voice');
  assert.equal(said.body.next.turn.turn_id, t2); // not t1 again: the lease kept the cursor
  assert.deepEqual(voice.spoken, ['One.']);

  assert.equal((await post('/pass', { turn_id: t2 })).body.ok, true);
  assert.equal((await post('/pass', { turn_id: t2 })).status, 400);
  assert.equal((await post('/dance')).status, 404);

  // The lease ends shortly after the last answering request: turns then expire at once.
  await new Promise((r) => setTimeout(r, 120));
  const t3 = b.utterance(S, utt('friendu anyone?'), 'wake').turn_id!;
  assert.equal(b.turn(t3)!.status, 'expired');
});

test('stop over WebSocket and HTTP cuts the bot off; wait_for_turn surfaces the interruption', async (t) => {
  const { b, voice, url, post } = await setup(t);
  voice.hold = true;
  const c = await client(url);
  t.after(c.close);
  const t1 = b.utterance(S, utt('friendu go on'), 'wake').turn_id!;
  const said = await c.request({ type: 'say', turn_id: t1, text: 'Let me tell you about my day.' });
  const stopped = await c.request({ type: 'stop', say_id: said.say_id });
  assert.deepEqual(stopped, { type: 'result', req_id: 'r2', ok: true, stopped: [said.say_id] });
  const cut = await c.next((f) => f.type === 'interrupted');
  assert.equal(cut.spoken_text, 'Let me tell you about my day…');
  assert.equal(cut.by, 'command');
  assert.deepEqual(voice.stops, [[said.say_id]]);
  assert.equal((await c.request({ type: 'stop', say_id: 'x' })).ok, false);

  // Barge-in over HTTP: the next wait hands the agent the interruption with the new turn.
  b.command({ type: 'say', session: S, text: 'Another long story.' });
  const waiting = post('/wait_for_turn', { since_seq: b.lastSeq, timeout_ms: 5_000 });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(b.bargeIn(S, 'Alice'), true);
  b.utterance(S, utt('friendu stop, what time is it'), 'wake');
  const waited = await waiting;
  const lines = waited.body.events.flatMap((e: any) => eventLine(e) ?? []);
  assert.deepEqual(lines.slice(0, 1), ['!! you were interrupted by Alice after: "Another long story…"']);
  assert.match(lines.at(-1), />> turn \d+ is yours/);
  assert.deepEqual((await post('/stop')).body, { ok: true, stopped: [] });
});

/** Runs the ctl CLI (through the ./ctl wrapper, as an agent would) against the API on `port`. */
function ctlRunner(port: number) {
  const ctl = fileURLToPath(new URL('../ctl', import.meta.url));
  return (...args: string[]) =>
    new Promise<{ code: number; stdout: string; stderr: string }>((resolve) => {
      execFile(ctl, args, { env: { ...process.env, AGENT_API_TOKEN: TOKEN, WS_PORT: String(port) } }, (err, stdout, stderr) =>
        resolve({ code: err ? ((err as { code?: number }).code ?? 1) : 0, stdout, stderr }),
      );
    });
}

/** Resolves once some client (here: ctl's HTTP lease) is attached. */
async function attached(b: Broker): Promise<void> {
  while (b.attached === 0) await new Promise((r) => setTimeout(r, 10));
}

test('ctl stop', async (t) => {
  const { b, voice, api } = await setup(t);
  voice.hold = true;
  const { say_id } = b.command({ type: 'say', session: S, text: 'Hold on.' }) as { say_id: number };
  const ctl = ctlRunner(api.port);
  assert.deepEqual(await ctl('stop'), { code: 0, stdout: `stopped say ${say_id}\n`, stderr: '' });
  assert.deepEqual(await ctl('stop'), { code: 0, stdout: 'nothing was playing\n', stderr: '' });
  const bad = await ctl('stop', '--say-id', '42');
  assert.equal(bad.code, 1);
  assert.match(bad.stderr, /unknown say #42/);
});

test('ctl wait, say --then-wait, a timed-out wait, and an unknown turn', async (t) => {
  const { b, voice, api } = await setup(t);
  const ctl = ctlRunner(api.port);

  // wait resolves when a turn opens (ctl's long poll holds the lease, so the turn stays open).
  const waiting = ctl('wait', '--timeout', '10');
  await attached(b);
  const t1 = b.utterance(S, utt('friendu what should I name my goldfish'), 'wake').turn_id!;
  const waited = await waiting;
  assert.equal(waited.code, 0, waited.stderr);
  assert.equal(waited.stderr, '');
  assert.match(waited.stdout, /^Mitra: friendu what should I name my goldfish {2}\(utt \d+, turn \d+\)$/m);
  assert.ok(waited.stdout.includes(`>> turn ${t1} is yours to answer (voice, wake)\n`), waited.stdout);
  assert.ok(waited.stdout.includes(`TURN ${t1} (voice, wake, open)`), waited.stdout);

  // say --then-wait answers, then hands back the next turn (not the same one again).
  const answering = ctl('say', 'Name him Bubbles.', '--turn', String(t1), '--then-wait', '--timeout', '10');
  while (!voice.spoken.includes('Name him Bubbles.')) await new Promise((r) => setTimeout(r, 10));
  const t2 = b.utterance(S, utt('friendu and a cat?'), 'wake').turn_id!;
  const said = await answering;
  assert.equal(said.code, 0, said.stderr);
  assert.ok(said.stdout.startsWith('said (say 1, voice)\n'), said.stdout);
  assert.ok(said.stdout.includes(`>> turn ${t2} is yours to answer (voice, wake)\n`), said.stdout);
  assert.ok(!said.stdout.includes(`>> turn ${t1} `), said.stdout);
  assert.equal(b.turn(t1)!.status, 'answered');

  assert.equal((await ctl('pass', String(t2))).code, 0);
  assert.deepEqual(await ctl('wait', '--timeout', '1'), { code: 2, stdout: 'NO TURN (timed out; run wait again)\n', stderr: '' });
  const unknown = await ctl('pass', '99');
  assert.equal(unknown.code, 1);
  assert.equal(unknown.stdout, '');
  assert.equal(unknown.stderr, 'friendu-ctl: unknown turn #99\n');
});
