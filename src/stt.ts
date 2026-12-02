import { config } from './config.js';
import { toWav } from './audio.js';

// Whisper hallucinates these on near-silent clips.
const NOISE = /^\s*(\[[^\]]*\]|\([^)]*\)|thank you\.?|thanks for watching!?|you|\.+)\s*$/i;

/** Transcribe 16kHz mono PCM via a running whisper.cpp `whisper-server`. Returns '' for noise. */
export async function transcribe(samples16k: Int16Array): Promise<string> {
  const form = new FormData();
  form.append('file', new Blob([new Uint8Array(toWav(samples16k, 16_000))], { type: 'audio/wav' }), 'audio.wav');
  form.append('response_format', 'json');
  form.append('temperature', '0.0');

  let text: string;
  try {
    // The signal also covers reading the body: a hung server can't stall the utterance forever.
    const res = await fetch(`${config.whisperUrl}/inference`, { method: 'POST', body: form, signal: AbortSignal.timeout(config.sttTimeoutMs) });
    if (!res.ok) throw new Error(`whisper-server ${res.status}: ${await res.text()}`);
    ({ text } = (await res.json()) as { text: string });
  } catch (err) {
    // fetch reports "fetch failed"; the reason (ECONNREFUSED: whisper-server isn't running) is the cause.
    const cause = (err as Error).cause as { code?: string; message?: string } | undefined;
    const why = cause ? ` (${cause.code ?? cause.message})` : '';
    throw new Error(`whisper-server at ${config.whisperUrl}: ${(err as Error).message}${why}`, { cause: err });
  }
  const cleaned = text.replace(/\s+/g, ' ').trim();
  return NOISE.test(cleaned) ? '' : cleaned;
}
