import {
  AudioPlayerStatus,
  EndBehaviorType,
  StreamType,
  VoiceConnectionStatus,
  createAudioPlayer,
  createAudioResource,
  entersState,
  getVoiceConnection,
  joinVoiceChannel,
  type AudioPlayer,
  type VoiceConnection,
} from '@discordjs/voice';
import type { Guild, VoiceBasedChannel } from 'discord.js';
import prism from 'prism-media';
import { Readable } from 'node:stream';
import { config, type RespondMode } from './config.js';
import { discordPcmSeconds, discordPcmToWhisper } from './audio.js';
import { conversationFor, mentionsBot, type Conversation } from './conversation.js';
import { transcribe } from './stt.js';
import { generateReply } from './llm.js';
import { synthesize } from './tts.js';

const MIN_UTTERANCE_SECONDS = 0.4;
const MAX_UTTERANCE_SECONDS = 30;

/** One bot presence in one voice channel: listens per speaker, replies through TTS. */
export class VoiceSession {
  readonly player: AudioPlayer = createAudioPlayer();
  readonly conversation: Conversation;
  mode: RespondMode = config.respondMode;

  private replying = false;
  private replyRequested = false;

  constructor(
    private readonly guild: Guild,
    readonly connection: VoiceConnection,
  ) {
    this.conversation = conversationFor(guild.id);
    connection.subscribe(this.player);
    connection.receiver.speaking.on('start', (userId) => this.listenTo(userId));
    connection.on(VoiceConnectionStatus.Disconnected, () => this.handleDisconnect());
    this.player.on('error', (err) => console.error('[player]', err.message));
  }

  private listenTo(userId: string): void {
    const receiver = this.connection.receiver;
    if (receiver.subscriptions.has(userId)) return;

    const opus = receiver.subscribe(userId, {
      end: { behavior: EndBehaviorType.AfterSilence, duration: config.silenceMs },
    });
    const decoder = new prism.opus.Decoder({ rate: 48_000, channels: 2, frameSize: 960 });
    const chunks: Buffer[] = [];
    let bytes = 0;
    const maxBytes = MAX_UTTERANCE_SECONDS * 48_000 * 4;

    opus.pipe(decoder);
    decoder.on('data', (chunk: Buffer) => {
      chunks.push(chunk);
      bytes += chunk.length;
      // Force a cut on very long monologues so they still get transcribed.
      if (bytes >= maxBytes) opus.destroy();
    });
    decoder.on('error', (err) => console.warn('[decoder]', err.message));
    opus.once('close', () => {
      decoder.end();
      const pcm = Buffer.concat(chunks);
      if (discordPcmSeconds(pcm) < MIN_UTTERANCE_SECONDS) return;
      void this.handleUtterance(userId, pcm);
    });
  }

  private async handleUtterance(userId: string, pcm: Buffer): Promise<void> {
    const member = await this.guild.members.fetch(userId).catch(() => undefined);
    if (member?.user.bot) return;
    const speaker = member?.displayName ?? `user-${userId}`;

    let text: string;
    try {
      text = await transcribe(discordPcmToWhisper(pcm));
    } catch (err) {
      console.error('[stt]', (err as Error).message);
      return;
    }
    if (!text) return;

    this.conversation.add({ speaker, text, fromBot: false, source: 'voice' });
    if (this.mode === 'always' || mentionsBot(text)) this.requestReply();
  }

  /** Coalesces triggers: while a reply is in flight, later triggers produce one follow-up reply. */
  requestReply(): void {
    this.replyRequested = true;
    if (!this.replying) void this.replyLoop();
  }

  private async replyLoop(): Promise<void> {
    this.replying = true;
    try {
      while (this.replyRequested) {
        this.replyRequested = false;
        const reply = await generateReply(this.conversation.turns);
        if (!reply) continue;
        this.conversation.add({ speaker: config.botName, text: reply, fromBot: true, source: 'voice' });
        await this.speak(reply);
      }
    } catch (err) {
      console.error('[reply]', (err as Error).message);
    } finally {
      this.replying = false;
    }
  }

  async speak(text: string): Promise<void> {
    const pcm = await synthesize(text);
    const resource = createAudioResource(Readable.from([pcm]), { inputType: StreamType.Raw });
    this.player.play(resource);
    await entersState(this.player, AudioPlayerStatus.Playing, 5_000);
    await entersState(this.player, AudioPlayerStatus.Idle, 5 * 60_000);
  }

  private async handleDisconnect(): Promise<void> {
    try {
      // Moved between channels or a brief network blip: give it a moment to reconnect.
      await Promise.race([
        entersState(this.connection, VoiceConnectionStatus.Signalling, 5_000),
        entersState(this.connection, VoiceConnectionStatus.Connecting, 5_000),
      ]);
    } catch {
      this.destroy();
    }
  }

  destroy(): void {
    this.player.stop(true);
    if (this.connection.state.status !== VoiceConnectionStatus.Destroyed) this.connection.destroy();
    sessions.delete(this.guild.id);
  }
}

const sessions = new Map<string, VoiceSession>();

export function getSession(guildId: string): VoiceSession | undefined {
  return sessions.get(guildId);
}

export async function joinChannel(channel: VoiceBasedChannel): Promise<VoiceSession> {
  getSession(channel.guild.id)?.destroy();
  getVoiceConnection(channel.guild.id)?.destroy();

  const connection = joinVoiceChannel({
    channelId: channel.id,
    guildId: channel.guild.id,
    adapterCreator: channel.guild.voiceAdapterCreator,
    selfDeaf: false, // must be undeafened to receive audio
    selfMute: false,
  });
  try {
    await entersState(connection, VoiceConnectionStatus.Ready, 20_000);
  } catch (err) {
    connection.destroy();
    throw err;
  }
  const session = new VoiceSession(channel.guild, connection);
  sessions.set(channel.guild.id, session);
  return session;
}
