// Discord voice is 48kHz stereo s16le. Whisper wants 16kHz mono; Kokoro produces 24kHz mono float.

export const DISCORD_RATE = 48_000;

/** 48kHz stereo s16le -> 16kHz mono s16le (channel average + 3-sample box filter). */
export function discordPcmToWhisper(pcm: Buffer): Int16Array {
  const frames = Math.floor(pcm.length / 4);
  const outLength = Math.floor(frames / 3);
  const out = new Int16Array(outLength);
  for (let i = 0; i < outLength; i++) {
    let sum = 0;
    for (let k = 0; k < 3; k++) {
      const offset = (i * 3 + k) * 4;
      sum += pcm.readInt16LE(offset) + pcm.readInt16LE(offset + 2);
    }
    out[i] = Math.round(sum / 6);
  }
  return out;
}

/** Duration in seconds of 48kHz stereo s16le PCM. */
export function discordPcmSeconds(pcm: Buffer): number {
  return pcm.length / 4 / DISCORD_RATE;
}

/** Wrap mono s16le samples in a WAV container. */
export function toWav(samples: Int16Array, sampleRate: number): Buffer {
  const dataBytes = samples.length * 2;
  const buf = Buffer.alloc(44 + dataBytes);
  buf.write('RIFF', 0);
  buf.writeUInt32LE(36 + dataBytes, 4);
  buf.write('WAVE', 8);
  buf.write('fmt ', 12);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20); // PCM
  buf.writeUInt16LE(1, 22); // mono
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36);
  buf.writeUInt32LE(dataBytes, 40);
  Buffer.from(samples.buffer, samples.byteOffset, dataBytes).copy(buf, 44);
  return buf;
}

// 2x interpolator for Kokoro's 24kHz -> Discord's 48kHz. Linear interpolation low-passes the
// top octave (6-12kHz, where speech "air" lives) and leaves images above 12kHz, which is what
// made the bot sound far away. Even outputs are the input samples; odd outputs are a
// Blackman-windowed sinc evaluated at the half-sample point (a halfband FIR, polyphase form).
const HALF_TAPS = 32;
const HALFBAND = (() => {
  const h = new Float64Array(HALF_TAPS);
  let sum = 0;
  for (let k = 0; k < HALF_TAPS; k++) {
    const t = k + 0.5; // distance from the interpolated point, in input samples
    const sinc = Math.sin(Math.PI * t) / (Math.PI * t);
    const w = 0.42 + 0.5 * Math.cos((Math.PI * t) / HALF_TAPS) + 0.08 * Math.cos((2 * Math.PI * t) / HALF_TAPS);
    h[k] = sinc * w;
    sum += 2 * h[k];
  }
  // DC gain 1: a constant input interpolates to the same constant.
  for (let k = 0; k < HALF_TAPS; k++) h[k] /= sum;
  return h;
})();

/** Upsample by exactly 2 (zero-padded at the edges; callers process whole sentences). */
export function upsample2x(x: Float32Array): Float32Array {
  const n = x.length;
  const out = new Float32Array(n * 2);
  for (let i = 0; i < n; i++) {
    out[2 * i] = x[i]!;
    let acc = 0;
    for (let k = 0; k < HALF_TAPS; k++) {
      const a = i - k >= 0 ? x[i - k]! : 0;
      const b = i + 1 + k < n ? x[i + 1 + k]! : 0;
      acc += HALFBAND[k]! * (a + b);
    }
    out[2 * i + 1] = acc;
  }
  return out;
}

function to48k(audio: Float32Array, sampleRate: number): Float32Array {
  if (sampleRate === DISCORD_RATE) return audio;
  if (sampleRate * 2 === DISCORD_RATE) return upsample2x(audio);
  // Other rates aren't produced by anything here; plain linear interpolation is good enough.
  const ratio = DISCORD_RATE / sampleRate;
  const out = new Float32Array(Math.floor(audio.length * ratio));
  for (let i = 0; i < out.length; i++) {
    const src = i / ratio;
    const i0 = Math.floor(src);
    const i1 = Math.min(i0 + 1, audio.length - 1);
    out[i] = audio[i0]! * (1 - (src - i0)) + audio[i1]! * (src - i0);
  }
  return out;
}

