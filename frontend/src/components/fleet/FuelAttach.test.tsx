import React from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { translations } from '../../i18n/translations';
import type { FuelAttachCandidate, FuelEntry } from '../../types';

const addToast = vi.fn();
vi.mock('../../context/AppContext', () => ({ useApp: () => ({ t: translations.vi }) }));
vi.mock('../../context/ToastContext', () => ({ useToastActions: () => ({ addToast }) }));
const api = { getFuelEntriesApi: vi.fn(), attachFuelEvidenceApi: vi.fn(), getFuelAttachCandidatesApi: vi.fn() };
vi.mock('../../services/api', () => ({
  getFuelEntriesApi: (...a: unknown[]) => api.getFuelEntriesApi(...a),
  attachFuelEvidenceApi: (...a: unknown[]) => api.attachFuelEvidenceApi(...a),
  getFuelAttachCandidatesApi: (...a: unknown[]) => api.getFuelAttachCandidatesApi(...a),
}));
vi.mock('../../services/zaloApi', () => ({ zaloMessageMediaUrl: (m: { id: number }) => `/zalo/messages/${m.id}/file` }));

import { FuelChatPicker, FuelEntryPicker, rankFuelEntries, shiftDay } from './FuelAttach';

const entry = (over: Partial<FuelEntry>): FuelEntry => ({
  id: 1, message_id: null, thread_id: 'guard', thread_name: '', sender_name: '', fuel_at: '2026-12-16 09:52:00', liters: 400,
  ticket_no: '', plate: '', odo: null, note: '', status: 'new', evidence: [], vehicle_plate: '', truck: '', stage: 'filled',
  ...over,
} as FuelEntry);

const A = entry({ id: 1, truck: '50E-760.04', ticket_no: 'FLM000043044', fuel_at: '2026-12-16 09:52:00' });
const B = entry({ id: 2, truck: '51C-123.45', ticket_no: 'FLM000043050', fuel_at: '2026-12-16 15:00:00', status: 'confirmed' });
const C = entry({ id: 3, truck: '51C-999.99', fuel_at: '2026-12-15 10:00:00' });
const D = entry({ id: 4, truck: '50E-760.04', fuel_at: '2026-12-16 10:00:00', status: 'dismissed' });

beforeEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('rankFuelEntries', () => {
  it('puts the ticket nearest the message first and leaves out dismissed ones', () => {
    expect(rankFuelEntries([C, B, A, D], '2026-12-16 14:00:00', '').map((e) => e.id)).toEqual([2, 1, 3]);
    expect(rankFuelEntries([C, B, A, D], '2026-12-16 10:05:00', '').map((e) => e.id)).toEqual([1, 2, 3]);
  });

  it('finds a truck or a ticket code however it is typed', () => {
    expect(rankFuelEntries([A, B, C], '2026-12-16 10:00:00', '51c').map((e) => e.id)).toEqual([2, 3]);
    expect(rankFuelEntries([A, B, C], '2026-12-16 10:00:00', '50e76004').map((e) => e.id)).toEqual([1]);
    expect(rankFuelEntries([A, B, C], '2026-12-16 10:00:00', '43050').map((e) => e.id)).toEqual([2]);
    expect(rankFuelEntries([A, B, C], '2026-12-16 10:00:00', 'flm 044').map((e) => e.id)).toEqual([1]);
  });

  it('loads two days around the message', () => {
    expect([shiftDay('2026-12-31 23:00:00', 2), shiftDay('2026-03-01 08:00:00', -2)]).toEqual(['2027-01-02', '2026-02-27']);
  });
});

