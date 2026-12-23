import React from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { translations } from '../../i18n/translations';
import type { FuelEntriesResponse, FuelEntry } from '../../types';

const addToast = vi.fn();
vi.mock('../../context/AppContext', () => ({ useApp: () => ({ t: translations.vi }) }));
vi.mock('../../context/ToastContext', () => ({ useToastActions: () => ({ addToast }) }));
vi.mock('../common/ExportModal', () => ({ ExportModal: () => null }));

const api = {
  rereadFuelEntryApi: vi.fn(),
  deleteFuelEntryApi: vi.fn(),
  getUnreadFuelPhotos: vi.fn(),
  typeUnreadFuelPhoto: vi.fn(), resolveUnreadFuelPhoto: vi.fn(),
  getFuelEntriesApi: vi.fn(),
  getFuelStatsApi: vi.fn(),
  getFuelWatchedApi: vi.fn(),
  getFuelEvidenceApi: vi.fn(),
  setFuelEntryStatusApi: vi.fn(),
  updateFuelEntryApi: vi.fn(),
  setFuelManualCreatedApi: vi.fn(),
  getFuelRolesApi: vi.fn(),
  setFuelRolesApi: vi.fn(),
};
vi.mock('../../services/api', () => ({
  rereadFuelEntryApi: (id: number) => api.rereadFuelEntryApi(id),
  deleteFuelEntryApi: (id: number) => api.deleteFuelEntryApi(id),
  getUnreadFuelPhotos: (...a: unknown[]) => api.getUnreadFuelPhotos(...a),
  resolveUnreadFuelPhoto: (...a: unknown[]) => api.resolveUnreadFuelPhoto(...a),
  typeUnreadFuelPhoto: (...a: unknown[]) => api.typeUnreadFuelPhoto(...a),
  fuelEvidenceImageUrl: (id: number) => `/fuel/evidence/${id}/image`,
  getFuelEntriesApi: (...a: unknown[]) => api.getFuelEntriesApi(...a),
  getFuelStatsApi: (...a: unknown[]) => api.getFuelStatsApi(...a),
  getFuelWatchedApi: (...a: unknown[]) => api.getFuelWatchedApi(...a),
  getFuelEvidenceApi: (...a: unknown[]) => api.getFuelEvidenceApi(...a),
  setFuelEntryStatusApi: (...a: unknown[]) => api.setFuelEntryStatusApi(...a),
  updateFuelEntryApi: (...a: unknown[]) => api.updateFuelEntryApi(...a),
  setFuelManualCreatedApi: (...a: unknown[]) => api.setFuelManualCreatedApi(...a),
  getFuelRolesApi: (...a: unknown[]) => api.getFuelRolesApi(...a),
  setFuelRolesApi: (...a: unknown[]) => api.setFuelRolesApi(...a),
  createFuelEntryApi: vi.fn(),
  rescanFuelApi: vi.fn(),
  setFuelWatchApi: vi.fn(),
}));
vi.mock('../../services/zaloApi', () => ({
  getZaloConversations: vi.fn(async () => ({ items: [] })),
  zaloMessageMediaUrl: (m: { id: number }) => `/media/${m.id}`,
}));

import { FuelTab } from './FuelTab';

const photo = (message_id: number, kind: string, extra: Partial<{ plate: string; liters: number; ticket_no: string; odo: number }> = {}) => ({
  message_id, media_url: `https://f/${message_id}`, archive_status: '' as const, kind,
  plate: '', liters: null, ticket_no: '', odo: null, ...extra,
});

const entry = (over: Partial<FuelEntry>): FuelEntry => ({
  id: 1, message_id: 10, thread_id: 'guard', thread_name: 'Bảo vệ', sender_name: 'Mạnh Hùng', fuel_at: '2026-12-16 11:53:00',
  liters: 400, ticket_no: 'FLM000043044', plate: '50E-760.04', odo: 54381, raw_text: '', note: '', source: 'zalo_photo',
  status: 'new', evidence: [10, 11, 12], vehicle_id: 1, vehicle_plate: '50E-760.04', truck: '50E-760.04', prev_odo: null,
  interval_km: null, l_per_100km: null, warnings: [], needs_review: false, stage: 'filled', vehicle_category: 'tractor',
  proof: {}, ...over,
});

const waiting = entry({
  id: 2, truck: '51C-431.29', plate: '51C43129', ticket_no: 'CD-2612183', liters: 50, stage: 'waiting', vehicle_category: 'truck',
  fuel_at: '2026-12-16 08:00:00', proof: { ticket: photo(20, 'form', { ticket_no: 'CD-2612183', liters: 50, odo: 446086 }) },
});
const mismatch = entry({
  id: 1, warnings: ['liters_mismatch'], needs_review: true,
  proof: {
    ticket: photo(10, 'ticket', { ticket_no: 'FLM000043044', liters: 400 }),
    plate: photo(11, 'plate', { plate: '50E-760.04' }),
    pump: photo(12, 'pump', { liters: 395 }),
  },
});

const response = (items: FuelEntry[]): FuelEntriesResponse => ({
  items, counts: { all: 2, pending: 0, waiting: 1, review: 1, confirmed: 0, dismissed: 0 },
  totals: { fills: 1, liters: 400, trucks: 1 }, photos: { reading: 0, waiting: 0, unread: 0 },
});

beforeEach(() => {
  cleanup();
  vi.clearAllMocks();
  localStorage.clear();
  api.getFuelEntriesApi.mockResolvedValue(response([mismatch, waiting]));
  api.getFuelStatsApi.mockResolvedValue({ by_month: [], by_truck: [], total: { truck: '', month: '', fills: 0, liters: 0, km: 0, l_per_100km: null, odo_min: null, odo_max: null } });
  api.getFuelWatchedApi.mockResolvedValue([]);
  api.getFuelEvidenceApi.mockResolvedValue([]);
  api.setFuelEntryStatusApi.mockResolvedValue({});
});

