import { describe, expect, it, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { ZaloMessageSearch, hitKind, hitText, stickerSrc, highlight, dayLabel } from './ZaloMessageSearch';
import * as api from '../../services/zaloApi';

const hit = (over: Record<string, unknown>) => ({
  id: 1, msg_id: 'm1', thread_id: 't1', direction: 'in', sender_id: 's', sender_name: 'An', msg_type: 'text',
  content: '', media_url: '', created_at: '2026-12-01 08:00:00', recalled_at: '', conversation_name: 'Anh Tài',
  thread_type: 'user', ...over,
}) as unknown as api.ZaloSearchHit;

describe('hit labels', () => {
  it('names each kind of message', () => {
    expect(hitKind(hit({ msg_type: 'image', media_url: 'https://f1.zdn.vn/a.jpg' }))).toBe('Ảnh');
    expect(hitKind(hit({ msg_type: 'image', media_url: 'https://example.com/x' }))).toBe('Link');
    expect(hitKind(hit({ msg_type: 'voice' }))).toBe('Tin thoại');
    expect(hitKind(hit({ content: '[^1,2^]' }))).toBe('Nhãn dán');
    expect(hitKind(hit({ msg_type: 'file', content: 'a.pdf' }))).toBe('Tệp');
    expect(hitText(hit({ msg_type: 'image', media_url: 'https://example.com/x', content: 'Tin' }))).toBe('Tin — https://example.com/x');
    expect(hitText(hit({ msg_type: 'image', media_url: 'https://f1.zdn.vn/a.jpg' }))).toBe('[Ảnh]');
    expect(hitText(hit({ recalled_at: '2026-12-01 09:00:00' }))).toMatch(/trước khi app nhận/);
  });
});

describe('ZaloMessageSearch', () => {
  beforeEach(() => vi.restoreAllMocks());

  it('lists hits, marks recalled ones and opens the chat', async () => {
    const spy = vi.spyOn(api, 'searchZaloMessages').mockResolvedValue({
      items: [hit({ content: 'Đã giao cont', recalled_at: '2026-12-01 09:00:00' })], total: 1,
    });
    const onOpenChat = vi.fn();
    const onClose = vi.fn();
    render(<ZaloMessageSearch open onClose={onClose} onOpenChat={onOpenChat} />);
    expect(await screen.findByText('Đã giao cont')).toBeTruthy();
    expect(screen.getByText('Đã thu hồi')).toBeTruthy();
    fireEvent.click(screen.getByText('Chỉ tin đã thu hồi'));
    await waitFor(() => expect(spy).toHaveBeenLastCalledWith(expect.objectContaining({ recalled_only: true })));
    fireEvent.click(screen.getByText('Đã giao cont'));
    expect(onOpenChat).toHaveBeenCalledWith('t1');
    expect(onClose).toHaveBeenCalled();
  });
});

describe('ZaloMessageSearch inside one chat', () => {
  it('starts limited to the open chat', async () => {
    const spy = vi.spyOn(api, 'searchZaloMessages').mockResolvedValue({ items: [], total: 0 });
    render(<ZaloMessageSearch open initialThisChat currentThreadId="t9" currentChatName="Anh Tài" onClose={() => {}} onOpenChat={() => {}} />);
    await waitFor(() => expect(spy).toHaveBeenCalledWith(expect.objectContaining({ thread_id: 't9' })));
    expect(screen.getByText(/Anh Tài/)).toBeTruthy();
  });
});

describe('previews', () => {
  it('shows the sticker, photo and link themselves', async () => {
    vi.spyOn(api, 'searchZaloMessages').mockResolvedValue({
      items: [
        hit({ id: 1, content: '[^1,42^]' }),
        hit({ id: 2, msg_type: 'image', media_url: 'https://f1.zdn.vn/a.jpg' }),
        hit({ id: 3, msg_type: 'image', media_url: 'https://example.com/x', content: 'Tin hay' }),
      ],
      total: 3,
    });
    render(<ZaloMessageSearch open onClose={() => {}} onOpenChat={() => {}} />);
    expect(((await screen.findByAltText('Nhãn dán')) as HTMLImageElement).src).toBe(stickerSrc('[^1,42^]'));
    expect((screen.getByAltText('Ảnh') as HTMLImageElement).src).toBe('https://f1.zdn.vn/a.jpg');
    expect(screen.getByText('https://example.com/x').closest('a')?.getAttribute('href')).toBe('https://example.com/x');
    expect(screen.getByText('Tin hay')).toBeTruthy();
  });
});

describe('highlight and day labels', () => {
  it('marks words typed without accents', () => {
    const { container } = render(<p>{highlight('Đã giao cont TGHU', 'da giao')}</p>);
    expect(Array.from(container.querySelectorAll('mark')).map((m) => m.textContent)).toEqual(['Đã', 'giao']);
  });
  it('names today, yesterday and other days', () => {
    const now = new Date(2026, 11, 8, 10);
    expect(dayLabel('2026-12-08 09:00:00', now)).toBe('Hôm nay');
    expect(dayLabel('2026-12-07 09:00:00', now)).toBe('Hôm qua');
    expect(dayLabel('2026-12-01 09:00:00', now)).toBe('Thứ Ba, 01/12/2026');
  });
});

describe('avatars', () => {
  it('shows the sender picture, and initials when there is none', async () => {
    vi.spyOn(api, 'searchZaloMessages').mockResolvedValue({
      items: [
        hit({ id: 1, content: 'a', sender_name: 'Mạnh Hùng', sender_avatar: 'https://a/mh.jpg' }),
        hit({ id: 2, content: 'b', sender_name: 'Lê Văn', sender_avatar: '' }),
      ],
      total: 2,
    });
    render(<ZaloMessageSearch open onClose={() => {}} onOpenChat={() => {}} />);
    expect(((await screen.findByAltText('Mạnh Hùng')) as HTMLImageElement).src).toBe('https://a/mh.jpg');
    expect(screen.getByText('LV')).toBeTruthy();
  });
});
