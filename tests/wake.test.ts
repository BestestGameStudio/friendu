process.env.DISCORD_TOKEN ??= 'test';
process.env.WAKE_WORDS = 'friendu,friend you,friend u,frendu';
import test from 'node:test';
import assert from 'node:assert/strict';

const { isWakeOnly, mentionsBot } = await import('../src/conversation.js');

const POSITIVE = [
  'friendu',                            // exact
  'hey Friendu what is up',             // exact with casing/punctuation
  'friend you there',                   // spaced variant
  'friend u',                           // spaced variant
  'frendu',                             // listed variant
  'frindu',                             // one deletion from friendu
  'friendyou',                          // joined spaced variant
  'frienduy',                           // one insertion
  'frendo',                             // one substitution from frendu
  'what did friendu say earlier',       // mid-sentence
  'friend-u',                           // hyphenated
];

const NEGATIVE = [
  'hey what is up',                     // unrelated speech
  'my friend is here',                  // blocklisted near-miss
  'friends coming over',                // blocklisted near-miss
  'friendship goals',                   // longer ordinary word
  'french toast',                       // unrelated
  'free stuff',                         // short, below fuzzy length
  'frenemies',                          // ordinary word, distance > 1
  'friendly fire',                      // distance 2 from friendu
  'fr',                                 // too short
];

test('wake variants trigger', () => {
  for (const text of POSITIVE) assert.ok(mentionsBot(text), `should trigger: "${text}"`);
});

test('ordinary speech does not trigger', () => {
  for (const text of NEGATIVE) assert.ok(!mentionsBot(text), `should not trigger: "${text}"`);
});

test('name-only utterances wait for the follow-up', () => {
  for (const text of ['Friendu.', 'Friendu?', 'hey friendu', 'friend you', 'okay, frendu']) {
    assert.ok(isWakeOnly(text), `should be name-only: "${text}"`);
  }
  for (const text of ['friendu what time is it', 'hey friendu how are you', 'hello there', 'my friend']) {
    assert.ok(!isWakeOnly(text), `should not be name-only: "${text}"`);
  }
});
