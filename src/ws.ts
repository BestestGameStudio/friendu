import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { Duplex } from 'node:stream';
import { WebSocketServer, type WebSocket } from 'ws';
import { config } from './config.js';
import { SYSTEM_PROMPT } from './messages.js';
import type { BrokerEvent, Command, ReplyBroker, TurnInfo, TurnReadyEvent } from './broker.js';

// The agent API: the broker over WebSocket and HTTP on 127.0.0.1, for an agent that runs as its
// own process (directly, or through scripts/friendu-ctl.ts). The bot
// never depends on the agent being up: with no client attached, turns get the timeout action.
//
// WebSocket (ws://127.0.0.1:PORT/, `Authorization: Bearer <token>` or `?token=`):
//   server -> client  {"type":"hello","protocol":2,"session":null,...,"last_seq":N,"boot":"..."}
//                     every broker event as it happens (stdio protocol 2 schema, all types)
//                     {"type":"result","req_id":...,"ok":true|false,...}            per request
//   client -> server  {"req_id":1,"type":"say"|"say_chunk"|"pass"|"stop"|"get_history"|
//                      "wait_for_turn"|"subscribe",...}
// HTTP (same port, bearer token, JSON body and response):
//   POST /wait_for_turn /say /say_chunk /pass /stop /get_history; GET /health (no token)
// Each WebSocket connection is a broker client while it is open. HTTP has no connection to
// hold, so answering requests (wait_for_turn, say, say_chunk, pass) hold a shared "http" lease
// that ends `leaseMs` after the last one finishes.

export type AgentApiOptions = {
  port: number;
  token: string;
  host?: string;
  /** How long the HTTP client counts as attached after its last answering request. */
  leaseMs?: number;
};

export type AgentApi = { port: number; close(): Promise<void> };

const DEFAULT_WAIT_MS = 25_000;
const MAX_WAIT_MS = 120_000;
const MAX_BODY_BYTES = 64 * 1024;

type WaitRequest = { type: 'wait_for_turn'; since_seq?: number; session?: string; timeout_ms?: number };
type Request = Command | WaitRequest | { type: 'subscribe'; since_seq?: number };
type Body = Record<string, unknown>;

export type WaitResult = {
  ok: true;
  /** The first turn_ready after the cursor, with the turn's status now; null on timeout. */
  turn: (TurnReadyEvent & { status: TurnInfo['status'] }) | null;
  /** Every retained event after the cursor, up to and including the turn_ready. */
  events: BrokerEvent[];
  /** Pass back as since_seq next time: the turn_ready's seq, or the last seq on timeout. */
  cursor: number;
};

const isInt = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v);

