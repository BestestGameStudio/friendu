import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { test } from 'node:test';
import prism from 'prism-media';

// Crash regression: the pure-WASM opusscript decoder aborted on malformed packets and then threw
// "memory access out of bounds" for every later decoder, killing the bot mid-call. The native
// @discordjs/opus backend must be the one prism picks, and must survive garbage input.
test('prism uses the native opus backend', () => {
  const d = new prism.opus.Decoder({ rate: 48_000, channels: 2, frameSize: 960 });
  const name = (d as unknown as { encoder: { constructor: { name: string } } }).encoder.constructor.name;
  assert.equal(name, 'OpusEncoder'); // opusscript's class is OpusScript
  d.destroy();
});

test('decoders keep working after malformed packets', () => {
  for (let i = 0; i < 100; i++) {
    const d = new prism.opus.Decoder({ rate: 48_000, channels: 2, frameSize: 960 });
    d.on('error', () => {});
    d.on('data', () => {});
    for (let j = 0; j < 10; j++) d.write(randomBytes(20 + ((i * 7 + j) % 150)));
    d.end();
    d.destroy();
  }
  const fresh = new prism.opus.Decoder({ rate: 48_000, channels: 2, frameSize: 960 });
  fresh.destroy();
});
