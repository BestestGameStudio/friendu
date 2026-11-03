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
import type { Guild, SendableChannels, VoiceBasedChannel } from 'discord.js';
import prism from 'prism-media';
import { Readable, type TransformCallback } from 'node:stream';
import { config, type RespondMode } from './config.js';
import { discordPcmSeconds, discordPcmToWhisper } from './audio.js';
import { isStopCommand, isWakeOnly, mentionsBot } from './conversation.js';
import { transcribe } from './stt.js';
import { nextFiller, synthesizeSentences } from './tts.js';
import { broker, type FillerKind, type SpeechHooks, type TurnReason, type VoiceOutput } from './broker.js';
import { BargeInDetector } from './barge-in.js';

const MIN_UTTERANCE_SECONDS = 0.4;
const MAX_UTTERANCE_SECONDS = 30;
// After a name-only utterance ("Friendu?"), the same speaker's next utterance starting within
// this window counts as addressed to the bot, even without the name.
const WAKE_FOLLOWUP_MS = 5_000;
const OPUS_BITRATE = 128_000;

/** Logs one line per pipeline stage with the time since the previous stage and since the start. */
export type Stages = (stage: string) => void;

function stageTimer(label: string, start = Date.now()): Stages {
  let last = start;
  return (stage) => {
    const now = Date.now();
    console.log(`[timing] ${label}: ${stage} +${now - last}ms (${now - start}ms total)`);
    last = now;
  };
}

// One reply's (or one streamed part's) speech; a stopped job queues and plays nothing more.
type Job = { sayId: number; cancelled: boolean };
// A clip without pcm is a marker: its onStart runs when playback reaches it. onEnd runs only
// when a clip plays to its end, not when it is cut off.
type Clip = { pcm?: Buffer; onStart?: () => void; onEnd?: () => void; filler?: boolean; job?: Job };

/**
 * prism's Opus decoder, except a packet that fails to decode is skipped instead of erroring the
 * stream (which unpipes it and loses the rest of the utterance).
 */
class TolerantDecoder extends prism.opus.Decoder {
  skipped = 0;

  override _transform(chunk: Buffer, encoding: BufferEncoding, done: TransformCallback): void {
    super._transform(chunk, encoding, (err?: Error | null) => {
      if (err) this.skipped++;
      done();
    });
  }
}

// Stage timers of turns still waiting for a reply; only the most recent few are worth keeping.
const MAX_TRACKED_TURNS = 20;

/**
 * One bot presence in one voice channel: listens per speaker and reports utterances to the
 * broker, and plays whatever the broker hands back (replies, fillers) through TTS.
 */
export class VoiceSession implements VoiceOutput {
  readonly player: AudioPlayer = createAudioPlayer();
  mode: RespondMode = config.respondMode;

  // Clips waiting to play. Synthesis fills it and moves on; a separate consumer plays clips in
  // order, so playback never holds up synthesis of the next sentence.
  private readonly clips: Clip[] = [];
  private playing = false;
  // The clip on the player now, and how to cut it off.
  private current?: { clip: Clip; cut: AbortController };
  private readonly jobs = new Set<Job>();
  // Replies are synthesized one after another so their sentences never interleave in the queue.
  private speech: Promise<void> = Promise.resolve();
  private pendingSpeech = 0;
  private destroyed = false;
  // Speakers who just said only the bot's name: when, which utterance, and the timer that
  // answers the name alone.
  private readonly wakeFollowUps = new Map<string, { endedAt: number; uttId: number; timer: NodeJS.Timeout }>();
  private readonly turnStages = new Map<number, Stages>();
  private readonly bargeIn = config.bargeIn
    ? new BargeInDetector(config.bargeInMs, (userId) => {
        this.onBargeIn(userId).catch((err: Error) => console.error('[barge-in]', err.message));
      })
    : undefined;

  constructor(
    private readonly guild: Guild,
    readonly connection: VoiceConnection,
    participants: string[] = [],
    private readonly textChannel?: SendableChannels,
  ) {
    connection.subscribe(this.player);
    connection.receiver.speaking.on('start', (userId) => {
      this.bargeIn?.start(userId);
      this.listenTo(userId);
    });
    connection.receiver.speaking.on('end', (userId) => this.bargeIn?.end(userId));
    connection.on(VoiceConnectionStatus.Disconnected, () => this.handleDisconnect());
    connection.on('error', (err) => console.error('[voice] connection error:', err.message));
    // Only emitted when joined with `debug: true` (VOICE_DEBUG=1); the rest is heartbeat noise.
    connection.on('debug', (message) => {
      if (/decrypt|dave|transition/i.test(message)) console.log('[voice-debug]', message);
    });
    this.player.on('error', (err) => console.error('[player]', err.message));
    broker.openSession(guild.id, participants, this);
  }