describe('FuelTab', () => {
  it('shows the stage cards and each row with its four proof slots', async () => {
    render(<FuelTab />);
    await screen.findByText('51C-431.29');
    const waitingCard = screen.getByRole('button', { name: /Chờ BV báo/ });
    expect(within(waitingCard).getByText('1')).toBeTruthy();
    const row = screen.getByText('51C-431.29').closest('tr')!;
    expect(within(row).getByText('Chờ BV báo')).toBeTruthy();
    expect(within(row).getByText('Xe tải')).toBeTruthy();
    // ticket in, plate / pump / ODO still to come
    expect(row.querySelectorAll('[data-missing="true"]').length).toBe(3);
  });

  it('a stage card filters the log, a second click shows everything again', async () => {
    render(<FuelTab />);
    await screen.findByText('51C-431.29');
    fireEvent.click(screen.getByRole('button', { name: /Chờ BV báo/ }));
    await waitFor(() => expect(api.getFuelEntriesApi).toHaveBeenLastCalledWith(expect.objectContaining({ view: 'waiting' })));
    fireEvent.click(screen.getByRole('button', { name: /Chờ BV báo/ }));
    await waitFor(() => expect(api.getFuelEntriesApi).toHaveBeenLastCalledWith(expect.objectContaining({ view: 'all' })));
  });

  it('opens a row in the fuel dialog: ticket against pump, then confirm moves to the next row', async () => {
    render(<FuelTab />);
    fireEvent.click(await screen.findByText('FLM000043044'));
    const panel = await screen.findByRole('dialog', { name: '50E-760.04' });
    expect(within(panel).getByText('Số lít trụ bơm khác số lít trên phiếu')).toBeTruthy();
    const litres = within(panel).getByText('Số lít', { selector: 'td' }).closest('tr')!;
    expect(within(litres).getByText('400')).toBeTruthy();
    expect(within(litres).getByText('395')).toBeTruthy();
    expect(within(litres).getByLabelText('lệch')).toBeTruthy();
    fireEvent.click(within(panel).getByRole('button', { name: /Duyệt và ghi vào báo cáo/ }));
    await waitFor(() => expect(api.setFuelEntryStatusApi).toHaveBeenCalledWith(1, 'confirmed'));
    await waitFor(() => expect(within(screen.getByTestId('fuel-panel')).getByText('51C-431.29')).toBeTruthy());
  });

  it('an edited figure is saved and confirmed in one step', async () => {
    api.updateFuelEntryApi.mockResolvedValue({});
    render(<FuelTab />);
    fireEvent.click(await screen.findByText('FLM000043044'));
    const panel = await screen.findByTestId('fuel-panel');
    const liters = within(panel).getByDisplayValue('400');
    expect(liters.closest('details')).toHaveAttribute('open');
    fireEvent.change(liters, { target: { value: '395' } });
    fireEvent.click(within(panel).getByRole('button', { name: /Lưu và duyệt báo cáo/ }));
    await waitFor(() => expect(api.updateFuelEntryApi).toHaveBeenCalledWith(1, expect.objectContaining({ liters: '395' }), true));
  });
});

it('shows the issuer and guard, blocks closing incomplete proof and opens its exact Zalo message', async () => {
  const row = entry({
    proof: { ticket: photo(10, 'ticket', { ticket_no: 'FLM000043044', liters: 400 }) },
    reconciliation: {
      state: 'waiting', counts: { manager: 1, dispatcher: 0, guard: 0 }, missing: ['guard.ticket'], issues: [],
      guard_sent_at: '', issued_at: '2026-12-16 09:52:00', actual_at: '', issued_liters: 400, actual_liters: null, actual_odo: null,
    },
  });
  api.getFuelEntriesApi.mockResolvedValue(response([row]));
  api.getFuelEvidenceApi.mockResolvedValue([{
    id: 10, account_uid: 'my-zalo', thread_id: 'manager-chat', sender_name: 'Điều vận',
    msg_type: 'image', created_at: '2026-12-16 09:52:00', role: 'manager', slot: 'ticket',
    read: { ticket_no: row.ticket_no, liters: 400 }, saved: true, source_available: true, kind_label: 'Ảnh phiếu',
  }]);
  const onOpen = vi.fn();
  render(<FuelTab onOpenInZalo={onOpen} />);
  const rowElement = await screen.findByRole('row', { name: /FLM000043044/ });
  const thumbnail = within(rowElement).getByRole('img', { name: /Phiếu.*FLM000043044/ });
  expect(within(rowElement).getByText('QL 1/1')).toBeInTheDocument();
  fireEvent.error(thumbnail);
  expect(thumbnail).toHaveAttribute('src', '/fuel/evidence/10/image');
  fireEvent.click(within(rowElement).getByText(row.ticket_no));
  const panel = await screen.findByRole('region', { name: 'Đối chiếu đổ dầu' });
  expect(within(panel).queryByText('Tài xế')).toBeNull();
  expect(within(panel).getByRole('columnheader', { name: 'Bảo vệ' })).toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'Kiểm tra 4 ảnh Bảo vệ' })).toBeDisabled();
  expect(within(screen.getByRole('row', { name: /FLM000043044/ })).queryByRole('button')).toBeNull();
  fireEvent.click(await within(panel).findByRole('button', { name: 'Tin Zalo' }));
  expect(onOpen).toHaveBeenCalledWith('manager-chat', 10, '2026-12-16 09:52:00', 'my-zalo');
});

it('sends the combined date, vehicle, sender and search filters to the log and statistics', async () => {
  api.getFuelEntriesApi.mockResolvedValue({
    ...response([mismatch]),
    filter_options: { trucks: ['50E-760.04'], senders: ['Mạnh Hùng'] },
  });
  render(<FuelTab />);
  await screen.findByRole('option', { name: '50E-760.04' });
  fireEvent.click(screen.getByRole('button', { name: /Lọc thêm/ }));
  fireEvent.change(screen.getByLabelText('Từ ngày'), { target: { value: '2026-12-16' } });
  fireEvent.change(screen.getByLabelText('Đến ngày'), { target: { value: '2026-12-16' } });
  fireEvent.change(screen.getByLabelText('Xe', { exact: true }), { target: { value: '50E-760.04' } });
  fireEvent.change(screen.getByLabelText('Người gửi', { exact: true }), { target: { value: 'Mạnh Hùng' } });
  fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'FLM000043044' } });
  const filters = { date_from: '2026-12-16', date_to: '2026-12-16', truck: '50E-760.04', sender: 'Mạnh Hùng', q: 'FLM000043044' };
  await waitFor(() => expect(api.getFuelEntriesApi).toHaveBeenLastCalledWith({ ...filters, view: 'all' }));
  expect(api.getFuelStatsApi).toHaveBeenLastCalledWith(filters);
  fireEvent.click(screen.getByRole('button', { name: 'Xóa bộ lọc' }));
  await waitFor(() => expect(api.getFuelEntriesApi).toHaveBeenLastCalledWith({ view: 'all' }));
});

const newAppTicket = entry({
  reconciliation: {
    state: 'matched', counts: { manager: 0, dispatcher: 1, guard: 4 }, missing: [], issues: [],
    guard_sent_at: '2026-12-16 11:53:00', issued_at: '', actual_at: '', issued_liters: 400, actual_liters: 400,
    actual_odo: 54381, app_kind: 'new',
  },
});

