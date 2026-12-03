import 'dotenv/config';

function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`Missing required env var ${name} (see .env.example)`);
  return value;
}

export type RespondMode = 'wake' | 'always';
export type ReplyProvider = 'ollama' | 'stdio' | 'agent';
export type TimeoutAction = 'local' | 'apology' | 'none';
export type KokoroDtype = 'fp32' | 'fp16' | 'q8' | 'q4' | 'q4f16';

const KOKORO_DTYPES: KokoroDtype[] = ['fp32', 'fp16', 'q8', 'q4', 'q4f16'];
const TIMEOUT_ACTIONS: TimeoutAction[] = ['local', 'apology', 'none'];
const REPLY_PROVIDERS: ReplyProvider[] = ['ollama', 'stdio', 'agent'];

const botName = process.env.BOT_NAME ?? 'Friendu';
const replyProvider = (REPLY_PROVIDERS.find((p) => p === process.env.REPLY_PROVIDER) ?? 'ollama') as ReplyProvider;

export const config = {
  discordToken: required('DISCORD_TOKEN'),
  guildId: process.env.DISCORD_GUILD_ID || undefined,
  botName,
  wakeWords: (process.env.WAKE_WORDS ?? botName)
    .split(',')
    .map((w) => w.trim().toLowerCase())
    .filter(Boolean)
    .concat(botName.toLowerCase()),
  respondMode: (process.env.RESPOND_MODE === 'always' ? 'always' : 'wake') as RespondMode,
  // ollama = replies from the local model (default, unchanged). stdio = an operator answers
  // turns over stdin/stdout; on timeout/EOF the local model answers, when running.
  // agent = clients of the agent API (WebSocket/HTTP, or scripts/friendu-ctl.ts) answer turns;
  // with none connected, or on timeout, the local model answers.
  replyProvider,
  // 2 = event stream (hello/utterance/turn_ready deltas, say/pass commands); 1 = legacy
  // reply_request frames carrying the whole transcript.
  stdioProtocol: (process.env.STDIO_PROTOCOL === '1' ? 1 : 2) as 1 | 2,
  // The localhost agent API (WebSocket + HTTP on 127.0.0.1:WS_PORT). On by default with
  // REPLY_PROVIDER=agent; AGENT_API=on runs it alongside ollama/stdio too (e.g. to watch events).
  agentApi: process.env.AGENT_API ? ['on', '1', 'true'].includes(process.env.AGENT_API) : replyProvider === 'agent',
  wsPort: Number(process.env.WS_PORT ?? 8765),
  // Shared secret for the agent API; unset = generated once and kept in .friendu-agent-token.
  agentApiToken: process.env.AGENT_API_TOKEN || undefined,
  // Latency masking for an addressed voice turn nobody has answered yet (0 disables each).
  fillerDelayMs: Number(process.env.FILLER_DELAY_MS ?? 700),
  stillThinkingMs: Number(process.env.STILL_THINKING_MS ?? 8_000),
  // STDIO_REPLY_TIMEOUT_MS is the old name, still honoured.
  turnTimeoutMs: Number(process.env.TURN_TIMEOUT_MS ?? process.env.STDIO_REPLY_TIMEOUT_MS ?? 25_000),
  // What an expired turn gets: local = ask the local model (when it isn't already the one
  // answering), apology = a short spoken apology, none = nothing (a late reply still lands).
  turnTimeoutAction: (TIMEOUT_ACTIONS.find((a) => a === process.env.TURN_TIMEOUT_ACTION) ?? 'local') as TimeoutAction,
  ollamaUrl: process.env.OLLAMA_URL ?? 'http://127.0.0.1:11434',
  ollamaModel: process.env.OLLAMA_MODEL ?? 'qwen3:8b',
  whisperUrl: process.env.WHISPER_URL ?? 'http://127.0.0.1:8178',
  // A transcription that takes longer than this is abandoned (whisper-server hung or overloaded).
  sttTimeoutMs: Number(process.env.STT_TIMEOUT_MS ?? 20_000),
  kokoroVoice: process.env.KOKORO_VOICE ?? 'af_heart',
  // fp32 sounds best (~330MB on disk, more RAM); q8 is ~90MB and noticeably grainier.
  kokoroDtype: (KOKORO_DTYPES.find((d) => d === process.env.KOKORO_DTYPE) ?? 'fp32') as KokoroDtype,
  // kokoro (default, in-process ONNX) or ming (Ming 3.0 0.5B over HTTP: scripts/ming_tts_server.py).
  ttsEngine: process.env.TTS_ENGINE === 'ming' ? ('ming' as const) : ('kokoro' as const),
  mingUrl: process.env.MING_URL ?? 'http://127.0.0.1:8190',
  silenceMs: Number(process.env.SILENCE_MS ?? 600),
  // Barge-in: someone talking over the bot's reply for longer than BARGE_IN_MS cuts it short.
  bargeIn: !['off', '0', 'false'].includes(process.env.BARGE_IN ?? 'on'),
  bargeInMs: Number(process.env.BARGE_IN_MS ?? 350),
  // Words that, said with the bot's name, stop the reply it is speaking ("Walter, stop"). Checked
  // on the transcript, so they still work with BARGE_IN=off, but they lag the speaker by STT time.
  stopWords: (process.env.STOP_WORDS ?? 'stop,quiet,shut up,enough,cancel')
    .split(',')
    .map((w) => w.trim().toLowerCase())
    .filter(Boolean),
  // VOICE_DEBUG=1 logs the voice connection's encryption (DAVE) debug messages.
  voiceDebug: ['on', '1', 'true'].includes(process.env.VOICE_DEBUG ?? ''),
};
