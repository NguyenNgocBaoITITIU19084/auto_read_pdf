import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { translations } from '../../i18n/translations';

const addToast = vi.fn();
vi.mock('../../context/AppContext', () => ({ useApp: () => ({ t: translations.vi, addToast }) }));
vi.mock('./StorageCard', () => ({ sizeText: (n: number) => `${n}B` }));

const scanZaloPcApi = vi.fn();
const dryRunZaloPcApi = vi.fn();
const startZaloPcImportApi = vi.fn();
const getZaloPcImportApi = vi.fn();
const cancelZaloPcImportApi = vi.fn();
const resumeZaloPcImportApi = vi.fn();
vi.mock('../../services/api', () => ({
  scanZaloPcApi: (r: string) => scanZaloPcApi(r),
  dryRunZaloPcApi: (...a: unknown[]) => dryRunZaloPcApi(...a),
  startZaloPcImportApi: (...a: unknown[]) => startZaloPcImportApi(...a),
  getZaloPcImportApi: () => getZaloPcImportApi(),
  cancelZaloPcImportApi: () => cancelZaloPcImportApi(),
  resumeZaloPcImportApi: () => resumeZaloPcImportApi(),
}));

import { ZaloPcImportModal } from './ZaloPcImportModal';

const s = translations.vi.dashboard.storage;
const stats = (over: Record<string, unknown> = {}) => ({
  state: 'running', job_id: 1, total: 10, done: 4, counts: { saved: 4 }, current: 'Anh A', error: '', ...over,
});
const scan = (over: Record<string, unknown> = {}) => ({
  downloads: 'D:\\Zalo Data\\media\\1\\ZaloDownloads', account_uid: '1', decoder_ok: true, other_accounts: [],
  chats: [
    { folder: '111', thread_id: '111', is_group: false, name: 'Anh Sa', known: true, photos: 30, bytes: 3000, saved: 5 },
    { folder: '222_group', thread_id: '222', is_group: true, name: 'Nhóm xe', known: true, photos: 20, bytes: 2000, saved: 0 },
    { folder: '333', thread_id: '333', is_group: false, name: 'Chị Lan', known: false, photos: 1, bytes: 100, saved: 0 },
  ],
  documents: { count: 7, bytes: 700 },
  ...over,
});

const pick = async () => {
  render(<ZaloPcImportModal open onClose={vi.fn()} onStarted={vi.fn()} />);
  fireEvent.click(screen.getByRole('button', { name: s.pcImportPick }));
  await screen.findByText('Anh Sa');
};
const tickChat = (name: string) => fireEvent.click(screen.getByLabelText(name));

