// A short "ding" when a new Zalo message arrives. Made with Web Audio, so no sound file is shipped.
// Turned on/off from the Zalo tab; the choice is kept on this computer (localStorage).

const KEY = 'zalo_sound_enabled';
const GAP_MS = 1500; // a burst of messages plays one sound
let lastPlayed = 0;
let ctx: AudioContext | null = null;

export const isZaloSoundOn = (): boolean => {
  try {
    return localStorage.getItem(KEY) !== '0';
  } catch {
    return true;
  }
};

export const setZaloSoundOn = (on: boolean): void => {
  try {
    localStorage.setItem(KEY, on ? '1' : '0');
  } catch {
    /* private mode: stays on for this session */
  }
  window.dispatchEvent(new CustomEvent('zalo-sound-changed', { detail: on }));
};

/** Whether a `zalo-message-received` payload is a new message someone sent us (not our own, a sync, a hidden chat). */
export function isNewIncoming(payload: any): boolean {
  const m = payload?.message;
  if (!m || payload?.duplicate || payload?.updated) return false;
  if (m.direction !== 'in') return false;
  if (Number(payload?.conversation?.hidden || 0) === 1) return false;
  return true;
}

/** Two soft notes, like a chat app's message tone. */
export function playZaloDing(force = false): boolean {
  const now = Date.now();
  if (!force && (!isZaloSoundOn() || now - lastPlayed < GAP_MS)) return false;
  lastPlayed = now;
  try {
    const Ctor = window.AudioContext || (window as any).webkitAudioContext;
    if (!Ctor) return false;
    ctx = ctx || new Ctor();
    if (ctx.state === 'suspended') void ctx.resume();
    const t0 = ctx.currentTime;
    [
      { f: 880, at: 0 },
      { f: 1318.5, at: 0.12 },
    ].forEach(({ f, at }) => {
      const osc = ctx!.createOscillator();
      const gain = ctx!.createGain();
      osc.type = 'sine';
      osc.frequency.value = f;
      gain.gain.setValueAtTime(0.0001, t0 + at);
      gain.gain.exponentialRampToValueAtTime(0.25, t0 + at + 0.015);
      gain.gain.exponentialRampToValueAtTime(0.0001, t0 + at + 0.35);
      osc.connect(gain).connect(ctx!.destination);
      osc.start(t0 + at);
      osc.stop(t0 + at + 0.4);
    });
    return true;
  } catch {
    return false;
  }
}

/** For tests. */
export const _resetZaloSound = () => {
  lastPlayed = 0;
};
