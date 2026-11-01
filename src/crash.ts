import { writeSync } from 'node:fs';
import { inspect } from 'node:util';

// Last-resort logging for errors nothing else caught. Written straight to fd 2: onnxruntime
// (Kokoro, in tts.ts's worker) aborts the process (libc++abi) if it exits mid-inference, and an
// async stderr write queued before that abort would be lost, hiding the real error behind it.

const logNow = (label: string, err: unknown) => {
  try {
    writeSync(2, `[${label}] ${err instanceof Error ? (err.stack ?? err.message) : inspect(err)}\n`);
  } catch {
    // stderr is gone too; nothing left to tell.
  }
};

/**
 * A stray rejection is logged and the bot carries on; an uncaught exception is fatal (in a
 * worker thread, to that thread only). Also used by tts-worker.ts after importing kokoro-js: its
 * phonemizer (Emscripten) registers handlers on import that rethrow every rejection and
 * exception, which would make any stray rejection fatal (with no useful log), so those are
 * replaced here.
 */
export function installCrashHandlers(): void {
  process.removeAllListeners('unhandledRejection');
  process.removeAllListeners('uncaughtException');
  process.on('unhandledRejection', (reason) => logNow('unhandled rejection', reason));
  process.on('uncaughtException', (err) => {
    // Emscripten's way of unwinding after its exit(); the handler we replaced swallowed it too.
    if (err?.name === 'ExitStatus') return;
    logNow('uncaught exception, exiting', err);
    process.exit(1);
  });
}
