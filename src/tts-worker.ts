import { parentPort, workerData } from 'node:worker_threads';
import { KokoroTTS, TextSplitterStream } from 'kokoro-js';
import { installCrashHandlers } from './crash.js';

// Kokoro on its own thread (started by tts.ts): the phonemizer and ONNX inference take from a few
// hundred ms to seconds per sentence, which on the main thread would stall Discord's voice packet
// timing, barge-in and every other timer. Nothing here touches Discord or config.

export type TtsWorkerData = { dtype: string; voice: string; engine: 'kokoro' | 'ming'; mingUrl: string };
export type TtsRequest =
  | { id: number; op: 'warmup' }
  | { id: number; op: 'split'; text: string }
  | { id: number; op: 'generate'; text: string; voice?: string }
  // Drop a generate that hasn't started yet; one already running finishes and is ignored by the caller.
  | { op: 'cancel'; id: number }
  // Shutdown: drop the queue, let a running generate finish, then exit. Ending the thread while
  // onnxruntime is mid-run aborts the whole process (libc++abi Napi::Error).
  | { op: 'close' };
export type TtsResponse =
  | { id: number; ok: true; sentences?: string[]; audio?: Float32Array; sampling_rate?: number }
  | { id: number; ok: false; error: string };

// kokoro-js's phonemizer (Emscripten) registered rethrowing handlers on import: replace them, so a
// stray rejection is logged rather than killing this thread. An uncaught exception still ends the
// thread (not the process); tts.ts then fails what was pending and starts a new one when needed.
installCrashHandlers();

const port = parentPort!;
const { dtype, voice, engine, mingUrl } = workerData as TtsWorkerData;
// Kokoro loads in-process; Ming runs in its own Python service, so nothing loads here.
const model =
  engine === 'kokoro'
    ? KokoroTTS.from_pretrained('onnx-community/Kokoro-82M-v1.0-ONNX', { dtype: dtype as 'fp32', device: 'cpu' })
    : Promise.resolve(undefined);
// A failed load is reported with each request instead of as an unhandled rejection.
model.catch(() => {});

/** Ming: one sentence over HTTP as float32 samples plus their rate. */
async function mingGenerate(text: string, voiceName?: string): Promise<{ audio: Float32Array; sampling_rate: number }> {
  const res = await fetch(`${mingUrl}/generate`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text, ...(voiceName && { voice: voiceName }) }),
    signal: AbortSignal.timeout(120_000),
  });
  if (!res.ok) throw new Error(`ming tts HTTP ${res.status}: ${await res.text()}`);
  const buf = await res.arrayBuffer();
  const audio = new Float32Array(buf.slice(0, buf.byteLength - (buf.byteLength % 4)));
  return { audio, sampling_rate: Number(res.headers.get('x-sample-rate')) };
}

/** Ming has no sentence splitter of its own, so split on sentence ends here. */
function splitSentences(text: string): string[] {
  return text.split(/(?<=[.!?])\s+/).map((s) => s.trim()).filter(Boolean);
}

// Generation runs one request at a time, in order; split and cancel are answered right away.
const queue: Extract<TtsRequest, { op: 'warmup' | 'generate' }>[] = [];
let running = false;
let closing = false;

const fail = (id: number, err: unknown) =>
  port.postMessage({ id, ok: false, error: err instanceof Error ? err.message : String(err) } satisfies TtsResponse);

port.on('message', (msg: TtsRequest) => {
  switch (msg.op) {
    case 'close':
      closing = true;
      queue.length = 0;
      if (!running) process.exit(0);
      return;
    case 'cancel': {
      const i = queue.findIndex((r) => r.id === msg.id);
      if (i >= 0) queue.splice(i, 1);
      return;
    }
    case 'split':
      try {
        if (engine === 'ming') {
          port.postMessage({ id: msg.id, ok: true, sentences: splitSentences(msg.text) } satisfies TtsResponse);
          return;
        }
        const splitter = new TextSplitterStream();
        splitter.push(msg.text);
        // Sync iteration flushes the tail. (`tts.stream(string)` never closes its splitter, so it
        // would wait forever on the last sentence.)
        port.postMessage({ id: msg.id, ok: true, sentences: [...splitter] } satisfies TtsResponse);
      } catch (err) {
        fail(msg.id, err);
      }
      return;
    default:
      queue.push(msg);
      void drain();
  }
});

async function drain(): Promise<void> {
  if (running) return;
  running = true;
  for (;;) {
    // phonemize + ONNX keep this thread busy for the whole generate, so messages (most often a
    // cancel for the next queued request) wait until it's done; let them in before picking one.
    await new Promise((resolve) => setImmediate(resolve));
    const req = queue.shift();
    if (!req) break;
    try {
      const text = req.op === 'warmup' ? 'Hi.' : req.text;
      const voiceName = (req.op === 'generate' && req.voice) || voice;
      const { audio, sampling_rate } =
        engine === 'ming'
          ? await mingGenerate(text, voiceName)
          : await (await model)!.generate(text, { voice: voiceName as 'af_heart' });
      if (req.op === 'warmup') port.postMessage({ id: req.id, ok: true } satisfies TtsResponse);
      else port.postMessage({ id: req.id, ok: true, audio, sampling_rate } satisfies TtsResponse, [audio.buffer as ArrayBuffer]);
    } catch (err) {
      fail(req.id, err);
    }
  }
  running = false;
  if (closing) process.exit(0);
}
