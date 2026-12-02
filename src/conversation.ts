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

  /** Append a line; returns it, so it can be corrected later (a reply cut short by barge-in). */
  add(turn: Omit<Turn, 'at'>): Turn {
    const entry = { ...turn, at: Date.now() };
    this.turns.push(entry);
    if (this.turns.length > MAX_TURNS) this.turns.splice(0, this.turns.length - MAX_TURNS);
    const tag = turn.source === 'text' ? '[text]' : '[voice]';
    console.log(`${tag} ${turn.speaker}: ${turn.text}`);
    return entry;
  }

  remove(entry: Turn): void {
    const i = this.turns.indexOf(entry);
    if (i >= 0) this.turns.splice(i, 1);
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
const stopWords = config.stopWords;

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

/** Word index range [start, end) of the first wake-word hit, if any. */
function wakeMatch(w: string[]): { start: number; end: number } | undefined {
  for (let i = 0; i < w.length; i++) {
    let joined = '';
    for (let j = i; j < Math.min(i + 3, w.length); j++) {
      joined += w[j];
      if (wakeWords.has(joined) || fuzzyHit(joined)) return { start: i, end: j + 1 };
    }
  }
  return undefined;
}

export function mentionsBot(text: string): boolean {
  return wakeMatch(words(text)) !== undefined;
}

/**
 * The utterance is just the name, maybe with one other word ("Friendu?", "hey Friendu"): people
 * often pause after the name, so the request itself arrives as the next utterance.
 */
export function isWakeOnly(text: string): boolean {
  const w = words(text);
  const hit = wakeMatch(w);
  return hit !== undefined && w.length - (hit.end - hit.start) <= 1;
}

/**
 * The utterance addresses the bot and tells it to stop talking ("Walter, stop", "Friendu shut
 * up"). Used to cut playback on purpose when VAD barge-in is off; ordinary chatter, including
 * the word "stop" without the bot's name, does not match.
 */
export function isStopCommand(text: string): boolean {
  const w = words(text);
  const hit = wakeMatch(w);
  if (!hit) return false;
  const rest = ` ${w.filter((_, i) => i < hit.start || i >= hit.end).join(' ')} `;
  return stopWords.some((stop) => rest.includes(` ${stop} `));
}
