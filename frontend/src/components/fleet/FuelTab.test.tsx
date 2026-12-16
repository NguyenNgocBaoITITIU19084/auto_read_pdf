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
  getFuelEntriesApi: vi.fn(),
  getFuelStatsApi: vi.fn(),
  getFuelWatchedApi: vi.fn(),
  getFuelEvidenceApi: vi.fn(),
  setFuelEntryStatusApi: vi.fn(),
  updateFuelEntryApi: vi.fn(),
};
vi.mock('../../services/api', () => ({
  getFuelEntriesApi: (...a: unknown[]) => api.getFuelEntriesApi(...a),
  getFuelStatsApi: (...a: unknown[]) => api.getFuelStatsApi(...a),
  getFuelWatchedApi: (...a: unknown[]) => api.getFuelWatchedApi(...a),
  getFuelEvidenceApi: (...a: unknown[]) => api.getFuelEvidenceApi(...a),
  setFuelEntryStatusApi: (...a: unknown[]) => api.setFuelEntryStatusApi(...a),
  updateFuelEntryApi: (...a: unknown[]) => api.updateFuelEntryApi(...a),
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
  items, counts: { all: 2, waiting: 1, review: 1, confirmed: 0, dismissed: 0 },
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

  it('opens a row in the side panel: ticket against pump, then confirm moves to the next row', async () => {
    render(<FuelTab />);
    fireEvent.click(await screen.findByText('FLM000043044'));
    const panel = await screen.findByTestId('fuel-panel');
    expect(within(panel).getByText('Số lít trụ bơm khác số lít trên phiếu')).toBeTruthy();
    const litres = within(panel).getByText('Số lít', { selector: 'td' }).closest('tr')!;
    expect(within(litres).getByText('400')).toBeTruthy();
    expect(within(litres).getByText('395')).toBeTruthy();
    expect(within(litres).getByLabelText('lệch')).toBeTruthy();
    fireEvent.click(within(panel).getByRole('button', { name: /Đúng, xác nhận/ }));
    await waitFor(() => expect(api.setFuelEntryStatusApi).toHaveBeenCalledWith(1, 'confirmed'));
    await waitFor(() => expect(within(screen.getByTestId('fuel-panel')).getByText('51C-431.29')).toBeTruthy());
  });

  it('an edited figure is saved and confirmed in one step', async () => {
    api.updateFuelEntryApi.mockResolvedValue({});
    render(<FuelTab />);
    fireEvent.click(await screen.findByText('FLM000043044'));
    const panel = await screen.findByTestId('fuel-panel');
    fireEvent.change(within(panel).getByDisplayValue('400'), { target: { value: '395' } });
    fireEvent.click(within(panel).getByRole('button', { name: /Lưu & xác nhận/ }));
    await waitFor(() => expect(api.updateFuelEntryApi).toHaveBeenCalledWith(1, expect.objectContaining({ liters: '395' })));
  });
});
