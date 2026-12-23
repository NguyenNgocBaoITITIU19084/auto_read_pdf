const {
  app,
  BrowserWindow,
  Menu,
  Notification,
  Tray,
  clipboard,
  dialog,
  ipcMain,
  nativeImage,
  nativeTheme,
  net,
  powerMonitor,
  powerSaveBlocker,
  shell,
  systemPreferences,
} = require('electron');
const os = require('os');
const path = require('path');
const fs = require('fs');
const { fileURLToPath } = require('url');
const { backend, backendRequest, BACKEND_ORIGIN } = require('./py_manager');
const { createTrayIcon, createAppIcon } = require('./tray_icon');
const updater = require('./updater');
const { createNotifier } = require('./notifier');
const { setupWindowsToasts } = require('./win_toast');
const { createZaloBridge } = require('./zalo_bridge');
const { createKeepAwake } = require('./keep_awake');
const { createOpenAtLogin } = require('./open_at_login');
const { raiseIncomingChat } = require('./zalo_chat_windows');

const APP_NAME = 'Auto Read PDF Pro';
const isDev = process.env.NODE_ENV === 'development' || !app.isPackaged;
const DEV_URL = 'http://localhost:5173';
const DIST_DIR = path.join(__dirname, '..', 'frontend', 'dist');
const INDEX_HTML = path.join(DIST_DIR, 'index.html');
const SPLASH_HTML = path.join(__dirname, 'splash.html');

let mainWindow = null;
let tray = null;
let isQuitting = false;
let backendStopped = false;
let autoSyncActive = false;
let autoSyncSetByRenderer = false;
let trayHintShown = false;
let windowReadyToShow = false;
let page = 'none'; // 'splash' | 'ui'
let splashReady = false;
let lastStatus = { state: 'starting', message: 'Đang khởi động...' };
let backendStopPromise = null;
let updateStatus = updater.getStatus();

// Popups for changes found by the background auto-sync (vessel times, container events)
const notifier = createNotifier({
  backendRequest,
  Notification,
  showMainWindow: () => showMainWindow(),
  sendToRenderer: (channel, payload) => sendToRenderer(channel, payload),
  isAppFocused: () => !!(mainWindow && !mainWindow.isDestroyed() && mainWindow.isVisible() && !mainWindow.isMinimized() && mainWindow.isFocused()),
  log: (msg) => backend.info(`[Notifier] ${msg}`),
});

const keepAwake = createKeepAwake({ powerSaveBlocker, log: (msg) => backend.info(`[Power] ${msg}`) });
const zaloBridge = createZaloBridge({
  userDataDir: app.getPath('userData'),
  backendRequest,
  backendOrigin: BACKEND_ORIGIN,
  sendToRenderer: (channel, payload) => {
    if (channel === 'zalo-status') keepAwake.update(payload);
    sendToRenderer(channel, payload);
  },
  showMainWindow: () => showMainWindow(),
  isAppFocused: () => !!(mainWindow && !mainWindow.isDestroyed() && mainWindow.isVisible() && !mainWindow.isMinimized() && mainWindow.isFocused()),
  Notification,
  log: (msg) => backend.info(`[Zalo] ${msg}`),
});

// "Send my current location" (Zalo chat) on Windows: read the position from Windows' own location service
// instead of Chromium's network provider, which needs a Google API key we don't have. Must be set before ready.
// macOS is left out on purpose: Electron never asks macOS for location permission, so it cannot work there.
if (process.platform === 'win32') {
  app.commandLine.appendSwitch(
    'enable-features',
    'WinrtGeolocationImplementation,LocationProviderManager:LocationProviderManagerMode/PlatformOnly'
  );
}

// ---------------------------------------------------------------------------
// Single instance: a second launch focuses the existing window (no 2nd backend)
// ---------------------------------------------------------------------------
if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => showMainWindow());
  app.whenReady().then(onReady);
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
function isHttpUrl(url) {
  try {
    const p = new URL(url);
    return p.protocol === 'http:' || p.protocol === 'https:';
  } catch (e) {
    return false;
  }
}

function isAppUrl(url) {
  try {
    const p = new URL(url);
    if (isDev && p.origin === new URL(DEV_URL).origin) return true;
    if (p.protocol === 'file:') {
      const fp = path.normalize(fileURLToPath(p));
      return fp === SPLASH_HTML || fp.startsWith(DIST_DIR + path.sep);
    }
  } catch (e) {}
  return false;
}