it('keeps the manual app reminder independent from approval', async () => {
  api.getFuelEntriesApi.mockResolvedValue(response([newAppTicket]));
  render(<FuelTab focus={{ id: 1 }} />);
  const dialog = await screen.findByRole('dialog');
  fireEvent.click(within(dialog).getByRole('button', { name: 'Đánh dấu đã tạo phiếu thủ công' }));
  await waitFor(() => expect(api.setFuelManualCreatedApi).toHaveBeenCalledWith(1, true));
  expect(api.setFuelEntryStatusApi).not.toHaveBeenCalled();
  await waitFor(() => expect(within(dialog).getByRole('button', { name: /Duyệt và ghi/ })).toBeEnabled());
  fireEvent.click(within(dialog).getByRole('button', { name: /Duyệt và ghi/ }));
  await waitFor(() => expect(api.setFuelEntryStatusApi).toHaveBeenCalledWith(1, 'confirmed'));
});

it('assigns multiple members sharing a name by Zalo ID', async () => {
  const { FuelGroupRoles } = await import('./FuelGroupRoles');
  api.getFuelRolesApi.mockResolvedValue({ roles: { a: 'dispatcher' }, members: [{ uid: 'a', name: 'An' }, { uid: 'b', name: 'An' }] });
  const saved = vi.fn();
  render(<FuelGroupRoles group={{ thread_id: 'g', display_name: 'Nhóm' }} saved={saved} />);
  const choices = await screen.findAllByRole('combobox');
  fireEvent.change(choices[1], { target: { value: 'dispatcher' } });
  fireEvent.click(screen.getByRole('button', { name: 'Lưu phân vai' }));
  await waitFor(() => expect(saved).toHaveBeenCalled());
  expect(api.setFuelRolesApi).toHaveBeenCalledWith('g', { a: 'dispatcher', b: 'dispatcher' });
});

it('keeps group avatars, switches and role drafts together when switching groups', async () => {
  const { getZaloConversations } = await import('../../services/zaloApi');
  vi.mocked(getZaloConversations).mockResolvedValueOnce({ items: [
    { thread_type: 'group', thread_id: 'g1', display_name: 'Nhóm A', avatar: 'https://example.test/old', member_avatars: ['a', 'b'] },
    { thread_type: 'group', thread_id: 'g2', display_name: 'Nhóm B', avatar: '' },
  ] } as Awaited<ReturnType<typeof getZaloConversations>>);
  api.getFuelRolesApi.mockImplementation(async (id: string) => ({ roles: {}, members: [{ uid: id, name: 'An ' + id }] }));
  render(<FuelTab />);
  fireEvent.click(await screen.findByRole('button', { name: /Nhóm Zalo/ }));
  const first = await screen.findByRole('button', { name: 'Phân vai Nhóm A' });
  fireEvent.error(first.querySelector('img')!);
  expect(within(first).getByTestId('group-avatar').querySelectorAll('img')).toHaveLength(2);
  fireEvent.click(first);
  const panel = within(screen.getByRole('region', { name: 'Phân vai thành viên' }));
  fireEvent.change(await panel.findByRole('combobox'), { target: { value: 'guard' } });
  fireEvent.click(screen.getByRole('button', { name: 'Phân vai Nhóm B' }));
  expect(await panel.findByRole('combobox')).toHaveValue('');
  fireEvent.click(first);
  expect(await panel.findByRole('combobox')).toHaveValue('guard');
  fireEvent.click(panel.getByRole('button', { name: 'Lưu phân vai' }));
  await waitFor(() => expect(api.setFuelRolesApi).toHaveBeenCalledWith('g1', { g1: 'guard' }));
  expect(screen.getByRole('switch', { name: 'Nhóm A' })).toHaveAttribute('aria-checked', 'false');
  expect(first).toHaveAttribute('aria-pressed', 'true');
  expect(panel.getByRole('combobox')).toBeEnabled();
});

it('summarizes approved fuel once and switches between truck and monthly rows', async () => {
  const trucks = [
    { truck: '51C-123.45', month: '', fills: 1, liters: 200, km: 0, l_per_100km: null, odo_min: 120500, odo_max: 120500 },
    { truck: '51D-678.90', month: '', fills: 3, liters: 531, km: 530, l_per_100km: 30.19, odo_min: 88420, odo_max: 88950 },
  ];
  api.getFuelStatsApi.mockResolvedValue({
    by_truck: trucks, by_month: trucks.map(row => ({ ...row, month: '2026-12' })),
    total: { truck: '', month: '', fills: 4, liters: 731, km: 530, l_per_100km: 30.19 },
  });
  render(<FuelTab />);
  fireEvent.click(await screen.findByRole('tab', { name: 'Thống kê' }));
  const table = await screen.findByRole('table', { name: 'Theo xe' });
  expect(screen.getAllByRole('table')).toHaveLength(1);
  expect(screen.getByText('731')).toBeInTheDocument();
  expect(screen.getAllByText('30,19')).toHaveLength(2);
  expect(within(table).getByText('Chưa đủ ODO')).toBeInTheDocument();
  expect(within(table).getByText('72,6%')).toBeInTheDocument();
  expect(within(table).getAllByRole('rowheader')[0]).toHaveTextContent('51D-678.90');
  fireEvent.click(within(table).getByRole('button', { name: 'Số lít' }));
  expect(within(table).getAllByRole('rowheader')[0]).toHaveTextContent('51C-123.45');
  fireEvent.click(screen.getByRole('button', { name: 'Theo xe và tháng' }));
  expect(screen.getAllByRole('table')).toHaveLength(1);
  expect(screen.getAllByText('12/2026')).toHaveLength(2);
});

it('opens the unread warning, previews the stored original and retries only the chosen photo', async () => {
  api.getFuelEntriesApi.mockResolvedValue({ ...response([]), photos: { reading: 0, waiting: 0, unread: 1 } });
  api.getUnreadFuelPhotos.mockResolvedValue([{ id: 42, saved: true, sender_name: 'Bảo vệ A', thread_name: 'Kho B',
    created_at: '2026-12-17 08:30:00', error: 'Không đọc được ODO' }]);
  render(<FuelTab />);
  fireEvent.click(await screen.findByRole('button', { name: /1 ảnh chưa đọc được/ }));
  expect(await screen.findByText('Bảo vệ A')).toBeVisible();
  expect(screen.getByText('Kho B')).toBeVisible();
  expect(screen.getByText('Không đọc được ODO')).toBeVisible();
  expect(screen.getByAltText('Ảnh Zalo chưa đọc được')).toHaveAttribute('src', '/fuel/evidence/42/image');
  fireEvent.click(screen.getByRole('button', { name: 'Đọc lại' }));
  await waitFor(() => expect(api.resolveUnreadFuelPhoto).toHaveBeenCalledWith(42, 'retry'));
});

