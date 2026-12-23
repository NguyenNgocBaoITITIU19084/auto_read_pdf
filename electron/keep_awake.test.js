const test = require('node:test');
const assert = require('node:assert/strict');
const { createKeepAwake } = require('./keep_awake');

test('the computer is kept awake exactly while Zalo is followed', () => {
  const calls = [];
  const keepAwake = createKeepAwake({
    // 0 is a valid id
    powerSaveBlocker: { start: (type) => { calls.push(type); return 0; }, stop: (id) => calls.push(`stop ${id}`) },
  });
  keepAwake.update({ status: 'disconnected' });
  assert.deepEqual(calls, []);
  keepAwake.update({ status: 'connected' });
  keepAwake.update({ status: 'disconnected', reconnecting: true });
  keepAwake.update({ status: 'connected' });
  assert.deepEqual(calls, ['prevent-app-suspension']);
  keepAwake.update({ status: 'disconnected', reconnecting: false });
  keepAwake.update({ status: 'error' });
  assert.deepEqual(calls, ['prevent-app-suspension', 'stop 0']);
});
