process.env.DISCORD_TOKEN ??= 'test';
import test from 'node:test';
import assert from 'node:assert/strict';

const { parseLine } = await import('../src/stdio.js');

test('protocol 2 commands', () => {
  assert.deepEqual(parseLine('{"type":"say","turn_id":3,"text":" Hi there. "}'), { type: 'say', turn_id: 3, text: 'Hi there.' });
  assert.deepEqual(parseLine('{"type":"say","turn_id":"3","text":"x","if_stale":"drop"}'), {
    type: 'say',
    turn_id: 3,
    text: 'x',
    if_stale: 'drop',
  });
  assert.deepEqual(parseLine('{"type":"say","session":"g1","text":"Unprompted."}'), {
    type: 'say',
    turn_id: undefined,
    text: 'Unprompted.',
    session: 'g1',
  });
  assert.deepEqual(parseLine('{"type":"pass","turn_id":4}'), { type: 'pass', turn_id: 4 });
  assert.deepEqual(parseLine('{"type":"get_history","since_seq":10}'), { type: 'get_history', since_seq: 10 });
  assert.deepEqual(parseLine('{"type":"get_history"}'), { type: 'get_history', since_seq: 0 });
  assert.deepEqual(parseLine('{"type":"stop"}'), { type: 'stop' });
  assert.deepEqual(parseLine('{"type":"stop","say_id":3,"session":"g1"}'), { type: 'stop', say_id: 3, session: 'g1' });
  // A pasted protocol frame keeps working.
  assert.deepEqual(parseLine('FRIENDU_IO {"type":"pass","turn_id":1}'), { type: 'pass', turn_id: 1 });
});

test('post command', () => {
  assert.deepEqual(parseLine('{"type":"post","channel":" #general ","text":" Hello all. "}'), { type: 'post', channel: '#general', text: 'Hello all.' });
  assert.deepEqual(parseLine('{"type":"post","channel":"general","files":["https://x.test/a.gif"]}'), {
    type: 'post',
    channel: 'general',
    text: '',
    files: ['https://x.test/a.gif'],
  });
  assert.ok('error' in parseLine('{"type":"post","channel":"general","files":"a.gif"}'));
  assert.deepEqual(parseLine('{"type":"post","channel":"general","gif":"jensen huang"}'), { type: 'post', channel: 'general', text: '', gif: 'jensen huang' });
  assert.ok('error' in parseLine('{"type":"post","channel":"general","gif":"  "}'));
  assert.ok('error' in parseLine('{"type":"post","channel":"general"}'));
  assert.ok('error' in parseLine('{"type":"post","text":"no channel"}'));
  assert.ok('error' in parseLine('{"type":"post","channel":"general","text":"  "}'));
});

test('legacy and plain-text replies', () => {
  assert.deepEqual(parseLine('{"id":1,"reply":"Bubbles."}'), { type: 'say', turn_id: 1, text: 'Bubbles.' });
  assert.deepEqual(parseLine('{"id":"7","reply":"Bubbles."}'), { type: 'say', turn_id: 7, text: 'Bubbles.' });
  assert.deepEqual(parseLine('{"reply":"Bubbles."}'), { type: 'say', turn_id: undefined, text: 'Bubbles.' });
  assert.deepEqual(parseLine('  name him Bubbles  '), { type: 'say', text: 'name him Bubbles' });
});

test('rejected lines say why; blank lines are skipped silently', () => {
  const error = (line: string) => {
    const r = parseLine(line);
    assert.ok('error' in r, `should reject: ${line}`);
    return r.error;
  };
  assert.equal(error('   '), '');
  assert.match(error('{"type":"say","turn_id":1,'), /invalid JSON/);
  assert.match(error('"reply": "hi"'), /fragment/);
  assert.match(error('}'), /fragment/);
  assert.match(error('{"type":"say","turn_id":1}'), /"text"/);
  assert.match(error('{"type":"say","turn_id":1.5,"text":"x"}'), /turn_id/);
  assert.match(error('{"type":"say","text":"x","if_stale":"later"}'), /if_stale/);
  assert.match(error('{"type":"pass"}'), /turn_id/);
  assert.match(error('{"type":"stop","say_id":"x"}'), /say_id/);
  assert.match(error('{"type":"dance"}'), /unknown "type"/);
  assert.match(error('{"id":1,"reply":""}'), /reply/);
  assert.match(error('{"id":"one","reply":"x"}'), /"id"/);
  assert.match(error('[1,2]'), /fragment/);
});
