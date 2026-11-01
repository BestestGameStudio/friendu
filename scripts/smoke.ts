// Exercises the full pipeline without Discord: TTS -> Discord-format PCM -> Whisper -> LLM -> TTS.
process.env.DISCORD_TOKEN ??= 'unused';
const { discordPcmToWhisper } = await import('../src/audio.js');
const { loadTts, synthesize } = await import('../src/tts.js');
const { transcribe } = await import('../src/stt.js');
const { generateReply } = await import('../src/llm.js');

let t = Date.now();
const lap = (label: string) => { console.log(`${label} (${Date.now() - t}ms)`); t = Date.now(); };

await loadTts();
lap('tts loaded');
// Already 48kHz stereo s16le: what Discord gives us.
const discordPcm = await synthesize('Hey Friendu, what is a good name for a pet goldfish?', { voice: 'am_michael' });
lap('synthesized fake user speech');
const text = await transcribe(discordPcmToWhisper(discordPcm));
lap(`transcribed: "${text}"`);
const reply = await generateReply([{ speaker: 'Mitra', text, fromBot: false, source: 'voice', at: Date.now() }]);
lap(`llm reply: "${reply}"`);
const out = await synthesize(reply);
lap(`reply audio: ${(out.length / 4 / 48000).toFixed(1)}s of 48kHz stereo`);
