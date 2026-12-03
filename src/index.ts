import {
  ChatInputCommandInteraction,
  Client,
  Events,
  GatewayIntentBits,
  GuildMember,
  MessageFlags,
  SlashCommandBuilder,
} from 'discord.js';
import { existsSync } from 'node:fs';
import { dirname, resolve, sep, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { config } from './config.js';
import { giphyGif } from './gif.js';
import { broker, type ChannelPoster } from './broker.js';
import { attachLocalModel } from './llm.js';
import { startStdio } from './stdio.js';
import { serverToken } from './agent-token.js';
import { startAgentApi, type AgentApi } from './ws.js';
import { closeTts, loadFillers, loadTts } from './tts.js';
import { getSession, joinChannel } from './voice.js';
import { installCrashHandlers } from './crash.js';

// Kokoro (whose phonemizer installs rethrowing handlers on import) loads in tts.ts's worker,
// which replaces them there; this covers the main thread.
installCrashHandlers();

const commands = [
  new SlashCommandBuilder().setName('join').setDescription('Join your current voice channel'),
  new SlashCommandBuilder().setName('leave').setDescription('Leave the voice channel'),
  new SlashCommandBuilder()
    .setName('mode')
    .setDescription('When the bot replies in voice')
    .addStringOption((o) =>
      o
        .setName('mode')
        .setDescription('wake = only when its name is said; always = every utterance')
        .setRequired(true)
        .addChoices({ name: 'wake', value: 'wake' }, { name: 'always', value: 'always' }),
    ),
  new SlashCommandBuilder()
    .setName('say')
    .setDescription('Make the bot speak text in voice (TTS test)')
    .addStringOption((o) => o.setName('text').setDescription('What to say').setRequired(true)),
].map((c) => c.toJSON());

// `tsx watch` (pnpm dev) reads stdin in its own process and restarts on any input, so stdio
// replies never reach the bot. Only detectable when launched via a package script.
if (config.replyProvider === 'stdio' && /\btsx\s+watch\b/.test(process.env.npm_lifecycle_script ?? '')) {
  console.error('[stdio] REPLY_PROVIDER=stdio under `tsx watch` (pnpm dev): replies on stdin will be lost. Use `pnpm start`.');
}

// Reply sources are broker clients. In stdio and agent mode the local model only covers
// expired turns (and, in agent mode, every turn while no agent is connected).
if (config.replyProvider === 'stdio') startStdio(broker);
attachLocalModel(broker, { primary: config.replyProvider === 'ollama' });

let agentApi: AgentApi | undefined;
if (config.agentApi) {
  const { token, file } = serverToken(config.agentApiToken);
  try {
    agentApi = await startAgentApi(broker, { port: config.wsPort, token });
    console.log(`[agent-api] listening on ws://127.0.0.1:${agentApi.port} and http://127.0.0.1:${agentApi.port}`);
    console.log(file ? `[agent-api] token in ${file}` : '[agent-api] token from AGENT_API_TOKEN');
  } catch (err) {
    console.error(`[agent-api] could not listen on 127.0.0.1:${config.wsPort}: ${(err as Error).message}`);
  }
}

const client = new Client({
  intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildVoiceStates, GatewayIntentBits.GuildMessages],
});

client.once(Events.ClientReady, async (c) => {
  console.log(`Logged in as ${c.user.tag}`);
  // Per-guild registration shows up instantly; global registration can take up to an hour.
  const guilds = config.guildId ? [c.guilds.cache.get(config.guildId)] : [...c.guilds.cache.values()];
  for (const guild of guilds) {
    if (!guild) continue;
    try {
      await guild.commands.set(commands);
      console.log(`Registered slash commands in ${guild.name}`);
    } catch (err) {
      console.error(`[commands] ${guild.name}: ${(err as Error).message} (bot may lack the applications.commands scope there)`);
    }
  }
  // Load and warm the TTS model so the first reply isn't slow, then prerender the fillers.
  loadTts()
    .then(() => console.log('Kokoro TTS ready'))
    .then(loadFillers)
    .then(() => console.log('Fillers ready'))
    .catch((err) => console.error('[tts] failed to load:', err));
});

client.on(Events.InteractionCreate, async (interaction) => {
  if (!interaction.isChatInputCommand() || !interaction.inCachedGuild()) return;
  try {
    await handleCommand(interaction);
  } catch (err) {
    console.error(`[/${interaction.commandName}]`, err);
    const content = `Something went wrong: ${(err as Error).message}`;
    if (interaction.deferred || interaction.replied) await interaction.editReply(content);
    else await interaction.reply({ content, flags: MessageFlags.Ephemeral });
  }
});