describe('FuelEntryPicker', () => {
  const message = { id: 77, created_at: '2026-12-16 14:30:00' };

  it('lists nearby tickets, searches and attaches the message', async () => {
    api.getFuelEntriesApi.mockResolvedValue({ items: [A, B, C] });
    api.attachFuelEvidenceApi.mockResolvedValue({ status: 'attached', entry_id: 2, reading: true });
    const onClose = vi.fn();
    const onAttached = vi.fn();
    render(<FuelEntryPicker message={message} onClose={onClose} onAttached={onAttached} />);
    expect(api.getFuelEntriesApi).toHaveBeenCalledWith({ date_from: '2026-12-14', date_to: '2026-12-18', view: 'all' });
    const list = await screen.findByRole('list', { name: 'Gắn vào phiếu đổ dầu' });
    await waitFor(() => expect(within(list).getAllByRole('button')).toHaveLength(3));
    expect(within(list).getAllByRole('button')[0]).toHaveTextContent('51C-123.45');
    expect(within(list).getAllByRole('button')[0]).toHaveTextContent('Đã duyệt: chỉ thêm bằng chứng');

    fireEvent.change(screen.getByLabelText('Tìm theo xe hoặc mã phiếu…'), { target: { value: '50E' } });
    expect(within(list).getAllByRole('button')).toHaveLength(1);
    fireEvent.change(screen.getByLabelText('Tìm theo xe hoặc mã phiếu…'), { target: { value: '43050' } });
    fireEvent.click(within(list).getByRole('button'));
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(api.attachFuelEvidenceApi).toHaveBeenCalledWith(2, 77);
    expect(onAttached).toHaveBeenCalledWith(2);
    expect(addToast).toHaveBeenCalledWith('Đã gắn ảnh vào phiếu, đang đọc ảnh', 'success');
  });

  it('shows why the server refused and stays open', async () => {
    api.getFuelEntriesApi.mockResolvedValue({ items: [A] });
    api.attachFuelEvidenceApi.mockRejectedValue({ response: { status: 409, data: { detail: 'Tin này đã thuộc phiếu #9.' } } });
    const onClose = vi.fn();
    render(<FuelEntryPicker message={message} onClose={onClose} />);
    fireEvent.click(await screen.findByText('50E-760.04'));
    expect(await screen.findByRole('alert')).toHaveTextContent('Tin này đã thuộc phiếu #9.');
    expect(onClose).not.toHaveBeenCalled();
  });

  it('looks through the whole log when a search finds nothing near the message', async () => {
    const old = entry({ id: 9, truck: '50H-111.11', ticket_no: 'FLM000040000', fuel_at: '2026-12-01 08:00:00' });
    api.getFuelEntriesApi.mockImplementation(async (p: { q?: string }) => ({ items: p.q ? [old] : [A, B] }));
    render(<FuelEntryPicker message={message} onClose={() => {}} />);
    await screen.findByText('50E-760.04');
    fireEvent.change(screen.getByLabelText('Tìm theo xe hoặc mã phiếu…'), { target: { value: '40000' } });
    expect(await screen.findByText('50H-111.11')).toBeInTheDocument();
    expect(api.getFuelEntriesApi).toHaveBeenLastCalledWith({ q: '40000', view: 'all' });
  });

  it('says so when no ticket is near', async () => {
    api.getFuelEntriesApi.mockResolvedValue({ items: [] });
    render(<FuelEntryPicker message={message} onClose={() => {}} />);
    expect(await screen.findByText('Không có phiếu nào gần thời gian tin này')).toBeInTheDocument();
  });
});

describe('FuelChatPicker', () => {
  const photo: FuelAttachCandidate = { id: 10, account_uid: 'a', thread_id: 'guard', sender_name: 'Mạnh Hùng', direction: 'in',
    msg_type: 'image', content: '', media_url: 'https://f/x.jpg', created_at: '2026-12-16 10:10:00', archive_status: 'saved' };
  const text: FuelAttachCandidate = { ...photo, id: 11, msg_type: 'text', content: 'đổ 190 đầy', media_url: '', archive_status: '' };

  it('adds a photo from the chat to the ticket and takes it off the list', async () => {
    api.getFuelAttachCandidatesApi.mockResolvedValue([photo, text]);
    api.attachFuelEvidenceApi.mockResolvedValue({ status: 'attached', entry_id: 1, reading: false });
    const onAttached = vi.fn();
    const { container } = render(<FuelChatPicker entry={A} onClose={() => {}} onAttached={onAttached} />);
    expect(api.getFuelAttachCandidatesApi).toHaveBeenCalledWith(1);
    await screen.findByText('đổ 190 đầy');
    expect(container.querySelector('img')).toHaveAttribute('src', '/zalo/messages/10/file');
    const row = container.querySelector('[data-message="11"]') as HTMLElement;
    fireEvent.click(within(row).getByRole('button', { name: 'Gắn' }));
    await waitFor(() => expect(container.querySelector('[data-message="11"]')).toBeNull());
    expect(api.attachFuelEvidenceApi).toHaveBeenCalledWith(1, 11);
    expect(onAttached).toHaveBeenCalled();
    expect(addToast).toHaveBeenCalledWith('Đã gắn tin vào phiếu đổ dầu', 'success');
  });

  it('keeps Escape and arrow keys from the review panel around it', async () => {
    api.getFuelAttachCandidatesApi.mockResolvedValue([text]);
    const onClose = vi.fn();
    const panelKeys = vi.fn();
    render(<div onKeyDown={panelKeys}><FuelChatPicker entry={A} onClose={onClose} /></div>);
    await screen.findByText('đổ 190 đầy');
    const close = screen.getByRole('button', { name: 'Đóng' });
    expect(close).toHaveFocus();
    fireEvent.keyDown(close, { key: 'ArrowDown' });
    expect(onClose).not.toHaveBeenCalled();
    const esc = fireEvent.keyDown(close, { key: 'Escape' });
    expect(esc).toBe(false);                                   // default prevented: the <dialog> does not cancel
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(panelKeys).not.toHaveBeenCalled();
  });

  it('says so when nothing is left to add', async () => {
    api.getFuelAttachCandidatesApi.mockResolvedValue([]);
    render(<FuelChatPicker entry={A} onClose={() => {}} />);
    expect(await screen.findByText('Không có ảnh hoặc tin nào chưa gắn quanh thời gian này')).toBeInTheDocument();
  });
});