it('saves the figures the user types for a photo nobody could read', async () => {
  api.getFuelEntriesApi.mockResolvedValue({ ...response([]), photos: { reading: 0, waiting: 0, unread: 1 } });
  api.getUnreadFuelPhotos.mockResolvedValue([{ id: 42, saved: true, sender_name: '', thread_name: 'Kho B',
    created_at: '2026-12-17 06:35:00', error: 'Không kết nối được tới Gemini' }]);
  render(<FuelTab />);
  fireEvent.click(await screen.findByRole('button', { name: /1 ảnh chưa đọc được/ }));
  const form = within(await screen.findByRole('form', { name: 'Nhập tay' }));
  fireEvent.click(form.getByRole('button', { name: 'ODO' }));
  fireEvent.click(form.getByRole('button', { name: 'Lưu số' }));
  expect(form.getByRole('alert')).toHaveTextContent('Nhập số ODO');
  expect(api.typeUnreadFuelPhoto).not.toHaveBeenCalled();
  fireEvent.change(form.getByLabelText('ODO (km)'), { target: { value: '280.618' } });
  fireEvent.change(form.getByLabelText(/Biển số xe/), { target: { value: '50E-760.04' } });
  fireEvent.click(form.getByRole('button', { name: 'Lưu số' }));
  await waitFor(() => expect(api.typeUnreadFuelPhoto).toHaveBeenCalledWith(42, 'odo', { odo: 280618, plate: '50E-760.04' }));
});

it('drills into approved fills for a selected truck and month, including its original ticket', async () => {
  const a = { truck: '50E-760.04', month: '', fills: 2, liters: 800, km: 1000, l_per_100km: 40 };
  const b = { ...a, truck: '51C-431.29', fills: 1, liters: 400 };
  api.getFuelStatsApi.mockResolvedValue({
    by_truck: [a, b], total: { ...a, liters: 1200, fills: 3 },
    by_month: [{ ...b, month: '2026-12' }, ...['2026-11', '2026-12'].map(month => ({ ...a, month, fills: 1, liters: 400 }))],
  });
  api.getFuelEntriesApi.mockResolvedValue({ ...response([waiting]), confirmed_items: [
    entry({ id: 1, status: 'confirmed', ticket_no: 'DEC', l_per_100km: 40 }),
    entry({ id: 2, status: 'confirmed', ticket_no: 'NOV', fuel_at: '2026-11-20 07:30:00' }),
    entry({ id: 3, status: 'confirmed', ticket_no: 'OTHER', truck: b.truck }),
    entry({ id: 4, ticket_no: 'DRAFT' }),
  ] });
  render(<FuelTab />);
  fireEvent.click(await screen.findByRole('button', { name: /Chờ BV báo/ }));
  fireEvent.click(screen.getByRole('tab', { name: 'Thống kê' }));
  const dialog = () => screen.getByRole('dialog', { name: /Chi tiết xe/ });
  const history = () => within(dialog());
  const table = within(await screen.findByRole('table', { name: 'Theo xe' }));
  expect(api.getFuelEntriesApi).toHaveBeenLastCalledWith(expect.objectContaining({ view: 'waiting', include_confirmed: true }));
  expect(screen.queryByRole('dialog')).toBeNull();
  fireEvent.click(table.getByRole('button', { name: a.truck }));
  expect(history().getByText('Lịch sử đổ dầu (2)')).toBeVisible();
  expect(history().queryByText('DRAFT')).toBeNull();
  fireEvent.click(history().getByRole('button', { name: 'Đóng' }));
  expect(screen.queryByRole('dialog')).toBeNull();
  fireEvent.click(table.getByRole('row', { name: /51C-431/ }));
  expect(history().getByText('OTHER')).toBeVisible();
  expect(history().queryByText('DEC')).toBeNull();
  fireEvent(dialog(), new Event('cancel', { cancelable: true }));
  expect(screen.queryByRole('dialog')).toBeNull();
  fireEvent.click(table.getByRole('button', { name: a.truck }));
  fireEvent.click(history().getByRole('button', { name: 'Tiêu hao' }));
  expect(history().getByText('Chưa đủ ODO')).toBeVisible();
  fireEvent.click(dialog());
  expect(screen.queryByRole('dialog')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Theo xe và tháng' }));
  fireEvent.click(screen.getByText('11/2026'));
  expect(history().queryByText('DEC')).toBeNull();
  fireEvent.click(history().getByText('NOV'));
  const ticket = await screen.findByRole('dialog', { name: a.truck });
  expect(api.getFuelEvidenceApi).toHaveBeenCalledWith(2);
  fireEvent.click(within(ticket).getByRole('button', { name: translations.vi.fuel.actions.cancel }));
  expect(history().getByText('NOV')).toBeVisible();
});

it('changes status from the row menu and prevents approval before the guard reports', async () => {
  render(<FuelTab />);
  fireEvent.contextMenu(await screen.findByText(waiting.ticket_no));
  expect(screen.getByRole('menuitem', { name: /Duyệt và ghi/ })).toBeDisabled();
  expect(screen.queryByRole('dialog')).toBeNull();
  fireEvent.click(screen.getByRole('menuitem', { name: 'Xóa' }));
  expect(api.setFuelEntryStatusApi).toHaveBeenCalledWith(waiting.id, 'dismissed');
  await waitFor(() => expect(api.getFuelEntriesApi).toHaveBeenCalledTimes(2));
  fireEvent.contextMenu(screen.getByText(mismatch.ticket_no));
  fireEvent.click(screen.getByRole('menuitem', { name: /Duyệt và ghi/ }));
  expect(api.setFuelEntryStatusApi).toHaveBeenCalledWith(mismatch.id, 'confirmed');
  expect(screen.queryByRole('menu')).toBeNull();
});

it('revokes approval from the menu without changing legacy entry status', async () => {
  api.getFuelEntriesApi.mockResolvedValue(response([{ ...newAppTicket, manual_created_at: '2026-12-16', status: 'confirmed' }]));
  render(<FuelTab />);
  fireEvent.contextMenu(await screen.findByText(newAppTicket.ticket_no));
  fireEvent.click(screen.getByRole('menuitem', { name: /Huỷ duyệt/ }));
  await waitFor(() => expect(api.setFuelEntryStatusApi).toHaveBeenCalledWith(newAppTicket.id, 'new'));
  expect(api.setFuelManualCreatedApi).not.toHaveBeenCalled();
});

it('pages sorted tickets, keeps full day totals and returns to page one on resizing', async () => {
  const tickets = Array.from({ length: 12 }, (_, i) => entry({
    id: i + 1, ticket_no: 'T-' + (i + 1), liters: i + 1, status: 'confirmed',
  }));
  api.getFuelEntriesApi.mockResolvedValue(response(tickets));
  render(<FuelTab />);
  await screen.findByText('T-12');
  expect(screen.queryByText('T-1')).toBeNull();
  expect(screen.getByText(/12 phiếu · 78/)).toBeVisible();
  fireEvent.click(screen.getByRole('button', { name: '2' }));
  expect(screen.getByText('T-1')).toBeVisible();
  expect(screen.getByText(/12 phiếu · 78/)).toBeVisible();
  fireEvent.click(screen.getByRole('button', { name: 'Số lít' }));
  expect(screen.queryByText('T-12')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '2' }));
  expect(screen.getByText('T-12')).toBeVisible();
  fireEvent.change(screen.getByRole('option', { name: /^25 / }).closest('select')!, { target: { value: '25' } });
  expect(screen.getAllByText(/^T-\d+$/)).toHaveLength(12);
  expect(screen.queryByRole('button', { name: '2' })).toBeNull();
});

