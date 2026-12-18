import { describe, expect, it } from 'vitest';
import { litersDiffText, litersGap, sortFuelRows } from './FuelParts';
import type { FuelEntry } from '../../types';

const row = (id: number, fuel_at: string, extra: Partial<FuelEntry> = {}) =>
  ({ id, fuel_at, status: 'new', stage: 'filled', needs_review: false, reconciliation: null, warnings: [], truck: '', liters: null,
    ticket_no: '', odo: null, l_per_100km: null, ...extra }) as unknown as FuelEntry;

describe('sortFuelRows', () => {
  it('by default keeps days newest first, rows to check above checked ones, newest first', () => {
    const rows = [
      row(1, '2026-12-16 11:45:00', { status: 'confirmed' }),
      row(2, '2026-12-16 09:52:00', { needs_review: true }),
      row(3, '2026-12-16 05:53:00'),
      row(4, '2026-12-16 11:44:00', { status: 'confirmed' }),
      row(5, '2026-12-15 20:00:00'),
      row(6, '2026-12-17 01:00:00', { status: 'confirmed' }),
    ];
    expect(sortFuelRows(rows, null).map((r) => r.id)).toEqual([6, 2, 3, 1, 4, 5]);
  });

  it('sorts by a column either way, blanks always last', () => {
    const rows = [row(1, '2026-12-16 10:00:00', { liters: 200 }), row(2, '2026-12-16 11:00:00'), row(3, '2026-12-16 12:00:00', { liters: 160 })];
    expect(sortFuelRows(rows, { key: 'liters', dir: 'asc' }).map((r) => r.id)).toEqual([3, 1, 2]);
    expect(sortFuelRows(rows, { key: 'liters', dir: 'desc' }).map((r) => r.id)).toEqual([1, 3, 2]);
  });

  it('sorts plates naturally', () => {
    const rows = [row(1, 'x', { truck: '51D-678.90' }), row(2, 'x', { truck: '50E-751.14' }), row(3, 'x', { truck: '51C-123.45' })];
    expect(sortFuelRows(rows, { key: 'truck', dir: 'asc' }).map((r) => r.truck)).toEqual(['50E-751.14', '51C-123.45', '51D-678.90']);
  });
});

describe('litersGap', () => {
  const g = (extra: Partial<FuelEntry>) => litersGap(row(1, 'x', { proof: {}, ...extra }));

  it('is nothing to look at when the pump matches the ticket', () => {
    expect(g({ liters: 400, ticket_liters: 400.5 })).toMatchObject({ diff: -0.5, ok: true });
    expect(litersDiffText(g({ liters: 400, ticket_liters: 400.5 })!)).toBe('');
  });

  it('flags less than the ticket unless the tank was full, and more than the ticket always', () => {
    expect(g({ liters: 190, ticket_liters: 300 })).toMatchObject({ diff: -110, full: false, ok: false });
    expect(g({ liters: 190, ticket_liters: 300, full_tank: true })).toMatchObject({ diff: -110, full: true, ok: true });
    expect(g({ liters: 320, ticket_liters: 300, full_tank: true })).toMatchObject({ diff: 20, ok: false });
    expect(litersDiffText(g({ liters: 190, ticket_liters: 300 })!)).toBe('−110 L');
    expect(litersDiffText(g({ liters: 320, ticket_liters: 300 })!)).toBe('+20 L');
  });

  it('uses the ticket photo and the pump display when the row has no typed figures', () => {
    const proof = { ticket: { liters: 300 }, pump: { liters: 190 } } as unknown as FuelEntry['proof'];
    expect(g({ liters: 300, proof })).toMatchObject({ ticket: 300, pumped: 190, diff: -110 });
    expect(g({ liters: 190 })).toBeNull();
  });
});
