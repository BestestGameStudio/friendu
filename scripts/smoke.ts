// Exercises the full pipeline without Discord: TTS -> Discord-format PCM -> Whisper -> LLM -> TTS.
process.env.DISCORD_TOKEN ??= 'unused';
const { discordPcmToWhisper, floatToDiscordPcm } = await import('../src/audio.js');
const { loadTts, synthesize } = await import('../src/tts.js');
const { transcribe } = await import('../src/stt.js');
const { generateReply } = await import('../src/llm.js');

let t = Date.now();
const lap = (label: string) => { console.log(`${label} (${Date.now() - t}ms)`); t = Date.now(); };

const tts = await loadTts();
lap('tts loaded');
const spoken = await tts.generate('Hey Friendu, what is a good name for a pet goldfish?', { voice: 'am_michael' });
const discordPcm = floatToDiscordPcm(spoken.audio, spoken.sampling_rate); // simulate what Discord gives us
lap('synthesized fake user speech');
const text = await transcribe(discordPcmToWhisper(discordPcm));
lap(`transcribed: "${text}"`);
const reply = await generateReply([{ speaker: 'Mitra', text, fromBot: false, source: 'voice', at: Date.now() }]);
lap(`llm reply: "${reply}"`);
const out = await synthesize(reply);
lap(`reply audio: ${(out.length / 4 / 48000).toFixed(1)}s of 48kHz stereo`);