  private listenTo(userId: string): void {
    const receiver = this.connection.receiver;
    if (receiver.subscriptions.has(userId)) return;
    const startedAt = Date.now();
    // They're talking again: their next utterance decides, not the name-only timer.
    const followUp = this.wakeFollowUps.get(userId);
    if (followUp) clearTimeout(followUp.timer);

    const opus = receiver.subscribe(userId, {
      end: { behavior: EndBehaviorType.AfterSilence, duration: config.silenceMs },
    });
    let decoder: TolerantDecoder;
    try {
      decoder = new TolerantDecoder({ rate: 48_000, channels: 2, frameSize: 960 });
    } catch (err) {
      // A decoder that cannot even be built must not take the whole process (and the call) down.
      console.error(`[decoder] user ${userId}: cannot create Opus decoder, utterance dropped:`, err);
      opus.destroy();
      return;
    }
    const chunks: Buffer[] = [];
    let bytes = 0;
    const maxBytes = MAX_UTTERANCE_SECONDS * 48_000 * 4;

    opus.pipe(decoder);
    // A packet that fails to decrypt (DAVE or transport) destroys the stream with an error.
    // 'close' still follows, so what was heard up to then is still transcribed.
    opus.on('error', (err) => console.warn(`[receiver] user ${userId}: ${err.message}`));
    decoder.on('data', (chunk: Buffer) => {
      chunks.push(chunk);
      bytes += chunk.length;
      // Force a cut on very long monologues so they still get transcribed.
      if (bytes >= maxBytes) opus.destroy();
    });
    decoder.on('error', (err) => console.warn('[decoder]', err.message));
    opus.once('close', () => {
      decoder.end();
      if (decoder.skipped) console.warn(`[decoder] user ${userId}: skipped ${decoder.skipped} undecodable packet(s)`);
      const pcm = Buffer.concat(chunks);
      this.handleUtterance(userId, pcm, startedAt, Date.now()).catch((err: Error) =>
        console.error(`[voice] utterance from user ${userId} failed:`, err),
      );
    });
  }

  /**
   * The name-only utterance this one follows up on (consumed), when the same speaker said only
   * the bot's name just before.
   */
  private takeWakeFollowUp(userId: string, startedAt: number): number | undefined {
    const followUp = this.wakeFollowUps.get(userId);
    if (!followUp) return undefined;
    this.wakeFollowUps.delete(userId);
    clearTimeout(followUp.timer);
    return startedAt - followUp.endedAt <= WAKE_FOLLOWUP_MS ? followUp.uttId : undefined;
  }

  private async handleUtterance(userId: string, pcm: Buffer, startedAt: number, endedAt: number): Promise<void> {
    const nameUtt = this.takeWakeFollowUp(userId, startedAt);
    const stages = stageTimer(`user-${userId}`, endedAt);
    if (discordPcmSeconds(pcm) < MIN_UTTERANCE_SECONDS) {
      // A blip after the name still deserves an answer to the name.
      if (nameUtt !== undefined) this.trackTurn(broker.requestTurn(this.guild.id, 'wake', [nameUtt]), stages);
      return;
    }

    // Member lookup and transcription in parallel; a bot's audio is just discarded afterwards.
    const memberLookup = this.guild.members.fetch(userId).catch(() => undefined);
    const transcript = transcribe(discordPcmToWhisper(pcm)).catch((err: Error) => {
      console.error('[stt]', err.message);
      return '';
    });
    const member = await memberLookup;
    if (member?.user.bot) return;
    const speaker = member?.displayName ?? `user-${userId}`;
    const text = await transcript;
    if (!text) {
      if (nameUtt !== undefined) this.trackTurn(broker.requestTurn(this.guild.id, 'wake', [nameUtt]), stages);
      return;
    }
    stages(`transcript ready (${speaker})`);

    const mentioned = mentionsBot(text);
    // An addressed stop command cuts whatever the bot is saying, even with BARGE_IN=off: it is
    // heard on the transcript, so it lands one utterance (silence + STT) behind the speaker.
    if (mentioned && isStopCommand(text)) broker.bargeIn(this.guild.id, speaker);
    const addressed = nameUtt !== undefined || mentioned;
    // The name alone (in wake mode) opens no turn yet: the request usually comes next.
    const wakeOnly = this.mode === 'wake' && nameUtt === undefined && isWakeOnly(text);
    let trigger: TurnReason | undefined;
    if (nameUtt !== undefined) trigger = 'followup';
    else if (mentioned && !wakeOnly) trigger = 'wake';
    else if (this.mode === 'always') trigger = 'always';
    const u = { speaker, user_id: userId, text, addressed, t_start: startedAt, t_end: endedAt };
    const { utt_id, turn_id, opened } = broker.utterance(this.guild.id, u, trigger, nameUtt === undefined ? [] : [nameUtt]);
    if (opened) this.trackTurn(turn_id!, stages);
    if (wakeOnly) this.armWakeFollowUp(userId, endedAt, utt_id, stages);
  }

