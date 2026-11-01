# friendu

A Discord bot that joins a voice channel, listens to each person separately, transcribes
what they say with Whisper (labelled by speaker), sends the transcript to a local LLM, and
speaks the reply back into the call with Kokoro TTS. Everything runs locally.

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

Kokoro downloads its model (~90MB) from Hugging Face on first start.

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

## Using it

- `/join`: joins your current voice channel and starts listening.
- `/mode wake|always`: `wake` (default) replies only when someone says the bot's name;
  `always` replies after every utterance.
- `/say text:…`: speak arbitrary text (TTS check).
- `/leave`
- `@mention` the bot in a text channel to chat; text and voice share one conversation history.

Transcripts print to the console as `[voice] Name: text`.

`pnpm tsx scripts/smoke.ts` runs the TTS → Whisper → LLM → TTS chain without Discord.

## Letting a person or program reply (stdio mode)

By default replies come from the local model (Ollama). Set `REPLY_PROVIDER=stdio` and the
bot instead asks an operator for each reply over standard I/O:

- stdout: `FRIENDU_IO {"type":"reply_request","id":1,"transcript":"Mitra: ...\nFriendu: ..."}`
- stdin: one line with the reply: `{"id":1,"reply":"..."}` (exact - lines for requests that
  already timed out are ignored) or plain text (answers the currently open request; fine for
  a human, but a late line meant for a request that just timed out can land on the next one)

Lines not starting with `FRIENDU_IO` are ordinary logs. Requests are serialized, so each
reply line answers the oldest open request. If no reply arrives within
`STDIO_REPLY_TIMEOUT_MS` (default 120s), or if the operator's stdin closes, the bot falls back
to the local model when one is running (otherwise the reply is skipped and an error is logged). Whoever or whatever reads stdin must keep up with the conversation for the bot
to feel responsive. `pnpm tsx scripts/smoke-stdio.ts` shows the round-trip without Discord.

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

- No barge-in: if someone talks while the bot is speaking, it finishes its sentence.
- In `always` mode, someone without headphones can feed the bot's voice back to it.
- The whole reply is synthesized before playback starts (a few seconds for long replies).
