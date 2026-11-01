import { config } from './config.js';

export type Turn = {
  speaker: string;
  text: string;
  fromBot: boolean;
  source: 'voice' | 'text';
  at: number;
};

const MAX_TURNS = 40;

/** Rolling, speaker-labelled transcript for one guild, shared by voice and text chat. */
export class Conversation {
  readonly turns: Turn[] = [];

  add(turn: Omit<Turn, 'at'>): void {
    this.turns.push({ ...turn, at: Date.now() });
    if (this.turns.length > MAX_TURNS) this.turns.splice(0, this.turns.length - MAX_TURNS);
    const tag = turn.source === 'text' ? '[text]' : '[voice]';
    console.log(`${tag} ${turn.speaker}: ${turn.text}`);
  }
}

const conversations = new Map<string, Conversation>();

export function conversationFor(guildId: string): Conversation {
  let c = conversations.get(guildId);
  if (!c) conversations.set(guildId, (c = new Conversation()));
  return c;
}

// Whisper spells the name inconsistently ("Friendu", "Friend U", "friend-u"), so match runs of
// up to three adjacent words joined together against the wake words with spacing removed.
const words = (s: string) => s.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean);
const wakeWords = new Set(config.wakeWords.map((w) => words(w).join('')));

export function mentionsBot(text: string): boolean {
  const w = words(text);
  for (let i = 0; i < w.length; i++) {
    let joined = '';
    for (let j = i; j < Math.min(i + 3, w.length); j++) {
      joined += w[j];
      if (wakeWords.has(joined)) return true;
    }
  }
  return false;
}
