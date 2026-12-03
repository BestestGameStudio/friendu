import { config, type TimeoutAction } from './config.js';
import { conversationFor, type Turn } from './conversation.js';
import { SYSTEM_PROMPT } from './messages.js';

// The bot owns timing; clients (the local model, a stdio agent, a WebSocket/HTTP agent)
// only supply content. Everything that happens lands in one append-only event log with a
// monotonic seq, so a transport can stream it live or read it from a cursor. Clients answer
// turns with commands (say / pass); the broker decides when and where the answer is delivered.

export type Lane = 'voice' | 'text';
// wake = the name was said; followup = the request after a name-only utterance (or the name
// alone, once nothing followed); always = always mode, not addressed; text = an @mention.
export type TurnReason = 'wake' | 'always' | 'followup' | 'text';
export type FillerKind = 'ack' | 'still_thinking';
// Who produced a reply: a connected client, the local model filling in for an expired turn,
// the timeout apology, or a /say command.
export type ReplySource = 'agent' | 'local' | 'apology' | 'command';
export type Delivery = 'voice' | 'text' | 'log' | 'dropped';
// What cut the bot off: a stop command, or someone talking over it (barge-in).
export type InterruptCause = 'command' | 'speaker';

type EventBody =
  | { type: 'hello'; bot_name: string; participants: string[]; persona_rules: string }
  | {
      type: 'utterance';
      utt_id: number;
      speaker: string;
      user_id: string;
      text: string;
      addressed: boolean;
      t_start: number;
      t_end: number;
      // The turn this utterance opened or folded into; null when no turn is open.
      turn_id: number | null;
    }
  | { type: 'text_message'; msg_id: number; speaker: string; user_id: string; text: string; channel: string; turn_id: number }
  | { type: 'turn_ready'; turn_id: number; lane: Lane; utt_ids: number[]; reason: TurnReason }
  | { type: 'reply'; say_id: number; turn_id: number | null; lane: Lane; text: string; by: ReplySource; delivered: Delivery }
  | { type: 'speech_state'; say_id: number; turn_id: number | null; state: 'started' | 'finished' }
  | { type: 'speech_state'; say_id: number; turn_id: number | null; state: 'interrupted'; spoken_text: string }
  | {
      type: 'interrupted';
      say_id: number;
      turn_id: number | null;
      // What was actually heard: the sentences that played, then the one cut mid-way (when
      // `partial`), ending in "…". Empty when it was stopped before a word was heard.
      spoken_text: string;
      partial: boolean;
      by: InterruptCause;
      by_speaker?: string;
    }
  | { type: 'filler_played'; turn_id: number; kind: FillerKind; text: string }
  | { type: 'turn_expired'; turn_id: number; action: TimeoutAction | 'closed' }
  // Result of a `post` command (it completes after the command returned). `session` is the
  // channel's guild, or '' when the post failed before the channel was known.
  | { type: 'posted'; ok: boolean; channel: string; channel_id?: string; text: string; error?: string };

export type BrokerEvent = { seq: number; at: number; session: string } & EventBody;
export type TurnReadyEvent = Extract<BrokerEvent, { type: 'turn_ready' }>;

export type Command =
  // No turn_id: the oldest open turn, or with `session`, unprompted speech in that voice session.
  | { type: 'say'; turn_id?: number; session?: string; text: string; if_stale?: 'speak' | 'drop' }
  | { type: 'pass'; turn_id: number }
  // Streaming say: the first chunk (no say_id) opens it like `say` and returns its say_id; later
  // chunks name that say_id. Voice speaks each complete sentence as it arrives; `final` ends it.
  | { type: 'say_chunk'; say_id?: number; turn_id?: number; session?: string; text: string; final?: boolean; if_stale?: 'speak' | 'drop' }
  // Cut speech short: one say, or every say and filler (in `session`, or everywhere).
  | { type: 'stop'; session?: string; say_id?: number }
  | { type: 'get_history'; since_seq?: number }
  // Unprompted text message in a Discord channel: `channel` is a channel id, or a name (with or
  // without #). Outcome arrives later as a `posted` event.
  | { type: 'post'; channel: string; text: string; files?: string[]; gif?: string };

export type CommandResult =
  | { ok: true; say_id?: number; delivered?: Delivery; events?: BrokerEvent[]; stopped?: number[] }
  | { ok: false; error: string };

