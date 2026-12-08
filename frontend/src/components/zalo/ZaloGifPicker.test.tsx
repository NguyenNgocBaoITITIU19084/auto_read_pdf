import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { ZaloExpressionPanel } from './ZaloExpressionPanel';
import { gifError } from './ZaloGifPicker';

const gif = { id: 'g1', url: 'https://media.giphy.com/g1.gif', previewUrl: 'https://media.giphy.com/g1-s.gif', width: 480, height: 270 };

function panel(props: Partial<Parameters<typeof ZaloExpressionPanel>[0]> = {}) {
  const all = {
    onClose: vi.fn(),
    onPickEmoji: vi.fn(),
    onSendSticker: vi.fn().mockResolvedValue(undefined),
    connected: true,
    searchGifs: vi.fn().mockResolvedValue([gif]),
    onSendGif: vi.fn().mockResolvedValue(undefined),
    ...props,
  };
  render(<ZaloExpressionPanel {...all} />);
  fireEvent.click(screen.getByRole('tab', { name: /GIF/ }));
  return all;
}

describe('GIF tab', () => {
  it('opens on trending GIFs and sends the one clicked', async () => {
    const p = panel();
    await waitFor(() => expect(p.searchGifs).toHaveBeenCalledWith({ keyword: '' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Gửi GIF' }));
    await waitFor(() => expect(p.onSendGif).toHaveBeenCalledWith(gif));
  });

  it('searches once the typing stops', async () => {
    const p = panel();
    await waitFor(() => expect(p.searchGifs).toHaveBeenCalledTimes(1));
    fireEvent.change(screen.getByRole('textbox', { name: 'Tìm GIF' }), { target: { value: 'ok' } });
    fireEvent.change(screen.getByRole('textbox', { name: 'Tìm GIF' }), { target: { value: 'ok la' } });
    await waitFor(() => expect(p.searchGifs).toHaveBeenLastCalledWith({ keyword: 'ok la' }));
    expect(p.searchGifs).not.toHaveBeenCalledWith({ keyword: 'ok' });
  });

  it('shows why a send failed', async () => {
    panel({ onSendGif: vi.fn().mockRejectedValue(new Error('GIF quá lớn để gửi qua Zalo.')) });
    fireEvent.click(await screen.findByRole('button', { name: 'Gửi GIF' }));
    expect(await screen.findByText('GIF quá lớn để gửi qua Zalo.')).toBeTruthy();
  });

  it('does not search while Zalo is disconnected', () => {
    const p = panel({ connected: false });
    expect(screen.getByText(/chưa tìm và gửi được GIF/)).toBeTruthy();
    expect(p.searchGifs).not.toHaveBeenCalled();
  });

  it('has no GIF tab when the app cannot send one', () => {
    render(<ZaloExpressionPanel onClose={vi.fn()} onPickEmoji={vi.fn()} onSendSticker={vi.fn()} connected />);
    expect(screen.queryByRole('tab', { name: /GIF/ })).toBeNull();
  });

  it('asks for a restart when the handler is missing', () => {
    expect(gifError(new Error("Error invoking remote method 'zalo-search-gifs': Error: No handler registered for 'zalo-search-gifs'"))).toMatch(
      /khởi động lại/
    );
    expect(gifError(new Error("Error invoking remote method 'zalo-send-gif': Error: GIF không còn trong danh sách"))).toBe(
      'GIF không còn trong danh sách'
    );
  });
});
