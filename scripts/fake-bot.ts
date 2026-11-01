// A bot with no Discord, Whisper, Kokoro, or Ollama, for testing an agent connection end to end:
// the real broker and agent API (WebSocket/HTTP on 127.0.0.1:WS_PORT, the same token handling
// as the bot), a fake voice that logs what it would say, and a scripted user who addresses the
// bot by name. The user speaks the next line once the turn is answered (and the reply has
// "played"), passed, or expired, or after USER_PATIENCE_MS with no outcome.
//
//   pnpm fake-bot [--loop]                                attach with ./ctl, a WebSocket client, or HTTP
//   pnpm exec tsx scripts/fake-bot.ts --stdio [--loop]    also a stdio protocol 2 operator on this
//                                                         process's stdin/stdout
//
// The session opens (a /join, with its hello event) when the first client attaches, and the
// user only talks while one is attached. Without --loop the script runs once and the bot stays
// up (Ctrl-C to quit) so a client's last wait times out normally; in --stdio mode it exits
// when stdin closes. FILLER_DELAY_MS, STILL_THINKING_MS, TURN_TIMEOUT_MS, SILENCE_MS, BOT_NAME,
// WS_PORT and AGENT_API_TOKEN apply as in the bot.
import { setTimeout as sleep } from 'node:timers/promises';
import { parseArgs } from 'node:util';

process.env.DISCORD_TOKEN ??= 'unused'; // config.ts insists on one; nothing here logs in

const { values: flags } = parseArgs({
  options: { stdio: { type: 'boolean', default: false }, loop: { type: 'boolean', default: false } },
});

const { config } = await import('../src/config.js');
const { ReplyBroker } = await import('../src/broker.js');
const { startAgentApi } = await import('../src/ws.js');
const { serverToken } = await import('../src/agent-token.js');
const { startStdio } = await import('../src/stdio.js');
type FillerKind = import('../src/broker.js').FillerKind;
type SpeechHooks = import('../src/broker.js').SpeechHooks;
type VoiceOutput = import('../src/broker.js').VoiceOutput;

const SESSION = 'fake-guild';
const SPEAKER = 'Tester';
const name = config.botName.toLowerCase();
// What Whisper would hand over: lowercase-ish, no trailing punctuation, the name up front.
const SCRIPT = [
  `${name} what should I name my goldfish`,
  `${name} tell me a short fact about octopuses`,
  `${name} what's a good movie for tonight`,
  `${name} how do I keep basil alive`,
  `${name} okay thanks, bye`,
];
const PAUSE_MS = 1_500; // the user's reaction time after the bot is done
const STT_MS = 400; // whisper.cpp on a short utterance
const USER_PATIENCE_MS = Number(process.env.USER_PATIENCE_MS ?? 30_000);

// Kokoro stand-in: the first sentence takes a moment to "synthesize", then each sentence
// "plays" for about as long as it would take to say it.
const SYNTH_MS = 300;
const playMs = (sentence: string) => Math.max(400, sentence.length * 60);
const FILLERS: Record<FillerKind, string[]> = { ack: ['Mm.', 'Hmm, one sec.', 'Let me think.'], still_thinking: ['Still thinking.'] };
const FILLER_MS = 500;

type Job = { sayId: number; cut: AbortController };

/** VoiceOutput that logs instead of playing, with the real one's queueing, hooks, and cut-offs. */
class FakeVoice implements VoiceOutput {
  private queue = Promise.resolve();
  private readonly jobs = new Set<Job>();
  private pending = 0; // replies and fillers queued or playing
  private nextFiller: Record<FillerKind, number> = { ack: 0, still_thinking: 0 };

  get idle(): boolean {
    return this.pending === 0;
  }

