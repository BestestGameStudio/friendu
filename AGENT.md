# AGENT.md: replying as friendu in a Discord voice call

For an autonomous agent that runs this bot locally and talks to people in a Discord voice
channel by reading transcripts and supplying replies. Run every command from the repo root.

## 1. The model

The bot owns everything about timing: it detects speech, transcribes it per speaker, decides
when a **turn** is yours to answer, plays a short filler ("Mm.", "Hmm, one sec.") if you haven't
answered after about 700ms, expires the turn after 25s, cuts itself off when someone talks over
it (barge-in), and speaks your reply sentence by sentence with TTS. You only supply content: for
each turn, one complete reply text, or a pass. Replies are spoken aloud, so keep them to 1 to 3
short spoken sentences: no markdown, lists, emoji, code, or URLs, and don't prefix them with the
bot's name. The authoritative style rules arrive as `persona_rules` in the `hello` event. Today
they say:

> You are Friendu, a friend hanging out in a Discord voice call. [...] Keep it short and
> conversational: one to three sentences. No markdown, lists, emoji, or code. [...] The
> transcript comes from speech recognition and may contain mistakes; read through them.

## 2. Prerequisites and setup

```bash
git checkout fuzzy-matcher && git pull
pnpm install
```

- **Secrets.** The operator provides `.env` (copy of `.env.example` with `DISCORD_TOKEN` and
  `DISCORD_GUILD_ID` filled in). Never print, log, paste, or commit `.env` or
  `.friendu-agent-token`; both are gitignored. To check a non-secret key, grep for that key
  only, e.g. `grep '^SILENCE_MS' .env`.
- **Speech to text.** whisper.cpp must be serving on `WHISPER_URL` (default
  `http://127.0.0.1:8178`). Needs `brew install whisper-cpp` and
  `models/ggml-large-v3-turbo-q5_0.bin` (download command in README). Start it as its own
  long-running process: `pnpm whisper`.
- **Text to speech.** Kokoro runs inside the bot. The first start downloads the model from
  Hugging Face (~330MB for the default `KOKORO_DTYPE=fp32`); wait for the TTS-ready and
  fillers-ready lines in the log before testing.
- **Local model (Ollama).** Optional in agent mode: it answers turns while no client of yours is
  attached, and turns that expire (`TURN_TIMEOUT_ACTION=local`, the default). If Ollama isn't
  running (`ollama serve`, model `qwen3:8b`), set `TURN_TIMEOUT_ACTION=apology` so an
  unanswered turn gets a spoken apology instead of silence.
- **Environment.** Variables set in the shell win over `.env` (dotenv never overrides), so set
  per-run choices on the command line rather than editing `.env`. Recommended for connections
  A and B:

  ```bash
  REPLY_PROVIDER=agent      # turns go to agent API clients; starts the API on 127.0.0.1:8765
  # defaults worth knowing: WS_PORT=8765 RESPOND_MODE=wake FILLER_DELAY_MS=700
  # STILL_THINKING_MS=8000 TURN_TIMEOUT_MS=25000 TURN_TIMEOUT_ACTION=local BARGE_IN=on
  ```

  For connection C use `REPLY_PROVIDER=stdio` instead.
