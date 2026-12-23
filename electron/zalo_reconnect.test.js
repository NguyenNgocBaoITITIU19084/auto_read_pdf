const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const { EventEmitter, once } = require('node:events');
const { WebSocket, WebSocketServer } = require('ws');
const { createReconnector, watchSocket, closeKind, loginErrorKind } = require('./zalo_reconnect');
const { createZaloBridge } = require('./zalo_bridge');

const flush = async () => {
  for (let i = 0; i < 40; i += 1) await new Promise((r) => setImmediate(r));
};
const refusedError = () => Object.assign(new Error('Đăng nhập thất bại'), { name: 'ZcaApiError' });

test('close codes and login errors are told apart', () => {
  assert.equal(closeKind(1006, ''), 'lost');
  assert.equal(closeKind(1000, 'NORMAL_CLOSURE'), 'lost');
  assert.equal(closeKind(3000, 'NOT_AUTHENTICATED'), 'lost');
  assert.equal(closeKind(3000, ''), 'kicked');
  assert.equal(closeKind(3003, 'KICKOUT_BY_WORKER'), 'lost');
  assert.equal(loginErrorKind(new TypeError('fetch failed')), 'lost');
  assert.equal(loginErrorKind(refusedError()), 'refused');
  assert.equal(loginErrorKind(Object.assign(new Error('Failed to fetch login info: Bad Gateway'), { name: 'ZcaApiError' })), 'lost');
});

test('retries slow down, and only a connection that lasts resets them', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let n = 0;
  const r = createReconnector({ connect: () => { n += 1; }, random: () => 0.5 });
  r.failed('lost');
  t.mock.timers.tick(2000);
  assert.equal(n, 1);
  r.opened(); // opened, then closed right away
  r.failed('lost');
  t.mock.timers.tick(2000);
  assert.equal(n, 1);
  t.mock.timers.tick(3000);
  assert.equal(n, 2);
  r.opened();
  t.mock.timers.tick(60000);
  r.failed('lost');
  t.mock.timers.tick(2000);
  assert.equal(n, 3);
  for (let i = 0; i < 20; i += 1) {
    assert.equal(r.failed('lost'), true); // a long outage is never given up
    t.mock.timers.tick(300000);
  }
  assert.equal(n, 23);
});

test('a refused login is tried a few times, a kicked session not at all', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const r = createReconnector({ connect() {} });
  assert.deepEqual([r.failed('refused'), r.failed('refused'), r.failed('refused')], [true, true, false]);
  assert.equal(r.waiting, false);
  assert.equal(r.failed('kicked'), false);
});

function setup(t, { login, backend = {} }) {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'] });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zalo-reconnect-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, 'zalo-session.json'), JSON.stringify({ cookie: [], imei: 'i', userAgent: 'u' }));
  const seen = { logins: 0, apis: [], sessions: [], friends: 0, notices: [] };
  const makeApi = () => {
    const listener = new EventEmitter();
    listener.start = () => {};
    listener.stop = () => listener.emit('closed', 1000, '');
    const api = {
      listener,
      getOwnId: () => 'u1',
      fetchAccountInfo: async () => ({ profile: { displayName: 'Bảo', avatar: 'a' } }),
      getAllFriends: async () => { seen.friends += 1; return []; },
    };
    seen.apis.push(api);
    return api;
  };
  class FakeZalo {
    async login() {
      seen.logins += 1;
      return login ? login(seen.logins, makeApi) : makeApi();
    }
  }
  class Notification {
    constructor(o) { seen.notices.push(o); }
    on() {}
    show() {}
    static isSupported() { return true; }
  }
  const bridge = createZaloBridge({
    userDataDir: dir,
    backendRequest: async (method, url, body) => {
      if (method === 'POST' && url.endsWith('/session')) seen.sessions.push(body);
      return backend[`${method} ${url}`] || {};
    },
    sendToRenderer() {}, showMainWindow() {}, isAppFocused: () => false, Notification, log() {}, ZaloClass: FakeZalo,
  });
  t.after(() => bridge.stop());
  const pass = async (ms) => { t.mock.timers.tick(ms); await flush(); };
  return { bridge, seen, pass, last: () => seen.apis.at(-1).listener };
}

test('a lost connection comes back by itself, without fetching the contacts again', async (t) => {
  const { bridge, seen, pass, last } = setup(t, {});
  const restoring = bridge.restoreSession();
  await flush();
  await restoring;
  last().emit('connected');
  await flush();
  assert.equal(seen.friends, 1);

  last().emit('closed', 1006, '');
  await flush();
  const lost = bridge.getState();
  assert.equal(lost.status, 'disconnected');
  assert.equal(lost.reconnecting, true);
  assert.equal(lost.uid, 'u1');
  assert.equal(bridge.isTracking(), true);

  await pass(2400);
  last().emit('connected');
  await flush();
  assert.equal(seen.logins, 2);
  assert.equal(bridge.getState().status, 'connected');
  assert.equal(bridge.getState().lastError, '');
  assert.equal(seen.friends, 1);
  assert.equal(seen.notices.length, 0);
});

