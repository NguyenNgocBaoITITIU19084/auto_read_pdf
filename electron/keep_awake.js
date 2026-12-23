/**
 * Keep the computer from going to sleep by itself while Zalo messages are being followed: a sleeping computer
 * receives nothing. The screen may still turn off. Closing a laptop's lid or choosing Sleep still works; the
 * operating system decides that, not the app.
 */
function createKeepAwake({ powerSaveBlocker, log = () => {} }) {
  let id = null;
  return {
    /** `state`: what the Zalo bridge reports in `zalo-status`. */
    update(state) {
      const wanted = state?.status === 'connected' || !!state?.reconnecting;
      if (wanted && id === null) {
        id = powerSaveBlocker.start('prevent-app-suspension');
        log('Following Zalo: the computer is kept awake');
      } else if (!wanted && id !== null) {
        powerSaveBlocker.stop(id);
        id = null;
        log('Not following Zalo: the computer may sleep again');
      }
    },
  };
}

module.exports = { createKeepAwake };