function isFromMainWindow(event) {
  return !!mainWindow && !mainWindow.isDestroyed() && event.sender === mainWindow.webContents;
}

// Zalo chat pop-out windows, keyed by thread id: one window per conversation.
const chatWindows = new Map();
// Events a pop-out needs to stay live. Not zalo-open-thread: that steers the main window only.
const CHAT_WINDOW_CHANNELS = new Set(['zalo-status', 'zalo-message-received']);

function isFromChatWindow(event) {
  for (const w of chatWindows.values()) {
    if (!w.isDestroyed() && event.sender === w.webContents) return true;
  }
  return false;
}

/** Zalo IPC is allowed from the main window and from the chat pop-outs. */
function isFromAppWindow(event) {
  return isFromMainWindow(event) || isFromChatWindow(event);
}

function sendToRenderer(channel, payload) {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send(channel, payload);
  }
  if (CHAT_WINDOW_CHANNELS.has(channel)) {
    for (const w of chatWindows.values()) {
      if (!w.isDestroyed()) w.webContents.send(channel, payload);
    }
    if (channel === 'zalo-message-received') raiseIncomingChat(chatWindows, payload);
  }
}

/** Thread ids that have their own chat window open, so the main list can mark them. */
function openChatWindowIds() {
  return [...chatWindows.entries()].filter(([, w]) => !w.isDestroyed()).map(([id]) => id);
}

function announceChatWindows() {
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('zalo-chat-windows', openChatWindowIds());
}

function openZaloChatWindow(threadId, title) {
  const existing = chatWindows.get(threadId);
  if (existing && !existing.isDestroyed()) {
    if (existing.isMinimized()) existing.restore();
    existing.show();
    existing.focus();
    return;
  }
  const win = new BrowserWindow({
    width: 520,
    height: 760,
    minWidth: 380,
    minHeight: 480,
    title: title ? `Zalo — ${title}` : 'Zalo',
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#020617' : '#f8fafc',
    icon: process.platform === 'darwin' ? undefined : createAppIcon(),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      nodeIntegration: false,
      contextIsolation: true,
    },
  });
  chatWindows.set(threadId, win);
  win.on('focus', () => win.flashFrame(false));
  const wc = win.webContents;
  win.on('closed', () => {
    if (chatWindows.get(threadId) === win) chatWindows.delete(threadId);
    announceChatWindows();
  });
  announceChatWindows();
  // The page sets its own <title>; keep the conversation name instead.
  win.on('page-title-updated', (e) => e.preventDefault());
  wc.setWindowOpenHandler(({ url }) => {
    if (isHttpUrl(url)) shell.openExternal(url).catch(() => {});
    return { action: 'deny' };
  });
  wc.on('will-navigate', (event, url) => {
    if (isAppUrl(url)) return;
    event.preventDefault();
    if (isHttpUrl(url)) shell.openExternal(url).catch(() => {});
  });
  const query = { zaloChat: threadId };
  if (isDev) {
    const u = new URL(DEV_URL);
    u.searchParams.set('zaloChat', threadId);
    win.loadURL(u.toString()).catch(() => {});
  } else {
    win.loadFile(INDEX_HTML, { query }).catch(() => {});
  }
}

