// Local text harness over the real merged pipeline: generateReply (stdio mode) + synthesize,
// mirroring VoiceSession.replyLoop. Untracked dev tool.
process.env.DISCORD_TOKEN ??= 'unused';
process.env.REPLY_PROVIDER = 'stdio';
import { existsSync, readFileSync } from 'node:fs';
const { generateReply } = await import('./src/llm.js');
const { loadTts, synthesize } = await import('./src/tts.js');
type Turn = { speaker: string; text: string; fromBot: boolean; source: 'voice' | 'text'; at: number };
const history: Turn[] = [];
const TURNS = '/tmp/turns.txt';
let consumed = 0;
let busy = false;
await loadTts();
console.log('DEMO READY (TTS loaded) - append user turns as lines to /tmp/turns.txt');
setInterval(async () => {
  if (busy || !existsSync(TURNS)) return;
  const lines = readFileSync(TURNS, 'utf8').split('\n').filter(Boolean);
  if (lines.length <= consumed) return;
  busy = true;
  try {
    for (; consumed < lines.length; consumed++) {
      const text = lines[consumed];
      history.push({ speaker: 'Mitra', text, fromBot: false, source: 'text', at: Date.now() });
      const reply = await generateReply(history);
      history.push({ speaker: 'Friendu', text: reply, fromBot: true, source: 'text', at: Date.now() });
      const audio = await synthesize(reply);
      console.log(`Friendu spoke + synthesized ${(audio.length / 4 / 48000).toFixed(1)}s audio: ${reply}`);
    }
  } catch (err) {
    console.log(`reply error: ${(err as Error).message}`);
  } finally {
    busy = false;
  }
}, 1500);