it('opens a focused ticket on its own page and restores dismissed rows from the menu', async () => {
  const rows = Array.from({ length: 11 }, (_, i) => entry({ id: i + 1, ticket_no: 'PAGE-' + (i + 1) }));
  api.getFuelEntriesApi.mockResolvedValue(response(rows));
  render(<FuelTab focus={{ id: 1 }} />);
  const panel = await screen.findByRole('dialog');
  fireEvent.click(within(panel).getByRole('button', { name: translations.vi.fuel.actions.cancel }));
  expect(screen.getByText('PAGE-1')).toBeVisible();
  expect(screen.queryByText('PAGE-11')).toBeNull();
  cleanup();
  api.getFuelEntriesApi.mockResolvedValue(response([entry({ status: 'dismissed' })]));
  render(<FuelTab />);
  fireEvent.contextMenu(await screen.findByText(mismatch.ticket_no));
  fireEvent.click(screen.getByRole('menuitem', { name: 'Khôi phục' }));
  expect(api.setFuelEntryStatusApi).toHaveBeenCalledWith(1, 'new');
});

it('approves only eligible selected rows and leaves skipped and failed tickets checked', async () => {
  api.getFuelEntriesApi.mockResolvedValue(response([
    entry({ id: 3, ticket_no: 'OK' }), entry({ id: 4, ticket_no: 'ERROR' }), waiting,
    entry({ id: 5, ticket_no: 'APPROVED', status: 'confirmed' }),
  ]));
  api.setFuelEntryStatusApi.mockRejectedValueOnce(new Error('Conflict'));
  render(<FuelTab />);
  fireEvent.click(await screen.findByRole('checkbox', { name: 'Chọn tất cả trên trang này' }));
  expect(screen.getByText('Đã chọn 4 phiếu')).toBeVisible();
  fireEvent.contextMenu(screen.getByText('OK'));
  fireEvent.click(screen.getByRole('menuitem', { name: /2\/4.*Duyệt và ghi/ }));
  await waitFor(() => expect(api.getFuelEntriesApi).toHaveBeenCalledTimes(2));
  expect(api.setFuelEntryStatusApi.mock.calls).toEqual([[4, 'confirmed'], [3, 'confirmed']]);
  expect(screen.getByRole('checkbox', { name: 'Chọn ERROR' })).toBeChecked();
  expect(screen.getByRole('checkbox', { name: 'Chọn OK' })).not.toBeChecked();
  expect(screen.getByText('Đã chọn 3 phiếu')).toBeVisible();
  expect(addToast).toHaveBeenCalledWith(expect.stringContaining('Đã cập nhật 1 phiếu · Bỏ qua 2 · Lỗi 1'), 'error');
});

it('selects a range across pages and keeps right-click outside the selection local', async () => {
  api.getFuelEntriesApi.mockResolvedValue(response(Array.from({ length: 12 }, (_, i) =>
    entry({ id: i + 1, ticket_no: 'ROW-' + (i + 1) }))));
  render(<FuelTab />);
  fireEvent.click(await screen.findByRole('checkbox', { name: 'Chọn ROW-4' }));
  fireEvent.click(screen.getByRole('button', { name: '2' }));
  fireEvent.click(screen.getByRole('checkbox', { name: 'Chọn ROW-2' }), { shiftKey: true });
  expect(screen.getByText('Đã chọn 3 phiếu')).toBeVisible();
  fireEvent.contextMenu(screen.getByText('ROW-1'));
  fireEvent.click(screen.getByRole('menuitem', { name: 'Xóa' }));
  await waitFor(() => expect(api.getFuelEntriesApi).toHaveBeenCalledTimes(2));
  expect(api.setFuelEntryStatusApi.mock.calls).toEqual([[1, 'dismissed']]);
  fireEvent.contextMenu(screen.getByText('ROW-2'));
  fireEvent.click(screen.getByRole('menuitem', { name: /3\/3.*Xóa/ }));
  await waitFor(() => expect(api.getFuelEntriesApi).toHaveBeenCalledTimes(3));
  expect(api.setFuelEntryStatusApi.mock.calls.slice(1)).toEqual([[4, 'dismissed'], [3, 'dismissed'], [2, 'dismissed']]);
  expect(screen.queryByText('Đã chọn 3 phiếu')).toBeNull();
});

it('marks only pending legacy entries in a mixed selection without changing approval', async () => {
  api.getFuelEntriesApi.mockResolvedValue(response([newAppTicket, waiting]));
  render(<FuelTab />);
  fireEvent.click(await screen.findByRole('checkbox', { name: 'Chọn tất cả trên trang này' }));
  fireEvent.contextMenu(screen.getByText(waiting.ticket_no));
  fireEvent.click(screen.getByRole('menuitem', { name: /1\/2.*Đánh dấu đã tạo/ }));
  await waitFor(() => expect(api.getFuelEntriesApi).toHaveBeenCalledTimes(2));
  expect(api.setFuelManualCreatedApi.mock.calls).toEqual([[newAppTicket.id, true]]);
  expect(api.setFuelEntryStatusApi).not.toHaveBeenCalled();
  const remaining = screen.getByRole('checkbox', { name: 'Chọn ' + waiting.ticket_no });
  expect(remaining).toBeChecked();
  fireEvent.click(screen.getByRole('button', { name: 'Bỏ chọn' }));
  expect(remaining).not.toBeChecked();
});

