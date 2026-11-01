import {
  ChatInputCommandInteraction,
  Client,
  Events,
  GatewayIntentBits,
  GuildMember,
  MessageFlags,
  SlashCommandBuilder,
} from 'discord.js';
import { config } from './config.js';
import { conversationFor } from './conversation.js';
import { generateReply } from './llm.js';
import { loadTts } from './tts.js';
import { getSession, joinChannel } from './voice.js';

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
  // Warm the TTS model so the first reply isn't slow.
  loadTts()
    .then(() => console.log('Kokoro TTS ready'))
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
      const session = await joinChannel(channel);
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
      await session.speak(interaction.options.getString('text', true));
      return;
    }
  }
}

// Text chat: reply when the bot is @mentioned. Shares history with the voice conversation.
client.on(Events.MessageCreate, async (message) => {
  if (message.author.bot || !message.inGuild() || !message.mentions.has(client.user!)) return;
  const conversation = conversationFor(message.guildId);
  const text = message.content.replace(/<@!?\d+>/g, '').trim();
  if (!text) return;

  conversation.add({
    speaker: message.member?.displayName ?? message.author.username,
    text,
    fromBot: false,
    source: 'text',
  });
  try {
    await message.channel.sendTyping();
    const reply = await generateReply(conversation.turns);
    conversation.add({ speaker: config.botName, text: reply, fromBot: true, source: 'text' });
    await message.reply(reply || '…');
  } catch (err) {
    console.error('[text]', (err as Error).message);
  }
});

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => {
    client.destroy().finally(() => process.exit(0));
  });
}

await client.login(config.discordToken);
