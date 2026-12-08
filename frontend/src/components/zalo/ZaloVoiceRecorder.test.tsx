import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { ZaloVoiceNote, ZaloVoiceRecorder, formatVoiceTime } from './ZaloVoiceRecorder';

describe('formatVoiceTime', () => {
  it('shows minutes and seconds', () => {
    expect(formatVoiceTime(0)).toBe('0:00');
    expect(formatVoiceTime(65.7)).toBe('1:05');
    expect(formatVoiceTime(Infinity)).toBe('0:00');
  });
});

describe('ZaloVoiceRecorder', () => {
  it('says so instead of recording when the machine cannot record AAC', () => {
    // jsdom has no MediaRecorder, like a machine without an AAC encoder
    const onError = vi.fn();
    render(<ZaloVoiceRecorder onSend={vi.fn()} onError={onError} />);
    fireEvent.click(screen.getByRole('button', { name: 'Ghi tin nhắn thoại' }));
    expect(onError).toHaveBeenCalledWith(expect.stringContaining('AAC'));
  });

  it('is disabled while Zalo is not connected', () => {
    render(<ZaloVoiceRecorder disabled onSend={vi.fn()} onError={vi.fn()} />);
    expect(screen.getByRole('button', { name: 'Ghi tin nhắn thoại' })).toBeDisabled();
  });
});

describe('ZaloVoiceNote', () => {
  it('has a play button and an audio element for the clip', () => {
    const { container } = render(<ZaloVoiceNote src="https://voice-aac-dl.zdn.vn/a.m4a" isOut={false} />);
    expect(screen.getByRole('button', { name: 'Phát tin nhắn thoại' })).toBeInTheDocument();
    expect(container.querySelector('audio')?.getAttribute('src')).toBe('https://voice-aac-dl.zdn.vn/a.m4a');
  });
});
