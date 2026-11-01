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

## Known limits

- No barge-in: if someone talks while the bot is speaking, it finishes its sentence.
- In `always` mode, someone without headphones can feed the bot's voice back to it.
- The whole reply is synthesized before playback starts (a few seconds for long replies).
