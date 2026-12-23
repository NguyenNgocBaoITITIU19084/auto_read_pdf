import { beforeEach, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { translations } from '../../i18n/translations';
import { FuelProductContext, productText } from './fuelProduct';
import { FuelTab } from './FuelTab';
import { FuelEntryPicker } from './FuelAttach';

const addToast = vi.fn();
vi.mock('../../context/AppContext', () => ({ useApp: () => ({ t: translations.vi }) }));
vi.mock('../../context/ToastContext', () => ({ useToastActions: () => ({ addToast }) }));
vi.mock('../common/ExportModal', () => ({ ExportModal: () => null }));
const row = {
  id: 5, product: 'urea', message_id: null, account_uid: '', thread_id: '', sender_name: '', fuel_at: '2026-12-16 08:00:00', liters: 20,
  ticket_no: '9', plate: '50E-760.04', odo: 1000, raw_text: '', note: '', source: 'manual', status: 'new', truck: '50E-760.04',
  vehicle_plate: '50E-760.04', vehicle_category: 'truck', warnings: [], needs_review: false, proof: {}, stage: 'filled', evidence: [],
  interval_km: null, l_per_100km: null, prev_odo: null, ticket_liters: null, full_tank: false, manual_created_at: '',
};
const api = vi.hoisted(() => ({
  getFuelEntriesApi: vi.fn(), getFuelStatsApi: vi.fn(), getFuelWatchedApi: vi.fn(), createFuelEntryApi: vi.fn(), updateFuelEntryApi: vi.fn(),
  fuelEvidenceImageUrl: () => '',
}));
vi.mock('../../services/api', () => api);
vi.mock('../../services/zaloApi', () => ({ getZaloConversations: vi.fn(async () => ({ items: [] })), zaloMessageMediaUrl: () => '' }));

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  api.getFuelEntriesApi.mockResolvedValue({ items: [row], counts: { pending: 1 }, filter_options: { trucks: [], senders: [] } });
  api.getFuelStatsApi.mockResolvedValue({ by_month: [], by_truck: [], total: {} });
  api.getFuelWatchedApi.mockResolvedValue([]);
  api.createFuelEntryApi.mockResolvedValue(row);
  api.updateFuelEntryApi.mockResolvedValue(row);
});

const openTab = () => render(<FuelProductContext.Provider value="urea"><FuelTab /></FuelProductContext.Provider>);

it('leaves no fuel wording in the urea texts, in either language', () => {
  expect(JSON.stringify(productText(translations.vi.fuel, 'urea'))).not.toMatch(/dầu/i);
  expect(JSON.stringify(productText(translations.en.fuel, 'urea'))).not.toMatch(/\bfuel\b/i);
  expect(productText(translations.vi.fuel, 'diesel')).toBe(translations.vi.fuel);
});

it('reads and writes only the urea log', async () => {
  openTab();
  await screen.findByRole('tab', { name: /Sổ đổ urê/ });
  await screen.findByText('50E-760.04', { selector: 'td div' });
  for (const call of [api.getFuelEntriesApi, api.getFuelStatsApi, api.getFuelWatchedApi]) {
    expect(call).toHaveBeenCalledWith(expect.objectContaining({ product: 'urea' }));
  }
  fireEvent.click(screen.getByTitle('Thêm'));
  screen.getByText('Thêm lần đổ urê');
  fireEvent.submit(document.querySelector('form')!);
  await waitFor(() => expect(api.createFuelEntryApi).toHaveBeenCalledWith(expect.objectContaining({ product: 'urea' })));
});

it('moves a ticket that is in the wrong log', async () => {
  openTab();
  fireEvent.click(await screen.findByText('50E-760.04', { selector: 'td div' }));
  fireEvent.click(await screen.findByText('Chuyển sang sổ dầu'));
  await waitFor(() => expect(api.updateFuelEntryApi).toHaveBeenCalledWith(5, { product: 'diesel' }));
});

it('offers the urea tickets for a message that names urea', async () => {
  render(<FuelEntryPicker message={{ id: 1, created_at: '2026-12-16 08:00:00', content: 'đổ Urê 20 lít' }} onClose={() => {}} />);
  await waitFor(() => expect(api.getFuelEntriesApi).toHaveBeenLastCalledWith(expect.objectContaining({ product: 'urea' })));
  fireEvent.click(screen.getByRole('button', { name: 'Đổ dầu' }));
  await waitFor(() => expect(api.getFuelEntriesApi).toHaveBeenLastCalledWith({ date_from: '2026-12-14', date_to: '2026-12-18', view: 'all' }));
});

it('asks for no ticket number or ticket photo in the urea log', async () => {
  const photo = { message_id: 1, media_url: '', kind: 'plate', plate: '50E-760.04', liters: null, ticket_no: '', odo: null };
  api.getFuelEntriesApi.mockResolvedValue({
    items: [{ ...row, ticket_no: '', source: 'zalo_photo', proof: { plate: photo } }], counts: { pending: 1 }, filter_options: { trucks: [], senders: [] },
  });
  openTab();
  await screen.findByText('50E-760.04', { selector: 'td div' });
  expect([...document.querySelectorAll('[data-slot]')].map((e) => e.getAttribute('data-slot'))).toEqual(['plate', 'pump', 'odo']);
  fireEvent.click(screen.getByTitle('Thêm'));
  expect(screen.queryByText('Số phiếu')).toBeNull();
});
