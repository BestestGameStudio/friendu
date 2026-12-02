// Exercises the stdio reply mode without Discord, Whisper, Kokoro, or Ollama: pretends a user
// spoke, lets the FRIENDU_IO hello/utterance/turn_ready frames go out, answers on stdin (or by
// itself when run bare).
process.env.DISCORD_TOKEN ??= 'unused';
process.env.REPLY_PROVIDER = 'stdio';
process.env.TURN_TIMEOUT_ACTION = 'none'; // no local model here

const { broker } = await import('../src/broker.js');
const { startStdio } = await import('../src/stdio.js');

// An operator (or another program) answers the turn with one line on stdin, e.g.:
//   (sleep 1; echo '{"type":"say","turn_id":1,"text":"Name him Bubbles, obviously."}') | pnpm exec tsx scripts/smoke-stdio.ts
// The protocol 1 form {"id":1,"reply":"..."} and plain text lines also answer it.
// Run bare (stdin is a terminal), it answers the turn itself after a second, so only the
// stdout frames and the reply path are checked, not reading stdin.

const expected = 'Name him Bubbles, obviously.';
const session = 'smoke';
const auto = process.stdin.isTTY === true;
startStdio(broker);
broker.openSession(session, ['Mitra'], {
  speak(text, turnId, hooks) {
    console.error(`stdio reply spoken by bot for turn #${turnId}: "${text}"`);
    hooks.started();
    hooks.finished();
    if (text !== expected) {
      console.error('FAIL: reply did not come from stdin');
      process.exit(1);
    }
    console.error(auto ? 'PASS: stdio frames went out and the reply was spoken (stdin not tested)' : 'PASS: stdio reply round-tripped');
    process.exit(0);
  },
  playFiller: () => undefined,
});
const now = Date.now();
const { turn_id } = broker.utterance(
  session,
  { speaker: 'Mitra', user_id: '1', text: 'friendu what should I name my goldfish', addressed: true, t_start: now - 2_000, t_end: now },
  'wake',
);
broker.subscribe((e) => {
  if (e.type === 'turn_expired') {
    console.error(`FAIL: turn #${e.turn_id} expired without a reply`);
    process.exit(1);
  }
});
if (auto) {
  console.error(`stdin is a terminal: answering turn #${turn_id} itself in 1s (pipe a reply in to test stdin too)`);
  setTimeout(() => broker.command({ type: 'say', turn_id: turn_id!, text: expected }), 1_000);
}
