process.env.DISCORD_TOKEN ??= 'test';
import test, { mock } from 'node:test';
import assert from 'node:assert/strict';

const { ReplyBroker, splitAtSentenceEnd } = await import('../src/broker.js');
type Broker = InstanceType<typeof ReplyBroker>;
type BrokerOptions = ConstructorParameters<typeof ReplyBroker>[0];
type SpeechHooks = import('../src/broker.js').SpeechHooks;

const S = 'guild-1';
const utt = (text: string, addressed = true) => ({ speaker: 'Mitra', user_id: 'u1', text, addressed, t_start: 0, t_end: 1 });
const flush = () => new Promise((r) => setImmediate(r));

/** A voice output that records what the broker asked it to do; it is always silent and ready. */
function fakeVoice() {
  const out = {
    spoken: [] as { text: string; turnId: number | null }[],
    fillers: [] as string[],
    posted: [] as string[],
    speak(text: string, turnId: number | null, hooks: { started(): void; finished(): void }) {
      out.spoken.push({ text, turnId });
      hooks.started();
      hooks.finished();
    },
    playFiller(kind: string) {
      out.fillers.push(kind);
      return kind === 'ack' ? 'Mm.' : 'Still thinking.';
    },
    async postText(text: string) {
      out.posted.push(text);
    },
  };
  return out;
}

function setup(opts: BrokerOptions = {}): { b: Broker; voice: ReturnType<typeof fakeVoice>; types: () => string[] } {
  const b = new ReplyBroker({ fillerDelayMs: 700, stillThinkingMs: 8_000, turnTimeoutMs: 25_000, timeoutAction: 'none', ...opts });
  const voice = fakeVoice();
  b.connect('test');
  b.openSession(S, ['Mitra'], voice);
  return { b, voice, types: () => b.eventsSince(0).map((e) => e.type) };
}

test.beforeEach(() => mock.timers.enable({ apis: ['setTimeout'] }));
test.afterEach(() => mock.timers.reset());

test('utterances fold into the open turn; a reply makes the next addressed one a new turn', () => {
  const { b, voice } = setup();
  const first = b.utterance(S, utt('friendu what should I eat'), 'wake');
  assert.equal(first.opened, true);
  const second = b.utterance(S, utt('something spicy', false)); // context, no trigger
  const third = b.utterance(S, utt('friendu and cheap'), 'wake');
  assert.equal(second.turn_id, first.turn_id);
  assert.equal(third.turn_id, first.turn_id);
  assert.equal(third.opened, false);
  assert.deepEqual(b.turn(first.turn_id!)!.utt_ids, [first.utt_id, second.utt_id, third.utt_id]);
  assert.equal(b.eventsSince(0).filter((e) => e.type === 'turn_ready').length, 1);

  assert.deepEqual(b.command({ type: 'say', turn_id: first.turn_id!, text: 'Tacos.' }), { ok: true, say_id: 1, delivered: 'voice' });
  assert.deepEqual(voice.spoken, [{ text: 'Tacos.', turnId: first.turn_id }]);

  // Not addressed and no turn open: recorded, but nothing to answer.
  assert.equal(b.utterance(S, utt('yum', false)).turn_id, null);
  const next = b.utterance(S, utt('friendu thanks'), 'wake');
  assert.equal(next.opened, true);
  assert.notEqual(next.turn_id, first.turn_id);
});

test('text chat is its own lane and never folds into voice', async () => {
  const { b } = setup();
  const voiceTurn = b.utterance(S, utt('friendu hi'), 'wake').turn_id!;
  const replies: string[] = [];
  const msg = b.textMessage(S, { speaker: 'Mitra', user_id: 'u1', text: 'hello in text', channel: '#general' }, async (t) => replies.push(t));
  assert.notEqual(msg.turn_id, voiceTurn);
  assert.equal(b.turn(msg.turn_id)!.lane, 'text');
  // Plain say answers the oldest open turn, which is the voice one.
  assert.equal(b.command({ type: 'say', text: 'Hey!' }).ok, true);
  assert.equal(b.turn(voiceTurn)!.status, 'answered');
  assert.equal(b.command({ type: 'say', turn_id: msg.turn_id, text: 'Hi in text.' }).ok, true);
  await flush();
  assert.deepEqual(replies, ['Hi in text.']);
});

