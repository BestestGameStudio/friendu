import 'dotenv/config';

function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`Missing required env var ${name} (see .env.example)`);
  return value;
}

export type RespondMode = 'wake' | 'always';
export type ReplyProvider = 'ollama' | 'stdio';

const botName = process.env.BOT_NAME ?? 'Friendu';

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
  // reply requests over stdin/stdout; on timeout/EOF the local model answers, when running.
  replyProvider: (process.env.REPLY_PROVIDER === 'stdio' ? 'stdio' : 'ollama') as ReplyProvider,
  stdioReplyTimeoutMs: Number(process.env.STDIO_REPLY_TIMEOUT_MS ?? 120_000),
  ollamaUrl: process.env.OLLAMA_URL ?? 'http://127.0.0.1:11434',
  ollamaModel: process.env.OLLAMA_MODEL ?? 'qwen3:8b',
  whisperUrl: process.env.WHISPER_URL ?? 'http://127.0.0.1:8178',
  kokoroVoice: process.env.KOKORO_VOICE ?? 'af_heart',
  silenceMs: Number(process.env.SILENCE_MS ?? 900),
};
