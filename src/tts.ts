import { Worker } from 'node:worker_threads';
import { config } from './config.js';
import { speechToDiscordPcm } from './audio.js';
import type { FillerKind } from './broker.js';
import type { TtsRequest, TtsResponse, TtsWorkerData } from './tts-worker.js';

// Kokoro runs in a worker thread (tts-worker.ts) so inference never blocks this one; only the
// cheap DSP (resample, trim, gain) happens here. kokoro-js, and with it onnxruntime, is never
// loaded on the main thread.

// A request as sent, before it gets an id.
type Job = TtsRequest extends infer R ? (R extends { op: 'cancel' | 'close' } ? never : Omit<R, 'id'>) : never;
type Pending = { resolve: (res: Extract<TtsResponse, { ok: true }>) => void; reject: (err: Error) => void };

let worker: Worker | undefined;
let warm: Promise<void> | undefined;
let nextId = 1;
const pending = new Map<number, Pending>();

/** The worker, started (with a warm-up queued first) on first use and again after it dies. */
function getWorker(): Worker {
  if (worker) return worker;
  const w = new Worker(new URL('./tts-worker.ts', import.meta.url), {
    workerData: { dtype: config.kokoroDtype, voice: config.kokoroVoice, engine: config.ttsEngine, mingUrl: config.mingUrl } satisfies TtsWorkerData,
    // Outside tsx (plain node with a loader of its own) the .ts entry still needs tsx.
    execArgv: process.execArgv.some((a) => a.includes('tsx')) ? undefined : [...process.execArgv, '--import', 'tsx'],
  });
  w.on('message', (res: TtsResponse) => {
    const p = pending.get(res.id);
    if (!p) return; // dropped by a consumer that stopped listening
    pending.delete(res.id);
    if (res.ok) p.resolve(res);
    else p.reject(new Error(res.error));
  });
  const died = (why: string) => {
    if (worker !== w) return;
    worker = undefined;
    warm = undefined;
    if (pending.size) console.error(`[tts] worker ${why}; failing ${pending.size} pending request(s)`);
    else console.error(`[tts] worker ${why}`);
    for (const p of pending.values()) p.reject(new Error(`TTS worker ${why}`));
    pending.clear();
  };
  w.on('error', (err: Error) => died(`crashed: ${err.stack ?? err.message}`));
  w.on('exit', (code) => died(`exited (code ${code})`));
  // Idle, the worker shouldn't keep the process alive; pending requests ref it again.
  w.unref();
  worker = w;
  warm = request({ op: 'warmup' }).res.then(() => {});
  warm.catch(() => {}); // reported to whoever awaits loadTts(); a lazy respawn may have no one
  return w;
}

function request(msg: Job) {
  const w = getWorker();
  const id = nextId++;
  const res = new Promise<Extract<TtsResponse, { ok: true }>>((resolve, reject) => {
    pending.set(id, { resolve, reject });
  });
  w.ref();
  w.postMessage({ ...msg, id } as TtsRequest);
  res.finally(() => worker === w && !pending.size && w.unref()).catch(() => {});
  return { id, res };
}

/** Stop waiting for a request: a queued one is skipped, a running one's result is thrown away. */
function cancel(id: number): void {
  if (!pending.delete(id)) return;
  worker?.postMessage({ op: 'cancel', id } satisfies TtsRequest);
  if (worker && !pending.size) worker.unref();
}

/**
 * Start Kokoro (downloads the model from Hugging Face on first run) and run one throwaway
 * inference so the first real reply doesn't pay for ONNX warm-up and the voice file load.
 */
export function loadTts(): Promise<void> {
  getWorker();
  return warm!;
}

/**
 * Synthesize speech one sentence at a time, yielding each sentence with its 48kHz stereo s16le so playback
 * can start after the first one. Per-sentence generation also stays under Kokoro's 510-token cap.
 * The next sentence is already being generated while one is yielded; stopping iteration early
 * drops it. `voice` overrides KOKORO_VOICE.
 */
export async function* synthesizeSentences(text: string, opts: { voice?: string } = {}): AsyncGenerator<{ text: string; pcm: Buffer }> {
  const { sentences = [] } = await request({ op: 'split', text }).res;
  const generate = (i: number) => {
    const req = request({ op: 'generate', text: sentences[i]!, voice: opts.voice });
    req.res.catch(() => {}); // a crash can reject it while we're parked at a yield; the await below still throws
    return req;
  };
  let next = sentences.length ? generate(0) : undefined;
  try {
    for (let i = 0; next; i++) {
      const { audio, sampling_rate } = await next.res;
      next = i + 1 < sentences.length ? generate(i + 1) : undefined;
      // Trim silence only at the edges of the whole reply; pauses between sentences stay.
      const pcm = speechToDiscordPcm(audio!, sampling_rate!, { start: i === 0, end: i === sentences.length - 1 });
      yield { text: sentences[i]!, pcm };
    }
  } finally {
    if (next) cancel(next.id);
  }
}

/** Whole reply as one buffer of 48kHz stereo s16le. */
export async function synthesize(text: string, opts: { voice?: string } = {}): Promise<Buffer> {
  const parts: Buffer[] = [];
  for await (const { pcm } of synthesizeSentences(text, opts)) parts.push(pcm);
  return Buffer.concat(parts);
}

/**
 * Stop the worker for shutdown, after the sentence it is generating (if any) finishes: exiting
 * while onnxruntime is mid-run aborts the process. Gives up waiting after `timeoutMs`.
 */
export async function closeTts(timeoutMs = 5_000): Promise<void> {
  const w = worker;
  if (!w) return;
  worker = undefined; // so its exit isn't reported as a crash
  warm = undefined;
  for (const p of pending.values()) p.reject(new Error('TTS stopped'));
  pending.clear();
  const exited = new Promise<void>((resolve) => w.once('exit', () => resolve()));
  w.ref();
  w.postMessage({ op: 'close' } satisfies TtsRequest);
  let timer: NodeJS.Timeout | undefined;
  await Promise.race([exited, new Promise<void>((resolve) => (timer = setTimeout(resolve, timeoutMs)))]);
  clearTimeout(timer);
}

// Short clips that cover the silence while a reply is on its way, rendered once at startup.
const FILLER_PHRASES: Record<FillerKind, string[]> = {
  ack: ['Mm.', 'Hmm, one sec.', 'Let me think.'],
  still_thinking: ['Still thinking.'],
};
const fillers = new Map<FillerKind, { text: string; pcm: Buffer }[]>();
const lastFiller = new Map<FillerKind, number>();

/** Prerender every filler through the normal synthesis path. */
export async function loadFillers(): Promise<void> {
  for (const kind of Object.keys(FILLER_PHRASES) as FillerKind[]) {
    const clips = [];
    for (const text of FILLER_PHRASES[kind]) clips.push({ text, pcm: await synthesize(text) });
    fillers.set(kind, clips);
  }
}

/** The next filler of a kind, rotating so the same one never plays twice in a row; undefined until loaded. */
export function nextFiller(kind: FillerKind): { text: string; pcm: Buffer } | undefined {
  const clips = fillers.get(kind);
  if (!clips?.length) return undefined;
  const i = ((lastFiller.get(kind) ?? -1) + 1) % clips.length;
  lastFiller.set(kind, i);
  return clips[i];
}
