import React, { useMemo, useRef, useState } from 'react';
import { AlertTriangle, ArrowLeft, Download, FileSpreadsheet, Loader2, Upload } from 'lucide-react';
import { Modal } from './Modal';
import { useApp } from '../../context/AppContext';
import {
  addContainerWatchlistBatch, addVesselWatchlistBatch, exportColumnsExcelApi, importExcelApi,
  syncContainerWatchlist, syncVesselWatchlist,
} from '../../services/api';
import { tf } from '../../services/i18nFormat';
import type { ImportCommitResult, ImportMode, ImportPreview, ImportRowStatus, ImportTab } from '../../types';
import { errorText } from './ExportTemplateManager';

export interface ImportModalProps {
  isOpen: boolean;
  onClose: () => void;
  tab: ImportTab;
  /** Booking, vessel and container rows go into this collection */
  collectionId?: number | null;
  collectionName?: string;
  /** Called after rows were written, to reload the table */
  onImported: () => void;
}

/** Rows drawn in the preview table (the counts above always cover the whole file) */
export const PREVIEW_LIMIT = 300;
const MODES: ImportMode[] = ['skip', 'update', 'overwrite'];
const NEEDS_COLLECTION: ImportTab[] = ['booking', 'vessel', 'container'];
const PORT_TABS: ImportTab[] = ['vessel', 'container'];

const STATUS_STYLE: Record<ImportRowStatus, string> = {
  new: 'bg-emerald-100 text-emerald-700 dark:bg-emerald-900/40 dark:text-emerald-300',
  update: 'bg-blue-100 text-blue-700 dark:bg-blue-900/40 dark:text-blue-300',
  skip: 'bg-slate-100 text-slate-600 dark:bg-slate-800 dark:text-slate-300',
  error: 'bg-rose-100 text-rose-700 dark:bg-rose-900/40 dark:text-rose-300',
};

const saveBlob = (blob: Blob, name: string) => {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  a.click();
  URL.revokeObjectURL(url);
};