/** 48kHz mono float -> 48kHz stereo s16le. */
function toStereoS16(audio: Float32Array, map: (v: number) => number = (v) => v): Buffer {
  const out = Buffer.alloc(audio.length * 4);
  for (let i = 0; i < audio.length; i++) {
    const s = Math.max(-32768, Math.min(32767, Math.round(map(audio[i]!) * 32767)));
    out.writeInt16LE(s, i * 4);
    out.writeInt16LE(s, i * 4 + 2);
  }
  return out;
}

/** Mono float audio -> 48kHz stereo s16le for Discord, no level processing. */
export function floatToDiscordPcm(audio: Float32Array, sampleRate: number): Buffer {
  return toStereoS16(to48k(audio, sampleRate));
}

// Loudness: Kokoro comes out around -23 dBFS RMS, quiet next to people on the call. Bring each
// sentence to about -16 dBFS RMS over its voiced samples, with the gain clamped so short or
// odd sentences don't pump, and a soft limiter keeping peaks under the ceiling.
const VOICED_FLOOR = 10 ** (-50 / 20);
const TARGET_RMS = 10 ** (-16 / 20);
const MIN_GAIN = 0.5;
const MAX_GAIN = 6;
const LIMIT_KNEE = 0.5;
const LIMIT_CEILING = 0.89;
const TRIM_MARGIN_SECONDS = 0.03;

/** Gain that brings the RMS of samples above -50 dBFS to the target, clamped to 0.5x-6x. */
export function loudnessGain(audio: Float32Array): number {
  let sumSq = 0;
  let count = 0;
  for (const v of audio) {
    if (Math.abs(v) < VOICED_FLOOR) continue;
    sumSq += v * v;
    count++;
  }
  if (count === 0) return 1;
  return Math.min(MAX_GAIN, Math.max(MIN_GAIN, TARGET_RMS / Math.sqrt(sumSq / count)));
}

/** Identity below the knee, tanh above it, approaching (never reaching) the ceiling. */
export function softLimit(v: number): number {
  const a = Math.abs(v);
  if (a <= LIMIT_KNEE) return v;
  const room = LIMIT_CEILING - LIMIT_KNEE;
  return Math.sign(v) * (LIMIT_KNEE + room * Math.tanh((a - LIMIT_KNEE) / room));
}

/** Drop leading and/or trailing near-silence, keeping a short margin so onsets aren't clipped. */
export function trimSilence(audio: Float32Array, sampleRate: number, start: boolean, end: boolean): Float32Array {
  const margin = Math.round(TRIM_MARGIN_SECONDS * sampleRate);
  let from = 0;
  let to = audio.length;
  if (start) {
    while (from < to && Math.abs(audio[from]!) < VOICED_FLOOR) from++;
    from = Math.max(0, from - margin);
  }
  if (end) {
    while (to > from && Math.abs(audio[to - 1]!) < VOICED_FLOOR) to--;
    to = Math.min(audio.length, to + margin);
  }
  return audio.subarray(from, to);
}

/**
 * One synthesized sentence -> Discord PCM: optional edge trim (first/last sentence of a reply, so
 * the pauses between sentences stay natural), loudness gain, 2x upsample, soft limit.
 */
export function speechToDiscordPcm(
  audio: Float32Array,
  sampleRate: number,
  trim: { start: boolean; end: boolean } = { start: false, end: false },
): Buffer {
  const trimmed = trimSilence(audio, sampleRate, trim.start, trim.end);
  const gain = loudnessGain(trimmed);
  return toStereoS16(to48k(trimmed, sampleRate), (v) => softLimit(v * gain));
}
