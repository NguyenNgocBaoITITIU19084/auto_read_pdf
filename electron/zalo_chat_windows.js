// Bring only an existing pop-out forward, leaving keyboard input in the active window.
function raiseIncomingChat(windows, payload) {
  const { message, conversation, duplicate, updated, history, recall } = payload || {};
  if (message?.direction !== 'in' || duplicate || updated || history || recall || Number(conversation?.hidden)) return;

  const threadId = message.thread_id || conversation?.thread_id;
  if (!threadId) return;
  const win = windows.get(String(threadId));
  if (!win || win.isDestroyed() || win.isFocused()) return;

  if (win.isMinimized()) win.restore();
  if (!win.isVisible()) win.showInactive();
  win.moveTop();
  if (!win.isFocused()) win.flashFrame(true);
}

module.exports = { raiseIncomingChat };
