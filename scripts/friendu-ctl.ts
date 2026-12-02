// A small command line over the agent API's HTTP endpoints, for an agent that runs shell
// commands (or a person testing). The bot must be running with the agent API on
// (REPLY_PROVIDER=agent or AGENT_API=on).
//
//   ./ctl wait [--timeout S]                     next turn, with what was said since last time
//   ./ctl say "text" [--turn N] [--then-wait] [--timeout S]
//   ./ctl pass N [--then-wait] [--timeout S]
//   ./ctl history [--since SEQ]
//   ./ctl stop [--say-id N]                      cut the bot off (everything, or one say)
//   add --json to any of them for the raw response
// ./ctl (the repo root's wrapper) is `pnpm exec tsx scripts/friendu-ctl.ts`; both keep the
// output and exit code clean, unlike `pnpm -s ctl` under pnpm 11.
//
// The bot remembers this client's cursor between calls (for `ctl`, every call is the same
// client), so `wait` never hands back a turn twice. Exit code 2 = wait timed out, no turn.
import { parseArgs } from 'node:util';
import { clientSettings } from '../src/agent-token.js';
import { eventLines } from '../src/agent-format.js';
import type { BrokerEvent } from '../src/broker.js';
import type { WaitResult } from '../src/ws.js';

const { values: flags, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    turn: { type: 'string' },
    'then-wait': { type: 'boolean', default: false },
    timeout: { type: 'string' },
    since: { type: 'string' },
    'say-id': { type: 'string' },
    json: { type: 'boolean', default: false },
  },
});
const [command, ...rest] = positionals;

const int = (name: string, value: string | undefined): number | undefined => {
  if (value === undefined) return undefined;
  if (!/^\d+$/.test(value)) fail(`${name} must be a whole number, got ${JSON.stringify(value)}`);
  return Number(value);
};
function fail(message: string): never {
  console.error(`friendu-ctl: ${message}`);
  process.exit(1);
}

const timeoutS = int('--timeout', flags.timeout);
const wait = { ...(timeoutS !== undefined && { timeout_ms: timeoutS * 1000 }) };

let path: string;
let body: Record<string, unknown>;
switch (command) {
  case 'wait':
    [path, body] = ['/wait_for_turn', wait];
    break;
  case 'say': {
    const text = rest.join(' ').trim();
    if (!text) fail('say needs the text to speak');
    [path, body] = ['/say', { text, turn_id: int('--turn', flags.turn), then_wait: flags['then-wait'], ...wait }];
    break;
  }
  case 'pass':
    [path, body] = ['/pass', { turn_id: int('turn id', rest[0]) ?? fail('pass needs a turn id'), then_wait: flags['then-wait'], ...wait }];
    break;
  case 'history':
    [path, body] = ['/get_history', { since_seq: int('--since', flags.since) }];
    break;
  case 'stop':
    [path, body] = ['/stop', { say_id: int('--say-id', flags['say-id']) }];
    break;
  default:
    fail('usage: ctl wait | say "text" [--turn N] [--then-wait] | pass N [--then-wait] | history [--since SEQ] | stop [--say-id N]  [--json]');
}

let settings: { port: number; token: string };
try {
  settings = clientSettings();
} catch (err) {
  fail((err as Error).message);
}
let res: Response;
try {
  res = await fetch(`http://127.0.0.1:${settings.port}${path}`, {
    method: 'POST',
    headers: { authorization: `Bearer ${settings.token}`, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
} catch (err) {
  fail(`bot not reachable on 127.0.0.1:${settings.port} (is it running with the agent API on?): ${(err as Error).message}`);
}
const result = (await res.json()) as Record<string, any>;

if (flags.json) console.log(JSON.stringify(result, null, 2));
if (!result.ok) {
  if (!flags.json) console.error(`friendu-ctl: ${result.error}`);
  process.exit(1);
}

function printWait(w: WaitResult): void {
  if (flags.json) return;
  for (const line of eventLines(w.events)) console.log(line);
  console.log(
    w.turn
      ? `TURN ${w.turn.turn_id} (${w.turn.lane}, ${w.turn.reason}, ${w.turn.status}): answer with  ctl say "..." --turn ${w.turn.turn_id} --then-wait  or  ctl pass ${w.turn.turn_id}`
      : 'NO TURN (timed out; run wait again)',
  );
}

let waited: WaitResult | undefined;
if (command === 'wait') waited = result as WaitResult;
else if (result.next) waited = result.next as WaitResult;
if (!flags.json && (command === 'say' || command === 'pass')) {
  console.log(command === 'say' ? `said (say ${result.say_id}, ${result.delivered})` : 'passed');
}
if (!flags.json && command === 'history') for (const line of eventLines(result.events as BrokerEvent[])) console.log(line);
if (!flags.json && command === 'stop') {
  const stopped = result.stopped as number[];
  console.log(stopped.length ? `stopped say ${stopped.join(', ')}` : 'nothing was playing');
}
if (waited) {
  printWait(waited);
  if (!waited.turn) process.exit(2);
}