/** A request object as a command, or why it was rejected. */
export function parseRequest(obj: Body): Request | { error: string } {
  const optInt = (key: string): number | undefined | { error: string } => {
    const v = obj[key];
    return v === undefined || isInt(v) ? v : { error: `"${key}" must be an integer` };
  };
  const optStr = (key: string): string | undefined | { error: string } => {
    const v = obj[key];
    return v === undefined || typeof v === 'string' ? v : { error: `"${key}" must be a string` };
  };
  const fields: Record<string, unknown> = {};
  for (const key of ['turn_id', 'say_id', 'since_seq', 'timeout_ms'] as const) {
    const v = optInt(key);
    if (typeof v === 'object') return v;
    if (v !== undefined) fields[key] = v;
  }
  for (const key of ['session', 'text', 'channel'] as const) {
    const v = optStr(key);
    if (typeof v === 'object') return v;
    if (v !== undefined) fields[key] = v;
  }
  if (obj.if_stale !== undefined) {
    if (obj.if_stale !== 'speak' && obj.if_stale !== 'drop') return { error: '"if_stale" must be "speak" or "drop"' };
    fields.if_stale = obj.if_stale;
  }
  const pick = <T>(keys: string[], extra: object = {}) =>
    ({ type: obj.type, ...Object.fromEntries(keys.filter((k) => k in fields).map((k) => [k, fields[k]])), ...extra }) as T;

  switch (obj.type) {
    case 'say':
      if (typeof fields.text !== 'string' || !fields.text.trim()) return { error: 'missing or empty "text"' };
      return pick(['turn_id', 'session', 'text', 'if_stale']);
    case 'say_chunk':
      if (typeof fields.text !== 'string') return { error: 'missing "text"' };
      if (obj.final !== undefined && typeof obj.final !== 'boolean') return { error: '"final" must be a boolean' };
      return pick(['say_id', 'turn_id', 'session', 'text', 'if_stale'], { final: obj.final === true });
    case 'pass':
      if (fields.turn_id === undefined) return { error: 'pass needs "turn_id"' };
      return pick(['turn_id']);
    case 'stop':
      return pick(['session', 'say_id']);
    case 'post':
      if (typeof fields.channel !== 'string' || !fields.channel.trim()) return { error: 'post needs "channel" (a channel id or name)' };
      if (fields.text !== undefined && typeof fields.text !== 'string') return { error: '"text" must be a string' };
      if (obj.files !== undefined && (!Array.isArray(obj.files) || obj.files.some((f) => typeof f !== 'string' || !f))) {
        return { error: '"files" must be an array of image URLs or names of files in media/' };
      }
      if (obj.gif !== undefined && (typeof obj.gif !== 'string' || !obj.gif.trim())) return { error: '"gif" must be a search phrase' };
      if (!(typeof fields.text === 'string' && fields.text.trim()) && !(Array.isArray(obj.files) && obj.files.length) && !obj.gif) {
        return { error: 'post needs "text", "files" or "gif"' };
      }
      return pick(['channel', 'text'], {
        ...(obj.files !== undefined && { files: obj.files }),
        ...(typeof obj.gif === 'string' && { gif: obj.gif.trim() }),
      });
    case 'get_history':
    case 'subscribe':
      return pick(['since_seq']);
    case 'wait_for_turn':
      return pick(['since_seq', 'session', 'timeout_ms']);
    default:
      return {
        error: `unknown "type" ${JSON.stringify(obj.type)} (say, say_chunk, pass, stop, post, get_history, wait_for_turn, subscribe)`,
      };
  }
}

/** Long-poll for the next turn after `since`, with the events leading up to it. */
async function waitFor(broker: ReplyBroker, since: number, req: WaitRequest, signal: AbortSignal): Promise<WaitResult> {
  const timeoutMs = Math.min(Math.max(req.timeout_ms ?? DEFAULT_WAIT_MS, 0), MAX_WAIT_MS);
  const turn = await broker.waitForTurn(since, { session: req.session, timeoutMs, signal });
  const cursor = turn?.seq ?? broker.lastSeq;
  const events = broker.eventsSince(since, req.session).filter((e) => e.seq <= cursor);
  return { ok: true, turn: turn ? { ...turn, status: broker.turn(turn.turn_id)?.status ?? 'expired' } : null, events, cursor };
}

/** What a request needs from its transport: a default cursor, and an abort when the client leaves. */
type Context = {
  cursor: number;
  signal: AbortSignal;
  streams?: Set<number>; // say_chunk streams this client has open, ended for it if it leaves
};

async function handle(broker: ReplyBroker, req: Request, ctx: Context): Promise<Body> {
  if (req.type === 'wait_for_turn') {
    const result = await waitFor(broker, req.since_seq ?? ctx.cursor, req, ctx.signal);
    ctx.cursor = result.cursor;
    return result;
  }
  if (req.type === 'subscribe') return { ok: true }; // replay is transport-specific
  const result = broker.command(req, 'agent');
  if (req.type === 'say_chunk' && result.ok) {
    if (req.final) ctx.streams?.delete(result.say_id!);
    else ctx.streams?.add(result.say_id!);
  }
  return result;
}

/** Same bytes, compared in constant time (hashing first evens out the lengths). */
function tokenMatches(given: string | undefined, token: string): boolean {
  if (!given) return false;
  const digest = (s: string) => createHash('sha256').update(s).digest();
  return timingSafeEqual(digest(given), digest(token));
}

