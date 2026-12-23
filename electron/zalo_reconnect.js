// When and how to bring a lost Zalo connection back. No Zalo calls here: the bridge passes in `connect`.
const DELAYS_MS = [2000, 5000, 15000, 30000, 60000, 120000, 300000];
// A connection has to live this long before it counts as good again. Zalo sometimes accepts the socket and
// closes it right away; resetting on "opened" would log in every two seconds forever.
const STABLE_MS = 60000;
// How often in a row Zalo may refuse the saved login before we ask for a new QR scan.
const MAX_REFUSALS = 3;

const CHECK_MS = 30000;
const SILENT_MS = 90000;
const OPEN_TIMEOUT_MS = 20000;

/**
 * What a closed socket means:
 * 'kicked'  the session is used elsewhere: coming back would fight the other device
 * 'lost'    network, server restart, 3003 (Zalo's own client retries it too: if the session really was taken over,
 *           the next login is refused and that ends it)... Also 3000 NOT_AUTHENTICATED right after opening: the same saved session
 *           has been seen to work again later, so that is no reason to ask for a new QR scan.
 */
function closeKind(code, reason) {
  if (code === 3000) return /NOT_AUTHENTICATED/i.test(String(reason || '')) ? 'lost' : 'kicked';
  return 'lost';
}

/** 'refused': zca-js throws its own error when Zalo answers but does not accept the saved login; anything else is the network or a server error. */
function loginErrorKind(err) {
  return err?.name === 'ZcaApiError' && !/^Failed to fetch/i.test(err.message || '') ? 'refused' : 'lost';
}

function withTimeout(promise, ms, message) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

function createReconnector({ connect, random = Math.random }) {
  let timer = null;
  let stableTimer = null;
  let attempts = 0;
  let refusals = 0;

  function clear() {
    clearTimeout(timer);
    clearTimeout(stableTimer);
    timer = null;
    stableTimer = null;
  }

  return {
    /** The connection failed or was lost. Returns false when it is no use trying again. */
    failed(kind) {
      clear();
      if (kind === 'refused') refusals += 1;
      if (kind === 'kicked' || refusals >= MAX_REFUSALS) {
        attempts = 0;
        refusals = 0;
        return false;
      }
      const base = DELAYS_MS[Math.min(attempts, DELAYS_MS.length - 1)];
      attempts += 1;
      timer = setTimeout(() => {
        timer = null;
        connect();
      }, Math.round(base * (0.8 + random() * 0.4)));
      return true;
    },
    opened() {
      clear();
      stableTimer = setTimeout(() => {
        attempts = 0;
        refusals = 0;
      }, STABLE_MS);
    },
    /** Try at once if a retry is waiting (the computer just woke up). */
    retryNow() {
      if (!timer) return;
      clear();
      attempts = 0;
      connect();
    },
    cancel() {
      clear();
      attempts = 0;
      refusals = 0;
    },
    get waiting() {
      return timer !== null;
    },
  };
}

/**
 * Close a socket that looks open but is dead (sleep, Wi-Fi change): the system may not report it for hours.
 * Closing it makes the listener report `closed`, which starts the normal reconnect.
 * Silence only counts once this very socket has answered a ping, so a server that never answers is left alone.
 */
function watchSocket(ws, { onDead }) {
  let lastSeen = Date.now();
  let answersPings = false;
  let probe = null;
  const kill = (why) => {
    stop();
    onDead(why);
    ws.terminate();
  };
  const ping = () => {
    try {
      if (ws.readyState === 1) ws.ping();
    } catch (e) {}
  };
  const openTimer = setTimeout(() => kill('không mở được'), OPEN_TIMEOUT_MS);
  const interval = setInterval(() => {
    if (answersPings && Date.now() - lastSeen > SILENT_MS) kill('không còn phản hồi');
    else ping();
  }, CHECK_MS);
  function stop() {
    clearTimeout(openTimer);
    clearTimeout(probe);
    clearInterval(interval);
  }
  const seen = () => {
    lastSeen = Date.now();
    clearTimeout(probe);
    probe = null;
  };
  ws.on('open', () => {
    clearTimeout(openTimer);
    seen();
    ping();
  });
  ws.on('message', seen);
  ws.on('pong', () => {
    answersPings = true;
    seen();
  });
  ws.on('close', stop);
  return {
    stop,
    /** After sleep: the socket has to show a sign of life soon. */
    checkNow(ms = 10000) {
      if (ws.readyState !== 1 || probe) return;
      probe = setTimeout(() => kill('không phản hồi sau khi máy ngủ dậy'), ms);
      ping();
    },
  };
}

module.exports = { createReconnector, watchSocket, closeKind, loginErrorKind, withTimeout };