  /** Wait briefly for the rest of a name-only request; answer the name alone if nothing follows. */
  private armWakeFollowUp(userId: string, endedAt: number, uttId: number, stages: Stages): void {
    const timer = setTimeout(() => {
      this.wakeFollowUps.delete(userId);
      this.trackTurn(broker.requestTurn(this.guild.id, 'wake', [uttId]), stages);
    }, WAKE_FOLLOWUP_MS);
    // Already talking again (started before this transcript came back): let that utterance decide.
    if (this.connection.receiver.subscriptions.has(userId)) clearTimeout(timer);
    this.wakeFollowUps.set(userId, { endedAt, uttId, timer });
  }

  /** Keep a turn's stage timer so the reply's stages log against the speaker's end of speech. */
  private trackTurn(turnId: number, stages: Stages): void {
    if (this.turnStages.has(turnId)) return;
    stages(`turn #${turnId} ready`);
    this.turnStages.set(turnId, stages);
    if (this.turnStages.size > MAX_TRACKED_TURNS) this.turnStages.delete(this.turnStages.keys().next().value!);
  }

  /** VoiceOutput: synthesize after any reply already being synthesized, sentence by sentence. */
  speak(text: string, turnId: number | null, hooks: SpeechHooks): void {
    const stages = turnId === null ? undefined : this.turnStages.get(turnId);
    if (turnId !== null) this.turnStages.delete(turnId);
    stages?.('reply received');
    const job: Job = { sayId: hooks.say_id, cancelled: false };
    this.jobs.add(job);
    this.pendingSpeech++;
    this.speech = this.speech
      .then(() => (job.cancelled ? undefined : this.synthesizeInto(text, job, hooks, stages)))
      .catch((err: Error) => console.error('[tts]', err.message))
      .finally(() => {
        this.pendingSpeech--;
        this.jobs.delete(job);
      });
  }

  /** Resolves once every sentence is synthesized and queued, not once it has been heard. */
  private async synthesizeInto(text: string, job: Job, hooks: SpeechHooks, stages?: Stages): Promise<void> {
    let first = true;
    try {
      for await (const { text: sentence, pcm } of synthesizeSentences(text)) {
        if (job.cancelled) break;
        const isFirst = first;
        if (isFirst) {
          stages?.('first audio synthesized');
          // The real reply is here: a filler that hasn't started yet would only delay it.
          // One already playing is short and finishes first.
          this.dropQueuedFillers();
        }
        const onStart = () => {
          hooks.sentence(sentence, 'playing');
          if (!isFirst) return;
          stages?.('playback started');
          hooks.started();
        };
        this.enqueue({ pcm, job, onStart, onEnd: () => hooks.sentence(sentence, 'played') });
        first = false;
      }
    } finally {
      if (!first && !job.cancelled) this.enqueue({ job, onStart: () => hooks.finished() });
    }
  }

  /** VoiceOutput: cut speech off (barge-in or a stop command); see VoiceOutput.stop. */
  stop(sayIds?: number[]): void {
    const hit = (job?: Job) => sayIds === undefined || (job !== undefined && sayIds.includes(job.sayId));
    for (const job of this.jobs) if (hit(job)) job.cancelled = true;
    for (let i = this.clips.length - 1; i >= 0; i--) if (hit(this.clips[i]!.job)) this.clips.splice(i, 1);
    if (this.current && hit(this.current.clip.job)) this.cutCurrent();
  }

  private cutCurrent(): void {
    if (!this.current) return;
    this.current.cut.abort();
    this.player.stop(true);
  }

