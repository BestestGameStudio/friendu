import { KokoroTTS } from 'kokoro-js';
import { config } from './config.js';
import { floatToDiscordPcm } from './audio.js';

let model: Promise<KokoroTTS> | undefined;

/** Load Kokoro once (downloads ~90MB from Hugging Face on first run). */
export function loadTts(): Promise<KokoroTTS> {
  model ??= KokoroTTS.from_pretrained('onnx-community/Kokoro-82M-v1.0-ONNX', {
    dtype: 'q8',
    device: 'cpu',
  });
  return model;
}

/** Synthesize speech as 48kHz stereo s16le, ready for a Raw Discord audio resource. */
export async function synthesize(text: string): Promise<Buffer> {
  const tts = await loadTts();
  const audio = await tts.generate(text, { voice: config.kokoroVoice as 'af_heart' });
  return floatToDiscordPcm(audio.audio, audio.sampling_rate);
}