  speak(text: string, turnId: number | null, hooks: SpeechHooks): void {
    console.log(`[fake-voice] would say${turnId === null ? '' : ` (turn #${turnId})`}: ${text}`);
    const job: Job = { sayId: hooks.say_id, cut: new AbortController() };
    this.jobs.add(job);
    this.run(() => this.play(text, job, hooks)).finally(() => this.jobs.delete(job));
  }

  private async play(text: string, job: Job, hooks: SpeechHooks): Promise<void> {
    const sentences = text.match(/[^.!?…]+(?:[.!?…]+["'”’)\]]*|$)/g)?.map((s) => s.trim()).filter(Boolean) ?? [text];
    try {
      await sleep(SYNTH_MS, undefined, { signal: job.cut.signal });
      for (const [i, sentence] of sentences.entries()) {
        hooks.sentence(sentence, 'playing');
        if (i === 0) hooks.started();
        await sleep(playMs(sentence), undefined, { signal: job.cut.signal });
        hooks.sentence(sentence, 'played');
      }
      hooks.finished();
    } catch {
      // Cut off: a cut say gets no more hooks.
    }
  }

  /** Fillers play only into silence, like the real voice output. */
  playFiller(kind: FillerKind): string | undefined {
    if (!this.idle) return undefined;
    const clips = FILLERS[kind];
    const text = clips[this.nextFiller[kind]++ % clips.length]!;
    console.log(`[fake-voice] filler: ${text}`);
    void this.run(() => sleep(FILLER_MS));
    return text;
  }

  stop(sayIds?: number[]): void {
    for (const job of this.jobs) if (!sayIds || sayIds.includes(job.sayId)) job.cut.abort();
  }

  async postText(text: string): Promise<void> {
    console.log(`[fake-voice] would post in text chat: ${text}`);
  }

  private run(fn: () => Promise<unknown>): Promise<void> {
    this.pending++;
    const done = (this.queue = this.queue.then(fn).then(
      () => {},
      () => {},
    ));
    return done.finally(() => this.pending--);
  }
}

// Same timings as the bot. There is no local model here, so an expired turn gets the apology
// instead of `local` (which would otherwise mean silence).
const broker = new ReplyBroker({
  fillerDelayMs: config.fillerDelayMs,
  stillThinkingMs: config.stillThinkingMs,
  turnTimeoutMs: config.turnTimeoutMs,
  timeoutAction: config.turnTimeoutAction === 'local' ? 'apology' : config.turnTimeoutAction,
});
const voice = new FakeVoice();

if (flags.stdio) {
  startStdio(broker, 2);
  process.stdin.on('end', () => {
    console.error('[fake-bot] stdin closed; exiting');
    setTimeout(() => process.exit(0), 200);
  });
}
const { token, file } = serverToken(config.agentApiToken);
try {
  const api = await startAgentApi(broker, { port: config.wsPort, token });
  console.log(`[agent-api] listening on ws://127.0.0.1:${api.port} and http://127.0.0.1:${api.port}`);
  console.log(file ? `[agent-api] token in ${file}` : '[agent-api] token from AGENT_API_TOKEN');
} catch (err) {
  console.error(`[agent-api] could not listen on 127.0.0.1:${config.wsPort}: ${(err as Error).message}`);
  if (!flags.stdio) process.exit(1); // nothing else could attach
}
console.log(`[fake-bot] ${SCRIPT.length} lines${flags.loop ? ', looping' : ''}; ${SPEAKER} starts talking once a client attaches`);

/** Resolves once a client is attached, checking every 100ms. */
async function attached(): Promise<void> {
  if (broker.attached > 0) return;
  console.log('[fake-bot] waiting for a client to attach');
  while (broker.attached === 0) await sleep(100);
}

/** The scripted user says one line, the way voice.ts hands an utterance to the broker. */
async function say(text: string): Promise<number | null> {
  // Speech, then SILENCE_MS of quiet before the utterance is cut, then transcription.
  const speechMs = text.split(/\s+/).length * 350;
  const cutAt = Date.now();
  const u = { speaker: SPEAKER, user_id: 'fake-user-1', text, addressed: true, t_start: cutAt - config.silenceMs - speechMs, t_end: cutAt };
  await sleep(STT_MS);
  return broker.utterance(SESSION, u, 'wake').turn_id;
}

/** Until the turn is answered and the reply has played, passed, or expired (or patience runs out). */
async function settled(turnId: number | null): Promise<void> {
  const deadline = Date.now() + USER_PATIENCE_MS;
  while (Date.now() < deadline) {
    const status = turnId === null ? 'answered' : broker.turn(turnId)?.status;
    if (status !== 'open' && voice.idle) return;
    await sleep(100);
  }
  console.log(`[fake-bot] no outcome for turn #${turnId} after ${USER_PATIENCE_MS}ms; moving on`);
}

await attached();
broker.openSession(SESSION, [SPEAKER], voice);
await sleep(1_000);
do {
  for (const line of SCRIPT) {
    await attached();
    const turnId = await say(line);
    await settled(turnId);
    await sleep(PAUSE_MS);
  }
} while (flags.loop);
console.log('[fake-bot] script finished; still serving (Ctrl-C to quit)');