test('fillers rotate in after the delay, then the turn expires', () => {
  const { b, voice, types } = setup();
  const { turn_id } = b.utterance(S, utt('friendu explain quantum physics'), 'wake');
  mock.timers.tick(699);
  assert.deepEqual(voice.fillers, []);
  mock.timers.tick(1);
  assert.deepEqual(voice.fillers, ['ack']);
  mock.timers.tick(8_000 - 700);
  assert.deepEqual(voice.fillers, ['ack', 'still_thinking']);
  mock.timers.tick(25_000 - 8_000);
  assert.equal(b.turn(turn_id!)!.status, 'expired');
  assert.deepEqual(types().filter((t) => t === 'filler_played' || t === 'turn_expired'), ['filler_played', 'filler_played', 'turn_expired']);
});

test('ambient always-mode turns get no fillers until someone addresses the bot', () => {
  const { b, voice } = setup();
  b.utterance(S, utt('nice weather', false), 'always');
  mock.timers.tick(1_000);
  assert.deepEqual(voice.fillers, []);
  b.utterance(S, utt('friendu right?'), 'wake'); // folds in, now addressed
  mock.timers.tick(700);
  assert.deepEqual(voice.fillers, ['ack']);
});

test('pass cancels fillers and the timeout', () => {
  const { b, voice, types } = setup({ timeoutAction: 'apology' });
  const { turn_id } = b.utterance(S, utt('friendu nevermind'), 'wake');
  assert.deepEqual(b.command({ type: 'pass', turn_id: turn_id! }), { ok: true });
  mock.timers.tick(60_000);
  assert.deepEqual(voice.fillers, []);
  assert.deepEqual(voice.spoken, []);
  assert.ok(!types().includes('turn_expired'));
  assert.equal(b.command({ type: 'pass', turn_id: turn_id! }).ok, false);
});

test('a reply cancels pending fillers', () => {
  const { b, voice } = setup();
  const { turn_id } = b.utterance(S, utt('friendu hi'), 'wake');
  mock.timers.tick(300);
  b.command({ type: 'say', turn_id: turn_id!, text: 'Hi!' });
  mock.timers.tick(30_000);
  assert.deepEqual(voice.fillers, []);
});

test('the apology covers an expired turn, and a late reply is still spoken', () => {
  const { b, voice } = setup({ timeoutAction: 'apology', apology: 'Sorry.' });
  const { turn_id } = b.utterance(S, utt('friendu hard question'), 'wake');
  mock.timers.tick(25_000);
  assert.deepEqual(voice.spoken.map((s) => s.text), ['Sorry.']);
  const late = b.command({ type: 'say', turn_id: turn_id!, text: 'Got it now: 42.' });
  assert.deepEqual(late, { ok: true, say_id: 2, delivered: 'voice' });
  assert.deepEqual(voice.spoken.map((s) => s.text), ['Sorry.', 'Got it now: 42.']);
});

test('a late reply goes to text once a newer turn exists, or is dropped on request', () => {
  const { b, voice } = setup();
  const old = b.utterance(S, utt('friendu first'), 'wake').turn_id!;
  mock.timers.tick(25_000);
  b.utterance(S, utt('friendu second'), 'wake');
  assert.deepEqual(b.command({ type: 'say', turn_id: old, text: 'About the first thing...', if_stale: 'drop' }), {
    ok: true,
    say_id: 1,
    delivered: 'dropped',
  });
  assert.deepEqual(b.command({ type: 'say', turn_id: old, text: 'About the first thing...' }), { ok: true, say_id: 2, delivered: 'text' });
  assert.deepEqual(voice.spoken, []);
  assert.deepEqual(voice.posted, ['About the first thing...']);
});

