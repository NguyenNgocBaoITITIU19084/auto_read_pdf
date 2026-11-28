import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { translations } from '../../i18n/translations';

const addToast = vi.fn();
const confirmMock = vi.fn();
vi.mock('../../context/AppContext', () => ({ useApp: () => ({ t: translations.vi, addToast }) }));
vi.mock('../../hooks/useConfirm', () => ({ useConfirm: () => confirmMock }));

const getStorageUsageApi = vi.fn();
const cleanStorageApi = vi.fn();
const getZaloArchiveApi = vi.fn();
const openZaloArchiveApi = vi.fn();
const retryZaloArchiveApi = vi.fn();
const moveZaloArchiveApi = vi.fn();
const getZaloPcImportApi = vi.fn();
const resumeZaloPcImportApi = vi.fn();
const idleImport = { state: 'idle', job_id: null, total: 0, done: 0, counts: {}, current: '', error: '' };
vi.mock('../../services/api', () => ({
  getStorageUsageApi: () => getStorageUsageApi(),
  cleanStorageApi: (target: string) => cleanStorageApi(target),
  getZaloArchiveApi: () => getZaloArchiveApi(),
  openZaloArchiveApi: () => openZaloArchiveApi(),
  retryZaloArchiveApi: () => retryZaloArchiveApi(),
  moveZaloArchiveApi: (p: string) => moveZaloArchiveApi(p),
  getZaloPcImportApi: () => getZaloPcImportApi(),
  resumeZaloPcImportApi: () => resumeZaloPcImportApi(),
  scanZaloPcApi: vi.fn(),
  dryRunZaloPcApi: vi.fn(),
  startZaloPcImportApi: vi.fn(),
  cancelZaloPcImportApi: vi.fn(),
}));

import { StorageCard, diskLow, sizeText } from './StorageCard';

const s = translations.vi.dashboard.storage;
const MB = 1024 ** 2;
const GB = 1024 ** 3;

const archive = (over: Partial<{ failed: number; paused: string; warning: string }> = {}) => ({
  root: 'C:\\Data\\Zalo Archive',
  default_root: 'C:\\Data\\Zalo Archive',
  counts: { pending: 3, saved: 120, failed: over.failed ?? 2, expired: 5, skipped: 9 },
  saved_bytes: 50 * MB,
  free_bytes: 100 * GB,
  paused: over.paused ?? '',
  warning: over.warning ?? '',
  move: null,
});

const usage = (over: Partial<{ free: number; backupsCleanable: number }> = {}) => ({
  data_dir: '/data',
  disk: { total: 500 * GB, used: 500 * GB - (over.free ?? 200 * GB), free: over.free ?? 200 * GB },
  total_bytes: 10 * MB,
  backups_kept: 3,
  items: [
    { id: 'database', bytes: 2 * MB, files: null, cleanable: MB, groups: { zalo: 300 * 1024, gmail: 0, outlook: 0 } },
    { id: 'zalo_files', bytes: MB, files: 5, cleanable: 0 },
    { id: 'zalo_media_cache', bytes: 2 * MB, files: 40, cleanable: 2 * MB },
    { id: 'fleet_photos', bytes: MB, files: 20, cleanable: 0 },
    { id: 'backups', bytes: 4 * MB, files: 6, cleanable: over.backupsCleanable ?? 2 * MB },
  ],
});