describe('ZaloPcImportModal', () => {
  beforeEach(() => {
    [scanZaloPcApi, dryRunZaloPcApi, startZaloPcImportApi, getZaloPcImportApi, cancelZaloPcImportApi, resumeZaloPcImportApi, addToast]
      .forEach((m) => m.mockReset());
    scanZaloPcApi.mockResolvedValue(scan());
    getZaloPcImportApi.mockResolvedValue(stats({ state: 'idle' }));
    (window as any).electronAPI = { selectFolder: vi.fn().mockResolvedValue('D:\\Zalo Data'), platform: 'win32' };
  });

  it('picks a folder, scans it and lists the chats', async () => {
    await pick();
    expect((window as any).electronAPI.selectFolder).toHaveBeenCalled();
    expect(scanZaloPcApi).toHaveBeenCalledWith('D:\\Zalo Data');
    expect(screen.getByText('Nhóm xe')).toBeInTheDocument();
    expect(screen.getAllByText(s.pcImportGroup)).toHaveLength(1);
    expect(screen.getByText(/30 ảnh/)).toBeInTheDocument();
  });

  it('offers the remembered folder and scans it without the picker', async () => {
    getZaloPcImportApi.mockResolvedValue(stats({ state: 'idle', saved_root: 'E:\\Zalo Data' }));
    render(<ZaloPcImportModal open onClose={vi.fn()} onStarted={vi.fn()} />);
    expect(await screen.findByText('E:\\Zalo Data')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: s.pcImportUseSaved }));
    await screen.findByText('Anh Sa');
    expect(scanZaloPcApi).toHaveBeenCalledWith('E:\\Zalo Data');
    expect((window as any).electronAPI.selectFolder).not.toHaveBeenCalled();
  });

  it('can pick another folder, starting the picker at the remembered one', async () => {
    getZaloPcImportApi.mockResolvedValue(stats({ state: 'idle', saved_root: 'E:\\Zalo Data' }));
    render(<ZaloPcImportModal open onClose={vi.fn()} onStarted={vi.fn()} />);
    fireEvent.click(await screen.findByRole('button', { name: s.pcImportPickOther }));
    await screen.findByText('Anh Sa');
    expect((window as any).electronAPI.selectFolder).toHaveBeenCalledWith('E:\\Zalo Data');
    expect(scanZaloPcApi).toHaveBeenCalledWith('D:\\Zalo Data');
  });

  it('sums the selected chats and treats documents as their own checkbox', async () => {
    await pick();
    tickChat('Anh Sa');
    tickChat('Nhóm xe');
    expect(screen.getByText('2 chat · 5000B')).toBeInTheDocument();
    expect(screen.getByLabelText('Tài liệu (7 file)')).not.toBeChecked();
  });

  it('dry-runs the selection and blocks Import when the drive is too small', async () => {
    await pick();
    tickChat('Anh Sa');
    dryRunZaloPcApi.mockResolvedValue({
      photos: 30, matched: 25, already_saved: 5, placeholders: 5, documents: 0, documents_matched: 0,
      documents_unmatched: 0, need_bytes: 9000, free_bytes: 1000,
    });
    fireEvent.click(screen.getByRole('button', { name: s.pcImportCheck }));
    await screen.findByText('Ghép đúng tin nhắn: 25');
    expect(dryRunZaloPcApi).toHaveBeenCalledWith('D:\\Zalo Data', ['111'], false);
    expect(screen.getByText(/Ảnh chưa có tin nhắn.*: 5/)).toBeInTheDocument();
    expect(screen.getByText('Cần khoảng 9000B · ổ còn trống 1000B')).toBeInTheDocument();
    expect(screen.getByText(s.pcImportNotEnough)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: s.pcImportStart })).toBeDisabled();
  });

  it('starts the import, polls progress, stops when done, and cancels', async () => {
    await pick();
    tickChat('Anh Sa');
    dryRunZaloPcApi.mockResolvedValue({
      photos: 30, matched: 25, already_saved: 5, placeholders: 5, documents: 0, documents_matched: 0,
      documents_unmatched: 0, need_bytes: 100, free_bytes: null,
    });
    startZaloPcImportApi.mockResolvedValue(stats());
    fireEvent.click(screen.getByRole('button', { name: s.pcImportCheck }));
    await screen.findByText('Ghép đúng tin nhắn: 25');
    vi.useFakeTimers();
    try {
      fireEvent.click(screen.getByRole('button', { name: s.pcImportStart }));
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });
      expect(startZaloPcImportApi).toHaveBeenCalledWith('D:\\Zalo Data', ['111'], false);
      expect(screen.getByText('4/10')).toBeInTheDocument();
      getZaloPcImportApi.mockResolvedValue(stats({ done: 7 }));
      await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
      expect(screen.getByText('7/10')).toBeInTheDocument();
      getZaloPcImportApi.mockResolvedValue(stats({ state: 'done', done: 10 }));
      await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
      expect(screen.getByText('10/10')).toBeInTheDocument();
      const calls = getZaloPcImportApi.mock.calls.length;
      await act(async () => { await vi.advanceTimersByTimeAsync(4000); });
      expect(getZaloPcImportApi.mock.calls.length).toBe(calls);
    } finally {
      vi.useRealTimers();
    }
  });

  it('calls onStarted, cancels and shows the cancelled state', async () => {
    const onStarted = vi.fn();
    render(<ZaloPcImportModal open onClose={vi.fn()} onStarted={onStarted} />);
    fireEvent.click(screen.getByRole('button', { name: s.pcImportPick }));
    await screen.findByText('Anh Sa');
    tickChat('Anh Sa');
    dryRunZaloPcApi.mockResolvedValue({
      photos: 1, matched: 1, already_saved: 0, placeholders: 0, documents: 0, documents_matched: 0,
      documents_unmatched: 0, need_bytes: 1, free_bytes: null,
    });
    startZaloPcImportApi.mockResolvedValue(stats());
    cancelZaloPcImportApi.mockResolvedValue(stats({ state: 'cancelled' }));
    fireEvent.click(screen.getByRole('button', { name: s.pcImportCheck }));
    await screen.findByText('Ghép đúng tin nhắn: 1');
    fireEvent.click(screen.getByRole('button', { name: s.pcImportStart }));
    await screen.findByText('4/10');
    expect(onStarted).toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: s.pcImportCancel }));
    await waitFor(() => expect(cancelZaloPcImportApi).toHaveBeenCalled());
    expect(await screen.findByText(s.pcImportState_cancelled)).toBeInTheDocument();
  });

  it('stops polling on unmount', async () => {
    getZaloPcImportApi.mockResolvedValue(stats());
    vi.useFakeTimers();
    try {
      const { unmount } = render(<ZaloPcImportModal open onClose={vi.fn()} onStarted={vi.fn()} />);
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });
      await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
      const calls = getZaloPcImportApi.mock.calls.length;
      unmount();
      await act(async () => { await vi.advanceTimersByTimeAsync(6000); });
      expect(getZaloPcImportApi.mock.calls.length).toBe(calls);
    } finally {
      vi.useRealTimers();
    }
  });

  it('reopens straight on the progress of a running import', async () => {
    getZaloPcImportApi.mockResolvedValue(stats());
    render(<ZaloPcImportModal open onClose={vi.fn()} onStarted={vi.fn()} />);
    expect(await screen.findByText('4/10')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: s.pcImportCancel })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: s.pcImportPick })).toBeNull();
  });

  it('shows the backend detail when the scan fails', async () => {
    const detail = 'Thư mục Zalo PC này không có dữ liệu của tài khoản đang kết nối';
    scanZaloPcApi.mockRejectedValue({ response: { data: { detail } } });
    render(<ZaloPcImportModal open onClose={vi.fn()} onStarted={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: s.pcImportPick }));
    expect(await screen.findByText(detail)).toBeInTheDocument();
  });

  it('warns and limits to documents when the JXL decoder is missing', async () => {
    scanZaloPcApi.mockResolvedValue(scan({ decoder_ok: false }));
    await pick();
    expect(screen.getByText(s.pcImportNoDecoder)).toBeInTheDocument();
    expect(screen.getByLabelText('Anh Sa')).toBeDisabled();
    expect(screen.getByLabelText('Tài liệu (7 file)')).not.toBeDisabled();
  });

  it('offers Try again on a paused import and resumes it', async () => {
    getZaloPcImportApi.mockResolvedValue(stats({ state: 'paused', error: 'Tạm dừng: offline' }));
    resumeZaloPcImportApi.mockResolvedValue(stats({ state: 'running' }));
    render(<ZaloPcImportModal open onClose={vi.fn()} onStarted={vi.fn()} />);
    fireEvent.click(await screen.findByRole('button', { name: s.pcImportRetry }));
    await waitFor(() => expect(resumeZaloPcImportApi).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(screen.queryByRole('button', { name: s.pcImportRetry })).toBeNull());
  });

  it('shows no Try again while running', async () => {
    getZaloPcImportApi.mockResolvedValue(stats());
    render(<ZaloPcImportModal open onClose={vi.fn()} onStarted={vi.fn()} />);
    await screen.findByText('4/10');
    expect(screen.queryByRole('button', { name: s.pcImportRetry })).toBeNull();
  });
});