test('the local fallback answers an expired turn; the agent wins if it is faster', async () => {
  const { b, voice } = setup({ timeoutAction: 'local' });
  let release!: (text: string) => void;
  let aborted = false;
  b.setFallback((_turn, signal) => {
    signal.addEventListener('abort', () => (aborted = true));
    return new Promise((resolve) => (release = resolve));
  });

  // Fallback finishes first: it speaks, and the agent's late reply would be a second answer.
  const t1 = b.utterance(S, utt('friendu one'), 'wake').turn_id!;
  mock.timers.tick(25_000);
  release('Local answer.');
  await flush();
  assert.deepEqual(voice.spoken.map((s) => s.text), ['Local answer.']);
  assert.equal(b.command({ type: 'say', turn_id: t1, text: 'Agent answer.' }).ok, true);
  assert.deepEqual(voice.posted, ['Agent answer.']);

  // Agent finishes first: its reply is spoken, the fallback is aborted and its result ignored.
  const t2 = b.utterance(S, utt('friendu two'), 'wake').turn_id!;
  mock.timers.tick(25_000);
  b.command({ type: 'say', turn_id: t2, text: 'Agent was faster.' });
  assert.equal(aborted, true);
  release('Too late.');
  await flush();
  assert.deepEqual(voice.spoken.map((s) => s.text), ['Local answer.', 'Agent was faster.']);
});

test('with no client connected, turns expire at once; disconnecting expires open turns', () => {
  const b = new ReplyBroker({ timeoutAction: 'none' });
  b.openSession(S, [], fakeVoice());
  const lonely = b.utterance(S, utt('friendu anyone?'), 'wake').turn_id!;
  assert.equal(b.turn(lonely)!.status, 'expired');

  const disconnect = b.connect('agent');
  const open = b.utterance(S, utt('friendu now?'), 'wake').turn_id!;
  assert.equal(b.turn(open)!.status, 'open');
  disconnect();
  assert.equal(b.turn(open)!.status, 'expired');
});

test('waitForTurn returns a past turn_ready or waits for the next one', async () => {
  const { b } = setup();
  const cursor = b.lastSeq;
  const waiting = b.waitForTurn(cursor);
  const { turn_id } = b.utterance(S, utt('friendu ping'), 'wake');
  assert.equal((await waiting)?.turn_id, turn_id);
  assert.equal((await b.waitForTurn(cursor))?.turn_id, turn_id);
  const timedOut = b.waitForTurn(b.lastSeq, { timeoutMs: 1_000 });
  mock.timers.tick(1_000);
  assert.equal(await timedOut, undefined);
});

test('seq is monotonic and get_history reads from a cursor', () => {
  const { b } = setup();
  const { turn_id } = b.utterance(S, utt('friendu hi'), 'wake');
  b.command({ type: 'say', turn_id: turn_id!, text: 'Hi.' });
  const seqs = b.eventsSince(0).map((e) => e.seq);
  assert.deepEqual(seqs, seqs.map((_, i) => i + 1));
  const result = b.command({ type: 'get_history', since_seq: 2 });
  assert.ok(result.ok && result.events!.every((e) => e.seq > 2));
  assert.deepEqual(
    b.eventsSince(0).map((e) => e.type),
    ['hello', 'utterance', 'turn_ready', 'speech_state', 'speech_state', 'reply'],
  );
});

test('splitAtSentenceEnd keeps unfinished sentences and numbers whole', () => {
  assert.deepEqual(splitAtSentenceEnd('Hi there. How a'), { ready: 'Hi there.', rest: 'How a' });
  assert.deepEqual(splitAtSentenceEnd('It costs 3.5 dol'), { ready: '', rest: 'It costs 3.5 dol' });
  assert.deepEqual(splitAtSentenceEnd('Wait... "Really?" Yes'), { ready: 'Wait... "Really?"', rest: 'Yes' });
  assert.deepEqual(splitAtSentenceEnd('One!\nTwo'), { ready: 'One!', rest: 'Two' });
  assert.deepEqual(splitAtSentenceEnd('No end yet'), { ready: '', rest: 'No end yet' });
});