// ---------------------------------------------------------------------------
// Window
// ---------------------------------------------------------------------------
function createWindow() {
  windowReadyToShow = false;
  mainWindow = new BrowserWindow({
    width: 1360,
    height: 880,
    minWidth: 1024,
    minHeight: 680,
    title: APP_NAME,
    show: false,
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#020617' : '#f8fafc',
    icon: process.platform === 'darwin' ? undefined : createAppIcon(),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      nodeIntegration: false,
      contextIsolation: true,
    },
  });

  const win = mainWindow;
  const wc = win.webContents;

  win.once('ready-to-show', () => {
    windowReadyToShow = true;
    win.show();
  });

  win.on('close', (event) => {
    if (isQuitting || !keepsRunning()) return;
    event.preventDefault();
    ensureTray();
    hideToBackground(win);
    if (process.platform === 'win32' && tray && !trayHintShown) {
      trayHintShown = true;
      try {
        tray.displayBalloon({
          title: APP_NAME,
          content: 'Ứng dụng vẫn chạy nền để đồng bộ và nhận tin Zalo. Bấm biểu tượng ở khay hệ thống để mở lại.',
        });
      } catch (e) {}
    }
  });

  // Windows: system shutdown / logoff must not be blocked by hide-to-tray
  win.on('session-end', () => {
    isQuitting = true;
  });

  win.on('closed', () => {
    if (mainWindow === win) mainWindow = null;
    page = 'none';
    splashReady = false;
  });

  // Windows focus-loss workaround after native dialogs (alert/confirm/file pickers)
  win.on('focus', () => {
    if (!wc.isDestroyed()) wc.focus();
  });

  // Links: external http(s) → system browser; never open new Electron windows
  wc.setWindowOpenHandler(({ url }) => {
    if (isHttpUrl(url)) shell.openExternal(url).catch(() => {});
    return { action: 'deny' };
  });
  wc.on('will-navigate', (event, url) => {
    if (isAppUrl(url)) return;
    event.preventDefault();
    if (isHttpUrl(url)) shell.openExternal(url).catch(() => {});
  });

  wc.on('context-menu', (_event, params) => buildContextMenu(params));

  wc.on('did-finish-load', () => {
    if (page === 'splash') {
      splashReady = true;
      renderSplash();
    }
  });

  if (backend.state === 'ready') {
    loadUI();
  } else {
    showSplash();
    if (backend.state === 'stopped' || backend.state === 'idle') backend.start();
  }
  return win;
}

/**
 * Stop the packaged backend exactly once. Both the normal quit path and the
 * update installer path go through here: on Windows the NSIS installer cannot
 * overwrite resources/backend_dist while the Python child process is alive.
 */
function stopBackendOnce() {
  if (backendStopPromise) return backendStopPromise;
  destroyTray();
  const timeout = new Promise((r) => setTimeout(r, 5000));
  backendStopPromise = Promise.race([backend.stop(), timeout])
    .catch(() => {})
    .then(() => {
      backendStopped = true;
      backend.stopSync();
    });
  return backendStopPromise;
}

function showMainWindow() {
  if (!app.isReady()) return;
  if (!mainWindow || mainWindow.isDestroyed()) {
    createWindow();
    return;
  }
  if (!windowReadyToShow) return; // first paint pending; ready-to-show will show it
  if (mainWindow.isMinimized()) mainWindow.restore();
  if (!mainWindow.isVisible()) mainWindow.show();
  mainWindow.focus();
}

function showSplash() {
  if (!mainWindow) return;
  page = 'splash';
  splashReady = false;
  mainWindow.loadFile(SPLASH_HTML).catch(() => {});
}

function renderSplash() {
  if (!mainWindow || mainWindow.isDestroyed() || page !== 'splash' || !splashReady) return;
  const s = lastStatus;
  const js =
    s.state === 'failed'
      ? `window.showError && window.showError(${JSON.stringify(s.message || '')}, ${JSON.stringify(backend.logPath)})`
      : `window.setStatus && window.setStatus(${JSON.stringify(s.message || 'Đang khởi động...')})`;
  mainWindow.webContents.executeJavaScript(js).catch(() => {});
}

function loadUI() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  page = 'ui';
  splashReady = false;
  if (isDev) {
    console.log(`[Electron] Loading dev server from: ${DEV_URL}`);
    mainWindow.loadURL(DEV_URL).catch(() => {});
  } else {
    mainWindow.loadFile(INDEX_HTML).catch(() => {});
  }
}

function buildContextMenu(params) {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  const { isEditable, selectionText, editFlags, linkURL } = params;
  const template = [];

  if (isEditable) {
    template.push(
      { role: 'cut', label: 'Cắt', enabled: editFlags.canCut },
      { role: 'copy', label: 'Sao chép', enabled: editFlags.canCopy },
      { role: 'paste', label: 'Dán', enabled: editFlags.canPaste },
      { type: 'separator' },
      { role: 'selectAll', label: 'Chọn tất cả', enabled: editFlags.canSelectAll }
    );
  } else {
    if (selectionText && selectionText.trim()) {
      template.push({ role: 'copy', label: 'Sao chép' });
    }
    // Allow pasting an image/file anywhere (app-level paste listener handles it)
    const formats = clipboard.availableFormats();
    if (formats.some((f) => f.startsWith('image/') || f === 'text/uri-list')) {
      template.push({ label: 'Dán', click: () => mainWindow && mainWindow.webContents.paste() });
    }
  }

  if (linkURL && isHttpUrl(linkURL) && !isAppUrl(linkURL)) {
    if (template.length) template.push({ type: 'separator' });
    template.push(
      { label: 'Mở liên kết trong trình duyệt', click: () => shell.openExternal(linkURL).catch(() => {}) },
      { label: 'Sao chép liên kết', click: () => clipboard.writeText(linkURL) }
    );
  }

  if (isDev) {
    if (template.length) template.push({ type: 'separator' });
    template.push({
      label: 'Inspect Element',
      click: () => mainWindow && mainWindow.webContents.inspectElement(params.x, params.y),
    });
  }

  if (template.length) Menu.buildFromTemplate(template).popup({ window: mainWindow });
}