it('selects all five filtered pages for one bulk action and clears selection on filter changes', async () => {
  const matched = Array.from({ length: 43 }, (_, i) => entry({ id: i + 1, ticket_no: 'MATCH-' + (i + 1) }));
  api.getFuelEntriesApi.mockImplementation(async (p: { view: string }) =>
    response(p.view === 'pending' ? matched : [...matched, { ...waiting, id: 44 }]));
  render(<FuelTab />);
  fireEvent.click(await screen.findByRole('button', { name: /Chọn tất cả 44 phiếu theo bộ lọc/ }));
  expect(screen.getByText('Đã chọn 44 phiếu')).toBeVisible();
  fireEvent.click(screen.getByRole('button', { name: new RegExp(translations.vi.fuel.filters.pending) }));
  const all = await screen.findByRole('button', { name: 'Chọn tất cả 43 phiếu theo bộ lọc (5 trang)' });
  expect(screen.queryByText('Đã chọn 44 phiếu')).toBeNull();
  const page = screen.getByRole('checkbox', { name: 'Chọn tất cả trên trang này' });
  fireEvent.click(page);
  expect(screen.getByText('Đã chọn 10 phiếu')).toBeVisible();
  fireEvent.click(all);
  expect(screen.getByText('Đã chọn 43 phiếu')).toBeVisible();
  fireEvent.click(screen.getByRole('button', { name: '5' }));
  expect(screen.getByRole('checkbox', { name: 'Chọn MATCH-1' })).toBeChecked();
  fireEvent.contextMenu(screen.getByText('MATCH-1'));
  fireEvent.click(screen.getByRole('menuitem', { name: /43\/43.*Xóa/ }));
  await waitFor(() => expect(api.setFuelEntryStatusApi).toHaveBeenCalledTimes(43));
  expect(api.setFuelEntryStatusApi.mock.calls).toEqual(matched.slice().reverse().map(r => [r.id, 'dismissed']));
});

it('filters stats and approved details by Vietnam today, last 7 and last 30 days across the year boundary', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  try {
    vi.setSystemTime(new Date('2026-12-31T17:30:00Z'));
    api.getFuelEntriesApi.mockResolvedValue({ ...response([]), filter_options: { trucks: ['50E-760.04'], senders: [] } });
    render(<FuelTab />);
    fireEvent.click(await screen.findByRole('tab', { name: 'Thống kê' }));
    fireEvent.change(await screen.findByLabelText('Xe', { exact: true }), { target: { value: '50E-760.04' } });
    for (const [name, date_from] of [['Hôm nay', '2027-01-01'], ['7 ngày', '2026-12-26'], ['1 tháng', '2026-12-03']]) {
      const button = screen.getByRole('button', { name });
      fireEvent.click(button);
      expect(button).toHaveAttribute('aria-pressed', 'true');
      const filters = { date_from, date_to: '2027-01-01', truck: '50E-760.04' };
      expect(api.getFuelStatsApi).toHaveBeenLastCalledWith(filters);
      expect(api.getFuelEntriesApi).toHaveBeenLastCalledWith({ ...filters, view: 'all' });
    }
    fireEvent.click(screen.getByRole('button', { name: /Lọc thêm/ }));
    fireEvent.change(screen.getByLabelText('Từ ngày'), { target: { value: '2026-12-22' } });
    expect(screen.getByRole('button', { name: '1 tháng' })).toHaveAttribute('aria-pressed', 'false');
    expect(api.getFuelStatsApi).toHaveBeenLastCalledWith({ date_from: '2026-12-22', date_to: '2027-01-01', truck: '50E-760.04' });
    fireEvent.change(screen.getByLabelText(translations.vi.fuel.month), { target: { value: '2024-02' } });
    expect(api.getFuelStatsApi).toHaveBeenLastCalledWith({ date_from: '2024-02-01', date_to: '2024-02-29', truck: '50E-760.04' });
    await waitFor(() => expect(screen.getByRole('button', { name: translations.vi.fuel.actions.refresh })).toBeEnabled());
  } finally {
    vi.useRealTimers();
  }
});

it('applies quick date filters in the log, resets paging and clears previous selections', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  try {
    vi.setSystemTime(new Date('2026-12-16T17:30:00Z'));
    api.getFuelEntriesApi.mockResolvedValue(response(Array.from({ length: 11 }, (_, i) =>
      entry({ id: i + 1, ticket_no: 'LOG-' + (i + 1) }))));
    render(<FuelTab />);
    fireEvent.click(await screen.findByRole('button', { name: '2' }));
    fireEvent.click(screen.getByRole('button', { name: /Lọc thêm/ }));
    fireEvent.click(screen.getByRole('checkbox', { name: 'Chọn LOG-1' }));
    expect(screen.getByText('Đã chọn 1 phiếu')).toBeVisible();
    for (const [name, date_from] of [['Hôm nay', '2026-12-17'], ['7 ngày', '2026-12-11'], ['1 tháng', '2026-11-18']]) {
      const button = screen.getByRole('button', { name });
      fireEvent.click(button);
      expect(button).toHaveAttribute('aria-pressed', 'true');
      expect(screen.getByLabelText('Từ ngày')).toHaveValue(date_from);
      expect(screen.getByLabelText('Đến ngày')).toHaveValue('2026-12-17');
      expect(api.getFuelEntriesApi).toHaveBeenLastCalledWith({ date_from, date_to: '2026-12-17', view: 'all' });
      expect(screen.queryByText('Đã chọn 1 phiếu')).toBeNull();
      expect(screen.getByText('LOG-11')).toBeVisible();
    }
    fireEvent.click(screen.getByRole('tab', { name: 'Thống kê' }));
    expect(screen.getByRole('button', { name: '1 tháng' })).toHaveAttribute('aria-pressed', 'true');
    await waitFor(() => expect(screen.getByRole('button', { name: translations.vi.fuel.actions.refresh })).toBeEnabled());
  } finally {
    vi.useRealTimers();
  }
});

it('switches tabs without loading again or replacing log rows with approved-only results', async () => {
  render(<FuelTab />);
  await screen.findByText(waiting.ticket_no);
  const log = screen.getByRole('tab', { selected: true });
  const stats = screen.getByRole('tab', { name: 'Thống kê' });
  fireEvent.click(screen.getByRole('button', { name: /Lọc thêm/ }));
  const from = screen.getByLabelText('Từ ngày');
  const scroller = screen.getByRole('table').parentElement!;
  fireEvent.scroll(scroller, { target: { scrollTop: 90 } });
  for (let i = 0; i < 3; i++) {
    fireEvent.click(stats);
    expect(screen.getByLabelText('Từ ngày')).toBe(from);
    expect(scroller.scrollTop).toBe(0);
    fireEvent.click(log);
    expect(screen.getByText(waiting.ticket_no)).toBeVisible();
    expect(scroller.scrollTop).toBe(90);
  }
  expect(api.getFuelEntriesApi).toHaveBeenCalledTimes(1);
  expect(api.getFuelStatsApi).toHaveBeenCalledTimes(1);
  expect(api.getFuelWatchedApi).toHaveBeenCalledTimes(1);
});