test('say_chunk speaks whole sentences as they arrive, in order, then reports one reply', () => {
  const { b, voice } = setup();
  const { turn_id } = b.utterance(S, utt('friendu tell me a story'), 'wake');
  const first = b.command({ type: 'say_chunk', turn_id: turn_id!, text: 'Once upon' });
  assert.ok(first.ok);
  const say_id = first.say_id!;
  assert.equal(b.turn(turn_id!)!.status, 'answered'); // opening the stream answers the turn
  assert.equal(voice.spoken.length, 0); // no whole sentence yet
  b.command({ type: 'say_chunk', say_id, text: ' a time. There was' });
  assert.deepEqual(voice.spoken.map((s) => s.text), ['Once upon a time.']);
  b.command({ type: 'say_chunk', say_id, text: ' a fish. It swam' });
  b.command({ type: 'say_chunk', say_id, text: ' away', final: true });
  assert.deepEqual(voice.spoken.map((s) => s.text), ['Once upon a time.', 'There was a fish.', 'It swam away']);
  // Speech started/finished once for the whole say, and one reply with the full text.
  const events = b.eventsSince(0).filter((e) => e.type === 'speech_state' || e.type === 'reply');
  assert.deepEqual(
    events.map((e) => (e.type === 'reply' ? `reply:${e.text}` : e.type === 'speech_state' ? e.state : '')),
    ['started', 'finished', 'reply:Once upon a time. There was a fish. It swam away'],
  );
  assert.equal(b.command({ type: 'say_chunk', say_id, text: 'more' }).ok, false); // ended
});

test('say_chunk validates its stream and posts streamed text replies only at the end', async () => {
  const { b } = setup();
  assert.equal(b.command({ type: 'say_chunk', say_id: 99, text: 'x' }).ok, false);
  const replies: string[] = [];
  const msg = b.textMessage(S, { speaker: 'Mitra', user_id: 'u1', text: 'hi', channel: '#general' }, async (t) => replies.push(t));
  assert.equal(b.command({ type: 'say_chunk', turn_id: msg.turn_id, text: '   ' }).ok, false); // nothing to open with
  const { say_id } = b.command({ type: 'say_chunk', turn_id: msg.turn_id, text: 'Hello. ' }) as { say_id: number };
  b.command({ type: 'say_chunk', say_id, text: 'Welcome back.' });
  await flush();
  assert.deepEqual(replies, []);
  b.command({ type: 'say_chunk', say_id, text: '', final: true });
  await flush();
  assert.deepEqual(replies, ['Hello. Welcome back.']);
});

const { conversationFor } = await import('../src/conversation.js');
const { BargeInDetector } = await import('../src/barge-in.js');

/**
 * A voice output that plays like the real one, one sentence at a time, but only when told to
 * (`advance`), and can be stopped. Sentences split on terminal punctuation.
 */
function steppedVoice() {
  type Job = { text: string; sentences: string[]; next: number; hooks: SpeechHooks };
  const b = {
    jobs: [] as Job[],
    stops: [] as (number[] | undefined)[],
    speak(text: string, _turnId: number | null, hooks: SpeechHooks) {
      b.jobs.push({ text, sentences: text.split(/(?<=[.!?])\s+/), next: 0, hooks });
    },
    playFiller: () => undefined,
    stop(sayIds?: number[]) {
      b.stops.push(sayIds);
      b.jobs = b.jobs.filter((j) => sayIds !== undefined && !sayIds.includes(j.hooks.say_id));
    },
    /** End the sentence playing at the head of the queue (if any) and start the next, or finish. */
    advance() {
      const job = b.jobs[0]!;
      if (job.next > 0) job.hooks.sentence(job.sentences[job.next - 1]!, 'played');
      if (job.next === job.sentences.length) {
        job.hooks.finished();
        b.jobs.shift();
        return;
      }
      job.hooks.sentence(job.sentences[job.next]!, 'playing');
      if (job.next === 0) job.hooks.started();
      job.next++;
    },
  };
  return b;
}

