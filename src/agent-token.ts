import { randomBytes } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';

// The agent API's shared secret and address, for the bot (src/ws.ts) and its clients
// (scripts/friendu-ctl.ts). Deliberately independent of config.ts, which insists on a
// DISCORD_TOKEN that clients have no business reading.

export const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
// Gitignored. Written by the bot when AGENT_API_TOKEN is unset, read by local clients.
export const TOKEN_FILE = join(REPO_ROOT, '.friendu-agent-token');
export const DEFAULT_PORT = 8765;

function readTokenFile(): string | undefined {
  try {
    return readFileSync(TOKEN_FILE, 'utf8').trim() || undefined;
  } catch {
    return undefined;
  }
}

/**
 * The bot's token: AGENT_API_TOKEN if set, else the token file, else a new random one written
 * there (owner-only). Reusing the file keeps clients working across bot restarts.
 */
export function serverToken(fromEnv: string | undefined): { token: string; file?: string } {
  if (fromEnv) return { token: fromEnv };
  const existing = readTokenFile();
  if (existing) return { token: existing, file: TOKEN_FILE };
  const token = randomBytes(24).toString('base64url');
  writeFileSync(TOKEN_FILE, `${token}\n`, { mode: 0o600 });
  return { token, file: TOKEN_FILE };
}

/** Where a client finds the bot: the repo's .env (quietly: stdout may be a protocol), then the token file. */
export function clientSettings(): { port: number; token: string } {
  dotenv.config({ path: join(REPO_ROOT, '.env'), quiet: true });
  const token = process.env.AGENT_API_TOKEN || readTokenFile();
  if (!token) {
    throw new Error(`no agent API token: set AGENT_API_TOKEN, or start the bot once so it writes ${TOKEN_FILE}`);
  }
  return { port: Number(process.env.WS_PORT ?? DEFAULT_PORT), token };
}
