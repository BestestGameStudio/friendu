import { createInterface, type Interface } from 'node:readline';
import { config } from './config.js';
import type { Turn } from './conversation.js';
import { buildMessages } from './messages.js';

// Line protocol, so any operator (a person at a terminal, or another program) can
// be the reply source:
//   stdout:  FRIENDU_IO {"type":"reply_request","id":1,"transcript":"Mitra: ...\nFriendu: ..."}
//   stdin:   the reply, either as a plain text line or {"reply":"..."}
// Regular logs stay unprefixed on stdout; only lines starting with FRIENDU_IO are protocol.
const PREFIX = 'FRIENDU_IO';

let rl: Interface | undefined;
let nextId = 1;
const pending = new Map<number, (text: string) => void>();
// Serialize requests so a voice reply and a text-chat reply never interleave on stdin.
let queue: Promise<unknown> = Promise.resolve();

function stdinLines(): void {
  if (rl) return;
  rl = createInterface({ input: process.stdin, terminal: false });
  rl.on('line', (line) => {
    const text = parseReply(line);
    if (!text) return;
    // Requests are serialized, so the oldest pending request owns the next reply line.
    const id = pending.keys().next().value;
    if (id === undefined) return;
    const resolve = pending.get(id);
    pending.delete(id);
    resolve?.(text);
  });
}

function parseReply(line: string): string | undefined {
  const trimmed = line.trim();
  if (!trimmed) return undefined;
  if (trimmed.startsWith('{')) {
    try {
      const obj = JSON.parse(trimmed) as { reply?: unknown };
      if (typeof obj.reply === 'string' && obj.reply.trim()) return obj.reply.trim();
    } catch {
      // fall through: not a protocol line we understand
    }
    return undefined;
  }
  return trimmed;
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
    const timer =
      config.stdioReplyTimeoutMs > 0
        ? setTimeout(() => {
            pending.delete(id);
            reject(new Error('stdio reply timeout'));
          }, config.stdioReplyTimeoutMs)
        : undefined;
    pending.set(id, (text) => {
      if (timer) clearTimeout(timer);
      resolve(text);
    });
  });
}

/**
 * Reply source driven by stdio. If nobody answers within STDIO_REPLY_TIMEOUT_MS,
 * fall back to the local model so the call doesn't go silent.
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
    if ((err as Error).message === 'stdio reply timeout') {
      console.error(`[stdio] no reply within ${config.stdioReplyTimeoutMs}ms, falling back to local model`);
      return fallback(history);
    }
    throw err;
  }
}
