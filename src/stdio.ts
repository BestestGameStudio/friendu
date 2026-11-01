import { createInterface, type Interface } from 'node:readline';
import { config } from './config.js';
import type { Turn } from './conversation.js';
import { buildMessages } from './messages.js';

// Line protocol, so any operator (a person at a terminal, or another program) can
// be the reply source:
//   stdout:  FRIENDU_IO {"type":"reply_request","id":1,"transcript":"Mitra: ...\nFriendu: ..."}
//   stdin:   {"id":1,"reply":"..."}   (exact, preferred for programs - stale lines for
//            already-timed-out requests are ignored), or a plain text line (answers the
//            currently open request; handy for a human, but a line meant for a request
//            that just timed out can land on the next one).
// Regular logs stay unprefixed on stdout; only lines starting with FRIENDU_IO are protocol.
const PREFIX = 'FRIENDU_IO';

type Pending = { resolve: (text: string) => void; reject: (err: Error) => void; timer?: NodeJS.Timeout };

let rl: Interface | undefined;
let nextId = 1;
const pending = new Map<number, Pending>();
// Serialize requests so a voice reply and a text-chat reply never interleave on stdin.
let queue: Promise<unknown> = Promise.resolve();

function stdinLines(): void {
  if (rl) return;
  rl = createInterface({ input: process.stdin, terminal: false });
  rl.on('line', (line) => {
    const msg = parseReply(line);
    if (!msg) return;
    // Exact id match when given; a bare reply answers the oldest open request
    // (requests are serialized, so there is at most one).
    const id = msg.id ?? pending.keys().next().value;
    if (id === undefined) return; // stale line, nothing waiting
    const p = pending.get(id);
    if (!p) return; // stale line for a request that already timed out
    pending.delete(id);
    if (p.timer) clearTimeout(p.timer);
    p.resolve(msg.text);
  });
  rl.on('close', () => {
    rl = undefined;
    // Operator went away: fail open requests fast instead of waiting out the timeout.
    for (const [id, p] of pending) {
      pending.delete(id);
      if (p.timer) clearTimeout(p.timer);
      p.reject(new Error('stdio stdin closed'));
    }
  });
}

function parseReply(line: string): { id?: number; text: string } | undefined {
  let trimmed = line.trim();
  if (!trimmed) return undefined;
  if (trimmed.startsWith(PREFIX)) trimmed = trimmed.slice(PREFIX.length).trim();
  if (trimmed.startsWith('{')) {
    try {
      const obj = JSON.parse(trimmed) as { id?: unknown; reply?: unknown };
      if (typeof obj.reply === 'string' && obj.reply.trim()) {
        const id = typeof obj.id === 'number' ? obj.id : undefined;
        return { id, text: obj.reply.trim() };
      }
    } catch {
      // not a protocol line we understand
    }
    return undefined;
  }
  return { text: trimmed };
}

function askOnce(history: Turn[]): Promise<string> {
  stdinLines();
  const id = nextId++;
  const transcript = buildMessages(history)
    .filter((m) => m.role !== 'system')
    .map((m) => m.content)
    .join('\n');
  process.stdout.write(`${PREFIX} ${JSON.stringify({ type: 'reply_request', id, transcript })}\n`);
  return new Promise<string>((resolve, reject) => {
    const p: Pending = { resolve, reject };
    if (config.stdioReplyTimeoutMs > 0) {
      p.timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error('stdio reply timeout'));
      }, config.stdioReplyTimeoutMs);
    }
    pending.set(id, p);
  });
}

/**
 * Reply source driven by stdio. If nobody answers within STDIO_REPLY_TIMEOUT_MS, or the
 * operator's stdin closes, fall back to the local model (when one is running).
 */
export async function generateStdioReply(
  history: Turn[],
  fallback: (h: Turn[]) => Promise<string>,
): Promise<string> {
  const run = queue.then(() => askOnce(history));
  queue = run.catch(() => {});
  try {
    return await run;
  } catch (err) {
    const msg = (err as Error).message;
    if (msg === 'stdio reply timeout' || msg === 'stdio stdin closed') {
      console.error(`[stdio] ${msg}, falling back to local model`);
      return fallback(history);
    }
    throw err;
  }
}