function requestToken(req: IncomingMessage, url: URL): string | undefined {
  const auth = req.headers.authorization;
  if (auth?.startsWith('Bearer ')) return auth.slice('Bearer '.length).trim();
  return url.searchParams.get('token') ?? undefined;
}

/** Only loopback names: a page on some other host that resolves to 127.0.0.1 is still refused. */
function hostAllowed(req: IncomingMessage): boolean {
  const host = (req.headers.host ?? '').replace(/:\d+$/, '').toLowerCase();
  return host === '127.0.0.1' || host === 'localhost' || host === '[::1]';
}

function sendJson(res: ServerResponse, status: number, body: object): void {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(`${JSON.stringify(body)}\n`);
}

function readBody(req: IncomingMessage): Promise<Body> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(new Error('body too large'));
        req.destroy();
      } else chunks.push(chunk);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) return resolve({});
      try {
        const obj: unknown = JSON.parse(raw);
        if (typeof obj !== 'object' || obj === null || Array.isArray(obj)) reject(new Error('body must be a JSON object'));
        else resolve(obj as Body);
      } catch {
        reject(new Error('invalid JSON body'));
      }
    });
    req.on('error', reject);
  });
}

export async function startAgentApi(broker: ReplyBroker, opts: AgentApiOptions): Promise<AgentApi> {
  const host = opts.host ?? '127.0.0.1';
  const leaseMs = opts.leaseMs ?? 60_000;
  const wss = new WebSocketServer({ noServer: true });
  let nextConn = 1;
  // Seqs restart with the bot: a client that sees a new boot id drops its old cursor.
  const boot = randomUUID();

  // ---- HTTP: one shared lease, attached while answering requests keep coming ----
  const lease = {
    inflight: 0,
    timer: undefined as NodeJS.Timeout | undefined,
    disconnect: undefined as (() => void) | undefined,
    cursor: 0, // the default since_seq for HTTP waits, like a WebSocket connection's
    hold() {
      this.inflight++;
      clearTimeout(this.timer);
      if (!this.disconnect) {
        this.disconnect = broker.connect('http');
        this.cursor = broker.lastSeq;
      }
    },
    release() {
      if (--this.inflight > 0) return;
      this.timer = setTimeout(() => this.end(), leaseMs);
    },
    end() {
      clearTimeout(this.timer);
      this.disconnect?.();
      this.disconnect = undefined;
    },
  };
  const ANSWERING = new Set(['wait_for_turn', 'say', 'say_chunk', 'pass']);

  async function onHttp(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (!hostAllowed(req)) return sendJson(res, 403, { ok: false, error: 'forbidden host' });
    if (req.method === 'GET' && url.pathname === '/health') return sendJson(res, 200, { ok: true, last_seq: broker.lastSeq });
    if (!tokenMatches(requestToken(req, url), opts.token)) return sendJson(res, 401, { ok: false, error: 'unauthorized' });
    const type = url.pathname.slice(1);
    if (req.method !== 'POST' || !(ANSWERING.has(type) || type === 'stop' || type === 'post' || type === 'get_history')) {
      return sendJson(res, 404, { ok: false, error: `no such endpoint: ${req.method} ${url.pathname}` });
    }
    let body: Body;
    try {
      body = await readBody(req);
    } catch (err) {
      return sendJson(res, 400, { ok: false, error: (err as Error).message });
    }
    const parsed = parseRequest({ ...body, type });
    if ('error' in parsed) return sendJson(res, 400, { ok: false, error: parsed.error });

    // A client that gives up on a long poll stops it.
    const abort = new AbortController();
    res.on('close', () => abort.abort());
    const answering = ANSWERING.has(type);
    if (answering) lease.hold();
    try {
      const ctx: Context = { cursor: lease.cursor, signal: abort.signal };
      let result = await handle(broker, parsed, ctx);
      // say/pass with then_wait: answer and get the next turn in one request.
      if (result.ok && body.then_wait === true && (type === 'say' || type === 'pass')) {
        const wait: WaitRequest = { type: 'wait_for_turn' };
        if (isInt(body.since_seq)) wait.since_seq = body.since_seq;
        if (isInt(body.timeout_ms)) wait.timeout_ms = body.timeout_ms;
        result = { ...result, next: await handle(broker, wait, ctx) };
      }
      if (answering) lease.cursor = ctx.cursor;
      sendJson(res, result.ok ? 200 : 400, result);
    } finally {
      if (answering) lease.release();
    }
  }

  // ---- WebSocket: each connection is a client while it is open ----
  function onConnection(ws: WebSocket, name: string): void {
    const disconnect = broker.connect(name);
    const abort = new AbortController();
    const ctx: Context = { cursor: broker.lastSeq, signal: abort.signal, streams: new Set() };
    let sent = broker.lastSeq; // live events at or below this were already sent (or predate the client)
    const send = (frame: object) => ws.readyState === ws.OPEN && ws.send(JSON.stringify(frame));
    const sendEvent = (e: BrokerEvent) => {
      if (e.seq <= sent) return;
      sent = e.seq;
      send(e);
    };

    send({
      type: 'hello',
      protocol: 2,
      session: null,
      bot_name: config.botName,
      participants: [],
      persona_rules: SYSTEM_PROMPT,
      last_seq: broker.lastSeq,
      boot,
    });
    const unsubscribe = broker.subscribe(sendEvent);

    ws.on('message', (data) => {
      let obj: unknown;
      try {
        obj = JSON.parse(data.toString());
      } catch {
        return send({ type: 'result', req_id: null, ok: false, error: 'invalid JSON' });
      }
      if (typeof obj !== 'object' || obj === null || Array.isArray(obj)) {
        return send({ type: 'result', req_id: null, ok: false, error: 'not a JSON object' });
      }
      const req_id = (obj as Body).req_id ?? null;
      const parsed = parseRequest(obj as Body);
      if ('error' in parsed) return send({ type: 'result', req_id, ok: false, error: parsed.error });
      if (parsed.type === 'subscribe') {
        // Replay from the client's cursor (it dedupes by seq), then carry on live.
        const replay = broker.eventsSince(parsed.since_seq ?? 0);
        for (const e of replay) send(e);
        sent = Math.max(sent, broker.lastSeq);
        return send({ type: 'result', req_id, ok: true, replayed: replay.length, last_seq: broker.lastSeq });
      }
      handle(broker, parsed, ctx)
        .then((result) => send({ type: 'result', req_id, ...result }))
        .catch((err: Error) => send({ type: 'result', req_id, ok: false, error: err.message }));
    });

    ws.on('close', () => {
      unsubscribe();
      abort.abort();
      // A stream the client never finished still says what it got.
      for (const say_id of ctx.streams!) broker.command({ type: 'say_chunk', say_id, text: '', final: true }, 'agent');
      disconnect();
    });
    ws.on('error', (err) => console.error(`[agent-api] ${name}:`, err.message));
  }

  function onUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const refuse = (status: string) => {
      socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
    };
    if (!hostAllowed(req)) return refuse('403 Forbidden');
    if (!tokenMatches(requestToken(req, url), opts.token)) return refuse('401 Unauthorized');
    const label = (url.searchParams.get('name') ?? 'client').replace(/[^\w.-]/g, '').slice(0, 32) || 'client';
    wss.handleUpgrade(req, socket, head, (ws) => onConnection(ws, `ws:${label}#${nextConn++}`));
  }

  const server = createServer((req, res) => {
    onHttp(req, res).catch((err: Error) => {
      console.error('[agent-api]', err.message);
      if (!res.headersSent) sendJson(res, 500, { ok: false, error: err.message });
    });
  });
  server.on('upgrade', onUpgrade);
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(opts.port, host, () => {
      server.off('error', reject);
      resolve();
    });
  });
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : opts.port;

  return {
    port,
    close: () =>
      new Promise<void>((resolve) => {
        for (const ws of wss.clients) ws.close(1001, 'bot shutting down');
        lease.end();
        wss.close();
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}