// ---------------------------------------------------------------------------
// Tray / background auto-sync
// ---------------------------------------------------------------------------
function ensureTray() {
  if (tray && !tray.isDestroyed()) return;
  tray = new Tray(createTrayIcon());
  tray.setToolTip(APP_NAME);
  tray.setContextMenu(
    Menu.buildFromTemplate([
      { label: 'Mở app', click: () => showMainWindow() },
      { label: 'Đồng bộ ngay', click: () => runSyncNow(true) },
      { type: 'separator' },
      {
        label: 'Thoát',
        click: () => {
          isQuitting = true;
          app.quit();
        },
      },
    ])
  );
  if (process.platform !== 'darwin') {
    tray.on('click', () => showMainWindow());
  }
}

function destroyTray() {
  if (tray && !tray.isDestroyed()) tray.destroy();
  tray = null;
}

/** macOS quits the app by itself about two seconds after its last window is hidden with win.hide() (seen on
 *  macOS 27 with Electron 33). Hiding the whole app, like Cmd+H, or minimizing does not trigger that. */
function hideToBackground(win) {
  if (process.platform !== 'darwin') win.hide();
  else if (BrowserWindow.getAllWindows().some((w) => w !== win && w.isVisible())) win.minimize();
  else app.hide();
}

/** Work that has to go on with the window closed: scheduled sync, following Zalo messages. */
function keepsRunning() {
  return autoSyncActive || zaloBridge.isTracking();
}

function setAutoSyncActive(active) {
  autoSyncActive = !!active;
  if (autoSyncActive) {
    ensureTray();
  } else if (!keepsRunning()) {
    // Never leave a hidden window without a way back
    if (mainWindow && !mainWindow.isDestroyed() && !mainWindow.isVisible()) mainWindow.show();
    destroyTray();
  }
}

async function runSyncNow(fromTray = false) {
  try {
    const res = await backendRequest('POST', '/api/v1/scheduler/run-now');
    backend.info(`run-now requested (${fromTray ? 'tray' : 'resume'}): ${res && res.status}`);
    if (fromTray && process.platform === 'win32' && tray && !tray.isDestroyed()) {
      tray.displayBalloon({
        title: APP_NAME,
        content: res && res.status === 'already_running' ? 'Đang đồng bộ, vui lòng đợi.' : 'Đã bắt đầu đồng bộ.',
      });
    }
  } catch (e) {
    backend.info(`run-now failed: ${e.message}`);
  }
}

async function initAutoSyncFlag() {
  try {
    const status = await backendRequest('GET', '/api/v1/scheduler/status');
    if (!autoSyncSetByRenderer && status && typeof status.enabled === 'boolean') {
      setAutoSyncActive(status.enabled);
    }
  } catch (e) {
    backend.info(`Could not read scheduler status: ${e.message}`);
  }
}

/**
 * CPU / RAM of every Electron process (main, renderer, GPU, utility).
 * percentCPUUsage (since the previous getAppMetrics call) is ALREADY a share of the whole machine:
 * measured on an 8-core Mac, one busy core in main reports ~12%, not ~100% — so no division here.
 * That matches the backend's normalized "% of the whole machine". workingSetSize is in KB → bytes.
 */