export type TurnInfo = {
  turn_id: number;
  session: string;
  lane: Lane;
  reason: TurnReason;
  utt_ids: number[];
  status: 'open' | 'answered' | 'passed' | 'expired';
};

/** How a voice output reports one say's playback back to the broker. */
export type SpeechHooks = {
  say_id: number;
  started(): void;
  finished(): void;
  /** A sentence started playing, or played to its end (never called for one that was cut). */
  sentence(text: string, state: 'playing' | 'played'): void;
};

/** Where a voice session's audio goes. The broker never touches Discord itself. */
export interface VoiceOutput {
  /** Queue speech behind whatever is already queued; report when it is heard and done. */
  speak(text: string, turnId: number | null, hooks: SpeechHooks): void;
  /** Play a prerendered filler now if the bot is silent; returns its text, or undefined if skipped. */
  playFiller(kind: FillerKind, turnId: number): string | undefined;
  /** The session's text channel, for replies that arrive too late to speak. */
  postText?(text: string): Promise<void>;
  /**
   * Cut speech off now, playing and queued: these says, or with no ids everything, fillers too.
   * A cut say gets no more hooks.
   */
  stop?(sayIds?: number[]): void;
}

/** Sends `text` to a text channel; rejects when it is unknown, not sendable, or Discord refuses. */
export type ChannelPoster = (channel: string, text: string, files: string[], gif?: string) => Promise<{ guild_id: string; channel_id: string; channel_name: string }>;

/** Produces a reply for an expired turn (the local model); the signal aborts it if the agent wins. */
export type Fallback = (turn: TurnInfo, signal: AbortSignal) => Promise<string>;

export type BrokerOptions = {
  fillerDelayMs: number;
  stillThinkingMs: number;
  turnTimeoutMs: number;
  timeoutAction: TimeoutAction;
  apology: string;
  maxEvents: number;
  now: () => number;
};

type TurnState = TurnInfo & {
  addressed: boolean;
  openedAt: number;
  timers: NodeJS.Timeout[];
  fillersArmed: boolean;
  fallback?: AbortController; // the local model is answering this expired turn
  coveredByFallback: boolean; // ...and did, so a later agent reply would be a second answer
  replyText?: (text: string) => Promise<unknown>; // text lane: answers the message
};

type SayCommand = Extract<Command, { type: 'say' | 'say_chunk' }>;

// Where one say goes, decided once when it starts (so a streamed say lands in one place).
type Route = { say_id: number; turn_id: number | null; session: string; lane: Lane; delivered: Delivery; turn?: TurnState };

// A say_chunk stream in progress: text not yet a whole sentence, and sentence playback progress.
type SayStream = Route & { by: ReplySource; buffer: string; text: string; parts: number; heard: number; ended: boolean };

// A say going out in voice, from the moment it is queued until it finishes or is cut off:
// what has been heard so far, so a cut-off can report (and record) only that.
type Speech = {
  say_id: number;
  turn_id: number | null;
  session: string;
  started: boolean;
  sentences: string[]; // every sentence that started playing, in order
  playing: boolean; // the last of them is still playing
  history?: Turn; // its line in the conversation, trimmed if it is cut off
  stream?: SayStream;
};

/** A sentence cut off mid-way, as heard: its closing punctuation becomes an ellipsis. */
export const cutOff = (sentence: string): string => `${sentence.replace(/[\s.!?…,;:"'”’)\]]+$/, '')}…`;

