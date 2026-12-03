import { createInterface } from 'node:readline';
import { config } from './config.js';
import { conversationFor } from './conversation.js';
import { buildMessages, SYSTEM_PROMPT } from './messages.js';
import type { BrokerEvent, Command, ReplyBroker } from './broker.js';

// Line protocol over the broker, so any operator (a person at a terminal, or another program,
// such as an LLM agent) can be the reply source. Protocol 2 (default):
//   stdout:  FRIENDU_IO {"type":"hello","protocol":2,...}            once, at startup
//            FRIENDU_IO {"seq":3,"type":"utterance",...}             deltas, one line per event
//            FRIENDU_IO {"seq":4,"type":"turn_ready","turn_id":1,...}
//   stdin:   {"type":"say","turn_id":1,"text":"..."} | {"type":"pass","turn_id":1}
//            {"type":"post","channel":"#general","text":"...","files":["https://.../x.gif"]}  (message a text channel; "posted" follows)
//            {"type":"post","channel":"#general","text":"...","gif":"jensen huang"}  (a Giphy search; the first result is posted)
//            {"type":"get_history","since_seq":0}   (answered with a "history" line)
//            {"type":"stop"} | {"type":"stop","say_id":3}  (cut the bot off; "interrupted" follows)
//            {"id":1,"reply":"..."}                 (protocol 1 form, = say for turn 1)
//            a plain text line                      (= say for the oldest open turn)
// Protocol 1 (STDIO_PROTOCOL=1) emits only the old reply_request frames, one per turn with the
// whole transcript, and its id is the turn id. Both protocols accept every stdin form.
// Regular logs stay unprefixed on stdout; only lines starting with FRIENDU_IO are protocol.
// Rejected stdin lines are reported on stderr, never on the stdout protocol channel.
export const PREFIX = 'FRIENDU_IO';

// Events an agent needs as they happen. speech_state and filler_played are bot-side timing
// details; they stay in the log and come back from get_history.
const STREAMED = new Set<BrokerEvent['type']>(['hello', 'utterance', 'text_message', 'turn_ready', 'turn_expired', 'reply', 'interrupted', 'posted']);

// Set once stdout breaks (the reader went away): protocol frames stop there.
let stdoutBroken = false;
const write = (frame: object) => {
  if (!stdoutBroken) process.stdout.write(`${PREFIX} ${JSON.stringify(frame)}\n`);
};

const logIgnored = (line: string, why: string) =>
  console.error(`[stdio] ignored stdin line (${why}): ${line.length > 120 ? `${line.slice(0, 120)}…` : line}`);

// A line that is clearly a piece of pretty-printed JSON ("reply": ..., a lone brace) rather than
// a reply someone typed. Taking it as plain text would speak JSON syntax aloud.
const JSON_FRAGMENT = /^(?:[{}\[\],]|"[^"]*"\s*:)/;

/** An integer turn id, also accepted as a numeric string. */
function turnId(value: unknown): number | undefined | null {
  if (value === undefined) return undefined;
  if (typeof value === 'number' && Number.isInteger(value)) return value;
  if (typeof value === 'string' && /^\d+$/.test(value.trim())) return Number(value);
  return null;
}