function collectAppMetrics() {
  const cpuCount = os.cpus().length || 1;
  const processes = app.getAppMetrics().map((m) => ({
    type: m.type,
    pid: m.pid,
    cpuPercent: Math.round(((m.cpu && m.cpu.percentCPUUsage) || 0) * 10) / 10,
    workingSetBytes: ((m.memory && m.memory.workingSetSize) || 0) * 1024,
  }));
  return {
    processes,
    totalCpuPercent: Math.round(processes.reduce((a, p) => a + p.cpuPercent, 0) * 10) / 10,
    totalWorkingSetBytes: processes.reduce((a, p) => a + p.workingSetBytes, 0),
    cpuCount,
  };
}

// ---------------------------------------------------------------------------
// IPC
// ---------------------------------------------------------------------------
function registerIpc() {
  ipcMain.handle('open-external', async (event, url) => {
    if (!isFromMainWindow(event)) throw new Error('Forbidden');
    if (typeof url !== 'string' || !isHttpUrl(url)) throw new Error('Only http/https URLs are allowed');
    await shell.openExternal(url);
  });

  ipcMain.handle('select-folder', async (event, defaultPath) => {
    if (!isFromMainWindow(event)) return null;
    const result = await dialog.showOpenDialog(mainWindow, {
      properties: ['openDirectory', 'createDirectory'],
      defaultPath: typeof defaultPath === 'string' && defaultPath ? defaultPath : undefined,
    });
    return result.canceled || !result.filePaths.length ? null : result.filePaths[0];
  });

  // A chat photo onto the clipboard, fetched here so Zalo's CDN needs no CORS. PNG/JPEG only (nativeImage).
  ipcMain.handle('copy-image-to-clipboard', async (event, url) => {
    if (!isFromMainWindow(event)) return false;
    const target = String(url || '');
    if (!isHttpUrl(target)) return false;
    try {
      const res = await net.fetch(target);
      if (!res.ok) return false;
      const img = nativeImage.createFromBuffer(Buffer.from(await res.arrayBuffer()));
      if (img.isEmpty()) return false;
      clipboard.writeImage(img);
      return true;
    } catch {
      return false;
    }
  });

  ipcMain.handle('read-clipboard-image', (event) => {
    if (!isFromMainWindow(event)) return null;
    const img = clipboard.readImage();
    return img.isEmpty() ? null : img.toDataURL();
  });

  ipcMain.on('set-auto-sync-active', (event, active) => {
    if (!isFromMainWindow(event)) return;
    autoSyncSetByRenderer = true;
    setAutoSyncActive(active);
  });

  const openAtLogin = createOpenAtLogin({
    app,
    platform: process.platform,
    isDev,
    portableExe: process.env.PORTABLE_EXECUTABLE_FILE,
  });
  ipcMain.handle('get-open-at-login', (event) => {
    if (!isFromMainWindow(event)) throw new Error('Forbidden');
    return openAtLogin.get();
  });
  ipcMain.handle('set-open-at-login', (event, enabled) => {
    if (!isFromMainWindow(event)) throw new Error('Forbidden');
    return openAtLogin.set(enabled === true);
  });

  ipcMain.on('backend-retry', (event) => {
    if (!isFromMainWindow(event)) return;
    backend.info('Manual retry requested from error screen');
    backend.retry();
  });

  ipcMain.on('backend-show-log', (event) => {
    if (!isFromMainWindow(event)) return;
    const logPath = backend.logPath;
    if (fs.existsSync(logPath)) shell.showItemInFolder(logPath);
    else shell.openPath(path.dirname(logPath));
  });

  ipcMain.handle('update-check', async (event) => {
    if (!isFromMainWindow(event)) throw new Error('Forbidden');
    return updater.checkForUpdates(true);
  });

  ipcMain.handle('update-status', (event) => {
    if (!isFromMainWindow(event)) throw new Error('Forbidden');
    return updateStatus;
  });

  ipcMain.handle('update-install', async (event) => {
    if (!isFromMainWindow(event)) throw new Error('Forbidden');
    isQuitting = true;
    return updater.quitAndInstall(stopBackendOnce);
  });

  ipcMain.handle('get-app-metrics', (event) => {
    if (!isFromMainWindow(event)) throw new Error('Forbidden');
    return collectAppMetrics();
  });

  // Bytes the UI session keeps on disk: Chromium's HTTP cache + compiled-script cache (both safe to clear)
  ipcMain.handle('get-renderer-cache-size', async (event) => {
    if (!isFromMainWindow(event)) throw new Error('Forbidden');
    const httpCache = await mainWindow.webContents.session.getCacheSize().catch(() => 0);
    const codeCache = await dirSize(path.join(app.getPath('userData'), 'Code Cache'));
    return { httpCache, codeCache, total: httpCache + codeCache };
  });

  ipcMain.handle('clear-renderer-cache', async (event) => {
    if (!isFromMainWindow(event)) throw new Error('Forbidden');
    const before = collectAppMetrics().totalWorkingSetBytes;
    const ses = mainWindow.webContents.session;
    await ses.clearCache().catch(() => {});
    await ses.clearCodeCaches({}).catch(() => {});
    return { before, after: collectAppMetrics().totalWorkingSetBytes };
  });

  // "Send a test notification" in Settings: claim it right away and show the popup even though the app is focused
  ipcMain.handle('notifications-poll-now', async (event) => {
    if (!isFromMainWindow(event)) throw new Error('Forbidden');
    await notifier.poll({ force: true });
  });

  ipcMain.handle('restart-backend', async (event) => {
    if (!isFromMainWindow(event)) throw new Error('Forbidden');
    return backend.restartByUser();
  });

  ipcMain.on('open-log-folder', (event) => {
    if (!isFromMainWindow(event)) return;
    const dir = backend.logDir;
    fs.mkdirSync(dir, { recursive: true });
    shell.openPath(dir);
  });

  // --- Zalo bridge ---
  ipcMain.handle('zalo-open-chat-window', async (event, payload) => {
    if (!isFromAppWindow(event)) throw new Error('Forbidden');
    const threadId = String(payload?.threadId || '').trim();
    if (!threadId || threadId.length > 64) throw new Error('Invalid thread');
    openZaloChatWindow(threadId, String(payload?.title || '').slice(0, 120));
  });
  ipcMain.handle('zalo-open-fuel-entry', (event, id, tab) => {
    if (!isFromChatWindow(event)) throw new Error('Forbidden');
    if (!Number.isSafeInteger(id) || id <= 0) throw new Error('Invalid fuel entry');
    showMainWindow();
    sendToRenderer('notification-navigate', { tab: tab === 'urea' ? 'urea' : 'fuel', query: String(id) });
  });
  ipcMain.handle('zalo-chat-windows', (event) => {
    if (!isFromAppWindow(event)) throw new Error('Forbidden');
    return openChatWindowIds();
  });
  ipcMain.handle('zalo-get-state', (event) => {
    if (!isFromAppWindow(event)) throw new Error('Forbidden');
    return zaloBridge.getState();
  });
  ipcMain.handle('zalo-login-qr', async (event) => {
    if (!isFromAppWindow(event)) throw new Error('Forbidden');
    return zaloBridge.loginQR();
  });
  ipcMain.handle('zalo-reconnect', async (event) => {
    if (!isFromAppWindow(event)) throw new Error('Forbidden');
    return zaloBridge.restoreSession();
  });
  ipcMain.handle('zalo-logout', async (event) => {
    if (!isFromAppWindow(event)) throw new Error('Forbidden');
    return zaloBridge.logout();
  });
  ipcMain.handle('zalo-send-message', async (event, payload) => {
    if (!isFromAppWindow(event)) throw new Error('Forbidden');
    return zaloBridge.sendMessage(payload || {});
  });
  ipcMain.handle('zalo-send-files', async (event, payload) => {
    if (!isFromAppWindow(event)) throw new Error('Forbidden');
    return zaloBridge.sendFiles(payload || {});
  });
  // Voice messages: macOS asks the user once for the microphone (Windows has no per-app prompt here).
  ipcMain.handle('ask-microphone-access', async (event) => {
    if (!isFromAppWindow(event)) throw new Error('Forbidden');
    if (process.platform !== 'darwin') return true;
    if (systemPreferences.getMediaAccessStatus('microphone') === 'granted') return true;
    return systemPreferences.askForMediaAccess('microphone');
  });
  ipcMain.handle('zalo-sticker-keywords', async (event) => {
    if (!isFromAppWindow(event)) throw new Error('Forbidden');
    return zaloBridge.stickerKeywords();
  });
  ipcMain.handle('zalo-search-stickers', async (event, payload) => {
    if (!isFromAppWindow(event)) throw new Error('Forbidden');
    return zaloBridge.searchStickers(payload || {});
  });
  ipcMain.handle('zalo-send-sticker', async (event, payload) => {
    if (!isFromAppWindow(event)) throw new Error('Forbidden');
    return zaloBridge.sendSticker(payload || {});
  });
  ipcMain.handle('zalo-search-gifs', async (event, payload) => {
    if (!isFromAppWindow(event)) throw new Error('Forbidden');
    return zaloBridge.searchGifs(payload || {});
  });
  ipcMain.handle('zalo-send-gif', async (event, payload) => {
    if (!isFromAppWindow(event)) throw new Error('Forbidden');
    return zaloBridge.sendGif(payload || {});
  });
  ipcMain.handle('zalo-send-card', async (event, payload) => {
    if (!isFromAppWindow(event)) throw new Error('Forbidden');
    return zaloBridge.sendCard(payload || {});
  });
  ipcMain.handle('zalo-send-location', async (event, payload) => {
    if (!isFromAppWindow(event)) throw new Error('Forbidden');
    return zaloBridge.sendLocation(payload || {});
  });
  ipcMain.handle('zalo-send-voice', async (event, payload) => {
    if (!isFromAppWindow(event)) throw new Error('Forbidden');
    return zaloBridge.sendVoice(payload || {});
  });
  ipcMain.handle('zalo-send-batch', async (event, payload) => {
    if (!isFromAppWindow(event)) throw new Error('Forbidden');
    return zaloBridge.sendBatch(payload || {});
  });
  ipcMain.handle('zalo-user-profile', async (event, payload) => {
    if (!isFromAppWindow(event)) throw new Error('Forbidden');
    return zaloBridge.getUserProfile(payload || {});
  });
  ipcMain.handle('zalo-find-user', async (event, payload) => {
    if (!isFromAppWindow(event)) throw new Error('Forbidden');
    return zaloBridge.findUserByPhone(payload || {});
  });
  ipcMain.handle('zalo-sync-contacts', async (event) => {
    if (!isFromAppWindow(event)) throw new Error('Forbidden');
    return zaloBridge.syncContacts();
  });
  ipcMain.handle('zalo-sync-messages', async (event, opts) => {
    if (!isFromAppWindow(event)) throw new Error('Forbidden');
    return zaloBridge.syncMessagesFromPhone(opts || {});
  });
  ipcMain.handle('zalo-fetch-group-history', async (event, groupId) => {
    if (!isFromAppWindow(event)) throw new Error('Forbidden');
    return zaloBridge.fetchGroupHistory(groupId);
  });
  ipcMain.handle('zalo-react', async (event, payload) => {
    if (!isFromAppWindow(event)) throw new Error('Forbidden');
    return zaloBridge.react(payload || {});
  });
  ipcMain.handle('zalo-recall', async (event, payload) => {
    if (!isFromAppWindow(event)) throw new Error('Forbidden');
    return zaloBridge.recall(payload || {});
  });
  ipcMain.handle('zalo-set-pinned', async (event, payload) => {
    if (!isFromAppWindow(event)) throw new Error('Forbidden');
    return zaloBridge.setPinned(payload || {});
  });
  ipcMain.handle('zalo-sync-pins', async (event, payload) => {
    if (!isFromAppWindow(event)) throw new Error('Forbidden');
    return zaloBridge.syncPins(payload || {});
  });
  ipcMain.handle('zalo-forward', async (event, payload) => {
    if (!isFromAppWindow(event)) throw new Error('Forbidden');
    return zaloBridge.forward(payload || {});
  });
  ipcMain.handle('zalo-send-seen', async (event, payload) => {
    if (!isFromAppWindow(event)) throw new Error('Forbidden');
    return zaloBridge.sendSeen(payload || {});
  });
  ipcMain.handle('zalo-group-members', async (event, payload) => {
    if (!isFromAppWindow(event)) throw new Error('Forbidden');
    return zaloBridge.getGroupMembers(payload || {});
  });
  ipcMain.handle('zalo-group-info', async (event, payload) => {
    if (!isFromAppWindow(event)) throw new Error('Forbidden');
    return zaloBridge.groupInfo(payload || {});
  });
  ipcMain.handle('zalo-create-group', async (event, payload) => {
    if (!isFromAppWindow(event)) throw new Error('Forbidden');
    return zaloBridge.createGroup(payload || {});
  });
  ipcMain.handle('zalo-rename-group', async (event, payload) => {
    if (!isFromAppWindow(event)) throw new Error('Forbidden');
    return zaloBridge.renameGroup(payload || {});
  });
  ipcMain.handle('zalo-add-group-members', async (event, payload) => {
    if (!isFromAppWindow(event)) throw new Error('Forbidden');
    return zaloBridge.addGroupMembers(payload || {});
  });
  ipcMain.handle('zalo-remove-group-members', async (event, payload) => {
    if (!isFromAppWindow(event)) throw new Error('Forbidden');
    return zaloBridge.removeGroupMembers(payload || {});
  });
  ipcMain.handle('zalo-set-group-deputy', async (event, payload) => {
    if (!isFromAppWindow(event)) throw new Error('Forbidden');
    return zaloBridge.setGroupDeputy(payload || {});
  });
  ipcMain.handle('zalo-leave-group', async (event, payload) => {
    if (!isFromAppWindow(event)) throw new Error('Forbidden');
    return zaloBridge.leaveGroup(payload || {});
  });
  ipcMain.handle('zalo-list-friends', async (event, payload) => {
    if (!isFromAppWindow(event)) throw new Error('Forbidden');
    return zaloBridge.listFriends(payload || {});
  });
}