// The end of a sentence: terminal punctuation (and any closing quote/bracket) followed by
// whitespace, or a line break. Requiring the whitespace keeps "3.5" and "..." mid-stream whole.
const SENTENCE_END = /[.!?…]+["'”’)\]]*\s+|\n+/g;

/**
 * Cut `buffer` after its last complete sentence: `ready` can be spoken now (the voice output
 * splits it into sentences itself), `rest` waits for more text.
 */
export function splitAtSentenceEnd(buffer: string): { ready: string; rest: string } {
  let cut = 0;
  for (const m of buffer.matchAll(SENTENCE_END)) cut = m.index + m[0].length;
  return { ready: buffer.slice(0, cut).trim(), rest: buffer.slice(cut) };
}

export class ReplyBroker {
  private readonly opts: BrokerOptions;
  private readonly listeners = new Set<(event: BrokerEvent) => void>();
  private readonly log: BrokerEvent[] = [];
  private seq = 0;
  private nextUtt = 1; // shared by utterances and text messages, so utt_ids can name either
  private nextTurn = 1;
  private nextSay = 1;
  private readonly turns = new Map<number, TurnState>();
  // Per session and lane: the open (unanswered) turn and the newest turn id.
  private readonly lanes = new Map<string, { open?: TurnState; newest: number }>();
  private readonly voices = new Map<string, VoiceOutput>();
  private readonly streams = new Map<number, SayStream>();
  private readonly speeches = new Map<number, Speech>();
  private fallback?: Fallback;
  private poster?: ChannelPoster;
  private clients = 0;

  constructor(opts: Partial<BrokerOptions> = {}) {
    this.opts = {
      fillerDelayMs: config.fillerDelayMs,
      stillThinkingMs: config.stillThinkingMs,
      turnTimeoutMs: config.turnTimeoutMs,
      timeoutAction: config.turnTimeoutAction,
      apology: "Sorry, I lost my train of thought. Ask me again?",
      maxEvents: 5_000,
      now: Date.now,
      ...opts,
    };
  }

  // ---- transports ----

  /** Live events, in seq order. Returns an unsubscribe function. */
  subscribe(listener: (event: BrokerEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Retained events after a cursor (the log keeps the last `maxEvents`). */
  eventsSince(seq = 0, session?: string): BrokerEvent[] {
    return this.log.filter((e) => e.seq > seq && (session === undefined || e.session === session));
  }

  get lastSeq(): number {
    return this.seq;
  }

  /** The first turn_ready after a cursor, waiting for one if needed (for long-poll transports). */
  waitForTurn(
    sinceSeq: number,
    { session, timeoutMs, signal }: { session?: string; timeoutMs?: number; signal?: AbortSignal } = {},
  ): Promise<TurnReadyEvent | undefined> {
    const match = (e: BrokerEvent): e is TurnReadyEvent =>
      e.type === 'turn_ready' && e.seq > sinceSeq && (session === undefined || e.session === session);
    const found = this.log.find(match);
    if (found) return Promise.resolve(found);
    return new Promise((resolve) => {
      let timer: NodeJS.Timeout | undefined;
      const done = (e?: TurnReadyEvent) => {
        unsubscribe();
        if (timer) clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        resolve(e);
      };
      const onAbort = () => done();
      const unsubscribe = this.subscribe((e) => match(e) && done(e));
      if (timeoutMs !== undefined) timer = setTimeout(done, timeoutMs);
      signal?.addEventListener('abort', onAbort, { once: true });
    });
  }

  /**
   * A client that answers turns is attached. With none attached, new turns expire at once so
   * the timeout action covers them instead of leaving everyone waiting. Returns the detach.
   */
  connect(name: string): () => void {
    this.clients++;
    console.log(`[broker] client connected: ${name}`);
    let connected = true;
    return () => {
      if (!connected) return;
      connected = false;
      this.clients--;
      console.log(`[broker] client disconnected: ${name}`);
      if (this.clients === 0) for (const turn of this.openTurns()) this.expire(turn);
    };
  }

  /** How many clients are attached right now (each `connect` not yet detached). */
  get attached(): number {
    return this.clients;
  }

  /** Who answers expired turns when the timeout action is `local`. */
  setFallback(fallback: Fallback | undefined): void {
    this.fallback = fallback;
  }

  /** Where `post` commands go (the Discord client); without one, `post` is rejected. */
  setChannelPoster(poster: ChannelPoster | undefined): void {
    this.poster = poster;
  }

  turn(turnId: number): TurnInfo | undefined {
    const t = this.turns.get(turnId);
    return t && { turn_id: t.turn_id, session: t.session, lane: t.lane, reason: t.reason, utt_ids: [...t.utt_ids], status: t.status };
  }

  command(cmd: Command, by: ReplySource = 'agent'): CommandResult {
    switch (cmd.type) {
      case 'say':
        return this.say(cmd, by);
      case 'say_chunk':
        return this.sayChunk(cmd, by);
      case 'pass':
        return this.pass(cmd.turn_id);
      case 'stop':
        return this.stop(cmd);
      case 'get_history':
        return { ok: true, events: this.eventsSince(cmd.since_seq ?? 0) };
      case 'post':
        return this.post(cmd);
      default:
        return { ok: false, error: `unknown command type ${JSON.stringify((cmd as { type: unknown }).type)}` };
    }
  }

  private post(cmd: Extract<Command, { type: 'post' }>): CommandResult {
    const text = cmd.text?.trim() ?? '';
    const files = cmd.files ?? [];
    if (!this.poster) return { ok: false, error: 'posting to channels is not available' };
    if (!cmd.channel?.trim()) return { ok: false, error: 'post needs a "channel" (id or name)' };
    if (!text && !files.length && !cmd.gif) return { ok: false, error: 'post needs "text", "files" or "gif"' };
    if (files.length > 4) return { ok: false, error: 'at most 4 files per post' };
    if (text.length > 2000) return { ok: false, error: `text is ${text.length} characters; Discord allows 2000` };
    this.poster(cmd.channel.trim(), text, files, cmd.gif).then(
      (sent) => {
        // The bot said it, so the local history and later replies know it did.
        conversationFor(sent.guild_id).add({ speaker: config.botName, text: `(posted in #${sent.channel_name}) ${text}${files.length ? ` [${files.length} attachment(s)]` : ''}`, fromBot: true, source: 'text' });
        this.emit(sent.guild_id, { type: 'posted', ok: true, channel: `#${sent.channel_name}`, channel_id: sent.channel_id, text });
      },
      (err: Error) => this.emit('', { type: 'posted', ok: false, channel: cmd.channel, text, error: err.message }),
    );
    return { ok: true };
  }

  // ---- sessions (the bot side) ----

  /** A voice session started: announce it and route its turns' audio to `output`. */
  openSession(session: string, participants: string[], output?: VoiceOutput): void {
    if (output) this.voices.set(session, output);
    this.emit(session, { type: 'hello', bot_name: config.botName, participants, persona_rules: SYSTEM_PROMPT });
  }

  /** A voice session ended. With `output`, only if it is still the session's current one. */
  closeSession(session: string, output?: VoiceOutput): void {
    if (output && this.voices.get(session) !== output) return;
    this.voices.delete(session);
    for (const speech of this.speeches.values()) if (speech.session === session) this.speeches.delete(speech.say_id);
    for (const turn of this.openTurns()) {
      if (turn.session === session && turn.lane === 'voice') this.expire(turn, 'closed');
    }
  }

  /**
   * A transcribed utterance. With a `trigger`, it opens a turn (or folds into the open one);
   * without, it still folds into an open turn as context. `with` adds earlier utterances to the
   * turn, such as the name-only utterance a follow-up answers.
   */
  utterance(
    session: string,
    u: { speaker: string; user_id: string; text: string; addressed: boolean; t_start: number; t_end: number },
    trigger?: TurnReason,
    withUtts: number[] = [],
  ): { utt_id: number; turn_id: number | null; opened: boolean } {
    const utt_id = this.nextUtt++;
    conversationFor(session).add({ speaker: u.speaker, text: u.text, fromBot: false, source: 'voice' });
    const lane = this.lane(session, 'voice');
    let turn = lane.open;
    let opened = false;
    if (turn) this.fold(turn, [...withUtts, utt_id], u.addressed);
    else if (trigger) {
      turn = this.newTurn(session, 'voice', trigger, [...withUtts, utt_id], u.addressed || trigger !== 'always');
      opened = true;
    }
    this.emit(session, { type: 'utterance', utt_id, ...u, turn_id: turn?.turn_id ?? null });
    if (opened) this.ready(turn!);
    return { utt_id, turn_id: turn?.turn_id ?? null, opened };
  }

  /** Open (or extend) a voice turn without a new utterance: the name alone, then silence. */
  requestTurn(session: string, reason: TurnReason, uttIds: number[]): number {
    const lane = this.lane(session, 'voice');
    if (lane.open) {
      this.fold(lane.open, uttIds, true);
      return lane.open.turn_id;
    }
    const turn = this.newTurn(session, 'voice', reason, uttIds, true);
    this.ready(turn);
    return turn.turn_id;
  }

  /**
   * Someone talked over the bot (barge-in): cut off everything it is saying or about to say in
   * the session. Returns false, cutting nothing, when no reply has started playing there.
   */
  bargeIn(session: string, speaker: string): boolean {
    if (![...this.speeches.values()].some((s) => s.session === session && s.started)) return false;
    this.interrupt({ session }, 'speaker', speaker);
    return true;
  }

  /** An @mention in text chat. Its own lane, so it never waits behind (or blocks) voice. */
  textMessage(
    session: string,
    m: { speaker: string; user_id: string; text: string; channel: string },
    reply: (text: string) => Promise<unknown>,
  ): { msg_id: number; turn_id: number } {
    const msg_id = this.nextUtt++;
    conversationFor(session).add({ speaker: m.speaker, text: m.text, fromBot: false, source: 'text' });
    const lane = this.lane(session, 'text');
    const folded = lane.open;
    if (folded) this.fold(folded, [msg_id], true);
    const turn = folded ?? this.newTurn(session, 'text', 'text', [msg_id], true);
    turn.replyText ??= reply; // a folded message is answered in reply to the first one
    this.emit(session, { type: 'text_message', msg_id, ...m, turn_id: turn.turn_id });
    if (!folded) this.ready(turn);
    return { msg_id, turn_id: turn.turn_id };
  }

  // ---- internals ----

  private emit(session: string, body: EventBody): BrokerEvent {
    const event = { seq: ++this.seq, at: this.opts.now(), session, ...body } as BrokerEvent;
    this.log.push(event);
    if (this.log.length > this.opts.maxEvents) this.log.splice(0, this.log.length - this.opts.maxEvents);
    // A failing subscriber (a transport, the local model) must not break the broker or the others.
    for (const listener of [...this.listeners]) {
      try {
        listener(event);
      } catch (err) {
        console.error(`[broker] subscriber failed on ${event.type} #${event.seq}:`, err);
      }
    }
    return event;
  }

  private lane(session: string, lane: Lane) {
    const key = `${session}/${lane}`;
    let l = this.lanes.get(key);
    if (!l) this.lanes.set(key, (l = { newest: 0 }));
    return l;
  }

  private openTurns(): TurnState[] {
    return [...this.lanes.values()].flatMap((l) => (l.open ? [l.open] : [])).sort((a, b) => a.turn_id - b.turn_id);
  }

  private newTurn(session: string, lane: Lane, reason: TurnReason, uttIds: number[], addressed: boolean): TurnState {
    const turn: TurnState = {
      turn_id: this.nextTurn++,
      session,
      lane,
      reason,
      utt_ids: [...new Set(uttIds)],
      status: 'open',
      addressed,
      openedAt: this.opts.now(),
      timers: [],
      fillersArmed: false,
      coveredByFallback: false,
    };
    this.turns.set(turn.turn_id, turn);
    const l = this.lane(session, lane);
    l.open = turn;
    l.newest = turn.turn_id;
    return turn;
  }

  /** Announce a new turn and start its clock. */
  private ready(turn: TurnState): void {
    this.emit(turn.session, { type: 'turn_ready', turn_id: turn.turn_id, lane: turn.lane, utt_ids: [...turn.utt_ids], reason: turn.reason });
    if (this.clients === 0) {
      console.error(`[broker] turn #${turn.turn_id}: no client connected`);
      this.expire(turn);
      return;
    }
    const { turnTimeoutMs } = this.opts;
    if (turnTimeoutMs > 0) turn.timers.push(setTimeout(() => this.expire(turn), turnTimeoutMs));
    this.armFillers(turn);
  }

  private fold(turn: TurnState, uttIds: number[], addressed: boolean): void {
    for (const id of uttIds) if (!turn.utt_ids.includes(id)) turn.utt_ids.push(id);
    if (addressed && !turn.addressed) {
      turn.addressed = true;
      this.armFillers(turn);
    }
  }

  /** Fillers only cover silence after someone spoke to the bot, not ambient always-mode chatter. */
  private armFillers(turn: TurnState): void {
    if (turn.fillersArmed || turn.lane !== 'voice' || !turn.addressed || turn.status !== 'open') return;
    turn.fillersArmed = true;
    const { fillerDelayMs, stillThinkingMs } = this.opts;
    if (fillerDelayMs > 0) turn.timers.push(setTimeout(() => this.filler(turn, 'ack'), fillerDelayMs));
    if (stillThinkingMs > 0) turn.timers.push(setTimeout(() => this.filler(turn, 'still_thinking'), stillThinkingMs));
  }

  private filler(turn: TurnState, kind: FillerKind): void {
    if (turn.status !== 'open') return;
    const text = this.voices.get(turn.session)?.playFiller(kind, turn.turn_id);
    if (text) this.emit(turn.session, { type: 'filler_played', turn_id: turn.turn_id, kind, text });
  }

  private close(turn: TurnState, status: TurnState['status']): void {
    turn.status = status;
    for (const t of turn.timers) clearTimeout(t);
    turn.timers.length = 0;
    const l = this.lane(turn.session, turn.lane);
    if (l.open === turn) l.open = undefined;
  }

  private expire(turn: TurnState, closed?: 'closed'): void {
    if (turn.status !== 'open') return;
    this.close(turn, 'expired');
    let action: TimeoutAction | 'closed' = closed ?? this.opts.timeoutAction;
    // `local` needs a fallback: when the local model is the primary client it is already on it.
    if (action === 'local' && !this.fallback) action = 'none';
    console.error(`[broker] turn #${turn.turn_id} expired after ${this.opts.now() - turn.openedAt}ms (${action})`);
    this.emit(turn.session, { type: 'turn_expired', turn_id: turn.turn_id, action });
    if (action === 'apology') this.say({ type: 'say', turn_id: turn.turn_id, text: this.opts.apology }, 'apology');
    if (action === 'local') this.runFallback(turn, this.fallback!);
  }

  private runFallback(turn: TurnState, fallback: Fallback): void {
    const controller = new AbortController();
    turn.fallback = controller;
    fallback(this.turn(turn.turn_id)!, controller.signal)
      .then((text) => {
        // The agent answered meanwhile (or another fallback took over): its reply wins.
        if (turn.fallback !== controller) return;
        turn.fallback = undefined;
        if (!text.trim()) return;
        const result = this.say({ type: 'say', turn_id: turn.turn_id, text }, 'local');
        if (result.ok && result.delivered !== 'dropped') turn.coveredByFallback = true;
      })
      .catch((err: Error) => {
        if (turn.fallback === controller) turn.fallback = undefined;
        if (!controller.signal.aborted) console.error(`[broker] fallback for turn #${turn.turn_id} failed: ${err.message}`);
      });
  }

  private pass(turnId: number): CommandResult {
    const turn = this.turns.get(turnId);
    if (!turn) return { ok: false, error: `unknown turn #${turnId}` };
    if (turn.status !== 'open') return { ok: false, error: `turn #${turnId} is already ${turn.status}` };
    this.close(turn, 'passed');
    console.log(`[broker] turn #${turnId} passed after ${this.opts.now() - turn.openedAt}ms`);
    return { ok: true };
  }

  private say(cmd: Extract<Command, { type: 'say' }>, by: ReplySource): CommandResult {
    const text = typeof cmd.text === 'string' ? cmd.text.trim() : '';
    if (!text) return { ok: false, error: 'missing or empty "text"' };
    const route = this.route(cmd, by);
    if ('error' in route) return { ok: false, error: route.error };
    if (route.delivered === 'voice') {
      const { session, say_id, turn_id } = route;
      const speech = this.track(route);
      this.voices.get(session)!.speak(
        text,
        turn_id,
        this.hooks(speech, {
          started: () => this.emit(session, { type: 'speech_state', say_id, turn_id, state: 'started' }),
          finished: () => {
            this.speeches.delete(say_id);
            this.emit(session, { type: 'speech_state', say_id, turn_id, state: 'finished' });
          },
        }),
      );
    }
    const entry = this.finishSay(route, text, by);
    const speech = this.speeches.get(route.say_id);
    if (speech) speech.history = entry;
    return { ok: true, say_id: route.say_id, delivered: route.delivered };
  }

  /**
   * One piece of a streamed say. Opening it answers the turn exactly like `say`; in voice, each
   * complete sentence is queued for speech as soon as it arrives, in order. Text delivery (and
   * the `reply` event) waits for `final`, since a chat message can't be streamed.
   */
  private sayChunk(cmd: Extract<Command, { type: 'say_chunk' }>, by: ReplySource): CommandResult {
    if (typeof cmd.text !== 'string') return { ok: false, error: 'missing "text"' };
    let stream: SayStream | undefined;
    if (cmd.say_id !== undefined) {
      stream = this.streams.get(cmd.say_id);
      if (!stream) {
        const cut = this.log.some((e) => e.type === 'interrupted' && e.say_id === cmd.say_id);
        return { ok: false, error: cut ? `say #${cmd.say_id} was interrupted; stop sending it` : `no open say_chunk stream #${cmd.say_id}` };
      }
    } else {
      // Opening a stream answers the turn, so it needs something to say.
      if (!cmd.text.trim()) return { ok: false, error: 'the first say_chunk needs non-empty "text"' };
      const route = this.route(cmd, by);
      if ('error' in route) return { ok: false, error: route.error };
      stream = { ...route, by, buffer: '', text: '', parts: 0, heard: 0, ended: false };
      this.streams.set(stream.say_id, stream);
      if (stream.delivered === 'voice') this.track(stream).stream = stream;
    }
    stream.buffer += cmd.text;
    stream.text += cmd.text;
    const { ready, rest } = cmd.final ? { ready: stream.buffer.trim(), rest: '' } : splitAtSentenceEnd(stream.buffer);
    stream.buffer = rest;
    if (ready && stream.delivered === 'voice') this.speakPart(stream, ready);
    if (cmd.final) {
      this.streams.delete(stream.say_id);
      stream.ended = true; // from here the last part to finish reports the whole say finished
      const speech = this.speeches.get(stream.say_id);
      if (speech && stream.heard === stream.parts) {
        this.speeches.delete(stream.say_id);
        if (stream.parts > 0) this.emit(stream.session, { type: 'speech_state', say_id: stream.say_id, turn_id: stream.turn_id, state: 'finished' });
      }
      const entry = this.finishSay(stream, stream.text.trim(), by);
      if (speech && this.speeches.get(stream.say_id) === speech) speech.history = entry;
    }
    return { ok: true, say_id: stream.say_id, delivered: stream.delivered };
  }

  private speakPart(stream: SayStream, text: string): void {
    const { session, say_id, turn_id } = stream;
    const speech = this.speeches.get(say_id);
    if (!speech) return; // cut off already
    const first = stream.parts === 0;
    stream.parts++;
    this.voices.get(session)?.speak(
      text,
      turn_id,
      this.hooks(speech, {
        started: () => first && this.emit(session, { type: 'speech_state', say_id, turn_id, state: 'started' }),
        finished: () => {
          stream.heard++;
          if (stream.ended && stream.heard === stream.parts) {
            this.speeches.delete(say_id);
            this.emit(session, { type: 'speech_state', say_id, turn_id, state: 'finished' });
          }
        },
      }),
    );
  }

  private track(route: Route): Speech {
    const speech: Speech = { say_id: route.say_id, turn_id: route.turn_id, session: route.session, started: false, sentences: [], playing: false };
    this.speeches.set(speech.say_id, speech);
    return speech;
  }

  /** A say's playback hooks; they go quiet once the say is cut off (or its session closes). */
  private hooks(speech: Speech, on: { started(): void; finished(): void }): SpeechHooks {
    const live = () => this.speeches.get(speech.say_id) === speech;
    return {
      say_id: speech.say_id,
      started: () => {
        if (!live()) return;
        speech.started = true;
        on.started();
      },
      finished: () => live() && on.finished(),
      sentence: (text, state) => {
        if (!live()) return;
        speech.started = true;
        if (state === 'playing') speech.sentences.push(text);
        speech.playing = state === 'playing';
      },
    };
  }

  private stop(cmd: Extract<Command, { type: 'stop' }>): CommandResult {
    if (cmd.say_id !== undefined && !(cmd.say_id >= 1 && cmd.say_id < this.nextSay)) return { ok: false, error: `unknown say #${cmd.say_id}` };
    // Nothing playing is not an error: speech may have just finished on its own.
    return { ok: true, stopped: this.interrupt(cmd, 'command') };
  }

  /**
   * Cut voice speech short: one say, or every say and filler in a session (or everywhere). Each
   * say cut off reports what was actually heard, and its history line is trimmed to that, so
   * the local model and agents see what the room heard rather than what was queued.
   */
  private interrupt(target: { session?: string; say_id?: number }, by: InterruptCause, speaker?: string): number[] {
    const matches = (session: string) => target.session === undefined || session === target.session;
    const cut = [...this.speeches.values()].filter((s) => matches(s.session) && (target.say_id === undefined || s.say_id === target.say_id));
    if (target.say_id === undefined) {
      for (const [session, voice] of this.voices) if (matches(session)) voice.stop?.();
    } else {
      for (const s of cut) this.voices.get(s.session)?.stop?.([s.say_id]);
    }
    for (const s of cut) {
      this.speeches.delete(s.say_id);
      const stream = s.stream;
      if (stream && !stream.ended) {
        // A stream still coming in ends here with what it got; its next chunk is refused.
        this.streams.delete(stream.say_id);
        stream.ended = true;
        s.history = this.finishSay(stream, stream.text.trim(), stream.by);
      }
      const partial = s.playing;
      const heard = partial ? s.sentences.slice(0, -1) : s.sentences;
      const spoken_text = [...heard, ...(partial ? [cutOff(s.sentences.at(-1)!)] : [])].join(' ');
      if (s.history) {
        const said = (t: string) => t.replace(/\s+/g, ' ').trim();
        if (!spoken_text) conversationFor(s.session).remove(s.history);
        else if (said(spoken_text) !== said(s.history.text)) s.history.text = partial ? spoken_text : `${spoken_text} …`;
      }
      console.log(`[broker] say #${s.say_id} cut off by ${speaker ?? by}; heard: ${spoken_text || '(nothing)'}`);
      const { say_id, turn_id, session } = s;
      this.emit(session, { type: 'speech_state', say_id, turn_id, state: 'interrupted', spoken_text });
      this.emit(session, { type: 'interrupted', say_id, turn_id, spoken_text, partial, by, ...(speaker !== undefined && { by_speaker: speaker }) });
    }
    return cut.map((s) => s.say_id);
  }

  /**
   * Resolve a say's turn, answer it, and decide once where the reply goes. Speaking it would
   * answer something the room has moved past (or answer twice) once the turn is superseded.
   */
  private route(cmd: SayCommand, by: ReplySource): Route | { error: string } {
    let turn: TurnState | undefined;
    if (cmd.turn_id !== undefined) {
      turn = this.turns.get(cmd.turn_id);
      if (!turn) return { error: `unknown turn #${cmd.turn_id}` };
    } else if (cmd.session === undefined) {
      turn = this.openTurns()[0];
      if (!turn) return { error: 'no open turn (give "turn_id", or "session" to speak unprompted)' };
    }
    const session = turn?.session ?? cmd.session!;
    const lane: Lane = turn?.lane ?? 'voice';

    let stale = false;
    let superseded = false;
    if (turn) {
      if (turn.status === 'open') {
        this.close(turn, 'answered');
        console.log(`[broker] turn #${turn.turn_id} answered by ${by} after ${this.opts.now() - turn.openedAt}ms`);
      } else {
        // A real reply beats the local model still working on the expired turn.
        if (by === 'agent' && turn.fallback) {
          turn.fallback.abort();
          turn.fallback = undefined;
        }
        superseded = this.lane(session, lane).newest > turn.turn_id || turn.coveredByFallback;
        stale = turn.status === 'expired' || superseded;
        if (turn.status === 'expired') console.log(`[broker] late ${by} reply for expired turn #${turn.turn_id}`);
      }
    }

    let delivered: Delivery;
    if (stale && cmd.if_stale === 'drop') delivered = 'dropped';
    else if (lane === 'text') delivered = turn?.replyText ? 'text' : 'log';
    else {
      const voice = this.voices.get(session);
      if (!superseded && voice) delivered = 'voice';
      else if (voice?.postText) delivered = 'text';
      else delivered = 'log';
    }
    return { say_id: this.nextSay++, turn_id: turn?.turn_id ?? null, session, lane, delivered, turn };
  }

  /** The non-voice delivery, the history entry and the reply event, once the whole text is known. */
  private finishSay(route: Route, text: string, by: ReplySource): Turn | undefined {
    const { session, say_id, turn_id, lane, delivered, turn } = route;
    if (delivered === 'text') {
      // (A streamed say's voice session may have closed since it started.)
      const sent = lane === 'text' ? turn?.replyText?.(text) : this.voices.get(session)?.postText?.(text);
      sent?.catch((err: Error) => console.error('[text]', err.message));
    }
    let entry: Turn | undefined;
    if (delivered === 'log' || delivered === 'dropped') console.log(`[broker] reply for turn #${turn_id} ${delivered}: ${text}`);
    else entry = conversationFor(session).add({ speaker: config.botName, text, fromBot: true, source: delivered === 'text' ? 'text' : 'voice' });
    this.emit(session, { type: 'reply', say_id, turn_id, lane, text, by, delivered });
    return entry;
  }
}

/** The process-wide broker; events carry the session (guild id) they belong to. */
export const broker = new ReplyBroker();
