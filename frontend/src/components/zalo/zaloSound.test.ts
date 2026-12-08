import { describe, expect, it, beforeEach, vi } from 'vitest';
import { isNewIncoming, isZaloSoundOn, playZaloDing, setZaloSoundOn, _resetZaloSound } from './zaloSound';

describe('zaloSound', () => {
  beforeEach(() => {
    localStorage.clear();
    _resetZaloSound();
    const osc = { type: '', frequency: { value: 0 }, connect: vi.fn((g) => g), start: vi.fn(), stop: vi.fn() };
    const gain = { gain: { setValueAtTime: vi.fn(), exponentialRampToValueAtTime: vi.fn() }, connect: vi.fn() };
    (window as any).AudioContext = vi.fn(() => ({
      currentTime: 0, state: 'running', destination: {}, resume: vi.fn(),
      createOscillator: () => ({ ...osc }), createGain: () => ({ ...gain }),
    }));
  });

  it('only rings for a new message someone sent us', () => {
    expect(isNewIncoming({ message: { direction: 'in' }, conversation: {} })).toBe(true);
    expect(isNewIncoming({ message: { direction: 'out' } })).toBe(false);
    expect(isNewIncoming({ message: { direction: 'in' }, duplicate: true })).toBe(false);
    expect(isNewIncoming({ message: { direction: 'in' }, updated: true })).toBe(false);
    expect(isNewIncoming({ message: { direction: 'in' }, conversation: { hidden: 1 } })).toBe(false);
    expect(isNewIncoming({ history: true })).toBe(false);
    expect(isNewIncoming({ recall: true, conversation: { thread_id: 't' } })).toBe(false);
  });

  it('is on by default, can be turned off, and a burst rings once', () => {
    expect(isZaloSoundOn()).toBe(true);
    expect(playZaloDing()).toBe(true);
    expect(playZaloDing()).toBe(false);
    _resetZaloSound();
    setZaloSoundOn(false);
    expect(isZaloSoundOn()).toBe(false);
    expect(playZaloDing()).toBe(false);
    expect(playZaloDing(true)).toBe(true);
  });
});