// ---------------------------------------------------------------------------
// App lifecycle
// ---------------------------------------------------------------------------
function onReady() {
  // Windows only shows toasts for an app whose AppUserModelID sits on a Start Menu shortcut (see win_toast.js)
  const toasts = setupWindowsToasts({
    platform: process.platform,
    isDev,
    execPath: process.execPath,
    portableExe: process.env.PORTABLE_EXECUTABLE_FILE,
    appDataDir: app.getPath('appData'),
    setAppUserModelId: (id) => app.setAppUserModelId(id),
    writeShortcutLink: (...args) => shell.writeShortcutLink(...args),
  });
  if (toasts !== 'skipped') console.log(`[Electron] Windows toasts: ${toasts}`);
  registerIpc();

  backend.on('status', (status) => {
    lastStatus = status;
    sendToRenderer('backend-status', status);

    if (status.state === 'ready') {
      if (page !== 'ui') loadUI();
      initAutoSyncFlag();
      notifier.start();
      zaloBridge.restoreSession().catch(() => {});
      if (tray && !tray.isDestroyed()) tray.setToolTip(APP_NAME);
    } else if (status.state === 'failed') {
      if (tray && !tray.isDestroyed()) tray.setToolTip(`${APP_NAME} — lỗi dịch vụ nền`);
      if (mainWindow && !mainWindow.isDestroyed()) {
        if (page !== 'splash') showSplash();
        else renderSplash();
        if (windowReadyToShow && !mainWindow.isVisible()) mainWindow.show();
      }
    } else {
      renderSplash();
    }
  });

  updater.initUpdater({
    onStatus: (status) => {
      updateStatus = status;
      sendToRenderer('update-status', status);
    },
    log: (msg) => backend.info(`[Updater] ${msg}`),
  });

  createWindow(); // shows the splash immediately and starts the backend

  app.on('activate', () => showMainWindow());

  // Catch up missed schedules after sleep
  powerMonitor.on('resume', () => {
    setTimeout(() => zaloBridge.checkConnection(), 3000); // the network needs a moment
    setTimeout(() => {
      if (autoSyncActive && backend.state === 'ready') runSyncNow(false);
    }, 10000);
  });
  powerMonitor.on('shutdown', () => {
    isQuitting = true;
  });
}

app.on('window-all-closed', () => {
  // macOS convention: app (and backend) stay alive until Cmd+Q
  if (process.platform !== 'darwin') app.quit();
});

app.on('before-quit', () => {
  notifier.stop();
  zaloBridge.stop();
  isQuitting = true;
});

app.on('will-quit', (event) => {
  if (backendStopped) return;
  event.preventDefault();
  stopBackendOnce().finally(() => app.exit(0));
});

process.on('exit', () => backend.stopSync());


/** Total bytes of the files under `dir` (0 when it is missing). */
async function dirSize(dir) {
  let total = 0;
  let entries;
  try {
    entries = await fs.promises.readdir(dir, { withFileTypes: true });
  } catch {
    return 0;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) total += await dirSize(full);
    else if (entry.isFile()) total += await fs.promises.stat(full).then((st) => st.size, () => 0);
  }
  return total;
}
