import { afterEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { ZaloExpressionPanel, loadRecentStickers, rememberSticker } from './ZaloExpressionPanel';

const sticker = { id: 501, cateId: 10, type: 7, url: 'https://zalo-api.zadn.vn/s/501.webp', text: 'ok' };

afterEach(() => localStorage.clear());

function panel(props: Partial<Parameters<typeof ZaloExpressionPanel>[0]> = {}) {
  const all = {
    onClose: vi.fn(),
    onPickEmoji: vi.fn(),
    onSendSticker: vi.fn().mockResolvedValue(undefined),
    connected: true,
    keywords: vi.fn().mockResolvedValue(['ok', 'cảm ơn']),
    search: vi.fn().mockResolvedValue([sticker]),
    ...props,
  };
  render(<ZaloExpressionPanel {...all} />);
  return all;
}

describe('ZaloExpressionPanel', () => {
  it('puts a picked emoji into the text', () => {
    const p = panel();
    fireEvent.click(screen.getAllByRole('button', { name: 'Chèn 👍' })[0]);
    expect(p.onPickEmoji).toHaveBeenCalledWith('👍');
  });

  it('opens on Zalo keywords, searches one, and sends the sticker clicked', async () => {
    const p = panel();
    fireEvent.click(screen.getByRole('tab', { name: /Nhãn dán/ }));
    // nothing sent yet: the first suggested keyword is searched right away
    await waitFor(() => expect(p.search).toHaveBeenCalledWith({ keyword: 'ok' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Gửi nhãn dán ok' }));
    await waitFor(() => expect(p.onSendSticker).toHaveBeenCalledWith(sticker));
    await waitFor(() => expect(loadRecentStickers()).toEqual([sticker]));
  });

  it('says so and does not search while Zalo is disconnected', async () => {
    const p = panel({ connected: false });
    fireEvent.click(screen.getByRole('tab', { name: /Nhãn dán/ }));
    expect(screen.getByText(/chưa gửi được nhãn dán/)).toBeInTheDocument();
    fireEvent.change(screen.getByPlaceholderText(/Tìm nhãn dán/), { target: { value: 'vui' } });
    fireEvent.submit(screen.getByPlaceholderText(/Tìm nhãn dán/).closest('form')!);
    expect(p.search).not.toHaveBeenCalled();
  });

  it('closes on Escape', () => {
    const p = panel();
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(p.onClose).toHaveBeenCalled();
  });
});

describe('recent stickers', () => {
  it('keeps the newest first without repeats', () => {
    rememberSticker(sticker);
    rememberSticker({ ...sticker, id: 502 });
    const list = rememberSticker(sticker);
    expect(list.map((s) => s.id)).toEqual([501, 502]);
  });
});

describe('stickerError', () => {
  it('asks for a restart when the app has no handler yet', async () => {
    const { stickerError } = await import('./ZaloExpressionPanel');
    expect(stickerError(new Error("Error invoking remote method 'zalo-sticker-keywords': Error: No handler registered for 'zalo-sticker-keywords'"))).toMatch(/khởi động lại/);
    expect(stickerError(new Error("Error invoking remote method 'zalo-search-stickers': Error: Chưa kết nối tài khoản Zalo"))).toBe('Chưa kết nối tài khoản Zalo');
  });

  it('shows a failed keyword load in the sticker tab', async () => {
    panel({ keywords: vi.fn().mockRejectedValue(new Error("No handler registered for 'zalo-sticker-keywords'")) });
    fireEvent.click(screen.getByRole('tab', { name: /Nhãn dán/ }));
    expect(await screen.findByText(/khởi động lại/)).toBeInTheDocument();
  });
});