/** Import an .xlsx into a tab: choose the file, preview every row (nothing is written yet), then import. */
export const ImportModal: React.FC<ImportModalProps> = ({ isOpen, onClose, tab, collectionId, collectionName, onImported }) => {
  const { t, addToast } = useApp();
  const m = t.excelImport;
  const inputRef = useRef<HTMLInputElement>(null);
  const [file, setFile] = useState<File | null>(null);
  const [mode, setMode] = useState<ImportMode>('skip');
  const [preview, setPreview] = useState<ImportPreview | null>(null);
  const [excluded, setExcluded] = useState<Set<number>>(new Set());
  const [filter, setFilter] = useState<ImportRowStatus | 'all'>('all');
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<ImportCommitResult | null>(null);
  const [watch, setWatch] = useState(true);
  const [syncNow, setSyncNow] = useState(false);
  const [dragOver, setDragOver] = useState(false);

  const needsCollection = NEEDS_COLLECTION.includes(tab);
  const isPortTab = PORT_TABS.includes(tab);
  const blocked = needsCollection && !collectionId;

  const reset = () => {
    setFile(null); setPreview(null); setResult(null); setExcluded(new Set()); setFilter('all');
  };
  const close = () => {
    reset();
    onClose();
  };

  const runPreview = async (f: File, nextMode: ImportMode = mode, sheet?: string) => {
    setBusy(true);
    try {
      const pv = await importExcelApi.preview(tab, f, nextMode, collectionId, sheet ?? preview?.sheet);
      setPreview(pv);
      setExcluded(new Set());
      setFilter(pv.counts.error > 0 ? 'error' : 'all');
    } catch (err) {
      addToast(errorText(err, t.common.error), 'error');
      setPreview(null);
    } finally {
      setBusy(false);
    }
  };

  const pick = (f: File | undefined | null) => {
    if (!f) return;
    setFile(f);
    setPreview(null);
    void runPreview(f, mode, undefined);
  };

  const changeMode = (next: ImportMode) => {
    setMode(next);
    if (file && preview) void runPreview(file, next);
  };

  const downloadTemplate = async () => {
    try {
      saveBlob(await importExcelApi.template(tab), `mau_nhap_${tab}.xlsx`);
    } catch (err) {
      addToast(errorText(err, t.common.error), 'error');
    }
  };

  const matched = useMemo(() => (preview?.columns || []).filter((c) => c.key), [preview]);
  const ignored = useMemo(() => (preview?.columns || []).filter((c) => !c.key), [preview]);
  const writable = useMemo(
    () => (preview?.rows || []).filter((r) => (r.status === 'new' || r.status === 'update') && !excluded.has(r.row_no)),
    [preview, excluded],
  );
  const visible = useMemo(
    () => (preview?.rows || []).filter((r) => filter === 'all' || r.status === filter),
    [preview, filter],
  );

  const toggle = (rowNo: number) => setExcluded((prev) => {
    const next = new Set(prev);
    if (next.has(rowNo)) next.delete(rowNo); else next.add(rowNo);
    return next;
  });

  const addToWatchlist = async (rowNos: Set<number>) => {
    if (!collectionId || !preview) return;
    const rows = preview.rows.filter((r) => rowNos.has(r.row_no));
    const s = (v: unknown) => String(v ?? '');
    const added = tab === 'vessel'
      ? (await addVesselWatchlistBatch(collectionId, rows.map((r) => ({
        site_id: s(r.data.site_id), vessel_name: s(r.data.vessel_name), voyage: s(r.data.in_out_voyage) })))).added
      : (await addContainerWatchlistBatch(collectionId, rows.map((r) => ({
        site_id: s(r.data.site_id), container_no: s(r.data.containerno), event_type: s(r.data.event_type) })))).added;
    addToast(tf(m.watched, { count: added }), 'success');
    if (syncNow) {
      addToast(m.syncing, 'info');
      await (tab === 'vessel' ? syncVesselWatchlist(collectionId) : syncContainerWatchlist(collectionId));
      addToast(m.synced, 'success');
    }
  };

  const doImport = async () => {
    if (!preview || writable.length === 0) return;
    setBusy(true);
    try {
      const res = await importExcelApi.commit(tab, writable.map((r) => ({ row_no: r.row_no, data: r.data })), mode, collectionId);
      const unsent = preview.rows.filter((r) => r.status === 'skip' || ((r.status === 'new' || r.status === 'update') && excluded.has(r.row_no)));
      const full: ImportCommitResult = {
        ...res,
        skipped: res.skipped + unsent.length,
        errors: [...preview.rows.filter((r) => r.status === 'error').map((r) => ({ row_no: r.row_no, message: r.errors.join('; ') })),
          ...res.errors].sort((a, b) => a.row_no - b.row_no),
      };
      setResult(full);
      addToast(tf(m.done, { created: res.created, updated: res.updated, skipped: full.skipped, errors: full.errors.length }),
        full.errors.length ? 'info' : 'success');
      if (res.created + res.updated > 0) {
        onImported();
        if (isPortTab && watch) {
          const failed = new Set(res.errors.map((e) => e.row_no));
          try {
            await addToWatchlist(new Set(writable.map((r) => r.row_no).filter((n) => !failed.has(n))));
            if (syncNow) onImported();
          } catch (err) {
            addToast(errorText(err, t.common.error), 'error');
          }
        }
      }
    } catch (err) {
      addToast(errorText(err, t.common.error), 'error');
    } finally {
      setBusy(false);
    }
  };

  const downloadErrors = async () => {
    if (!preview || !result) return;
    const reasons = new Map(result.errors.map((e) => [e.row_no, e.message]));
    const rows = preview.rows.filter((r) => reasons.has(r.row_no))
      .map((r) => ({ ...r.data, __row: r.row_no, __reason: reasons.get(r.row_no) || '' }));
    const columns = [
      { key: '__row', header: m.row, color: null, fill: 'header' as const },
      ...matched.map((c) => ({ key: c.key as string, header: c.header, color: null, fill: 'header' as const })),
      { key: '__reason', header: m.errorReason, color: 'red' as const, fill: 'column' as const },
    ];
    try {
      const name = `loi_nhap_${tab}.xlsx`;
      saveBlob(await exportColumnsExcelApi(rows, columns, name), name);
    } catch (err) {
      addToast(errorText(err, t.common.error), 'error');
    }
  };

  const step = result ? 3 : preview ? 2 : 1;
  const title = tf(m.title, { tab: m.tabs[tab] });

  return (
    <Modal isOpen={isOpen} onClose={close} title={title} maxWidth={step === 1 ? 'max-w-xl' : 'max-w-5xl'}>
      <div className="space-y-4 text-sm">
        <ol className="flex items-center gap-2 text-xs">
          {[m.stepFile, m.stepPreview, m.stepResult].map((label, i) => (
            <li key={label} className={`flex items-center gap-1 ${step === i + 1 ? 'font-semibold text-emerald-700 dark:text-emerald-400' : 'text-slate-400'}`}>
              <span className={`flex h-5 w-5 items-center justify-center rounded-full border ${step === i + 1 ? 'border-emerald-600' : 'border-slate-300 dark:border-slate-600'}`}>{i + 1}</span>
              {label}
              {i < 2 && <span className="mx-1 text-slate-300">›</span>}
            </li>
          ))}
        </ol>

        {needsCollection && (
          <p className={`rounded-lg px-3 py-2 text-xs ${blocked ? 'bg-rose-50 text-rose-700 dark:bg-rose-900/30 dark:text-rose-300' : 'bg-slate-50 text-slate-600 dark:bg-slate-800 dark:text-slate-300'}`}>
            {blocked ? m.noCollection : tf(m.collection, { name: collectionName || '' })}
          </p>
        )}

        {step === 1 && (
          <>
            <button
              type="button"
              disabled={blocked || busy}
              onClick={() => inputRef.current?.click()}
              onDragOver={(e) => { e.preventDefault(); setDragOver(true); }}
              onDragLeave={() => setDragOver(false)}
              onDrop={(e) => { e.preventDefault(); setDragOver(false); if (!blocked) pick(e.dataTransfer.files?.[0]); }}
              className={`flex w-full flex-col items-center gap-2 rounded-xl border-2 border-dashed px-4 py-8 transition-colors disabled:opacity-50 ${dragOver ? 'border-emerald-500 bg-emerald-50 dark:bg-emerald-900/20' : 'border-slate-300 hover:border-emerald-400 dark:border-slate-600'}`}
            >
              {busy ? <Loader2 className="h-8 w-8 animate-spin text-emerald-600" /> : <Upload className="h-8 w-8 text-emerald-600" />}
              <span className="font-medium text-slate-700 dark:text-slate-200">{busy ? m.reading : m.drop}</span>
              <span className="text-xs text-slate-500">{m.dropHint}</span>
            </button>
            <input
              ref={inputRef}
              type="file"
              accept=".xlsx,.xlsm,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
              className="hidden"
              data-testid="import-file"
              onChange={(e) => { pick(e.target.files?.[0]); e.target.value = ''; }}
            />
            <ModePicker mode={mode} onChange={setMode} labels={m} />
            <div className="flex justify-between">
              <button type="button" onClick={() => void downloadTemplate()}
                className="flex items-center gap-1 rounded-lg border border-slate-200 px-3 py-1.5 text-xs font-medium text-slate-600 hover:bg-slate-50 dark:border-slate-700 dark:text-slate-300 dark:hover:bg-slate-800">
                <Download className="h-3.5 w-3.5" /> {m.template}
              </button>
              <button type="button" onClick={close} className="rounded-lg px-3 py-1.5 text-xs text-slate-600 hover:bg-slate-100 dark:text-slate-300 dark:hover:bg-slate-800">
                {t.common.cancel}
              </button>
            </div>
          </>
        )}

        {step === 2 && preview && (
          <>
            <div className="flex flex-wrap items-center gap-2">
              <FileSpreadsheet className="h-4 w-4 text-emerald-600" />
              <span className="font-medium">{file?.name}</span>
              {preview.sheets.length > 1 && (
                <label className="flex items-center gap-1 text-xs">
                  {m.sheet}
                  <select value={preview.sheet} disabled={busy}
                    onChange={(e) => file && void runPreview(file, mode, e.target.value)}
                    className="rounded border border-slate-200 bg-white px-1 py-0.5 dark:border-slate-700 dark:bg-slate-800">
                    {preview.sheets.map((s) => <option key={s} value={s}>{s}</option>)}
                  </select>
                </label>
              )}
              {busy && <Loader2 className="h-4 w-4 animate-spin text-slate-400" />}
            </div>

            <div className="flex flex-wrap gap-1.5" role="group">
              {(['all', 'new', 'update', 'skip', 'error'] as const).map((s) => (
                <button key={s} type="button" onClick={() => setFilter(s)}
                  className={`rounded-full px-2.5 py-0.5 text-xs font-medium ring-1 ${filter === s ? 'ring-emerald-500' : 'ring-transparent'} ${s === 'all' ? 'bg-slate-100 dark:bg-slate-800' : STATUS_STYLE[s]}`}>
                  {s === 'all' ? `${t.common.all} ${preview.rows.length}` : `${m.status[s]} ${preview.counts[s]}`}
                </button>
              ))}
            </div>

            <div className="text-xs text-slate-500 dark:text-slate-400">
              <span className="font-medium text-slate-600 dark:text-slate-300">{tf(m.columnsMatched, { count: matched.length })}: </span>
              {matched.map((c) => c.header).join(', ')}
              {ignored.length > 0 && (
                <span> · <span className="font-medium">{m.columnsIgnored}: </span>{ignored.map((c) => c.header).join(', ')}</span>
              )}
            </div>
            {preview.warnings.length > 0 && (
              <ul className="list-inside list-disc text-xs text-amber-700 dark:text-amber-400">
                {preview.warnings.map((w) => <li key={w}>{w}</li>)}
              </ul>
            )}

            <div className="max-h-[45vh] overflow-auto rounded-lg border border-slate-200 dark:border-slate-700">
              <table className="min-w-full text-xs">
                <thead className="sticky top-0 bg-slate-50 dark:bg-slate-800">
                  <tr>
                    <th className="w-8 px-2 py-1.5" />
                    <th className="px-2 py-1.5 text-left">{m.row}</th>
                    <th className="px-2 py-1.5 text-left" />
                    {matched.map((c) => <th key={c.header} className="whitespace-nowrap px-2 py-1.5 text-left">{c.header}</th>)}
                    <th className="px-2 py-1.5 text-left">{m.note}</th>
                  </tr>
                </thead>
                <tbody>
                  {visible.slice(0, PREVIEW_LIMIT).map((r) => {
                    const writableRow = r.status === 'new' || r.status === 'update';
                    return (
                      <tr key={r.row_no} className="border-t border-slate-100 dark:border-slate-800" data-testid={`import-row-${r.row_no}`}>
                        <td className="px-2 py-1">
                          {writableRow && (
                            <input type="checkbox" checked={!excluded.has(r.row_no)} onChange={() => toggle(r.row_no)}
                              aria-label={`${m.row} ${r.row_no}`} />
                          )}
                        </td>
                        <td className="px-2 py-1 text-slate-500">{r.row_no}</td>
                        <td className="px-2 py-1">
                          <span className={`whitespace-nowrap rounded px-1.5 py-0.5 text-[11px] font-medium ${STATUS_STYLE[r.status]}`}>{m.status[r.status]}</span>
                        </td>
                        {matched.map((c) => (
                          <td key={c.header} className="max-w-[180px] truncate px-2 py-1" title={String(r.data[c.key as string] ?? '')}>
                            {String(r.data[c.key as string] ?? '')}
                          </td>
                        ))}
                        <td className="min-w-[200px] px-2 py-1">
                          {r.errors.map((e) => <div key={e} className="text-rose-600 dark:text-rose-400">{e}</div>)}
                          {r.warnings.map((w) => <div key={w} className="text-amber-600 dark:text-amber-400">{w}</div>)}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
            {visible.length > PREVIEW_LIMIT && (
              <p className="text-xs text-slate-500">{tf(m.showing, { shown: PREVIEW_LIMIT, total: visible.length })}</p>
            )}

            <ModePicker mode={mode} onChange={changeMode} labels={m} disabled={busy} />

            {isPortTab && (
              <div className="space-y-1.5 rounded-lg bg-amber-50 px-3 py-2 text-xs text-amber-800 dark:bg-amber-900/20 dark:text-amber-300">
                <p className="flex gap-1"><AlertTriangle className="h-3.5 w-3.5 shrink-0" />{m.portNote}</p>
                <label className="flex items-center gap-1.5">
                  <input type="checkbox" checked={watch} onChange={(e) => setWatch(e.target.checked)} /> {m.watch}
                </label>
                <label className={`flex items-center gap-1.5 ${watch ? '' : 'opacity-50'}`}>
                  <input type="checkbox" checked={syncNow} disabled={!watch} onChange={(e) => setSyncNow(e.target.checked)} /> {m.syncNow}
                </label>
              </div>
            )}

            <div className="flex justify-between">
              <button type="button" onClick={reset} disabled={busy}
                className="flex items-center gap-1 rounded-lg px-3 py-1.5 text-xs text-slate-600 hover:bg-slate-100 dark:text-slate-300 dark:hover:bg-slate-800">
                <ArrowLeft className="h-3.5 w-3.5" /> {m.back}
              </button>
              <button type="button" onClick={() => void doImport()} disabled={busy || writable.length === 0 || blocked}
                className="flex items-center gap-1 rounded-lg bg-emerald-600 px-4 py-1.5 text-xs font-semibold text-white hover:bg-emerald-700 disabled:opacity-40">
                {busy && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                {writable.length === 0 ? m.nothing : tf(m.commit, { count: writable.length })}
              </button>
            </div>
          </>
        )}

        {step === 3 && result && (
          <>
            <div className="grid grid-cols-4 gap-2 text-center">
              {([[m.resultCreated, result.created, 'new'], [m.resultUpdated, result.updated, 'update'],
                [m.resultSkipped, result.skipped, 'skip'], [m.resultErrors, result.errors.length, 'error']] as const).map(([label, n, s]) => (
                <div key={label} className={`rounded-lg px-2 py-3 ${STATUS_STYLE[s]}`}>
                  <div className="text-xl font-bold">{n}</div>
                  <div className="text-xs">{label}</div>
                </div>
              ))}
            </div>
            {result.errors.length > 0 && (
              <div className="max-h-48 overflow-auto rounded-lg border border-rose-200 p-2 text-xs dark:border-rose-900">
                {result.errors.map((e) => (
                  <div key={e.row_no}><span className="font-medium">{m.row} {e.row_no}:</span> {e.message}</div>
                ))}
              </div>
            )}
            <div className="flex justify-between">
              {result.errors.length > 0 ? (
                <button type="button" onClick={() => void downloadErrors()}
                  className="flex items-center gap-1 rounded-lg border border-rose-200 px-3 py-1.5 text-xs font-medium text-rose-700 hover:bg-rose-50 dark:border-rose-900 dark:text-rose-300">
                  <Download className="h-3.5 w-3.5" /> {m.downloadErrors}
                </button>
              ) : <span />}
              <button type="button" onClick={close} className="rounded-lg bg-emerald-600 px-4 py-1.5 text-xs font-semibold text-white hover:bg-emerald-700">
                {m.finish}
              </button>
            </div>
          </>
        )}
      </div>
    </Modal>
  );
};

const ModePicker: React.FC<{
  mode: ImportMode; onChange: (m: ImportMode) => void; disabled?: boolean;
  labels: { modeLabel: string; modes: Record<ImportMode, string>; modeHints: Record<ImportMode, string> };
}> = ({ mode, onChange, disabled, labels }) => (
  <fieldset className="text-xs" disabled={disabled}>
    <legend className="mb-1 font-medium text-slate-600 dark:text-slate-300">{labels.modeLabel}</legend>
    <div className="flex flex-wrap gap-3">
      {MODES.map((m) => (
        <label key={m} className="flex items-center gap-1" title={labels.modeHints[m]}>
          <input type="radio" name="import-mode" checked={mode === m} onChange={() => onChange(m)} />
          {labels.modes[m]}
        </label>
      ))}
    </div>
    <p className="mt-0.5 text-slate-500">{labels.modeHints[mode]}</p>
  </fieldset>
);

/** Toolbar button that opens the import (same look as the Export Excel button, outlined). */
export const ImportButton: React.FC<{ onClick: () => void; disabled?: boolean; label: string; tooltip?: string }> = ({ onClick, disabled, label, tooltip }) => (
  <button type="button" onClick={onClick} disabled={disabled} title={tooltip}
    className="flex items-center gap-1 rounded-lg border border-emerald-600 px-3 py-1.5 text-xs font-semibold text-emerald-700 shadow-sm transition-all hover:bg-emerald-50 disabled:opacity-40 dark:text-emerald-400 dark:hover:bg-emerald-900/20">
    <Upload className="h-3.5 w-3.5" />
    <span>{label}</span>
  </button>
);