/** A parsed stdin line as a broker command, or why it was rejected ('' = blank, silently skipped). */
export function parseLine(line: string): Command | { error: string } {
  let trimmed = line.trim();
  if (!trimmed) return { error: '' };
  if (trimmed.startsWith(PREFIX)) trimmed = trimmed.slice(PREFIX.length).trim();
  if (!trimmed.startsWith('{')) {
    if (JSON_FRAGMENT.test(trimmed)) {
      return { error: 'looks like a fragment of multi-line JSON; send the whole object on one line' };
    }
    return { type: 'say', text: trimmed };
  }

  let obj: Record<string, unknown>;
  try {
    obj = JSON.parse(trimmed) as Record<string, unknown>;
  } catch {
    return { error: 'invalid JSON; a command must be one complete JSON object on a single line' };
  }
  if (typeof obj !== 'object' || obj === null || Array.isArray(obj)) return { error: 'not a JSON object' };

  // Protocol 1: {"id":N,"reply":"..."}.
  if (obj.type === undefined && 'reply' in obj) {
    if (typeof obj.reply !== 'string' || !obj.reply.trim()) return { error: 'missing or empty "reply"' };
    const id = turnId(obj.id);
    if (id === null) return { error: '"id" must be an integer or numeric string' };
    return { type: 'say', turn_id: id, text: obj.reply.trim() };
  }

  const id = turnId(obj.turn_id);
  if (id === null) return { error: '"turn_id" must be an integer or numeric string' };
  switch (obj.type) {
    case 'say': {
      if (typeof obj.text !== 'string' || !obj.text.trim()) return { error: 'missing or empty "text"' };
      if (obj.if_stale !== undefined && obj.if_stale !== 'speak' && obj.if_stale !== 'drop') {
        return { error: '"if_stale" must be "speak" or "drop"' };
      }
      if (obj.session !== undefined && typeof obj.session !== 'string') return { error: '"session" must be a string' };
      return {
        type: 'say',
        turn_id: id,
        text: obj.text.trim(),
        ...(obj.session !== undefined && { session: obj.session as string }),
        ...(obj.if_stale !== undefined && { if_stale: obj.if_stale as 'speak' | 'drop' }),
      };
    }
    case 'pass':
      if (id === undefined) return { error: 'pass needs "turn_id"' };
      return { type: 'pass', turn_id: id };
    case 'stop': {
      const sayId = turnId(obj.say_id);
      if (sayId === null) return { error: '"say_id" must be an integer or numeric string' };
      return {
        type: 'stop',
        ...(typeof obj.session === 'string' && { session: obj.session }),
        ...(sayId !== undefined && { say_id: sayId }),
      };
    }
    case 'post': {
      if (typeof obj.channel !== 'string' || !obj.channel.trim()) return { error: 'post needs "channel" (a channel id or name)' };
      if (obj.text !== undefined && typeof obj.text !== 'string') return { error: '"text" must be a string' };
      const files = obj.files;
      if (files !== undefined && (!Array.isArray(files) || files.some((f) => typeof f !== 'string' || !f))) {
        return { error: '"files" must be an array of image URLs or names of files in media/' };
      }
      if (obj.gif !== undefined && (typeof obj.gif !== 'string' || !obj.gif.trim())) return { error: '"gif" must be a search phrase' };
      const text = typeof obj.text === 'string' ? obj.text.trim() : '';
      if (!text && !files?.length && !obj.gif) return { error: 'post needs "text", "files" or "gif"' };
      return {
        type: 'post',
        channel: obj.channel.trim(),
        text,
        ...(files && { files: files as string[] }),
        ...(typeof obj.gif === 'string' && { gif: obj.gif.trim() }),
      };
    }
    case 'get_history': {
      const since = obj.since_seq ?? 0;
      if (typeof since !== 'number' || !Number.isInteger(since)) return { error: '"since_seq" must be an integer' };
      return { type: 'get_history', since_seq: since };
    }
    default:
      return { error: `unknown "type" ${JSON.stringify(obj.type)} (say, pass, stop, post, get_history)` };
  }
}

/** Attach the stdio operator as a broker client. Stdin closing detaches it. */
export function startStdio(broker: ReplyBroker, protocol: 1 | 2 = config.stdioProtocol): void {
  const disconnect = broker.connect('stdio');
  if (protocol === 2) {
    write({ type: 'hello', protocol: 2, session: null, bot_name: config.botName, participants: [], persona_rules: SYSTEM_PROMPT });
  }
  broker.subscribe((event) => {
    if (protocol === 2) {
      if (STREAMED.has(event.type)) write(event);
    } else if (event.type === 'turn_ready') {
      const transcript = buildMessages(conversationFor(event.session).turns)
        .filter((m) => m.role !== 'system')
        .map((m) => m.content)
        .join('\n');
      write({ type: 'reply_request', id: event.turn_id, transcript });
    }
    if (event.type === 'turn_ready') console.log(`[stdio] turn #${event.turn_id} emitted`);
  });

  const rl = createInterface({ input: process.stdin, terminal: false });
  rl.on('line', (line) => {
    const cmd = parseLine(line);
    if ('error' in cmd) {
      if (cmd.error) logIgnored(line, cmd.error);
      return;
    }
    const result = broker.command(cmd, 'agent');
    if (!result.ok) return logIgnored(line, result.error);
    if (cmd.type === 'get_history') write({ type: 'history', events: result.events });
  });
  // Operator went away: open turns get the timeout action now instead of waiting it out.
  rl.on('close', () => {
    if (!stdoutBroken) console.error('[stdio] stdin closed');
    disconnect();
  });
  // Nobody reading stdout any more (EPIPE): the same as the operator leaving, not a crash.
  // Every later console.log fails the same way, so only the first error is reported.
  process.stdout.on('error', (err) => {
    if (stdoutBroken) return;
    stdoutBroken = true;
    console.error(`[stdio] stdout failed (${err.message}); detaching the stdio operator`);
    rl.close();
    disconnect();
  });
}
