// Exercises the stdio reply mode without Discord, Whisper, Kokoro, or Ollama:
// pretends a user spoke, captures the FRIENDU_IO request frame, answers on stdin.
process.env.DISCORD_TOKEN ??= 'unused';
process.env.REPLY_PROVIDER = 'stdio';

const { generateReply } = await import('../src/llm.js');

// An operator (or another program) answers the request with one line on stdin, e.g.:
//   (sleep 1; echo '{"id":1,"reply":"Name him Bubbles, obviously."}') | pnpm tsx scripts/smoke-stdio.ts
// Plain text lines also work and answer the currently open request.

const reply = await generateReply([
  { speaker: 'Mitra', text: 'friendu what should I name my goldfish', fromBot: false, source: 'voice', at: Date.now() },
]);
console.error(`stdio reply spoken by bot: "${reply}"`);
if (reply !== 'Name him Bubbles, obviously.') {
  console.error('FAIL: reply did not come from stdin');
  process.exit(1);
}
console.error('PASS: stdio reply round-tripped');
process.exit(0);
