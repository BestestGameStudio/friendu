# friendu

A Discord bot that joins a voice channel, listens to each person separately, transcribes
what they say with Whisper (labelled by speaker), sends the transcript to a local LLM, and
speaks the reply back into the call with Kokoro TTS. Everything runs locally.
An external agent supplying the replies should start with [AGENT.md](AGENT.md).

```
Discord voice ─► per-user Opus stream ─► PCM ─► whisper.cpp ─► "[Mitra]: …"
                                                                     │
           Discord voice ◄─ Kokoro TTS ◄─ Ollama (qwen3:8b) ◄────────┘
```

Discord delivers each speaker's audio as a separate stream keyed by user ID, so speaker
labels are exact; no diarization model is involved.

## Prerequisites (macOS)

```bash
brew install whisper-cpp
```

```bash
mkdir -p models && curl -L -o models/ggml-large-v3-turbo-q5_0.bin https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-large-v3-turbo-q5_0.bin
```

```bash
ollama pull qwen3:8b
```

```bash
pnpm install
```

Kokoro downloads its model from Hugging Face on first start: ~330MB for the default
`KOKORO_DTYPE=fp32` (best quality, roughly 1GB of RAM while running), or ~90MB for `q8`
(lighter, audibly grainier).

## Discord setup

1. Create an application at https://discord.com/developers/applications.
2. **Bot** tab: click *Reset Token* and copy it into `.env` as `DISCORD_TOKEN`.
   No privileged gateway intents are needed.
3. **OAuth2 → URL Generator**: scopes `bot` + `applications.commands`; bot permissions
   View Channels, Send Messages, Read Message History, Connect, Speak, Use Voice Activity.
   Or use this URL with your application ID:
   `https://discord.com/oauth2/authorize?client_id=YOUR_APP_ID&scope=bot+applications.commands&permissions=36768768`
4. Copy your server's ID (Discord settings → Advanced → Developer Mode, then right-click
   the server → Copy Server ID) into `.env` as `DISCORD_GUILD_ID`, so slash commands show up instantly.

## Run

```bash
cp .env.example .env
```

In one terminal:

```bash
pnpm whisper
```

In another (Ollama must be running too):

```bash
pnpm dev
```

`pnpm dev` restarts the bot whenever a source file changes, which suits working on it with the
local model (the default). When a person or program supplies the replies (stdio or agent mode,
below), run `pnpm start` instead: `tsx watch` reads stdin itself and restarts on any input,
which loses stdio replies, and each restart resets the agent API.

## Using it

- `/join`: joins your current voice channel and starts listening.
- `/mode wake|always`: `wake` (default) replies only when someone says the bot's name;
  `always` replies after every utterance.
- `/say text:…`: speak arbitrary text (TTS check).
- `/leave`
- `@mention` the bot in a text channel to chat; text and voice share one conversation history.

Transcripts print to the console as `[voice] Name: text`.

`pnpm tsx scripts/smoke.ts` runs the TTS → Whisper → LLM → TTS chain without Discord.

## How replies are scheduled (turns)

The bot owns timing; whatever writes replies only supplies content. Everything that happens
in a guild (utterances, @mentions, turns, replies) goes into one event log (`src/broker.ts`),
and reply sources are clients of it: the local model by default, or an operator (a person
or a program) over stdio or over the agent API (WebSocket/HTTP, or `./ctl`).

- A **turn** opens when someone addresses the bot: says its name (`wake`), follows up after
  saying only the name (`followup`), speaks at all in `always` mode (`always`), or @mentions it
  in text chat (`text`). Voice and text chat are separate lanes, so a slow text reply never
  holds up voice.
- Anything said while a turn is open and unanswered **folds into** that turn instead of opening
  another. Once a turn is answered (or passed), the next addressed utterance opens a new one.