  /**
   * Someone has been talking over the bot past BARGE_IN_MS: stop the reply it is speaking. A
   * filler playing on its own just stops; the turn stays open.
   */
  private async onBargeIn(userId: string): Promise<void> {
    if (this.destroyed || (!this.playing && !this.clips.length)) return;
    const member = this.guild.members.cache.get(userId) ?? (await this.guild.members.fetch(userId).catch(() => undefined));
    if (member?.user.bot) return;
    const speaker = member?.displayName ?? `user-${userId}`;
    if (broker.bargeIn(this.guild.id, speaker)) return;
    if (this.current?.clip.filler) {
      this.dropQueuedFillers();
      this.cutCurrent();
    }
  }

  /** VoiceOutput: a filler plays only into silence, never over or behind other speech. */
  playFiller(kind: FillerKind, turnId: number): string | undefined {
    if (this.destroyed || this.playing || this.clips.length || this.pendingSpeech) return undefined;
    const filler = nextFiller(kind);
    if (!filler) return undefined;
    this.turnStages.get(turnId)?.(`filler "${filler.text}"`);
    this.enqueue({ pcm: filler.pcm, filler: true });
    return filler.text;
  }

  /** VoiceOutput: replies that came too late to speak. */
  async postText(text: string): Promise<void> {
    if (!this.textChannel) throw new Error(`no text channel for a late reply: ${text}`);
    await this.textChannel.send(text);
  }

  private dropQueuedFillers(): void {
    for (let i = this.clips.length - 1; i >= 0; i--) if (this.clips[i]!.filler) this.clips.splice(i, 1);
  }

  private enqueue(clip: Clip): void {
    if (this.destroyed) return;
    this.clips.push(clip);
    if (!this.playing) void this.playLoop();
  }

  private async playLoop(): Promise<void> {
    this.playing = true;
    try {
      let clip: Clip | undefined;
      while (!this.destroyed && (clip = this.clips.shift())) {
        if (clip.job?.cancelled) continue;
        if (!clip.pcm) {
          clip.onStart?.();
          continue;
        }
        const cut = new AbortController();
        this.current = { clip, cut };
        try {
          const resource = createAudioResource(Readable.from([clip.pcm]), { inputType: StreamType.Raw });
          resource.encoder?.setBitrate(OPUS_BITRATE);
          this.player.play(resource);
          await entersState(this.player, AudioPlayerStatus.Playing, AbortSignal.any([cut.signal, AbortSignal.timeout(5_000)]));
          clip.onStart?.();
          await entersState(this.player, AudioPlayerStatus.Idle, AbortSignal.any([cut.signal, AbortSignal.timeout(5 * 60_000)]));
          if (!cut.signal.aborted) clip.onEnd?.();
        } catch (err) {
          if (!cut.signal.aborted) console.error('[playback]', (err as Error).message);
        } finally {
          this.current = undefined;
        }
      }
    } finally {
      this.playing = false;
    }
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
    this.destroyed = true;
    this.clips.length = 0;
    for (const job of this.jobs) job.cancelled = true;
    this.bargeIn?.clear();
    for (const { timer } of this.wakeFollowUps.values()) clearTimeout(timer);
    this.wakeFollowUps.clear();
    this.turnStages.clear();
    this.player.stop(true);
    if (this.connection.state.status !== VoiceConnectionStatus.Destroyed) this.connection.destroy();
    broker.closeSession(this.guild.id, this);
    if (sessions.get(this.guild.id) === this) sessions.delete(this.guild.id);
  }
}

const sessions = new Map<string, VoiceSession>();

export function getSession(guildId: string): VoiceSession | undefined {
  return sessions.get(guildId);
}

/** Join a voice channel; late replies go to `textChannel`, else the voice channel's own chat. */
export async function joinChannel(channel: VoiceBasedChannel, textChannel?: SendableChannels): Promise<VoiceSession> {
  getSession(channel.guild.id)?.destroy();
  getVoiceConnection(channel.guild.id)?.destroy();

  const connection = joinVoiceChannel({
    channelId: channel.id,
    guildId: channel.guild.id,
    adapterCreator: channel.guild.voiceAdapterCreator,
    selfDeaf: false, // must be undeafened to receive audio
    selfMute: false,
    debug: config.voiceDebug,
  });
  try {
    await entersState(connection, VoiceConnectionStatus.Ready, 20_000);
  } catch (err) {
    connection.destroy();
    throw err;
  }
  const participants = [...channel.members.values()].filter((m) => !m.user.bot).map((m) => m.displayName);
  const chat = textChannel ?? (channel.isSendable() ? channel : undefined);
  const session = new VoiceSession(channel.guild, connection, participants, chat);
  sessions.set(channel.guild.id, session);
  return session;
}
