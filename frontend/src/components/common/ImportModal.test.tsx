import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { translations } from '../../i18n/translations';
import type { ImportPreview } from '../../types';

const addToast = vi.fn();
vi.mock('../../context/AppContext', () => ({ useApp: () => ({ t: translations.vi, addToast }) }));

const { importApi, exportApi, vesselWatch, vesselSync } = vi.hoisted(() => ({
  importApi: { template: vi.fn(), preview: vi.fn(), commit: vi.fn() },
  exportApi: vi.fn(),
  vesselWatch: vi.fn(),
  vesselSync: vi.fn(),
}));
vi.mock('../../services/api', () => ({
  importExcelApi: importApi,
  exportColumnsExcelApi: (...a: unknown[]) => exportApi(...a),
  addVesselWatchlistBatch: (...a: unknown[]) => vesselWatch(...a),
  syncVesselWatchlist: (...a: unknown[]) => vesselSync(...a),
  addContainerWatchlistBatch: vi.fn(),
  syncContainerWatchlist: vi.fn(),
}));

import { ImportModal } from './ImportModal';

const m = translations.vi.excelImport;

const PREVIEW: ImportPreview = {
  tab: 'fleet_vehicle', sheets: ['Sheet1'], sheet: 'Sheet1', header_row: 1, mode: 'skip', warnings: ['Cột "Màu" không có trong tab này, đã bỏ qua'],
  columns: [{ header: 'Biển số', key: 'plate', status: 'matched' }, { header: 'Ghi chú', key: 'note', status: 'matched' },
    { header: 'Màu', key: null, status: 'unknown' }],
  counts: { new: 2, update: 0, skip: 1, error: 1 },
  rows: [
    { row_no: 2, status: 'new', data: { plate: '51C-123.45', note: 'a' }, errors: [], warnings: [], existing_id: null },
    { row_no: 3, status: 'new', data: { plate: '51C-234.56', note: '' }, errors: [], warnings: [], existing_id: null },
    { row_no: 4, status: 'skip', data: { plate: '51C-000.01', note: '' }, errors: [], warnings: [], existing_id: 9 },
    { row_no: 5, status: 'error', data: { plate: '', note: 'x' }, errors: ['Cần nhập biển số xe'], warnings: [], existing_id: null },
  ],
};

const file = new File(['x'], 'xe.xlsx');
const choose = () => fireEvent.change(screen.getByTestId('import-file'), { target: { files: [file] } });

beforeEach(() => {
  addToast.mockReset();
  Object.values(importApi).forEach((f) => f.mockReset());
  importApi.preview.mockResolvedValue(PREVIEW);
  importApi.commit.mockResolvedValue({ created: 1, updated: 0, skipped: 0, errors: [] });
  exportApi.mockReset().mockResolvedValue(new Blob(['x']));
  vesselWatch.mockReset().mockResolvedValue({ status: 'success', added: 1 });
  vesselSync.mockReset().mockResolvedValue({});
  (URL as any).createObjectURL = vi.fn(() => 'blob:x');
  (URL as any).revokeObjectURL = vi.fn();
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
});

describe('ImportModal', () => {
  it('previews the file (errors first), imports only the ticked new / update rows and reports the result', async () => {
    const onImported = vi.fn();
    render(<ImportModal isOpen onClose={vi.fn()} tab="fleet_vehicle" onImported={onImported} />);
    choose();
    await screen.findByTestId('import-row-5');
    expect(importApi.preview).toHaveBeenCalledWith('fleet_vehicle', file, 'skip', undefined, undefined);
    expect(screen.getByText('Cần nhập biển số xe')).toBeInTheDocument();
    expect(screen.queryByTestId('import-row-2')).toBeNull();          // the error filter is on
    expect(screen.getByText(PREVIEW.warnings[0])).toBeInTheDocument();

    fireEvent.click(screen.getByText(`${translations.vi.common.all} 4`));
    fireEvent.click(within(screen.getByTestId('import-row-3')).getByRole('checkbox'));   // untick row 3
    fireEvent.click(screen.getByText(m.commit.replace('{count}', '1')));
    await waitFor(() => expect(importApi.commit).toHaveBeenCalled());
    expect(importApi.commit).toHaveBeenCalledWith('fleet_vehicle', [{ row_no: 2, data: PREVIEW.rows[0].data }], 'skip', undefined);
    expect(onImported).toHaveBeenCalled();
    // skipped = the stored row + the unticked one; the preview's error row is listed
    expect(await screen.findByText(m.resultSkipped)).toBeInTheDocument();
    expect(screen.getByText(/Dòng 5:/)).toBeInTheDocument();
    fireEvent.click(screen.getByText(m.downloadErrors));
    await waitFor(() => expect(exportApi).toHaveBeenCalled());
    const [rows, columns] = exportApi.mock.calls[0];
    expect(rows).toEqual([{ plate: '', note: 'x', __row: 5, __reason: 'Cần nhập biển số xe' }]);
    expect(columns.at(-1).header).toBe(m.errorReason);
  });

  it('re-previews when the mode changes', async () => {
    render(<ImportModal isOpen onClose={vi.fn()} tab="fleet_vehicle" onImported={vi.fn()} />);
    choose();
    await screen.findByTestId('import-row-5');
    fireEvent.click(screen.getByLabelText(m.modes.update));
    await waitFor(() => expect(importApi.preview).toHaveBeenLastCalledWith('fleet_vehicle', file, 'update', undefined, 'Sheet1'));
  });

  it('needs a collection for booking / vessel / container', () => {
    render(<ImportModal isOpen onClose={vi.fn()} tab="booking" onImported={vi.fn()} />);
    expect(screen.getByText(m.noCollection)).toBeInTheDocument();
    expect(screen.getByText(m.drop).closest('button')).toBeDisabled();
  });

  it('adds imported vessels to the watchlist and looks them up when asked', async () => {
    importApi.preview.mockResolvedValue({
      ...PREVIEW, tab: 'vessel', counts: { new: 1, update: 0, skip: 0, error: 0 },
      columns: [{ header: 'Tên tàu', key: 'vessel_name', status: 'matched' }],
      rows: [{ row_no: 2, status: 'new', data: { site_id: 'CTL', vessel_name: 'EVER OATH', in_out_voyage: '123E' },
        errors: [], warnings: [], existing_id: null }],
    });
    const onImported = vi.fn();
    render(<ImportModal isOpen onClose={vi.fn()} tab="vessel" collectionId={3} collectionName="T12" onImported={onImported} />);
    expect(screen.getByText(m.collection.replace('{name}', 'T12'))).toBeInTheDocument();
    choose();
    await screen.findByTestId('import-row-2');
    fireEvent.click(screen.getByLabelText(m.syncNow));
    fireEvent.click(screen.getByText(m.commit.replace('{count}', '1')));
    await waitFor(() => expect(vesselSync).toHaveBeenCalledWith(3));
    expect(vesselWatch).toHaveBeenCalledWith(3, [{ site_id: 'CTL', vessel_name: 'EVER OATH', voyage: '123E' }]);
    expect(onImported).toHaveBeenCalledTimes(2);
  });
});