function steppedSetup(session: string) {
  const b = new ReplyBroker({ fillerDelayMs: 0, stillThinkingMs: 0, turnTimeoutMs: 0, timeoutAction: 'none' });
  const voice = steppedVoice();
  b.connect('test');
  b.openSession(session, ['Mitra'], voice);
  const ofType = <T extends string>(type: T) => b.eventsSince(0).filter((e) => e.type === type) as Extract<ReturnType<Broker['eventsSince']>[number], { type: T }>[];
  const botLines = () => conversationFor(session).turns.filter((t) => t.fromBot).map((t) => t.text);
  return { b, voice, ofType, botLines };
}

test('stop cuts the playing say mid-sentence, drops queued ones, and trims history to what was heard', () => {
  const { b, voice, ofType, botLines } = steppedSetup('stop-all');
  const t1 = b.utterance('stop-all', utt('friendu count'), 'wake').turn_id!;
  const first = b.command({ type: 'say', turn_id: t1, text: 'One. Two. Three.' });
  const queued = b.command({ type: 'say', session: 'stop-all', text: 'And another thing.' });
  voice.advance(); // "One." playing
  voice.advance(); // "One." played, "Two." playing
  const staleHooks = voice.jobs[0]!.hooks;

  const result = b.command({ type: 'stop' });
  assert.deepEqual(result, { ok: true, stopped: [first.ok && first.say_id, queued.ok && queued.say_id] });
  assert.deepEqual(voice.stops, [undefined]); // everything, fillers too
  assert.deepEqual(
    ofType('interrupted').map(({ say_id, turn_id, spoken_text, partial, by }) => ({ say_id, turn_id, spoken_text, partial, by })),
    [
      { say_id: 1, turn_id: t1, spoken_text: 'One. Two…', partial: true, by: 'command' },
      { say_id: 2, turn_id: null, spoken_text: '', partial: false, by: 'command' },
    ],
  );
  assert.deepEqual(
    ofType('speech_state').map((e) => (e.state === 'interrupted' ? `${e.say_id}:interrupted:${e.spoken_text}` : `${e.say_id}:${e.state}`)),
    ['1:started', '1:interrupted:One. Two…', '2:interrupted:'],
  );
  // The history says what the room heard; the say nobody heard is gone from it.
  assert.deepEqual(botLines(), ['One. Two…']);
  // Late hooks from the cut say are ignored.
  staleHooks.sentence('Three.', 'playing');
  staleHooks.finished();
  assert.equal(ofType('speech_state').length, 3);
  // Nothing left to stop is fine; an unknown say is not.
  assert.deepEqual(b.command({ type: 'stop' }), { ok: true, stopped: [] });
  assert.equal(b.command({ type: 'stop', say_id: 99 }).ok, false);
});

test('stop with a say_id cuts only that say; one cut between sentences is not partial', () => {
  const { b, voice, ofType, botLines } = steppedSetup('stop-one');
  const a = b.command({ type: 'say', session: 'stop-one', text: 'First. Second.' }) as { say_id: number };
  const other = b.command({ type: 'say', session: 'stop-one', text: 'Keep me.' }) as { say_id: number };
  voice.advance();
  voice.jobs[0]!.hooks.sentence('First.', 'played'); // between sentences: "Second." not started yet
  assert.deepEqual(b.command({ type: 'stop', say_id: a.say_id }), { ok: true, stopped: [a.say_id] });
  assert.deepEqual(voice.stops, [[a.say_id]]);
  const cut = ofType('interrupted')[0]!;
  assert.equal(cut.spoken_text, 'First.');
  assert.equal(cut.partial, false);
  assert.deepEqual(botLines(), ['First. …', 'Keep me.']);
  // The other say plays on and finishes normally.
  voice.advance();
  voice.advance();
  assert.deepEqual(
    ofType('speech_state').filter((e) => e.say_id === other.say_id).map((e) => e.state),
    ['started', 'finished'],
  );
});