- If nobody has answered an addressed voice turn after `FILLER_DELAY_MS` (700ms), the bot plays a
  short prerendered filler ("Mm.", "Hmm, one sec.", "Let me think.", rotating), and "Still
  thinking." at `STILL_THINKING_MS` (8s). Fillers only play into silence, never after the
  real reply has started; a reply that arrives mid-filler waits for the filler to finish.
- At `TURN_TIMEOUT_MS` (25s) the turn expires and gets `TURN_TIMEOUT_ACTION`: `local` (the
  local model answers; in Ollama mode it already is, so this means `none`), `apology` (a short
  spoken apology), or `none`. A reply for an expired turn is never thrown away: it is spoken if
  nothing newer has happened in that lane, or posted in the text channel `/join` was used from
  (else the voice channel's chat) if the conversation has moved on or the local model already
  answered. A reply from the agent while the local model is still working wins.

### Barge-in

If someone talks over the bot while it is speaking a reply, and keeps talking for more than
`BARGE_IN_MS` (350ms; shorter blips like a cough or "mm" don't count), the bot stops: the
sentence playing is cut off and the rest of the reply, and anything queued behind it, is
dropped. A filler playing on its own just stops. `BARGE_IN=off` turns this off. A client can
also cut the bot off itself with `stop` (below).

Either way the bot records what was actually heard, not what it meant to say: the reply's line
in the conversation history becomes the sentences that played plus the one cut mid-way
(ending in "…"), so the local model and agents see what the room heard. Clients get an
`interrupted` event with that `spoken_text`. What the interrupting speaker says is a normal
utterance: it opens a turn if it is addressed to the bot (or in `always` mode).

## Letting a person or program reply (stdio mode)

By default replies come from the local model (Ollama). Set `REPLY_PROVIDER=stdio` and an
operator (a person, or a program such as an LLM agent) answers turns over standard I/O. Only
stdout lines starting with `FRIENDU_IO ` are protocol; the rest are ordinary logs. This suits
a replier that starts the bot and owns its pipes; for one that runs separately, see the agent
API below. Both carry the same events and commands.

### Protocol 2 (default)

stdout, one JSON event per line:

```
FRIENDU_IO {"type":"hello","protocol":2,"session":null,"bot_name":"Friendu","participants":[],"persona_rules":"You are Friendu, ..."}
FRIENDU_IO {"seq":1,"at":1730000000000,"session":"<guild id>","type":"hello","bot_name":"Friendu","participants":["Mitra"],"persona_rules":"..."}
FRIENDU_IO {"seq":2,"at":...,"session":"...","type":"utterance","utt_id":1,"speaker":"Mitra","user_id":"...","text":"friendu what should I name my goldfish","addressed":true,"t_start":...,"t_end":...,"turn_id":1}
FRIENDU_IO {"seq":3,"at":...,"session":"...","type":"turn_ready","turn_id":1,"lane":"voice","utt_ids":[1],"reason":"wake"}
FRIENDU_IO {"seq":4,"at":...,"session":"...","type":"reply","say_id":1,"turn_id":1,"lane":"voice","text":"Name him Bubbles.","by":"agent","delivered":"voice"}
```

- `hello`: once at startup (`session: null`), and again per voice session on `/join` with who
  is in the channel. `persona_rules` is the system prompt the local model gets: the reply
  style rules (short, spoken, no markdown) an agent should follow too.
- `utterance` (voice) and `text_message` (`msg_id`, `speaker`, `user_id`, `text`, `channel`,
  `turn_id`; @mentions): every transcribed line, addressed or not. `turn_id` is the turn it
  opened or folded into, or `null` when no turn is open. These are deltas: keep your own
  transcript, the bot never resends history.
- `turn_ready`: a turn to answer. `utt_ids` are the utterances that opened it; ones that fold
  in later arrive as `utterance` events with the same `turn_id`.
- `turn_expired` (`turn_id`, `action`: `local|apology|none|closed`) and `reply` (what the bot
  actually said and where: `delivered` is `voice|text|log|dropped`; `by` is
  `agent|local|apology|command`).
- `interrupted` (`say_id`, `turn_id`, `spoken_text`, `partial`, `by: command|speaker`,
  `by_speaker`): the bot was cut off, by a `stop` command or by someone talking over it
  (`by_speaker` is their name). `spoken_text` is what was actually heard: the sentences that
  played, then the one cut mid-way when `partial` (ending in "…"); empty if it was stopped
  before a word was heard. The history line for that reply now says the same.
- `speech_state` (`say_id`, `turn_id`, `state: started|finished|interrupted`, plus
  `spoken_text` when interrupted) and `filler_played` (`turn_id`, `kind: ack|still_thinking`,
  `text`) are kept in the log but not streamed; read them with `get_history`.

stdin, one command per line (a single JSON object on one line; pretty-printed JSON is rejected):

- `{"type":"say","turn_id":1,"text":"Name him Bubbles."}`: answer a turn. Optional
  `"if_stale":"drop"` discards the reply instead of delivering it late (default `"speak"`).
  Without `turn_id` it answers the oldest open turn; with `"session":"<guild id>"` and no
  `turn_id` the bot speaks unprompted in that voice session. Several `say`s for one turn are
  spoken in order, until a newer turn opens in that lane; after that they are posted as text
  like any late reply.
- `{"type":"pass","turn_id":1}`: don't answer; cancels the turn's fillers and timeout.
- `{"type":"post","channel":"#general","text":"..."}`: send a message to a text channel (an id, or a name looked
  up in `DISCORD_GUILD_ID`'s server). Optional `"files":[...]` attaches up to 4 images or gifs: https URLs, or file names in a `media/` folder
  next to `src/` (no other local paths). Max 2000 characters; `<@user_id>` mentions ping that user, `@everyone` and roles never do.
  `"gif":"search phrase"` posts the top Giphy result (needs `GIPHY_API_KEY` in `.env`). A `posted` event reports the
  result (`ok`, or `error`), and the bot remembers it said it. Also works over the agent API as `post`.
- `{"type":"get_history","since_seq":0}`: answered with
  `FRIENDU_IO {"type":"history","events":[...]}` (the last 5000 events are kept).
- `{"type":"stop"}`: stop speaking now: the sentence playing is cut off, and queued sentences,
  queued replies and fillers are dropped. `"say_id":N` stops only that reply (`"session"`
  limits a plain stop to one voice session). Each reply cut off gets an `interrupted` event
  (`by: "command"`). Nothing playing is not an error.
- `{"id":1,"reply":"..."}` (protocol 1 form): a `say` for turn 1.
- plain text: a `say` for the oldest open turn. Handy for a human.

Rejected lines (bad JSON, unknown turn, nothing open) are reported on stderr as
`[stdio] ignored stdin line (...)`, never on stdout. If the operator's stdin closes, open turns
expire at once (and so do later ones), so `TURN_TIMEOUT_ACTION` covers them without waiting.

An agent loop, in outline:

```
read lines from the bot's stdout; keep those starting with "FRIENDU_IO "
  hello          -> remember persona_rules and bot_name
  utterance      -> append "speaker: text" to your transcript
  text_message   -> append "speaker (in text chat): text"
  reply          -> append "Friendu: text" (fillers and timeouts are handled by the bot)
  interrupted    -> replace that reply's text with spoken_text: only that much was heard
  turn_ready     -> decide; write {"type":"say","turn_id":N,"text":"..."} or {"type":"pass","turn_id":N}
```

Answer quickly: the bot covers the first second or so with a filler and expires the turn
after `TURN_TIMEOUT_MS`, but a late answer still lands (spoken or posted as text).

### Protocol 1 (`STDIO_PROTOCOL=1`)

The previous format, for existing operators: one frame per turn with the whole transcript,
`FRIENDU_IO {"type":"reply_request","id":1,"transcript":"Mitra: ...\nFriendu: ..."}`, where
`id` is the turn id. Every stdin form above is accepted. One behaviour changed: a reply for a
request that already timed out used to be ignored; it is now delivered late as described above.

### Feeding stdin

Run stdio mode with `pnpm start`, not `pnpm dev`: `tsx watch` reads stdin itself and restarts
the bot on any input, so replies are lost (the bot warns about this at startup).

Stdin has to stay open for the whole session. Two ways to feed it from another program:

```bash
# Append command lines to a file; tail keeps stdin open.
touch replies.txt && tail -f replies.txt | pnpm start | tee bot.log
echo '{"type":"say","turn_id":1,"text":"Name him Bubbles."}' >> replies.txt
```

```bash
# Or a named pipe held open by a shell file descriptor.
mkfifo /tmp/friendu.in
pnpm start < /tmp/friendu.in &
exec 3> /tmp/friendu.in
echo '{"type":"say","turn_id":1,"text":"Name him Bubbles."}' >&3
```

`(sleep 1; echo '{"type":"say","turn_id":1,"text":"Name him Bubbles, obviously."}') | pnpm exec tsx scripts/smoke-stdio.ts`
shows the round-trip without Discord. Run bare in a terminal, it answers the turn itself (and
says so), which checks the frames but not reading stdin. For a longer run, see `pnpm fake-bot`
under the agent API.

## Letting a person or program reply (agent API)

`REPLY_PROVIDER=agent` is the other way to have a person or program answer turns. It suits a
replier that runs as its own process: the bot runs on its own (start it with `pnpm start` in
its own terminal) and keeps running when the replier stops or restarts, and the replier talks
to it over a WebSocket and HTTP server on `127.0.0.1:WS_PORT` (default 8765) in the bot
process, or through `./ctl`, a command line over the HTTP endpoints. Waiting and answering
can be one request per turn, with no polling. Neither this nor stdio is the preferred
option: use whichever fits how the replier runs.

While no client is attached, or when a turn times out, the local model answers as it would in
`ollama` mode (with `TURN_TIMEOUT_ACTION=local`), so the bot stays useful on its own. A
WebSocket client counts as attached while it is connected. HTTP clients (including `./ctl`)
count as attached from their first `wait_for_turn`/`say`/`say_chunk`/`pass` until 60s after
their last one; the next request after that starts over with the cursor at the latest event,
so whatever happened in between is skipped (read it with `get_history`). `AGENT_API=on` also starts the API with `REPLY_PROVIDER=ollama` or `stdio`, but
then the local model or stdio operator answers too; mostly useful to watch events.

The loop is the same as over stdio: wait for a turn, then answer it with `say` (the whole
reply) or decline with `pass`, and repeat. Over HTTP and `./ctl`, `say` and `pass` can also
wait for the next turn in the same request. Replies are spoken: 1 to 3 short sentences, no
markdown (the `persona_rules` in `hello` say the same).

**Security.** The server binds 127.0.0.1 only and refuses requests whose `Host` is not a
loopback name (so a web page can't reach it by DNS rebinding). Every request needs the token
as `Authorization: Bearer <token>` (WebSocket also accepts `?token=`). Set `AGENT_API_TOKEN`,
or leave it unset and the bot generates one into `.friendu-agent-token` (owner-only,
gitignored), reused across restarts; `./ctl` reads either on its own. Anyone who can read
that file can speak as the bot.

### Command line (`./ctl`)

`scripts/friendu-ctl.ts` wraps the HTTP endpoints and prints compact lines (`--json` for the
raw response). Run it as `./ctl` from the repo root, or equivalently `pnpm exec tsx
scripts/friendu-ctl.ts`. (`pnpm -s ctl` works too, but pnpm 11 adds `$ tsx ...` on stderr and,
on a non-zero exit, `[ELIFECYCLE] Command failed with exit code N.` on stdout.) The bot
remembers the cursor between calls, so `wait` never hands back the same turn twice:

```bash
./ctl wait [--timeout 25]
#   Alice: hey friendu what's up  (utt 2, turn 1)
#   >> turn 1 is yours to answer (voice, wake)
#   TURN 1 (voice, wake, open): answer with  ctl say "..." --turn 1 --then-wait  or  ctl pass 1
./ctl say "Not much, you?" --turn 1 --then-wait   # speaks, then waits and prints the next turn
./ctl pass 1 [--then-wait]
./ctl history [--since SEQ]
./ctl stop [--say-id N]   # cut the bot off: everything, or one reply
```

When the bot was cut off since the last call, `wait` shows it before the next turn, e.g.
`!! you were interrupted by Alice after: "So the thing about octopuses is…"`.

Exit code 2 means the wait timed out with no turn; run it again. Exit code 1 is an error (bot
not reachable, unknown turn, ...), with the reason on stderr.

### HTTP endpoints

Same port and token, `POST` with a JSON body, JSON response (`400` with `ok:false` when the
bot rejects it): `/wait_for_turn`, `/say`, `/say_chunk`, `/pass`, `/stop`, `/get_history`, with
the request fields listed under the WebSocket protocol. `/say` and `/pass` also take
`"then_wait":true` (plus `timeout_ms`, `since_seq`) and return the next turn as `next`. HTTP
clients share one cursor, like a WebSocket connection's. `GET /health` needs no token.

```bash
TOKEN=$(cat .friendu-agent-token)
curl -s -H "Authorization: Bearer $TOKEN" -d '{}' http://127.0.0.1:8765/wait_for_turn
curl -s -H "Authorization: Bearer $TOKEN" -d '{"turn_id":1,"text":"Hi!","then_wait":true}' http://127.0.0.1:8765/say
```

### WebSocket protocol

Connect to `ws://127.0.0.1:8765/?name=<label>` with the token. The server sends
`{"type":"hello","protocol":2,"session":null,"bot_name":...,"participants":[],"persona_rules":...,"last_seq":N,"boot":"<id>"}`
once (`boot` changes when the bot restarts, and seqs start over), then every broker event as it
happens, in the stdio protocol 2 schema (all types, including `speech_state` and
`filler_played`). Requests are JSON objects with an optional `req_id`; each gets one
`{"type":"result","req_id":...,"ok":true|false,...}` (`error` when not ok):

- `{"type":"say","turn_id":1,"text":"..."}` (also `session`, `if_stale` as in stdio) →
  `say_id`, `delivered`. The way to answer a turn.
- `{"type":"pass","turn_id":1}`.
- `{"type":"stop"}` (also `say_id`, `session`, as in stdio) → `stopped` (the say ids cut off).
- `{"type":"get_history","since_seq":0}` → `events`.
- `{"type":"wait_for_turn","since_seq":N,"timeout_ms":25000}` (also `session`) long-polls →
  `turn` (the first `turn_ready` after the cursor, plus the turn's current `status`, or `null`
  on timeout), `events` (everything after the cursor up to that `turn_ready`), and `cursor`
  (pass it back as `since_seq`). Without `since_seq` the connection's own cursor is used, so
  the same turn is never handed out twice. `timeout_ms` is capped at 120000.
- `{"type":"subscribe","since_seq":N}` replays the retained events after `N` (dedupe by `seq`),
  then carries on live → `replayed`, `last_seq`.
- Optional, for a client that generates its reply token by token:
  `{"type":"say_chunk","turn_id":1,"text":"Sure. Here","final":false}`. The first chunk (no
  `say_id`, non-empty `text`) answers the turn and returns a `say_id`; later chunks send
  `"say_id":N`. Each complete sentence is spoken as soon as it arrives, in order; the rest is
  spoken with `"final":true`. One `reply` event (full text) follows the final chunk; text-chat
  turns are posted whole at the end. A stream left open when the connection closes is finished
  with what it got. A client that has the whole reply just uses `say`.

### Trying a client without Discord (`pnpm fake-bot`)

`scripts/fake-bot.ts` runs the real broker and agent API (same port, same token file) with a
fake voice that logs `[fake-voice] would say (turn #N): ...` instead of speaking, and a
scripted user, `Tester`, who says five lines starting with the bot's name. Each line comes once
the previous turn is answered and the reply has "played", passed, or expired. The user starts
talking when a client attaches and pauses while none is. `--loop` repeats the script; `--stdio`
also attaches a stdio protocol 2 operator on its own stdin/stdout (it exits when stdin closes).
No Whisper, Kokoro, Ollama, or Discord token is needed; expired turns get the apology (unless
`TURN_TIMEOUT_ACTION=none`).

```bash
pnpm fake-bot            # then, in another terminal: ./ctl wait
```

## Latency

Each voice turn logs one `[timing]` line per stage (transcript ready, turn ready, filler, reply
received, first audio synthesized, playback started) with the time since the previous stage and
the total since the utterance was cut. The cut comes `SILENCE_MS` (600ms by default) after the
speaker stops talking, so add `SILENCE_MS` to a total for the latency the room hears. The
broker logs when each turn is answered, passed or expires. Replies are synthesized and played
sentence by sentence, so speech starts after the first sentence; the next one is synthesized
(in a worker thread, off the event loop that handles voice packets and timers) while the first
plays. If someone says only the bot's name and pauses, their next utterance within 5s is
treated as addressed to the bot.

When something goes wrong in voice: a packet that fails to decrypt (Discord's end-to-end
encryption, DAVE) ends that speaker's utterance early but is logged (`[receiver]`) rather than
fatal, and `VOICE_DEBUG=1` logs the connection's encryption messages (decrypt failures, key
transitions). Transcription gives up after `STT_TIMEOUT_MS` (20s) and logs why it failed
(e.g. `ECONNREFUSED` when `pnpm whisper` isn't running). Anything uncaught is logged with its
full stack on stderr.

## Live relay (remote operator over email)

`scripts/relay.py` connects stdio mode to a remote operator using a Gmail account you
control: each reply request is emailed out, and reply emails containing
`{"id":N,"reply":"..."}` are polled over IMAP and fed to the bot. Stdlib-only Python.

```bash
REPLY_PROVIDER=stdio STDIO_REPLY_TIMEOUT_MS=600000 \
RELAY_EMAIL=you@gmail.com GMAIL_APP_PASSWORD=xxxx \
python3 scripts/relay.py
```

App passwords come from https://myaccount.google.com/apppasswords (2FA required) and stay
in your shell environment - never commit them. A Gmail filter archiving subjects with
FRIENDU_IO keeps protocol mail out of the inbox. Expect replies tens of seconds after each
turn (email round-trip plus operator time), so the timeout is raised and the local model
still covers gaps when running. Everyone in the call should know a remote operator is
answering. `python3 scripts/relay.py --selftest` checks the framing offline.

## Known limits

- Barge-in and echo: Discord sends each person's audio separately, so the bot never hears
  itself directly. But for someone without headphones, the bot's voice can leak from their
  speakers into their microphone; if Discord's echo cancellation lets it through, it counts
  as them talking, and the bot cuts itself off (and in `always` mode, replies to itself). Set
  `BARGE_IN=off` or raise `BARGE_IN_MS` if that happens.
- Barge-in goes by when someone's microphone is sending audio, not by what it contains: with
  Discord's noise suppression and voice activity detection off, steady background noise can
  cut the bot off too.
- `spoken_text` includes the whole sentence that was cut off, not the exact word it stopped
  at, and the history only records what was heard after the fact.
- Kokoro runs in a worker thread, one sentence at a time. A reply that is cut off still
  finishes the sentence already being synthesized (up to a second or two), so the next reply
  can start that much later; sentences not yet started are skipped. On shutdown the bot waits
  for that sentence too, since exiting mid-inference aborts the process.
