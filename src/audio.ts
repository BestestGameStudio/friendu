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

/** Mono float audio at any rate -> 48kHz stereo s16le for Discord (linear interpolation). */
export function floatToDiscordPcm(audio: Float32Array, sampleRate: number): Buffer {
  const ratio = DISCORD_RATE / sampleRate;
  const outFrames = Math.floor(audio.length * ratio);
  const out = Buffer.alloc(outFrames * 4);
  for (let i = 0; i < outFrames; i++) {
    const src = i / ratio;
    const i0 = Math.floor(src);
    const i1 = Math.min(i0 + 1, audio.length - 1);
    const t = src - i0;
    const v = audio[i0]! * (1 - t) + audio[i1]! * t;
    const s = Math.max(-32768, Math.min(32767, Math.round(v * 32767)));
    out.writeInt16LE(s, i * 4);
    out.writeInt16LE(s, i * 4 + 2);
  }
  return out;
}