async function handleCommand(interaction: ChatInputCommandInteraction<'cached'>): Promise<void> {
  switch (interaction.commandName) {
    case 'join': {
      const channel = (interaction.member as GuildMember).voice.channel;
      if (!channel) {
        await interaction.reply({ content: 'Join a voice channel first.', flags: MessageFlags.Ephemeral });
        return;
      }
      await interaction.deferReply();
      const session = await joinChannel(channel, interaction.channel?.isSendable() ? interaction.channel : undefined);
      const how = session.mode === 'wake' ? `say "${config.botName}" to talk to me` : "I'll reply to everything";
      await interaction.editReply(`Joined ${channel.name}. Listening — ${how}.`);
      return;
    }
    case 'leave': {
      const session = getSession(interaction.guildId);
      if (!session) {
        await interaction.reply({ content: "I'm not in a voice channel.", flags: MessageFlags.Ephemeral });
        return;
      }
      session.destroy();
      await interaction.reply('Left the voice channel.');
      return;
    }
    case 'mode': {
      const mode = interaction.options.getString('mode', true) as 'wake' | 'always';
      const session = getSession(interaction.guildId);
      if (!session) {
        await interaction.reply({ content: 'Use /join first.', flags: MessageFlags.Ephemeral });
        return;
      }
      session.mode = mode;
      await interaction.reply(`Voice reply mode: **${mode}**`);
      return;
    }
    case 'say': {
      const session = getSession(interaction.guildId);
      if (!session) {
        await interaction.reply({ content: 'Use /join first.', flags: MessageFlags.Ephemeral });
        return;
      }
      await interaction.reply({ content: 'Speaking…', flags: MessageFlags.Ephemeral });
      broker.command({ type: 'say', session: interaction.guildId, text: interaction.options.getString('text', true) }, 'command');
      return;
    }
  }
}

// Unprompted messages (the `post` command). A channel is an id, or a name looked up in the
// configured guild (every guild the bot is in when none is configured). Only user mentions (<@id>) ping; @everyone and roles never do.
const MEDIA_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'media');

/** An attachment source: an https URL, or a file inside media/ (never any other local path). */
function attachment(ref: string): string {
  if (/^https:\/\//i.test(ref)) return ref;
  if (/^[a-z][a-z0-9+.-]*:/i.test(ref)) throw new Error(`only https URLs or files in media/ can be attached: ${ref}`);
  const path = resolve(MEDIA_DIR, ref);
  if (!path.startsWith(`${resolve(MEDIA_DIR)}${sep}`) || !existsSync(path)) throw new Error(`no such file in media/: ${ref}`);
  return path;
}

const postToChannel: ChannelPoster = async (channelRef, text, files, gif) => {
  const ref = channelRef.replace(/^#/, '');
  const guilds = config.guildId ? [client.guilds.cache.get(config.guildId)] : [...client.guilds.cache.values()];
  const channel = /^\d+$/.test(ref)
    ? await client.channels.fetch(ref).catch(() => null)
    : guilds.flatMap((g) => (g ? [...g.channels.cache.values()] : [])).find((c) => c.name === ref && c.isTextBased());
  if (!channel) throw new Error(`no channel ${JSON.stringify(channelRef)}`);
  if (!channel.isTextBased() || channel.isDMBased() || !('send' in channel)) throw new Error(`#${ref} is not a text channel the bot can post in`);
  // `@mabel` in a post becomes a real mention of the mabel bot, using MABEL_BOT_USER_ID from .env.
  const mabelId = process.env.MABEL_BOT_USER_ID;
  const body = mabelId ? text.replace(/@mabel\b/gi, `<@${mabelId}>`) : text;
  const attachments = files.map(attachment);
  if (gif) attachments.push(await giphyGif(gif));
  await channel.send({ ...(body && { content: body }), ...(attachments.length && { files: attachments }), allowedMentions: { parse: ['users'] } });
  return { guild_id: channel.guildId, channel_id: channel.id, channel_name: channel.name };
};
broker.setChannelPoster(postToChannel);

// Text chat: reply when the bot is @mentioned. Its own broker lane, sharing history with voice.
client.on(Events.MessageCreate, async (message) => {
  if (message.author.bot || !message.inGuild() || !message.mentions.has(client.user!)) return;
  const text = message.content.replace(/<@!?\d+>/g, '').trim();
  if (!text) return;

  broker.textMessage(
    message.guildId,
    {
      speaker: message.member?.displayName ?? message.author.username,
      user_id: message.author.id,
      text,
      channel: `#${message.channel.name}`,
    },
    (reply) => message.reply(reply),
  );
  message.channel.sendTyping().catch((err: Error) => console.error('[text]', err.message));
});

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => {
    // closeTts waits out a sentence being synthesized: exiting mid-inference aborts the process.
    Promise.allSettled([agentApi?.close(), client.destroy(), closeTts()]).finally(() => process.exit(0));
  });
}

await client.login(config.discordToken);