- **`SILENCE_MS`.** How long a speaker must be quiet before their utterance is cut and
  transcribed (default 600; the operator's `.env` may set a different value, e.g. 900). It
  adds directly to every reply's latency. The `[timing]` totals start when the utterance is
  cut, so they do NOT include it: add `SILENCE_MS` for the latency the room hears. Don't
  change it unless the operator asks; always report the value in effect (`grep '^SILENCE_MS'
  .env`, or the value you passed on the command line).
- **Run the bot as its own long-running process with `pnpm start`. Never `pnpm dev`**: `tsx
  watch` reads stdin itself and restarts the bot on file changes and on any input, which breaks
  stdio replies and resets the agent API.

  ```bash
  REPLY_PROVIDER=agent nohup pnpm start > bot.log 2>&1 &
  ```

  Expected lines in `bot.log`: `[agent-api] listening on ws://127.0.0.1:8765 and
  http://127.0.0.1:8765`, `[agent-api] token in <repo>/.friendu-agent-token` (or `token from
  AGENT_API_TOKEN`), `Logged in as <bot tag>`, `Registered slash commands in <server>`, then the
  TTS-ready and fillers-ready lines.

## 3. Choose a connection

Try these in order and use the first that works for you. Use only one: two attached clients
both see every turn and may both answer.

**Step 0, can you keep a process running?** Start the bot as above, wait ~10s, then:

```bash
curl -s http://127.0.0.1:8765/health
# {"ok":true,"last_seq":0}
```

If that fails and `bot.log` shows the bot exited when your command returned, your harness can't
keep background processes: use C with a bot process your harness owns.

### A. Command line over HTTP (`ctl`), if you can run shell commands that block ~25s

Cost: one shell command per reply (`say ... --then-wait` answers and waits for the next turn in
the same call), plus a rerun of `wait` whenever a wait times out.

The client is `scripts/friendu-ctl.ts`. Two equivalent ways to run it, both with clean output
and the exit code passed through:

```bash
./ctl <command>                                  # the wrapper at the repo root (recommended)
pnpm exec tsx scripts/friendu-ctl.ts <command>   # the same thing, spelled out
```

Avoid `pnpm -s ctl <command>`: pnpm 11 adds `$ tsx ...` on stderr and, on a non-zero exit,
`[ELIFECYCLE] Command failed with exit code N.` on stdout. Below, `ctl` means `./ctl`. It finds
the bot on `127.0.0.1:$WS_PORT` (from `.env`, default 8765) and reads the token from
`AGENT_API_TOKEN` or `.friendu-agent-token` itself.

```bash
ctl wait [--timeout S]                          # default 25, max 120: next turn plus what was said since
ctl say "text" --turn N --then-wait [--timeout S]   # answer turn N, then wait for the next turn
ctl pass N --then-wait [--timeout S]            # decline turn N, then wait
ctl stop [--say-id N]                           # cut the bot off now
ctl history [--since SEQ]                       # past events as lines; add --json for raw events
```

Discovery test, against the real bot with nobody talking: `ctl wait --timeout 5` prints `NO
TURN (timed out; run wait again)` and exits 2. Before going live, run the loop below against
the fake bot (section 5). If your shell tool kills commands after T seconds, always pass
`--timeout` below T.

Exact output (verified; the last call timed out because nobody spoke within 25s):

```
$ ctl wait
Tester: friendu what should I name my goldfish  (utt 1, turn 1)
>> turn 1 is yours to answer (voice, wake)
TURN 1 (voice, wake, open): answer with  ctl say "..." --turn 1 --then-wait  or  ctl pass 1

$ ctl say "Name him Bubbles." --turn 1 --then-wait
said (say 1, voice)
(bot, you): Name him Bubbles.
Tester: friendu tell me a short fact about octopuses  (utt 2, turn 2)
>> turn 2 is yours to answer (voice, wake)
TURN 2 (voice, wake, open): answer with  ctl say "..." --turn 2 --then-wait  or  ctl pass 2

$ ctl pass 2 --then-wait
passed
NO TURN (timed out; run wait again)
```

Other lines you may see: `Name (text chat #general): ...  (msg 5, turn 4)`, `(bot, local): ...`
(the local model answered), `(bot, you [text]): ...` (your reply was posted in text chat, not
spoken), `-- turn 3 expired unanswered (local)`, `!! you were interrupted by Alice after: "So
the thing about octopuses is…"`, `[<guild id>] voice session started; in the channel: Mitra`,
`said (say 2, text)`, `stopped say 4` / `nothing was playing`.

Exit codes: `0` ok; `2` the wait timed out with no turn (run `ctl wait` again); `1` error, with
`friendu-ctl: <reason>` on stderr (e.g. `unknown turn #3`, `turn #2 is already expired`, `bot
not reachable on 127.0.0.1:8765 (...)`).

The loop:

```
ctl wait --timeout 60                  (repeat while exit code is 2)
loop:
  read the lines; TURN N (..., open) is yours
  ctl say "<reply>" --turn N --then-wait --timeout 60    (or: ctl pass N --then-wait)
  exit 2 -> ctl wait --timeout 60 until a TURN line appears
```

You count as attached from your first `wait`/`say`/`pass` until 60s after the last one ended.
Keep a wait outstanding almost all the time: after 60s with no call, turns go to the local model
at once and your cursor jumps to "now". Always pass `--turn N`; without it, `say` answers the
oldest open turn in any lane. If the TURN line's status is not `open` (you fell behind), don't
answer it; run `ctl wait` again.

### B. WebSocket, if you can keep a client process running and read its output

Cost: one JSON message per reply; events are pushed, no polling.

- URL: `ws://127.0.0.1:8765/?name=<label>`. Auth: header `Authorization: Bearer <token>` (or
  `?token=<token>`), token from `.friendu-agent-token` or `AGENT_API_TOKEN`. Wrong token: the
  upgrade gets `HTTP/1.1 401 Unauthorized`; a non-loopback `Host` header gets 403.
- First frame: `{"type":"hello","protocol":2,"session":null,"bot_name":"Friendu","participants":[],"persona_rules":"...","last_seq":N,"boot":"<uuid>"}`.
  Then every event as it happens: `{"seq":..,"at":..,"session":"<guild id>","type":...}`.
- Requests are JSON objects with an optional `req_id`; each gets exactly one
  `{"type":"result","req_id":...,"ok":true|false,...}` (`error` when not ok):
  - `{"req_id":1,"type":"say","turn_id":N,"text":"..."}` → `say_id`, `delivered` (`voice|text|log|dropped`). Optional `"if_stale":"drop"` discards it if the turn already expired or was superseded.
  - `{"req_id":2,"type":"pass","turn_id":N}`
  - `{"req_id":3,"type":"wait_for_turn","timeout_ms":25000}` (optional `since_seq`, max 120000) → `turn` (the `turn_ready` event plus `status`, or `null` on timeout), `events`, `cursor`. Not needed if you react to pushed `turn_ready` events.
  - `{"req_id":4,"type":"subscribe","since_seq":S}` replays retained events after `S`, then continues live → `replayed`, `last_seq`. Dedupe by `seq`.
  - `{"req_id":5,"type":"stop"}` (optional `say_id`) → `stopped`; `{"req_id":6,"type":"get_history","since_seq":0}` → `events`.
  - Optional streaming: `say_chunk` (see README). Not needed: send whole replies with `say`.
- Reconnect: if `hello.boot` equals the boot you had, send `subscribe` with the last `seq` you
  saw. If `boot` changed, the bot restarted and seqs started over: drop your cursor and
  transcript, `subscribe` with `since_seq: 0`. After a replay, don't answer a `turn_ready` whose
  turn already has a `reply` or `turn_expired` in the replay. While you are disconnected (and
  no other client is attached) every turn goes straight to the local model.

Minimal client (verified). Save it inside the repo (so `ws` resolves), e.g. as
`friendu-agent.mjs` (don't commit it), and run `node friendu-agent.mjs`, kept running:

```js
import { readFileSync } from 'node:fs';
import WebSocket from 'ws';
const token = process.env.AGENT_API_TOKEN || readFileSync('.friendu-agent-token', 'utf8').trim();
const port = process.env.WS_PORT || 8765;
const ws = new WebSocket(`ws://127.0.0.1:${port}/?name=instinct`, { headers: { authorization: `Bearer ${token}` } });
const transcript = [];
let req = 0;
const send = (msg) => ws.send(JSON.stringify({ req_id: ++req, ...msg }));
ws.on('message', (data) => {
  const e = JSON.parse(data);
  if (e.type === 'hello' && e.boot) console.log('connected, boot', e.boot, 'last_seq', e.last_seq);
  else if (e.type === 'utterance') transcript.push(`${e.speaker}: ${e.text}`);
  else if (e.type === 'text_message') transcript.push(`${e.speaker} (in text chat): ${e.text}`);
  else if (e.type === 'reply') transcript.push(`${e.text}  [bot, by ${e.by}, ${e.delivered}]`);
  else if (e.type === 'interrupted') transcript.push(`(cut off; heard only: "${e.spoken_text}")`);
  else if (e.type === 'turn_ready') {
    const text = `You said: ${transcript.at(-1)}.`; // <- your reply goes here
    send({ type: 'say', turn_id: e.turn_id, text });
  } else if (e.type === 'result' && !e.ok) console.error('rejected:', e.req_id, e.error);
  console.log(JSON.stringify(e));
});
ws.on('close', (code) => console.log('closed', code)); // reconnect, then subscribe from your last seq
```

Replace the `turn_ready` branch with your own decision (for example: print the event, read your
reply from a file or another channel, then `send`). Discovery test: it prints `connected, boot
...` and the bot log shows `[broker] client connected: ws:instinct#1`.

### C. Stdio (protocol 2), if you can only read and write a process's stdin/stdout

Cost: one line written per reply; you read events from the bot's stdout.

Start the bot with `REPLY_PROVIDER=stdio` and stdin held open for the whole session. If stdin
closes, the bot logs `[stdio] stdin closed` and every turn from then on expires at once.

- Your harness owns the process: run `REPLY_PROVIDER=stdio pnpm start` and write to its stdin
  directly.
- Separate shell calls (each call's fds close when it returns): append to a file that `tail -f`
  feeds in:

  ```bash
  touch replies.txt && (nohup tail -f replies.txt | REPLY_PROVIDER=stdio nohup pnpm start > bot.log 2>&1 &)
  echo '{"type":"say","turn_id":1,"text":"Name him Bubbles."}' >> replies.txt
  ```

- One persistent shell: a named pipe held open by fd 3 (closing fd 3 or the shell ends stdin):

  ```bash
  mkfifo /tmp/friendu.in
  REPLY_PROVIDER=stdio pnpm start < /tmp/friendu.in > bot.log 2>&1 &
  exec 3> /tmp/friendu.in
  echo '{"type":"say","turn_id":1,"text":"Name him Bubbles."}' >&3
  ```

Read: only stdout lines starting with `FRIENDU_IO ` are protocol (e.g. `grep '^FRIENDU_IO '
bot.log`, or `tail -f bot.log | grep --line-buffered '^FRIENDU_IO '`); everything else is logs.

```
FRIENDU_IO {"type":"hello","protocol":2,"session":null,"bot_name":"Friendu","participants":[],"persona_rules":"..."}
FRIENDU_IO {"seq":2,"at":...,"session":"<guild id>","type":"utterance","utt_id":1,"speaker":"Mitra","user_id":"...","text":"friendu what should I name my goldfish","addressed":true,"t_start":...,"t_end":...,"turn_id":1}
FRIENDU_IO {"seq":3,"at":...,"session":"<guild id>","type":"turn_ready","turn_id":1,"lane":"voice","utt_ids":[1],"reason":"wake"}
```

Also streamed: `hello` per voice session (on `/join`, with `participants`), `text_message`,
`reply`, `turn_expired`, `interrupted`. Not streamed (use `get_history`): `speech_state`,
`filler_played`.

Write exactly one JSON object per line:

```
{"type":"say","turn_id":1,"text":"Name him Bubbles."}
{"type":"pass","turn_id":1}
{"type":"stop"}
{"type":"get_history","since_seq":0}      -> FRIENDU_IO {"type":"history","events":[...]}
```

Pretty-printed or invalid JSON is rejected. **Any line that doesn't start with `{` and doesn't
look like a JSON fragment is spoken aloud as a reply to the oldest open turn**, so never write
debug output or stray text to the bot's stdin. Rejected lines are logged on stderr (in
`bot.log` with `2>&1`) as `[stdio] ignored stdin line (<why>): <line>`, e.g. `(unknown turn
#7)`, `(invalid JSON; a command must be one complete JSON object on a single line)`, `(looks
like a fragment of multi-line JSON; send the whole object on one line)`.

## 4. The turn loop and rules

- **`turn_ready`** (`turn_id`, `lane`: `voice|text`, `reason`: `wake|followup|always|text`,
  `utt_ids`) means someone addressed the bot and the turn is yours. `wake`: they said its name;
  `followup`: they said only the name, then their request; `always`: always mode (every
  utterance opens a turn; pass on chatter not meant for you); `text`: an @mention in text chat.
- **Answer each turn with exactly one `say` or one `pass`, with its `turn_id`.** `pass` cancels
  the fillers and the timeout. A second `say` for an already-answered turn is not rejected: it is
  spoken after the first, or posted in text chat once a newer turn exists.
- **Folding:** anything said while a turn is open and unanswered folds into it: an `utterance`
  with that `turn_id` (from any speaker). Include it in your reply if it arrives before you
  answer. Over `ctl`, folded lines show up in the output of your next call.
- Utterances with `turn_id: null` (or no turn in the ctl line) are context, not requests. Keep
  your own transcript; events are deltas and are never resent.
- **Fillers:** the bot plays "Mm." / "Hmm, one sec." / "Let me think." at ~700ms and "Still
  thinking." at 8s if you haven't answered. Never send your own "one sec" or "let me think";
  just send the answer.
- **Timeout:** after `TURN_TIMEOUT_MS` (25s) the turn expires (`turn_expired`, `action`:
  `local|apology|none|closed`): the local model answers it, or an apology is spoken. A reply you
  send later is still delivered: spoken if nothing newer has happened in that lane, otherwise
  posted in the text channel (`delivered: "text"`), or only logged if the local model already
  answered. To discard instead, add `"if_stale":"drop"` (WS, HTTP, stdio; not available in
  `ctl`). Aim to answer in a few seconds.
- **Interrupted** (`say_id`, `turn_id`, `spoken_text`, `partial`, `by`: `speaker|command`,
  `by_speaker`): you were cut off. `spoken_text` is what the room actually heard (whole
  sentences, then the cut one ending in "…"; empty if nothing was heard), and the history now
  says only that. Don't repeat the whole reply; the interrupter's words arrive as a normal
  utterance and open a new turn if addressed. Respond to them, and only resume the cut-off point
  briefly if it still matters.
- **Multiple speakers:** each line is labelled with the speaker's Discord display name, exactly.
  One turn can contain several people's utterances. Address people by name when it helps.
- **Text lane vs voice:** @mentions are `text_message` events and `lane: "text"` turns. The reply
  is posted as a Discord reply to the message (no TTS, no fillers). Voice and text are separate
  lanes, so a voice turn and a text turn can be open at the same time: always pass `turn_id`.
  Still keep text replies short and plain.

## 5. Self-test without Discord

None of these need Discord, Whisper, Kokoro, or Ollama.

```bash
pnpm typecheck        # tsc --noEmit; prints nothing after "$ tsc --noEmit" on success
pnpm test             # ends with "ℹ fail 0"
(sleep 1; echo '{"type":"say","turn_id":1,"text":"Name him Bubbles, obviously."}') | pnpm exec tsx scripts/smoke-stdio.ts
#   ... FRIENDU_IO hello / utterance / turn_ready lines ...
#   stdio reply spoken by bot for turn #1: "Name him Bubbles, obviously."
#   PASS: stdio reply round-tripped        (exit 0)
```

Run bare in a terminal (stdin a TTY), `smoke-stdio.ts` answers the turn itself and says so:
`stdin is a terminal: answering turn #1 itself in 1s (pipe a reply in to test stdin too)`, then
`PASS: stdio frames went out and the reply was spoken (stdin not tested)`. With stdin piped
from something that sends no reply, it fails after `TURN_TIMEOUT_MS` (25s). `pnpm test`
includes `tests/ws.test.ts`, which runs the real agent API (WebSocket, HTTP, and `./ctl wait`,
`say --then-wait`, `pass`, `stop`) in-process against a fake voice session.

### The fake bot: test your connection before going live

`pnpm fake-bot` (`scripts/fake-bot.ts`) is the bot without Discord, Whisper, Kokoro, or Ollama:
the real broker and the real agent API on `127.0.0.1:WS_PORT` with the same token handling
(`AGENT_API_TOKEN` or `.friendu-agent-token`), a fake voice that logs `[fake-voice] would say
(turn #N): ...` instead of speaking, and a scripted user, `Tester`, who says five lines that
start with the bot's name:

```
friendu what should I name my goldfish
friendu tell me a short fact about octopuses
friendu what's a good movie for tonight
friendu how do I keep basil alive
friendu okay thanks, bye
```

- The voice session opens (the session `hello`, `participants: ["Tester"]`) when your client
  first attaches; `Tester` speaks a second later and pauses whenever no client is attached.
- The next line comes 1.5s after the turn is settled: answered and the reply has "played" (about
  0.3s plus 60ms per character), passed, or expired. If none of those happens within 30s, it
  speaks anyway (the line folds into the open turn).
- Fillers, the still-thinking line and the turn timeout use the bot's settings
  (`FILLER_DELAY_MS`, `STILL_THINKING_MS`, `TURN_TIMEOUT_MS`). An expired turn gets the spoken
  apology, since there is no local model.
- `--loop` repeats the script. Without it, the fake bot stays up after the last line so your
  last wait times out normally (exit 2 over ctl); stop it with Ctrl-C or
  `pkill -f scripts/fake-bot.ts`. It uses the bot's port: stop it before starting the real bot.

Run the one for your connection. Each passes when every line got your reply in `fake.log` as
`[broker] turn #N answered by agent` and `[fake-voice] would say (turn #N): <your text>`.

**A (ctl).** Verified output:

```
$ nohup pnpm fake-bot > fake.log 2>&1 &
$ curl -s http://127.0.0.1:8765/health
{"ok":true,"last_seq":0}
$ ./ctl wait --timeout 20
[fake-guild] voice session started; in the channel: Tester
Tester: friendu what should I name my goldfish  (utt 1, turn 1)
>> turn 1 is yours to answer (voice, wake)
TURN 1 (voice, wake, open): answer with  ctl say "..." --turn 1 --then-wait  or  ctl pass 1
$ ./ctl say "Name him Bubbles." --turn 1 --then-wait --timeout 20
said (say 1, voice)
(bot, you): Name him Bubbles.
Tester: friendu tell me a short fact about octopuses  (utt 2, turn 2)
>> turn 2 is yours to answer (voice, wake)
TURN 2 (voice, wake, open): answer with  ctl say "..." --turn 2 --then-wait  or  ctl pass 2
$ ./ctl pass 2 --then-wait --timeout 20
passed
Tester: friendu what's a good movie for tonight  (utt 3, turn 3)
>> turn 3 is yours to answer (voice, wake)
TURN 3 (voice, wake, open): answer with  ctl say "..." --turn 3 --then-wait  or  ctl pass 3
```

All exit 0. `fake.log` meanwhile:

```
[agent-api] listening on ws://127.0.0.1:8765 and http://127.0.0.1:8765
[agent-api] token in <repo>/.friendu-agent-token
[fake-bot] 5 lines; Tester starts talking once a client attaches
[fake-bot] waiting for a client to attach
[broker] client connected: http
[voice] Tester: friendu what should I name my goldfish
[broker] turn #1 answered by agent after 131ms
[fake-voice] would say (turn #1): Name him Bubbles.
[voice] Friendu: Name him Bubbles.
[voice] Tester: friendu tell me a short fact about octopuses
[broker] turn #2 passed after 133ms
[voice] Tester: friendu what's a good movie for tonight
```

Slower than ~700ms, you also see `[fake-voice] filler: Mm.`. Left unanswered, a turn shows up in
your next call as `-- turn 5 expired unanswered (apology)` and `(bot, apology): Sorry, I lost my
train of thought. Ask me again?`. `./ctl stop` during a long reply gives `stopped say N`, and the
next wait starts with `!! you were stopped after: "<first sentence>…"`.

**B (WebSocket).** Start `nohup pnpm fake-bot > fake.log 2>&1 &`, then the minimal client from
section 3B (`node friendu-agent.mjs`). Verified client output (persona text and timestamps cut):

```
connected, boot b6f66cc2-379f-4baf-b5e4-61e03847d55b last_seq 0
{"type":"hello","protocol":2,"session":null,"bot_name":"Friendu","participants":[],"persona_rules":"...","last_seq":0,"boot":"b6f66cc2-..."}
{"seq":1,...,"session":"fake-guild","type":"hello","bot_name":"Friendu","participants":["Tester"],"persona_rules":"..."}
{"seq":2,...,"type":"utterance","utt_id":1,"speaker":"Tester","user_id":"fake-user-1","text":"friendu what should I name my goldfish","addressed":true,...,"turn_id":1}
{"seq":3,...,"type":"turn_ready","turn_id":1,"lane":"voice","utt_ids":[1],"reason":"wake"}
{"seq":4,...,"type":"reply","say_id":1,"turn_id":1,"lane":"voice","text":"You said: Tester: friendu what should I name my goldfish.","by":"agent","delivered":"voice"}
{"type":"result","req_id":1,"ok":true,"say_id":1,"delivered":"voice"}
{"seq":5,...,"type":"speech_state","say_id":1,"turn_id":1,"state":"started"}
{"seq":6,...,"type":"speech_state","say_id":1,"turn_id":1,"state":"finished"}
{"seq":7,...,"type":"utterance","utt_id":2,...,"text":"friendu tell me a short fact about octopuses",...,"turn_id":2}
```

and so on for all five lines; `fake.log` shows `[broker] client connected: ws:instinct#1` and a
`[broker] turn #N answered by agent after Xms` per line.

**C (stdio).** Same as the real bot's connection C, with `pnpm exec tsx scripts/fake-bot.ts
--stdio` in place of `REPLY_PROVIDER=stdio pnpm start` (the fake bot also starts the agent API
on `WS_PORT`; ignore it). If your harness owns the process, run it directly and write to its
stdin; it exits (code 0) when stdin closes. From separate shell calls:

```bash
touch replies.txt && (nohup tail -f replies.txt | nohup pnpm exec tsx scripts/fake-bot.ts --stdio > fake.log 2>&1 &)
grep '^FRIENDU_IO .*"turn_ready"' fake.log
echo '{"type":"say","turn_id":1,"text":"Name him Bubbles."}' >> replies.txt
```

Verified `fake.log` (persona text and timestamps cut):

```
[broker] client connected: stdio
FRIENDU_IO {"type":"hello","protocol":2,"session":null,"bot_name":"Friendu","participants":[],"persona_rules":"..."}
[agent-api] listening on ws://127.0.0.1:8765 and http://127.0.0.1:8765
[agent-api] token in <repo>/.friendu-agent-token
[fake-bot] 5 lines; Tester starts talking once a client attaches
FRIENDU_IO {"seq":1,...,"session":"fake-guild","type":"hello","bot_name":"Friendu","participants":["Tester"],"persona_rules":"..."}
[voice] Tester: friendu what should I name my goldfish
FRIENDU_IO {"seq":2,...,"type":"utterance","utt_id":1,"speaker":"Tester","user_id":"fake-user-1","text":"friendu what should I name my goldfish","addressed":true,...,"turn_id":1}
FRIENDU_IO {"seq":3,...,"type":"turn_ready","turn_id":1,"lane":"voice","utt_ids":[1],"reason":"wake"}
[stdio] turn #1 emitted
[fake-voice] filler: Mm.
[broker] turn #1 answered by agent after 2492ms
[fake-voice] would say (turn #1): Name him Bubbles.
[voice] Friendu: Name him Bubbles.
FRIENDU_IO {"seq":5,...,"type":"reply","say_id":1,"turn_id":1,"lane":"voice","text":"Name him Bubbles.","by":"agent","delivered":"voice"}
[voice] Tester: friendu tell me a short fact about octopuses
FRIENDU_IO {"seq":8,...,"type":"utterance","utt_id":2,...,"turn_id":2}
FRIENDU_IO {"seq":9,...,"type":"turn_ready","turn_id":2,"lane":"voice","utt_ids":[2],"reason":"wake"}
[stdio] turn #2 emitted
```

A rejected line shows up as e.g. `[stdio] ignored stdin line (unknown turn #7):
{"type":"say","turn_id":7,"text":"x"}`. Seqs skip numbers because `speech_state` and
`filler_played` aren't streamed. Stop it with `pkill -f scripts/fake-bot.ts; pkill -f 'tail -f
replies.txt'`.

## 6. Live test with the user

1. Pass the fake-bot test for your connection first (section 5), then stop the fake bot (it
   holds `WS_PORT`). Start Whisper (`pnpm whisper`), Ollama if used, and the bot (`pnpm
   start`, section 2). Wait
   for the TTS-ready and fillers-ready lines.
2. Attach your client (section 3). The log shows `[broker] client connected: http` (ctl/HTTP),
   `ws:<name>#N` (WebSocket), or `stdio`.
3. Ask the user to join a voice channel and run `/join` in a text channel of the server. The bot
   replies `Joined <channel>. Listening — say "Friendu" to talk to me.` You get a `hello` event
   with the participants.
4. Ask the user to say "Friendu, what should I name my goldfish?" Then: a question needing a
   longer answer, one with the name alone then a pause and the request, talking over the bot
   mid-reply, two people talking if possible, and an @mention in text chat.
5. Watch `bot.log`:
   - `[voice] Name: text`: each transcribed line (and `[voice] Friendu: ...` for replies).
   - `[timing] user-<discord user id>: <stage> +Xms (Yms total)`: one line per stage, `+X` since
     the previous stage, `Y` since the speaker's utterance was cut (that is, `SILENCE_MS` after
     they stopped talking; add it for perceived latency). Stages in order:
     `transcript ready (Name)` (Whisper finished), `turn #N ready` (turn handed to you),
     `filler "Mm."` (a filler started; only if you were slower than ~700ms), `reply received`
     (your say reached the voice output), `first audio synthesized` (first sentence's TTS done),
     `playback started` (the room starts hearing it).
   - `[broker] turn #N answered by agent after Xms`, `... passed after Xms`, `... expired after
     Xms (local)`, `[broker] turn #N: no client connected`, `[local] answering expired turn #N`,
     `[broker] late agent reply for expired turn #N`, `[broker] say #N cut off by <name>; heard:
     ...`.
   - `[stdio] ignored stdin line (...)` (C only): a line you wrote was rejected.
   - `[stt] whisper-server at http://127.0.0.1:8178: ...`: transcription failed.
   - `[unhandled rejection] ...` (logged, bot continues) or `[uncaught exception, exiting] ...`
     (fatal), with a stack trace.

## 7. Report back to the operator

```
Connection used: A (ctl) | B (WebSocket) | C (stdio), and why the earlier ones didn't work
Env: REPLY_PROVIDER=..., SILENCE_MS=..., TURN_TIMEOUT_ACTION=..., any other overrides
Ollama running: yes/no

Turns (5-10), one block each:
  turn #N, reason, what was said (short)
  [timing] transcript ready=..  turn ready=..  filler=(none|"Mm." at ..)  reply received=..
           first audio synthesized=..  playback started=..   (the "total" ms for each)
  your think time (turn ready -> reply received), delivered: voice|text|log

Errors: each with ~10 log lines before and after it, verbatim (no secrets)
Audio: loudness, clarity, clipping, gaps between sentences, fillers natural or not,
       barge-in behaviour (cut off too eagerly / not at all)
Mismatches with AGENT.md: anything that didn't behave or print as described here
```

## 8. Troubleshooting

| Symptom | Cause | Fix |
|---|---|---|
| Your replies are ignored; `(bot, local)` replies or `[local] answering expired turn` | No client attached when the turn opened (`[broker] turn #N: no client connected`), or you answered after the 25s timeout | Attach before talking; keep a `ctl wait` outstanding (HTTP counts as attached only until 60s after your last call); keep the WebSocket open; answer faster |
| Everything is answered by the local model | `REPLY_PROVIDER` isn't `agent`/`stdio` (default `ollama`) | Start with `REPLY_PROVIDER=agent pnpm start` (shell env overrides `.env`) |
| Stdio: every turn expires at once, `[stdio] stdin closed` | stdin closed: started without a held-open stdin, fd 3 closed, or `pnpm dev` | Use `tail -f` or the fifo with `exec 3>` in one persistent shell; use `pnpm start` |
| Stdio: the bot speaks JSON or junk | A non-JSON line on stdin is a plain-text reply | Write only single-line JSON commands |
| Stdio: `[stdio] ignored stdin line (...)` | Pretty-printed JSON, unknown/closed turn, empty text | Fix the line as the reason says |
| No `turn_ready` while people talk | Wake word not said or misheard (wake mode); `[stt]` errors; bot not in the channel; someone's mic not sending | Say "Friendu" clearly; check `[voice] Name: ...` lines; check Whisper; `/join` again; or `/mode always` |
| No `[voice]` lines at all | whisper-server down (`[stt] ... (ECONNREFUSED)`) | `pnpm whisper` and confirm `WHISPER_URL` |
| HTTP 401 `{"ok":false,"error":"unauthorized"}` / WS `401 Unauthorized` | Wrong or missing token | Read `.friendu-agent-token` (or `AGENT_API_TOKEN`) fresh; send `Authorization: Bearer <token>` |
| HTTP 403 `forbidden host` | `Host` header isn't `127.0.0.1`, `localhost`, or `[::1]` | Connect to `127.0.0.1` directly, no proxy |
| `friendu-ctl: no agent API token: ...` | Bot never started in agent mode, so no token file | Start the bot with `REPLY_PROVIDER=agent` once |
| `friendu-ctl: bot not reachable on 127.0.0.1:8765` | Bot not running, API off, or a different `WS_PORT` | Check `bot.log` for the `[agent-api] listening` line; same `WS_PORT` for bot and client |
| `[agent-api] could not listen on 127.0.0.1:8765: listen EADDRINUSE ...` | Another process (often an old bot) holds the port; the bot keeps running without the API | `lsof -nP -iTCP:8765 -sTCP:LISTEN`, stop the old bot, or set another `WS_PORT` for both |
| `friendu-ctl: turn #N is already expired` (or `answered`, `passed`) on `pass` | Too slow, or already handled (a late `say` is not rejected: it is delivered late) | Run `ctl wait` for the next turn |
| Lines `$ tsx scripts/friendu-ctl.ts ...` and `[ELIFECYCLE] Command failed with exit code 2.` | pnpm's own output around `pnpm -s ctl` | Ignore, or use `./ctl` (or `pnpm exec tsx scripts/friendu-ctl.ts`) |
| Bot sounds quiet | The listener's per-user volume for the bot in Discord, or their output device; the bot already normalizes speech loudness | Ask the listener to right-click the bot and raise User Volume; report what they hear |
| No filler before slow replies | Fillers not rendered yet (before the fillers-ready line), or something else was playing | Wait for the fillers-ready line; not an error |
| The bot cuts itself off / replies to itself | Its voice leaks from a listener's speakers into their mic (barge-in) | Ask for headphones, or restart with `BARGE_IN=off` or a higher `BARGE_IN_MS` |
| Crash ending in `libc++abi: terminating ... mutex lock failed` | onnxruntime (Kokoro, in the TTS worker thread) aborting because the process died mid-inference; not the cause. A clean exit (Ctrl-C, SIGTERM) waits for the sentence being synthesized and doesn't print it | Read the lines above it: the real error is the `[uncaught exception, exiting]` (or other) stack trace just before |
| `[receiver] user ...` / `[decoder] ... skipped N undecodable packet(s)` | Discord voice encryption hiccup; that utterance ends early | Usually harmless; if frequent, report it (operator can set `VOICE_DEBUG=1`) |
| `Missing required env var DISCORD_TOKEN` or a Discord login error | `.env` missing or token invalid | Ask the operator; never print the token |
