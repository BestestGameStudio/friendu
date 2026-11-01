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

// Levenshtein distance, for fuzzy wake matching.
function editDistance(a: string, b: string): number {
  const prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    let diag = prev[0];
    prev[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const up = prev[j];
      prev[j] = Math.min(prev[j] + 1, prev[j - 1] + 1, diag + (a[i - 1] === b[j - 1] ? 0 : 1));
      diag = up;
    }
  }
  return prev[b.length];
}

// Near-misses that are ordinary words, not the bot's name.
const FUZZY_BLOCKLIST = new Set(['friend', 'friends']);

/** Fuzzy match: one edit away from a wake word, for runs of 5+ letters not on the blocklist. */
function fuzzyHit(run: string): boolean {
  if (run.length < 5 || FUZZY_BLOCKLIST.has(run)) return false;
  for (const w of wakeWords) {
    if (w.length >= 5 && Math.abs(run.length - w.length) <= 1 && editDistance(run, w) <= 1) return true;
  }
  return false;
}

export function mentionsBot(text: string): boolean {
  const w = words(text);
  for (let i = 0; i < w.length; i++) {
    let joined = '';
    for (let j = i; j < Math.min(i + 3, w.length); j++) {
      joined += w[j];
      if (wakeWords.has(joined) || fuzzyHit(joined)) return true;
    }
  }
  return false;
}
