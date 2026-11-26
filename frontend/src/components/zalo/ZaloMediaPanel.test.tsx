import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { ZaloConversation, ZaloMediaItem } from '../../types';

const addToast = vi.fn();
vi.mock('../../context/ToastContext', () => ({ useToast: () => ({ addToast }) }));

const getMedia = vi.fn();
const getSenders = vi.fn();
const openFolder = vi.fn();
vi.mock('../../services/zaloApi', () => ({
  getZaloConversationMedia: (t: string, p: any) => getMedia(t, p),
  getZaloMediaSenders: (t: string) => getSenders(t),
  openZaloChatArchiveFolder: (t: string) => openFolder(t),
  zaloMessageMediaUrl: (m: any) => (m.archive_status === 'saved' ? `/file/${m.id}` : m.media_url),
  onArchivedImageError: vi.fn(),
}));
vi.mock('../dashboard/StorageCard', () => ({ sizeText: (n: number) => `${n} B` }));

import { ZaloMediaPanel, groupByDay, mediaDayLabel } from './ZaloMediaPanel';

const conv = { thread_id: 't1', display_name: 'Đội xe' } as ZaloConversation;
const item = (over: Partial<ZaloMediaItem>): ZaloMediaItem => ({
  key: String(over.id ?? 1),
  id: 1,
  kind: 'image',
  msg_type: 'image',
  created_at: '2026-11-26 13:41:05',
  direction: 'in',
  sender_id: 's1',
  sender_name: 'An',
  name: '',
  url: 'https://photo.zdn.vn/a.jpg',
  media_url: 'https://photo.zdn.vn/a.jpg',
  archive_status: 'saved',
  size: 0,
  ...over,
});

describe('day labels', () => {
  const now = new Date(2026, 10, 26, 15, 0, 0);
  it('names today, yesterday and older days', () => {
    expect(mediaDayLabel('2026-11-26 08:00:00', now)).toBe('Hôm nay');
    expect(mediaDayLabel('2026-11-25 23:59:00', now)).toBe('Hôm qua');
    expect(mediaDayLabel('2026-11-12 08:00:00', now)).toBe('12 tháng 11, 2026');
  });
  it('groups consecutive items of the same day', () => {
    const g = groupByDay(
      [item({ id: 1 }), item({ id: 2 }), item({ id: 3, created_at: '2026-11-12 08:00:00' })],
      now,
    );
    expect(g.map((x) => [x.label, x.items.length])).toEqual([
      ['Hôm nay', 2],
      ['12 tháng 11, 2026', 1],
    ]);
  });
});

describe('ZaloMediaPanel', () => {
  beforeEach(() => {
    getMedia.mockReset();
    getSenders.mockReset().mockResolvedValue([]);
    openFolder.mockReset();
    addToast.mockReset();
  });

  it('shows photos and opens the viewer on the clicked one with the whole list', async () => {
    getMedia.mockResolvedValue({ items: [item({ id: 1 }), item({ id: 2, key: '2' })], next_before_id: null });
    const onOpenPhoto = vi.fn();
    render(<ZaloMediaPanel conv={conv} onClose={() => {}} onOpenPhoto={onOpenPhoto} />);
    const imgs = await screen.findAllByRole('img');
    expect(imgs.map((i) => i.getAttribute('src'))).toEqual(['/file/1', '/file/2']);
    fireEvent.click(imgs[1].closest('button')!);
    expect(onOpenPhoto).toHaveBeenCalledWith(expect.arrayContaining([expect.objectContaining({ id: 1 })]), 2);
    expect(onOpenPhoto.mock.calls[0][0]).toHaveLength(2);
  });

  it('marks a photo Zalo deleted that the archive never saved', async () => {
    getMedia.mockResolvedValue({ items: [item({ id: 1, archive_status: 'expired' })], next_before_id: null });
    render(<ZaloMediaPanel conv={conv} onClose={() => {}} onOpenPhoto={() => {}} />);
    expect(await screen.findByText('Zalo đã xoá')).toBeTruthy();
    expect(screen.queryByRole('img')).toBeNull();
  });

  it('switches to files and links with their own query', async () => {
    getMedia.mockImplementation((_t: string, p: any) =>
      Promise.resolve({
        items:
          p.kind === 'file'
            ? [item({ id: 5, kind: 'file', msg_type: 'file', name: 'EIR_TCLU123.pdf', size: 2048 })]
            : p.kind === 'link'
              ? [item({ id: 6, kind: 'link', msg_type: 'text', name: 'xem link', url: 'https://eport.vn/x', key: '6-0' })]
              : [],
        next_before_id: null,
      }),
    );
    render(<ZaloMediaPanel conv={conv} onClose={() => {}} onOpenPhoto={() => {}} />);
    fireEvent.click(screen.getByRole('tab', { name: 'File' }));
    const file = await screen.findByText('EIR_TCLU123.pdf');
    expect(file.closest('a')!.getAttribute('href')).toBe('/file/5');
    fireEvent.click(screen.getByRole('tab', { name: 'Link' }));
    expect((await screen.findByText('eport.vn')).closest('a')!.getAttribute('href')).toBe('https://eport.vn/x');
    expect(getMedia).toHaveBeenLastCalledWith('t1', expect.objectContaining({ kind: 'link' }));
  });

  it('filters by sender when the chat has several', async () => {
    getSenders.mockResolvedValue([
      { sender_id: 's1', sender_name: 'An', is_me: false, count: 3 },
      { sender_id: 'u1', sender_name: 'Tôi', is_me: true, count: 1 },
    ]);
    getMedia.mockResolvedValue({ items: [], next_before_id: null });
    render(<ZaloMediaPanel conv={conv} onClose={() => {}} onOpenPhoto={() => {}} />);
    const select = await screen.findByLabelText('Theo người gửi');
    expect(screen.getByRole('option', { name: 'Bạn (1)' })).toBeTruthy();
    fireEvent.change(select, { target: { value: 's1' } });
    await waitFor(() => expect(getMedia).toHaveBeenLastCalledWith('t1', expect.objectContaining({ sender_id: 's1' })));
  });

  it('loads the next page when scrolled to the bottom', async () => {
    getMedia
      .mockResolvedValueOnce({ items: [item({ id: 9 })], next_before_id: 9 })
      .mockResolvedValueOnce({ items: [item({ id: 8, key: '8' })], next_before_id: null });
    render(<ZaloMediaPanel conv={conv} onClose={() => {}} onOpenPhoto={() => {}} />);
    await screen.findAllByRole('img');
    fireEvent.scroll(screen.getByTestId('media-scroll'));
    await waitFor(() => expect(screen.getAllByRole('img')).toHaveLength(2));
    expect(getMedia).toHaveBeenLastCalledWith('t1', expect.objectContaining({ before_id: 9 }));
  });

  it('opens the chat folder and reports a failure', async () => {
    getMedia.mockResolvedValue({ items: [], next_before_id: null });
    openFolder.mockRejectedValueOnce({ response: { data: { detail: 'Chưa có ảnh hay tệp nào' } } });
    render(<ZaloMediaPanel conv={conv} onClose={() => {}} onOpenPhoto={() => {}} />);
    fireEvent.click(screen.getByRole('button', { name: 'Mở thư mục chat này' }));
    await waitFor(() => expect(addToast).toHaveBeenCalledWith('Chưa có ảnh hay tệp nào', 'error'));
    expect(openFolder).toHaveBeenCalledWith('t1');
  });
});