test('barge-in cuts a reply that is playing, not one still being prepared', () => {
  const { b, voice, ofType } = steppedSetup('barge');
  const t1 = b.utterance('barge', utt('friendu tell me'), 'wake').turn_id!;
  b.command({ type: 'say', turn_id: t1, text: 'Well. It is a long story.' });
  assert.equal(b.bargeIn('barge', 'Alice'), false); // queued but not heard yet
  assert.equal(ofType('interrupted').length, 0);
  voice.advance();
  assert.equal(b.bargeIn('barge', 'Alice'), true);
  const [cut] = ofType('interrupted');
  assert.equal(cut!.by, 'speaker');
  assert.equal(cut!.by_speaker, 'Alice');
  assert.equal(cut!.spoken_text, 'Well…');
  assert.equal(b.bargeIn('barge', 'Alice'), false); // nothing left
  // The interruption is just more conversation: the next addressed utterance opens a turn.
  assert.equal(b.utterance('barge', utt('friendu shorter please'), 'wake').opened, true);
});

test('a say_chunk stream cut off ends with what it got and refuses more chunks', () => {
  const { b, voice, ofType, botLines } = steppedSetup('stream-cut');
  const t1 = b.utterance('stream-cut', utt('friendu story'), 'wake').turn_id!;
  const { say_id } = b.command({ type: 'say_chunk', turn_id: t1, text: 'Once upon a time. There' }) as { say_id: number };
  voice.advance();
  b.command({ type: 'stop', say_id });
  assert.deepEqual(ofType('reply').map((e) => e.text), ['Once upon a time. There']);
  assert.equal(ofType('interrupted')[0]!.spoken_text, 'Once upon a time…');
  assert.deepEqual(botLines(), ['Once upon a time…']);
  const more = b.command({ type: 'say_chunk', say_id, text: ' was a fish.' });
  assert.ok(!more.ok && /interrupted/.test(more.error));
});

test('a throwing subscriber does not break the broker or the other subscribers', () => {
  const { b } = setup();
  const seen: string[] = [];
  b.subscribe(() => {
    throw new Error('bad transport');
  });
  b.subscribe((e) => seen.push(e.type));
  const error = mock.method(console, 'error', () => {});
  const { turn_id } = b.utterance(S, utt('friendu hi'), 'wake');
  error.mock.restore();
  assert.deepEqual(seen, ['utterance', 'turn_ready']);
  assert.equal(b.turn(turn_id!)!.status, 'open');
});

test('barge-in needs the voice to stay active past the threshold', () => {
  const fired: string[] = [];
  const d = new BargeInDetector(350, (id) => fired.push(id));
  d.start('u1');
  mock.timers.tick(349);
  d.end('u1'); // a blip
  mock.timers.tick(1_000);
  assert.deepEqual(fired, []);
  d.start('u1');
  d.start('u1'); // still the same stretch of speech
  mock.timers.tick(350);
  assert.deepEqual(fired, ['u1']);
  d.start('u2');
  d.clear();
  mock.timers.tick(1_000);
  assert.deepEqual(fired, ['u1']);
});

test('post goes through the channel poster, is remembered, and reports a posted event', async () => {
  const { b: broker } = setup();
  const seen: unknown[] = [];
  broker.subscribe((e) => e.type === 'posted' && seen.push(e));
  assert.deepEqual(broker.command({ type: 'post', channel: 'general', text: 'hi' }), { ok: false, error: 'posting to channels is not available' });
  broker.setChannelPoster(async (channel) => {
    if (channel === 'nope') throw new Error('no channel "nope"');
    return { guild_id: 'g1', channel_id: '42', channel_name: 'general' };
  });
  assert.equal(broker.command({ type: 'post', channel: 'general', text: 'x'.repeat(2001) }).ok, false);
  assert.equal(broker.command({ type: 'post', channel: 'general', text: '', files: [] }).ok, false);
  assert.equal(broker.command({ type: 'post', channel: 'general', text: 'x', files: ['1', '2', '3', '4', '5'] }).ok, false);
  assert.deepEqual(broker.command({ type: 'post', channel: 'general', text: 'hi' }), { ok: true });
  assert.deepEqual(broker.command({ type: 'post', channel: 'nope', text: 'hi' }), { ok: true });
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(
    (seen as Array<Record<string, unknown>>).map(({ ok, channel, error }) => ({ ok, channel, error })),
    [
      { ok: true, channel: '#general', error: undefined },
      { ok: false, channel: 'nope', error: 'no channel "nope"' },
    ],
  );
});