test('a session taken over elsewhere is left alone and the user is told', async (t) => {
  const { bridge, seen, pass, last } = setup(t, {});
  await bridge.restoreSession();
  last().emit('connected');
  last().emit('closed', 3000, 'DUPLICATE');
  await flush();
  await pass(600000);
  assert.equal(seen.logins, 1);
  assert.equal(bridge.isTracking(), false);
  assert.match(bridge.getState().lastError, /nơi khác/);
  assert.equal(seen.notices.length, 1);
});

test('Zalo closing the socket as NOT_AUTHENTICATED again and again never ends in a QR scan', async (t) => {
  const { bridge, seen, pass, last } = setup(t, {});
  await bridge.restoreSession();
  for (let i = 0; i < 6; i += 1) {
    last().emit('connected');
    last().emit('closed', 3000, 'NOT_AUTHENTICATED');
    await flush();
    assert.equal(bridge.getState().reconnecting, true);
    await pass(360000);
  }
  assert.equal(seen.logins, 7);
  assert.equal(bridge.getState().uid, 'u1');
});

test('starting without a network keeps the account and retries', async (t) => {
  const { bridge, seen, pass } = setup(t, {
    login: (n, makeApi) => { if (n < 3) throw new TypeError('fetch failed'); return makeApi(); },
    backend: { 'GET /api/v1/zalo/session': { uid: 'u1', display_name: 'Bảo' } },
  });
  await bridge.restoreSession();
  assert.equal(bridge.getState().uid, 'u1');
  assert.ok(seen.sessions.every((s) => s.uid === 'u1'));
  await pass(2400);
  await pass(6000);
  assert.equal(seen.logins, 3);
  assert.equal(bridge.getState().status, 'connected');
});

test('a session Zalo keeps refusing ends in asking for the QR code', async (t) => {
  const { bridge, seen, pass } = setup(t, { login: () => { throw refusedError(); } });
  await bridge.restoreSession();
  assert.equal(bridge.getState().reconnecting, true);
  await pass(2400);
  await pass(6000);
  await pass(600000);
  assert.equal(seen.logins, 3);
  assert.match(bridge.getState().lastError, /hết hạn/);
});

test('logging out stops the retries, also one that is already running', async (t) => {
  let release;
  const { bridge, seen, pass, last } = setup(t, {
    login: (n, makeApi) => (n === 2 ? new Promise((r) => { release = () => r(makeApi()); }) : makeApi()),
  });
  await bridge.restoreSession();
  last().emit('connected');
  last().emit('closed', 1006, '');
  await flush();
  await pass(2400);
  await bridge.logout();
  release();
  await flush();
  await pass(600000);
  assert.equal(seen.logins, 2);
  assert.equal(bridge.getState().status, 'disconnected');
  assert.equal(bridge.isTracking(), false);
});

test('waking up reconnects at once instead of waiting for the next retry', async (t) => {
  const { bridge, seen } = setup(t, { login: () => { throw new TypeError('fetch failed'); } });
  await bridge.restoreSession();
  bridge.checkConnection();
  await flush();
  assert.equal(seen.logins, 2);
});

test('a socket that went dead without closing is closed; a live one is kept', async (t) => {
  const server = new WebSocketServer({ port: 0 });
  await once(server, 'listening');
  // A proxy that can stop passing data on while every connection stays open, as after a Wi-Fi change
  let frozen = false;
  const sockets = [];
  const proxy = net.createServer((c) => {
    const up = net.connect(server.address().port, '127.0.0.1');
    sockets.push(c, up);
    c.on('data', (d) => frozen || up.write(d));
    up.on('data', (d) => frozen || c.write(d));
    c.on('error', () => {});
    up.on('error', () => {});
  }).listen(0);
  await once(proxy, 'listening');
  t.after(() => { sockets.forEach((s) => s.destroy()); proxy.close(); server.close(); });

  const ws = new WebSocket(`ws://127.0.0.1:${proxy.address().port}`);
  ws.on('error', () => {});
  const dead = [];
  const watch = watchSocket(ws, { onDead: (why) => dead.push(why) });
  await once(ws, 'open');
  watch.checkNow(150);
  await new Promise((r) => setTimeout(r, 300));
  assert.deepEqual(dead, []);

  frozen = true;
  watch.checkNow(150);
  const [code] = await once(ws, 'close');
  assert.equal(code, 1006);
  assert.equal(dead.length, 1);
});

test('silence only counts on a socket that has answered a ping', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'] });
  const fake = () => Object.assign(new EventEmitter(), { readyState: 1, ping() {}, killed: 0, terminate() { this.killed += 1; } });
  const mute = fake();
  const answered = fake();
  for (const ws of [mute, answered]) {
    watchSocket(ws, { onDead() {} });
    ws.emit('open');
  }
  answered.emit('pong');
  t.mock.timers.tick(600000);
  assert.equal(mute.killed, 0);
  assert.equal(answered.killed, 1);
});
