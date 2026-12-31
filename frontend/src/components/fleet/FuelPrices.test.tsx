import { beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { translations } from '../../i18n/translations';
import type { FuelPrice } from '../../types';

vi.mock('../../context/AppContext', () => ({ useApp: () => ({ t: translations.vi }) }));
const api = { getFuelPricesApi: vi.fn(), saveFuelPriceApi: vi.fn(), deleteFuelPriceApi: vi.fn() };
vi.mock('../../services/api', () => ({
  getFuelPricesApi: (...a: unknown[]) => api.getFuelPricesApi(...a),
  saveFuelPriceApi: (...a: unknown[]) => api.saveFuelPriceApi(...a),
  deleteFuelPriceApi: (...a: unknown[]) => api.deleteFuelPriceApi(...a),
}));

import { FuelPricesModal } from './FuelPrices';

const price = (over: Partial<FuelPrice>): FuelPrice => ({
  id: 1, product: 'diesel', effective_from: '2026-12-01', price: 18500, vat_rate: 10, price_with_vat: 20350, note: '',
  updated_at: '', ...over,
});

beforeEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('FuelPricesModal', () => {
  it('opens on a new price when there is none, and saves it as typed', async () => {
    api.getFuelPricesApi.mockResolvedValueOnce([]).mockResolvedValueOnce([price({})]);
    api.saveFuelPriceApi.mockResolvedValue(price({}));
    const changed = vi.fn();
    render(<FuelPricesModal onClose={() => {}} onChanged={changed} />);
    const field = await screen.findByLabelText('Đơn giá chưa VAT (đ/lít)');
    fireEvent.change(screen.getByLabelText('Áp dụng từ ngày'), { target: { value: '2026-12-01' } });
    fireEvent.change(field, { target: { value: '18.500' } });
    fireEvent.click(screen.getByRole('button', { name: 'Lưu' }));
    await waitFor(() => expect(changed).toHaveBeenCalled());
    expect(api.saveFuelPriceApi).toHaveBeenCalledWith(
      { effective_from: '2026-12-01', price: '18.500', vat_rate: '10', note: '' }, {}, undefined);
    expect(await screen.findByText('20.350')).toBeTruthy();
  });

  it('marks the price in effect today and edits a row in place', async () => {
    api.getFuelPricesApi.mockResolvedValue([price({ id: 2, effective_from: '2099-01-01', price: 19000 }), price({})]);
    api.saveFuelPriceApi.mockResolvedValue(price({}));
    render(<FuelPricesModal onClose={() => {}} onChanged={() => {}} />);
    expect(await screen.findByText('Đang áp dụng')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Sửa 01/12/2026' }));
    fireEvent.change(screen.getByLabelText('Đơn giá chưa VAT (đ/lít)'), { target: { value: '18.600' } });
    fireEvent.click(screen.getByRole('button', { name: 'Lưu' }));
    await waitFor(() => expect(api.saveFuelPriceApi).toHaveBeenCalledWith(
      { effective_from: '2026-12-01', price: '18.600', vat_rate: '10', note: '' }, {}, 1));
  });
});
