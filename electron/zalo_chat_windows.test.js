const test = require('node:test');
const assert = require('node:assert/strict');
const { raiseIncomingChat } = require('./zalo_chat_windows');

const incoming = { message: { direction: 'in', thread_id: '42' } };

function chat({ destroyed = false, focused = false, minimized = false, visible = true } = {}) {
  const calls = [];
  return {
    calls,
    isDestroyed: () => destroyed,
    isFocused: () => focused,
    isMinimized: () => minimized,
    isVisible: () => visible,
    restore: () => calls.push('restore'),
    showInactive: () => calls.push('showInactive'),
    moveTop: () => calls.push('moveTop'),
    flashFrame: (on) => calls.push(['flash', on]),
  };
}

test('raises only the matching background chat without taking keyboard focus', () => {
  const target = chat();
  const other = chat();
  raiseIncomingChat(new Map([['41', other], ['42', target]]), incoming);
  assert.deepEqual(target.calls, ['moveTop', ['flash', true]]);
  assert.deepEqual(other.calls, []);
});

test('restores minimized chats and reveals hidden windows', () => {
  const target = chat({ minimized: true, visible: false });
  raiseIncomingChat(new Map([['42', target]]), incoming);
  assert.deepEqual(target.calls, ['restore', 'showInactive', 'moveTop', ['flash', true]]);
});

test('ignores focused or closed chats and events other than fresh incoming messages', () => {
  for (const target of [chat({ focused: true }), chat({ destroyed: true })]) {
    raiseIncomingChat(new Map([['42', target]]), incoming);
    assert.deepEqual(target.calls, []);
  }
  const target = chat();
  const windows = new Map([['42', target]]);
  for (const event of [
    { message: { direction: 'out', thread_id: '42' } },
    { message: { direction: 'in', thread_id: '99' } },
    { reaction: true, conversation: { thread_id: '42' } },
    { ...incoming, duplicate: true }, { ...incoming, updated: true },
    { ...incoming, history: true }, { ...incoming, recall: true },
    { ...incoming, conversation: { hidden: 1 } },
  ]) raiseIncomingChat(windows, event);
  assert.deepEqual(target.calls, []);
  assert.equal(windows.size, 1);
});
