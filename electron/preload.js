const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('electronAPI', {
  platform: process.platform,
  version: process.versions.electron,

  /** Open an http(s) URL in the system browser. Other schemes are rejected. */
  openExternal: (url) => {
    try {
      const parsed = new URL(String(url));
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        return Promise.reject(new Error('Only http/https URLs are allowed'));
      }
    } catch (e) {
      return Promise.reject(new Error('Invalid URL'));
    }
    return ipcRenderer.invoke('open-external', String(url)).then(() => undefined);
  },

  /** Native folder picker (auto-import folder) → the chosen path, or null when cancelled. */
  selectFolder: (defaultPath) => ipcRenderer.invoke('select-folder', defaultPath ? String(defaultPath) : ''),

  /** PNG data URL of the image currently on the clipboard, or null. */
  readClipboardImage: () => ipcRenderer.invoke('read-clipboard-image'),

  /** Copy the image at an http(s) URL to the clipboard → true when done (false: not PNG/JPEG or not reachable). */
  copyImageToClipboard: (url) => ipcRenderer.invoke('copy-image-to-clipboard', String(url || '')),

  /** Open the app when the user logs in to the computer: { supported, enabled } */
  getOpenAtLogin: () => ipcRenderer.invoke('get-open-at-login'),
  setOpenAtLogin: (enabled) => ipcRenderer.invoke('set-open-at-login', !!enabled),
  /** Tell main whether auto-sync is on (closing the window then hides to tray). */
  setAutoSyncActive: (active) => {
    ipcRenderer.send('set-auto-sync-active', !!active);
  },

  // --- Additive extras (not in the contract; optional for the renderer) ---
  /** Subscribe to backend lifecycle events: {state, message}. Returns an unsubscribe fn. */
  onBackendStatus: (callback) => {
    if (typeof callback !== 'function') return () => {};
    const listener = (_event, status) => callback(status);
    ipcRenderer.on('backend-status', listener);
    return () => ipcRenderer.removeListener('backend-status', listener);
  },
  /** Used by the splash/error screen. */
  retryBackend: () => ipcRenderer.send('backend-retry'),
  showBackendLog: () => ipcRenderer.send('backend-show-log'),
  /** Open the folder containing app.log / errors.log. */
  openLogFolder: () => ipcRenderer.send('open-log-folder'),

  // --- Resource monitor (dashboard) ---
  /** CPU/RAM of all Electron processes: {processes, totalCpuPercent, totalWorkingSetBytes, cpuCount}. */
  getAppMetrics: () => ipcRenderer.invoke('get-app-metrics'),
  /** Clear the HTTP + code caches of the UI session → {before, after} working-set bytes. */
  clearRendererCache: () => ipcRenderer.invoke('clear-renderer-cache'),
  /** Disk used by the UI session's caches → {httpCache, codeCache, total} bytes. */
  getRendererCacheSize: () => ipcRenderer.invoke('get-renderer-cache-size'),
  /** Restart the backend we own → {ok, reason?: 'not_owned'|'busy'|'failed'}. */
  restartBackend: () => ipcRenderer.invoke('restart-backend'),

  // --- Change notifications (popups are shown by the main process) ---
  /** Fires when the main process claimed new notifications (refresh the bell). Returns an unsubscribe function. */
  onNotificationsChanged: (callback) => {
    if (typeof callback !== 'function') return () => {};
    const listener = () => callback();
    ipcRenderer.on('notifications-changed', listener);
    return () => ipcRenderer.removeListener('notifications-changed', listener);
  },
  /** Fires once per batch of new notifications ({ids}), to say "Có thông báo mới". Returns an unsubscribe function. */
  onNotificationVoice: (callback) => {
    if (typeof callback !== 'function') return () => {};
    const listener = (_event, payload) => callback((payload && payload.ids) || []);
    ipcRenderer.on('notification-voice', listener);
    return () => ipcRenderer.removeListener('notification-voice', listener);
  },
  /** Claim pending notifications now and show the popup even if the app is focused (used by the test button). */
  pollNotificationsNow: () => ipcRenderer.invoke('notifications-poll-now'),
  /** A system popup was clicked: {tab: 'vessel'|'container'|null, query, notificationId}. Returns an unsubscribe function. */
  onNotificationNavigate: (callback) => {
    if (typeof callback !== 'function') return () => {};
    const listener = (_event, target) => callback(target || {});
    ipcRenderer.on('notification-navigate', listener);
    return () => ipcRenderer.removeListener('notification-navigate', listener);
  },

  // --- Auto update (Windows only; other platforms report state 'unsupported') ---
  /** Subscribe to update events: {state, version, percent, error, currentVersion, releasesUrl}. */
  onUpdateStatus: (callback) => {
    if (typeof callback !== 'function') return () => {};
    const listener = (_event, status) => callback(status);
    ipcRenderer.on('update-status', listener);
    return () => ipcRenderer.removeListener('update-status', listener);
  },
  /** Current update status without waiting for an event. */
  getUpdateStatus: () => ipcRenderer.invoke('update-status'),
  /** Check now; the download then runs in the background. Resolves with the status. */
  checkForUpdates: () => ipcRenderer.invoke('update-check'),
  /** Quit and install a downloaded update. Resolves false when nothing is ready. */
  installUpdate: () => ipcRenderer.invoke('update-install'),

  // --- Zalo messaging bridge ---
  zaloOpenFuelEntry: (id, tab) => ipcRenderer.invoke('zalo-open-fuel-entry', id, tab),
  zaloOpenChatWindow: (payload) => ipcRenderer.invoke('zalo-open-chat-window', payload),
  zaloChatWindows: () => ipcRenderer.invoke('zalo-chat-windows'),
  zaloGetState: () => ipcRenderer.invoke('zalo-get-state'),
  zaloLoginQR: () => ipcRenderer.invoke('zalo-login-qr'),
  zaloReconnect: () => ipcRenderer.invoke('zalo-reconnect'),
  zaloLogout: () => ipcRenderer.invoke('zalo-logout'),
  zaloSendMessage: (payload) => ipcRenderer.invoke('zalo-send-message', payload),
  zaloSendBatch: (payload) => ipcRenderer.invoke('zalo-send-batch', payload),
  zaloSendFiles: (payload) => ipcRenderer.invoke('zalo-send-files', payload),
  zaloSendVoice: (payload) => ipcRenderer.invoke('zalo-send-voice', payload),
  zaloStickerKeywords: () => ipcRenderer.invoke('zalo-sticker-keywords'),
  zaloSearchStickers: (payload) => ipcRenderer.invoke('zalo-search-stickers', payload),
  zaloSearchGifs: (payload) => ipcRenderer.invoke('zalo-search-gifs', payload),
  zaloSendGif: (payload) => ipcRenderer.invoke('zalo-send-gif', payload),
  zaloSendCard: (payload) => ipcRenderer.invoke('zalo-send-card', payload),
  zaloSendLocation: (payload) => ipcRenderer.invoke('zalo-send-location', payload),
  zaloSendSticker: (payload) => ipcRenderer.invoke('zalo-send-sticker', payload),
  askMicrophoneAccess: () => ipcRenderer.invoke('ask-microphone-access'),
  zaloUserProfile: (payload) => ipcRenderer.invoke('zalo-user-profile', payload),
  zaloFindUser: (payload) => ipcRenderer.invoke('zalo-find-user', payload),
  zaloSyncContacts: () => ipcRenderer.invoke('zalo-sync-contacts'),
  zaloSyncMessages: (opts) => ipcRenderer.invoke('zalo-sync-messages', opts),
  zaloFetchGroupHistory: (groupId) => ipcRenderer.invoke('zalo-fetch-group-history', groupId),
  zaloReact: (payload) => ipcRenderer.invoke('zalo-react', payload),
  zaloRecall: (payload) => ipcRenderer.invoke('zalo-recall', payload),
  zaloSetPinned: (payload) => ipcRenderer.invoke('zalo-set-pinned', payload),
  zaloSyncPins: (payload) => ipcRenderer.invoke('zalo-sync-pins', payload),
  zaloForward: (payload) => ipcRenderer.invoke('zalo-forward', payload),
  zaloSendSeen: (payload) => ipcRenderer.invoke('zalo-send-seen', payload),
  zaloGroupMembers: (payload) => ipcRenderer.invoke('zalo-group-members', payload),
  zaloGroupInfo: (payload) => ipcRenderer.invoke('zalo-group-info', payload),
  zaloCreateGroup: (payload) => ipcRenderer.invoke('zalo-create-group', payload),
  zaloRenameGroup: (payload) => ipcRenderer.invoke('zalo-rename-group', payload),
  zaloAddGroupMembers: (payload) => ipcRenderer.invoke('zalo-add-group-members', payload),
  zaloRemoveGroupMembers: (payload) => ipcRenderer.invoke('zalo-remove-group-members', payload),
  zaloSetGroupDeputy: (payload) => ipcRenderer.invoke('zalo-set-group-deputy', payload),
  zaloLeaveGroup: (payload) => ipcRenderer.invoke('zalo-leave-group', payload),
  zaloListFriends: (payload) => ipcRenderer.invoke('zalo-list-friends', payload),
  onZaloSyncProgress: (callback) => {
    if (typeof callback !== 'function') return () => {};
    const listener = (_event, data) => callback(data);
    ipcRenderer.on('zalo-sync-progress', listener);
    return () => ipcRenderer.removeListener('zalo-sync-progress', listener);
  },
  onZaloStatus: (callback) => {
    if (typeof callback !== 'function') return () => {};
    const listener = (_event, status) => callback(status);
    ipcRenderer.on('zalo-status', listener);
    return () => ipcRenderer.removeListener('zalo-status', listener);
  },
  onZaloQR: (callback) => {
    if (typeof callback !== 'function') return () => {};
    const listener = (_event, data) => callback(data);
    ipcRenderer.on('zalo-qr', listener);
    return () => ipcRenderer.removeListener('zalo-qr', listener);
  },
  onZaloMessageReceived: (callback) => {
    if (typeof callback !== 'function') return () => {};
    const listener = (_event, data) => callback(data);
    ipcRenderer.on('zalo-message-received', listener);
    return () => ipcRenderer.removeListener('zalo-message-received', listener);
  },
  onZaloChatWindows: (callback) => {
    if (typeof callback !== 'function') return () => {};
    const listener = (_event, ids) => callback(ids);
    ipcRenderer.on('zalo-chat-windows', listener);
    return () => ipcRenderer.removeListener('zalo-chat-windows', listener);
  },
  onZaloOpenThread: (callback) => {
    if (typeof callback !== 'function') return () => {};
    const listener = (_event, data) => callback(data);
    ipcRenderer.on('zalo-open-thread', listener);
    return () => ipcRenderer.removeListener('zalo-open-thread', listener);
  },
});