describe('StorageCard', () => {
  beforeEach(() => {
    getStorageUsageApi.mockReset();
    cleanStorageApi.mockReset();
    confirmMock.mockReset();
    addToast.mockReset();
    getZaloArchiveApi.mockReset();
    getZaloArchiveApi.mockResolvedValue(archive());
    retryZaloArchiveApi.mockReset();
    retryZaloArchiveApi.mockResolvedValue({ queued: 2 });
    openZaloArchiveApi.mockReset();
    openZaloArchiveApi.mockResolvedValue(undefined);
    moveZaloArchiveApi.mockReset();
    getZaloPcImportApi.mockReset();
    getZaloPcImportApi.mockResolvedValue(idleImport);
    moveZaloArchiveApi.mockResolvedValue({ state: 'running', done: 0, total: 1, error: '', target: 'D:\\Z' });
    delete (window as any).electronAPI;
  });

  it('formats sizes and spots a low disk', () => {
    expect(sizeText(0)).toBe('0 B');
    expect(sizeText(820 * 1024)).toBe('820 KB');
    expect(sizeText(1.94 * MB)).toBe('1.9 MB');
    expect(sizeText(12 * GB)).toBe('12 GB');
    expect(diskLow({ total: 500 * GB, free: 200 * GB })).toBe(false);
    expect(diskLow({ total: 500 * GB, free: 4 * GB })).toBe(true);
  });

  it('shows every kind of data and cleans the Zalo image cache', async () => {
    getStorageUsageApi.mockResolvedValue(usage());
    cleanStorageApi.mockResolvedValue({ target: 'zalo_media_cache', freed_bytes: 2 * MB });
    render(<StorageCard />);
    expect(await screen.findByText(s.zalo_media_cache)).toBeInTheDocument();
    expect(screen.getByText('Zalo 300 KB · Gmail 0 B')).toBeInTheDocument();
    expect(screen.getByText('6 file · giữ 3 bản mới nhất')).toBeInTheDocument();
    expect(screen.queryByText(s.diskLow, { exact: false })).toBeNull();

    const row = screen.getByText(s.zalo_media_cache).parentElement!.parentElement!;
    await act(async () => { fireEvent.click(row.querySelector('button')!); });
    expect(cleanStorageApi).toHaveBeenCalledWith('zalo_media_cache');
    await waitFor(() => expect(addToast).toHaveBeenCalledWith('Đã giải phóng 2.0 MB', 'success'));
    expect(getStorageUsageApi).toHaveBeenCalledTimes(2);
  });

  it('asks before deleting old backups and does nothing when declined', async () => {
    getStorageUsageApi.mockResolvedValue(usage({ free: 3 * GB }));
    confirmMock.mockResolvedValue(false);
    render(<StorageCard />);
    expect(await screen.findByText(s.diskLow, { exact: false })).toBeInTheDocument();
    const row = screen.getByText(s.backups).parentElement!.parentElement!;
    await act(async () => { fireEvent.click(row.querySelector('button')!); });
    expect(confirmMock).toHaveBeenCalledWith(expect.objectContaining({ danger: true, message: expect.stringContaining('Xoá 3 bản sao lưu cũ (2.0 MB)') }));
    expect(cleanStorageApi).not.toHaveBeenCalled();
  });

  it('shows the Zalo archive with open and retry but no clean button', async () => {
    getStorageUsageApi.mockResolvedValue(usage());
    render(<StorageCard />);
    const label = await screen.findByText(s.zaloArchive);
    const row = label.closest('div.flex') as HTMLElement;
    expect(row.textContent).toContain('120');
    expect(screen.getByRole('button', { name: s.archiveOpen })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: s.archiveRetry }));
    await waitFor(() => expect(retryZaloArchiveApi).toHaveBeenCalled());
    expect(within(row).queryByRole('button', { name: s.clean })).toBeNull();
    expect(within(row).getAllByRole('button').map((b) => b.getAttribute('aria-label'))).toEqual([s.archiveOpen, s.archiveRetry]);
  });

  it('warns when the archive is paused', async () => {
    getStorageUsageApi.mockResolvedValue(usage());
    getZaloArchiveApi.mockResolvedValue(archive({ paused: 'Ổ đĩa chứa kho Zalo sắp đầy' }));
    render(<StorageCard />);
    expect(await screen.findByText(/Ổ đĩa chứa kho Zalo sắp đầy/)).toBeTruthy();
  });

  it('shows a non-blocking archive warning', async () => {
    getStorageUsageApi.mockResolvedValue(usage());
    getZaloArchiveApi.mockResolvedValue(archive({ warning: 'Kho Zalo thiếu 6/10 tệp — tệp mới vẫn được lưu' }));
    render(<StorageCard />);
    const note = await screen.findByText(/Kho Zalo thiếu 6\/10 tệp/);
    expect(note.parentElement?.className).toContain('text-amber-600');
  });

  const archiveRow = async () => (await screen.findByText(s.zaloArchive)).closest('div.flex') as HTMLElement;

  it('moves the archive to the picked folder and shows the backend error when it fails', async () => {
    (window as any).electronAPI = { selectFolder: vi.fn().mockResolvedValue('D:\\Z') };
    confirmMock.mockResolvedValue(true);
    getStorageUsageApi.mockResolvedValue(usage());
    render(<StorageCard />);
    await archiveRow();
    fireEvent.click(screen.getByRole('button', { name: s.archiveMove }));
    await waitFor(() => expect(moveZaloArchiveApi).toHaveBeenCalledWith('D:\\Z'));
    moveZaloArchiveApi.mockRejectedValue({ response: { data: { detail: 'X' } } });
    fireEvent.click(screen.getByRole('button', { name: s.archiveMove }));
    await waitFor(() => expect(addToast).toHaveBeenCalledWith(expect.stringContaining('X'), 'error'));
  });

  it('shows the Zalo PC import button in Electron and opens the modal', async () => {
    (window as any).electronAPI = { selectFolder: vi.fn() };
    getStorageUsageApi.mockResolvedValue(usage());
    render(<StorageCard />);
    await archiveRow();
    fireEvent.click(screen.getByRole('button', { name: s.pcImport }));
    expect(await screen.findByRole('button', { name: s.pcImportPick })).toBeInTheDocument();
  });

  it('shows no import button outside Electron', async () => {
    getStorageUsageApi.mockResolvedValue(usage());
    render(<StorageCard />);
    await archiveRow();
    expect(screen.queryByRole('button', { name: s.pcImport })).toBeNull();
  });

  it('shows the running Zalo PC import progress', async () => {
    getStorageUsageApi.mockResolvedValue(usage());
    getZaloPcImportApi.mockResolvedValue({ ...idleImport, state: 'running', total: 10, done: 4 });
    render(<StorageCard />);
    expect(await screen.findByText('Đang nhập từ Zalo PC 4/10')).toBeInTheDocument();
  });

  it('labels a paused Zalo PC import as paused', async () => {
    getStorageUsageApi.mockResolvedValue(usage());
    getZaloPcImportApi.mockResolvedValue({ ...idleImport, state: 'paused', total: 10, done: 4 });
    render(<StorageCard />);
    expect(await screen.findByText('Tạm dừng nhập từ Zalo PC 4/10')).toBeInTheDocument();
  });

  it('resumes a paused Zalo PC import from the progress line', async () => {
    getStorageUsageApi.mockResolvedValue(usage());
    getZaloPcImportApi.mockResolvedValue({ ...idleImport, state: 'paused', total: 10, done: 4 });
    resumeZaloPcImportApi.mockReset();
    resumeZaloPcImportApi.mockResolvedValue({ ...idleImport, state: 'running', total: 10, done: 4 });
    render(<StorageCard />);
    fireEvent.click(await screen.findByRole('button', { name: s.pcImportRetry }));
    expect(await screen.findByText('Đang nhập từ Zalo PC 4/10')).toBeInTheDocument();
    expect(resumeZaloPcImportApi).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('button', { name: s.pcImportRetry })).toBeNull();
  });

  it('has no Change folder button outside Electron', async () => {
    getStorageUsageApi.mockResolvedValue(usage());
    render(<StorageCard />);
    await archiveRow();
    expect(screen.queryByRole('button', { name: s.archiveMove })).toBeNull();
  });

  it('hides Retry when nothing failed', async () => {
    getStorageUsageApi.mockResolvedValue(usage());
    getZaloArchiveApi.mockResolvedValue(archive({ failed: 0 }));
    render(<StorageCard />);
    await archiveRow();
    expect(screen.queryByRole('button', { name: s.archiveRetry })).toBeNull();
  });

  it('toasts how many files retry queued, and an error when it fails', async () => {
    getStorageUsageApi.mockResolvedValue(usage());
    render(<StorageCard />);
    await archiveRow();
    fireEvent.click(screen.getByRole('button', { name: s.archiveRetry }));
    await waitFor(() => expect(addToast).toHaveBeenCalledWith(expect.stringContaining('2'), 'success'));
    retryZaloArchiveApi.mockRejectedValue({ response: { data: { detail: 'boom' } } });
    fireEvent.click(await screen.findByRole('button', { name: s.archiveRetry }));
    await waitFor(() => expect(addToast).toHaveBeenCalledWith(expect.stringContaining('boom'), 'error'));
  });

  it('opens the archive folder and toasts when that fails', async () => {
    getStorageUsageApi.mockResolvedValue(usage());
    render(<StorageCard />);
    await archiveRow();
    fireEvent.click(screen.getByRole('button', { name: s.archiveOpen }));
    await waitFor(() => expect(openZaloArchiveApi).toHaveBeenCalledTimes(1));
    openZaloArchiveApi.mockRejectedValue({ message: 'nope' });
    fireEvent.click(screen.getByRole('button', { name: s.archiveOpen }));
    await waitFor(() => expect(addToast).toHaveBeenCalledWith(expect.stringContaining('nope'), 'error'));
  });
});