it('marks where the handled rows of a day start, after the rows still to check', async () => {
  const done = entry({ id: 3, status: 'confirmed', ticket_no: 'DONE-1', fuel_at: '2026-12-16 12:00:00' });
  api.getFuelEntriesApi.mockResolvedValue(response([done, waiting, mismatch]));
  render(<FuelTab />);
  const divider = await screen.findByText('Đã xử lý · 1 phiếu');
  const rows = screen.getAllByRole('row', { hidden: true });
  const at = (text: string) => rows.findIndex(row => row.textContent?.includes(text));
  expect(at('FLM000043044')).toBeLessThan(at('CD-2612183'));
  expect(at('CD-2612183')).toBeLessThan(rows.indexOf(divider.closest('tr')!));
  expect(rows.indexOf(divider.closest('tr')!)).toBeLessThan(at('DONE-1'));
});

describe('LitresChart', () => {
  it('shows every day of the period, empty days included, and the approved litres of each', async () => {
    const { LitresChart } = await import('./FuelStatistics');
    render(<LitresChart range={{ from: '2026-12-01', to: '2026-12-31' }} entries={[
      entry({ id: 1, status: 'confirmed', liters: 400 }),
      entry({ id: 2, status: 'confirmed', liters: 131.5, fuel_at: '2026-12-16 18:00:00' }),
      entry({ id: 3, status: 'new', liters: 999, fuel_at: '2026-12-02 08:00:00' }),
    ]} />);
    const chart = screen.getByRole('region', { name: 'Lít đổ theo ngày' });
    expect(within(chart).getByText('Cao nhất · 16/12')).toHaveTextContent('531,5 lít');
    expect(within(chart).getByTitle('16/12: 531,5 lít')).toHaveTextContent('2 lần đổ');
    expect(within(chart).getAllByRole('listitem')).toHaveLength(31);
    expect(within(chart).getByTitle('16/12: 531,5 lít')).toBeInTheDocument();
    expect(within(chart).getByTitle('02/12: 0 lít')).toBeInTheDocument();
  });

  it('groups by month over a long period and hides without approved fills', async () => {
    const { LitresChart } = await import('./FuelStatistics');
    const { container } = render(<LitresChart entries={[entry({ id: 1 })]} />);
    expect(container).toBeEmptyDOMElement();
    cleanup();
    render(<LitresChart range={{ from: '2026-10-01', to: '2026-12-31' }} entries={[entry({ id: 1, status: 'confirmed' })]} />);
    const chart = screen.getByRole('region', { name: 'Lít đổ theo tháng' });
    expect(within(chart).getAllByRole('listitem')).toHaveLength(3);
    expect(within(chart).getByTitle('12/2026: 400 lít')).toBeInTheDocument();
  });
});

it.each([
  ['Đọc lại phiếu và ảnh bảo vệ', 'Xác nhận đọc lại', api.rereadFuelEntryApi],
  ['Xóa', 'Xác nhận xóa', api.deleteFuelEntryApi],
] as const)('shows both timestamps and confirms %s', async (label, confirmation, request) => {
  api.getFuelEvidenceApi.mockResolvedValue([{ id: 10, msg_type: 'image', read: {}, kind_label: 'Ảnh' }]);
  api.getFuelEntriesApi.mockResolvedValue(response([{
    ...newAppTicket, reconciliation: { ...newAppTicket.reconciliation!, issued_at: '2026-12-16 09:52:00' },
  }]));
  render(<FuelTab focus={{ id: 1 }} />);
  const dialog = within(await screen.findByRole('dialog'));
  expect(dialog.getByText('16/12/2026 09:52')).toBeVisible();
  expect(dialog.getByText('16/12/2026 11:53')).toBeVisible();
  fireEvent.click(dialog.getByRole('button', { name: label }));
  expect(request).not.toHaveBeenCalled();
  fireEvent.click(dialog.getByRole('button', { name: confirmation }));
  await waitFor(() => expect(request).toHaveBeenCalledWith(1));
});

it('restores a ticket from trash without applying the current log filters', async () => {
  api.getFuelEntriesApi.mockImplementation(async ({ view }) => response(view === 'dismissed' ? [
    entry({ status: 'dismissed', deleted_at: '2026-12-18 14:20:00', expires_at: '2027-01-17 14:20:00', has_photos: true }),
  ] : []));
  render(<FuelTab />);
  fireEvent.click(await screen.findByRole('button', { name: 'Thùng rác' }));
  expect(await screen.findByText('Xóa vĩnh viễn lúc 17/01/2027 14:20')).toBeVisible();
  expect(api.getFuelEntriesApi).toHaveBeenCalledWith({ view: 'dismissed' });
  expect(screen.getByRole('button', { name: 'Khôi phục và đọc lại' })).toBeVisible();
  fireEvent.click(screen.getByRole('button', { name: 'Khôi phục' }));
  expect(await screen.findByText('Thùng rác trống')).toBeVisible();
  expect(api.setFuelEntryStatusApi).toHaveBeenCalledWith(1, 'new');
});

it('loads independent 7 and 30 day charts and history for just the selected truck', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  try {
    vi.setSystemTime(new Date('2026-12-31T17:30:00Z'));
    const { FuelStatistics } = await import('./FuelStatistics');
    const truck = '50E-760.04';
    const original = { truck, month: '', fills: 1, liters: 100, km: 0, l_per_100km: null };
    const stats = { by_truck: [original], by_month: [], total: original };
    const entries = [entry({ id: 1, status: 'confirmed', ticket_no: 'OLD', fuel_at: '2026-10-10 18:00:00', liters: 100 })];
    render(<FuelStatistics stats={stats} entries={entries} onRefresh={vi.fn()}
      range={{ from: '2026-10-01', to: '2026-10-31' }} />);
    fireEvent.click(screen.getByRole('button', { name: truck }));
    const detail = within(screen.getByRole('dialog', { name: /Chi tiết xe/ }));
    const bars = () => within(detail.getByRole('region', { name: 'Lít đổ theo ngày' })).getAllByRole('listitem');
    expect(bars()).toHaveLength(31);
    for (const [days, label, from] of [[7, '7 ngày', '2026-12-26'], [30, '1 tháng', '2026-12-03']] as const) {
      const selected = { ...original, liters: days * 10, km: days * 50, l_per_100km: 20 };
      api.getFuelStatsApi.mockResolvedValueOnce({ ...stats, by_truck: [selected] });
      api.getFuelEntriesApi.mockResolvedValueOnce(response([
        entry({ id: 2, status: 'confirmed', ticket_no: label + '-OK', liters: selected.liters, fuel_at: from + ' 12:00:00' }),
        entry({ id: 3, status: 'confirmed', ticket_no: 'OTHER', truck: '51D-678.90', fuel_at: from + ' 10:00:00' }),
        entry({ id: 4, status: 'new', ticket_no: 'DRAFT', fuel_at: from + ' 10:00:00' }),
      ]));
      fireEvent.click(detail.getByRole('button', { name: label }));
      expect(await detail.findByText(label + '-OK')).toBeVisible();
      const params = { truck, date_from: from, date_to: '2027-01-01' };
      expect(api.getFuelStatsApi).toHaveBeenLastCalledWith(params);
      expect(api.getFuelEntriesApi).toHaveBeenLastCalledWith({ ...params, view: 'confirmed' });
      expect(bars()).toHaveLength(days);
      expect(detail.getByText('20 L/100 km')).toBeVisible();
      expect(detail.queryByText(/^(OLD|OTHER|DRAFT)$/)).toBeNull();
    }
    fireEvent.click(detail.getByRole('button', { name: 'Kỳ đang xem' }));
    expect(detail.getByText('OLD')).toBeVisible();
    expect(bars()).toHaveLength(31);
  } finally {
    vi.useRealTimers();
  }
});

