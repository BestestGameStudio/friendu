// Attended-session dev entry: boot the real bot and join a configured voice channel
// directly, using the repo's own joinChannel - for testing without a human /join.
// Requires DISCORD_TOKEN in the environment. Untracked-free dev tool: pnpm tsx join-direct.mts
import { readFileSync } from 'node:fs';
import { installCrashHandlers } from './src/crash.js';
if (!process.env.DISCORD_TOKEN && process.env.DISCORD_TOKEN_FILE) {
  process.env.DISCORD_TOKEN = readFileSync(process.env.DISCORD_TOKEN_FILE, 'utf8').trim();
}
if (!process.env.DISCORD_TOKEN) throw new Error('Set DISCORD_TOKEN or DISCORD_TOKEN_FILE');
const JOIN_CHANNEL_ID = process.env.JOIN_CHANNEL_ID ?? '732346072122261504';
const { Client, GatewayIntentBits, Events } = await import('discord.js');
const { joinChannel } = await import('./src/voice.js');
const { loadTts } = await import('./src/tts.js');
installCrashHandlers(); // main thread only; Kokoro loads (and replaces its handlers) in tts.ts's worker
const client = new Client({ intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildVoiceStates, GatewayIntentBits.GuildMessages] });
client.once(Events.ClientReady, async (c) => {
  console.log(`Logged in as ${c.user.tag}`);
  loadTts().then(() => console.log('Kokoro TTS ready')).catch((e) => console.error('[tts]', e));
  try {
    const channel = await c.channels.fetch(JOIN_CHANNEL_ID);
    if (!channel?.isVoiceBased()) throw new Error('channel not voice-based');
    await joinChannel(channel);
    console.log(`JOINED voice channel: ${channel.name}`);
  } catch (err) {
    console.error(`JOIN FAILED: ${(err as Error).message}`);
  }
});
await client.login(process.env.DISCORD_TOKEN);
