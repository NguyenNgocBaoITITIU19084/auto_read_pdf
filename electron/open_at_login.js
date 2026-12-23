/**
 * "Open the app when I log in to the computer". The system keeps the setting (Run key on Windows, login items on
 * macOS), so it is read from there: the user can also change it in Task Manager or System Settings.
 */
function createOpenAtLogin({ app, platform, isDev, portableExe }) {
  // The portable build runs from a temporary copy: start the file the user actually has
  const target = platform === 'win32' && portableExe ? { path: portableExe } : {};

  function get() {
    // In development this would register the bare Electron binary
    if (isDev || !['win32', 'darwin'].includes(platform)) return { supported: false, enabled: false };
    const s = app.getLoginItemSettings(target);
    // Windows: the entry can exist but be switched off in Task Manager
    const enabled = platform === 'win32' ? s.openAtLogin && s.executableWillLaunchAtLogin !== false : s.openAtLogin;
    return { supported: true, enabled: !!enabled };
  }

  return {
    get,
    set(enabled) {
      if (!get().supported) return get();
      app.setLoginItemSettings({ ...target, openAtLogin: !!enabled, enabled: true });
      return get();
    },
  };
}

module.exports = { createOpenAtLogin };
