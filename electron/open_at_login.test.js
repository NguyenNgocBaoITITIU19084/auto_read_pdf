const test = require('node:test');
const assert = require('node:assert/strict');
const { createOpenAtLogin } = require('./open_at_login');

function fakeApp(initial = {}) {
  const calls = [];
  let state = { openAtLogin: false, ...initial };
  return {
    calls,
    getLoginItemSettings: (o) => { calls.push(['get', o]); return state; },
    setLoginItemSettings: (o) => { calls.push(['set', o]); state = { openAtLogin: o.openAtLogin, executableWillLaunchAtLogin: o.openAtLogin }; },
  };
}

test('turns on and off, and reports what the system says', () => {
  const o = createOpenAtLogin({ app: fakeApp(), platform: 'win32', isDev: false });
  assert.deepEqual(o.get(), { supported: true, enabled: false });
  assert.deepEqual(o.set(true), { supported: true, enabled: true });
  assert.deepEqual(o.set(false), { supported: true, enabled: false });
});

test('an entry switched off in Task Manager shows as off', () => {
  const app = fakeApp({ openAtLogin: true, executableWillLaunchAtLogin: false });
  assert.equal(createOpenAtLogin({ app, platform: 'win32', isDev: false }).get().enabled, false);
});

test('the portable build registers its own file, not the temporary copy', () => {
  const app = fakeApp();
  createOpenAtLogin({ app, platform: 'win32', isDev: false, portableExe: 'D:\\App\\a.exe' }).set(true);
  assert.ok(app.calls.every(([, o]) => o.path === 'D:\\App\\a.exe'));
});

test('development never touches the login items', () => {
  const app = fakeApp();
  assert.deepEqual(createOpenAtLogin({ app, platform: 'darwin', isDev: true }).set(true), { supported: false, enabled: false });
  assert.equal(app.calls.length, 0);
});