it('appends history in batches while keeping whole-period truck statistics', async () => {
  const { FuelStatistics } = await import('./FuelStatistics');
  const entries = Array.from({ length: 43 }, (_, i) => entry({
    id: i + 1, status: 'confirmed', ticket_no: 'H-' + (i + 1), liters: 10,
  }));
  const row = { truck: entries[0].truck, month: '', fills: 43, liters: 430, km: 0, l_per_100km: null };
  render(<FuelStatistics entries={entries} stats={{ total: row, by_truck: [row], by_month: [] }} onRefresh={vi.fn()} />);
  fireEvent.click(screen.getByRole('button', { name: row.truck }));
  const panel = within(screen.getByRole('dialog'));
  const list = panel.getByRole('list', { name: 'Lịch sử đổ dầu' });
  const count = () => within(list).getAllByRole('listitem').length;
  const stats = within(panel.getByRole('region', { name: 'Thống kê' }));
  expect(count()).toBe(20);
  expect(stats.getByTitle('16/12: 430 lít')).toBeInTheDocument();
  Object.defineProperties(list, { scrollHeight: { value: 2000 }, clientHeight: { value: 400 } });
  fireEvent.scroll(list, { target: { scrollTop: 200 } });
  expect(count()).toBe(20);
  fireEvent.scroll(list, { target: { scrollTop: 1500 } });
  expect(count()).toBe(40);
  fireEvent.scroll(list, { target: { scrollTop: 1600 } });
  expect(count()).toBe(43);
  expect(within(list).getByText('H-1')).toBeInTheDocument();
  expect(stats.getByTitle('16/12: 430 lít')).toBeInTheDocument();
});

it('applies dashboard truck and queue targets without treating them as ticket IDs', async () => {
  const truck = '51C-123.45';
  const { rerender } = render(<FuelTab focus={{ days: 7, view: 'stats', truck }} />);
  await waitFor(() => expect(screen.getByRole('tab', { name: 'Thống kê' })).toHaveAttribute('aria-selected', 'true'));
  expect(screen.getByRole('button', { name: '7 ngày' })).toHaveAttribute('aria-pressed', 'true');
  expect(api.getFuelStatsApi).toHaveBeenLastCalledWith(expect.objectContaining({ truck }));
  rerender(<FuelTab focus={{ days: 30, view: 'review' }} />);
  await waitFor(() => expect(api.getFuelEntriesApi).toHaveBeenLastCalledWith(expect.objectContaining({ view: 'review' })));
  expect(screen.getByRole('button', { name: '1 tháng' })).toHaveAttribute('aria-pressed', 'true');
  expect(api.getFuelEntriesApi.mock.lastCall?.[0].truck).toBeUndefined();
});

describe('ticket litres against litres pumped (full tank)', () => {
  const full = entry({
    id: 3, ticket_no: 'FLM000043050', liters: 190, ticket_liters: 300, full_tank: true, liters_diff: -110,
    proof: { ticket: photo(10, 'ticket', { liters: 300 }), pump: photo(12, 'pump', { liters: 190 }) },
  });

  it('shows both figures, the difference and the full tank mark in the log and the dialog', async () => {
    api.getFuelEntriesApi.mockResolvedValue(response([full]));
    render(<FuelTab />);
    const row = await screen.findByRole('row', { name: /FLM000043050/ });
    expect(within(row).getByText(/Phiếu 300 L · −110 L/)).toBeInTheDocument();
    expect(within(row).getByText('Đầy bình')).toBeInTheDocument();
    fireEvent.click(within(row).getByText('FLM000043050'));
    const panel = await screen.findByTestId('fuel-panel');
    const litres = within(panel).getByText('Số lít', { selector: 'td' }).closest('tr')!;
    expect(within(litres).getByText('300')).toBeInTheDocument();
    expect(within(litres).getByText('190')).toBeInTheDocument();
    expect(within(litres).getByTestId('liters-gap')).toHaveTextContent('Đầy bình · −110 L');
    expect(within(litres).getByLabelText('khớp')).toBeInTheDocument();
    expect(within(panel).getByRole('checkbox', { name: /Đầy bình/ })).toBeChecked();
  });

  it('ticking "Đầy bình" on a guard report held back by the litres lets it be approved with the tick', async () => {
    const held = entry({
      id: 4, ticket_no: 'FLM000043051', liters: 190, ticket_liters: 300, warnings: ['liters_mismatch'], needs_review: true,
      proof: { ticket: photo(10, 'ticket', { liters: 300 }), pump: photo(12, 'pump', { liters: 190 }) },
      reconciliation: {
        state: 'review', counts: { manager: 0, dispatcher: 0, guard: 4 }, missing: [], issues: ['liters'],
        guard_sent_at: '2026-12-16 11:53:00', issued_at: '', actual_at: '', issued_liters: null, actual_liters: 190, actual_odo: 54381,
      },
    });
    api.getFuelEntriesApi.mockResolvedValue(response([held]));
    api.updateFuelEntryApi.mockResolvedValue({});
    render(<FuelTab />);
    fireEvent.click(await screen.findByText('FLM000043051'));
    const panel = await screen.findByTestId('fuel-panel');
    expect(screen.getByRole('button', { name: 'Kiểm tra 4 ảnh Bảo vệ' })).toBeDisabled();
    fireEvent.click(within(panel).getByRole('checkbox', { name: /Đầy bình/ }));
    fireEvent.click(within(panel).getByRole('button', { name: /Lưu và duyệt báo cáo/ }));
    await waitFor(() => expect(api.updateFuelEntryApi).toHaveBeenCalledWith(4, { note: '', full_tank: true }, true));
  });
});
