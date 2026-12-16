import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle, Camera, Check, FileSpreadsheet, Info, Loader2, MessageCircle, Pencil, Plus, RefreshCw, RotateCcw, Search, X,
} from 'lucide-react';
import { useApp } from '../../context/AppContext';
import { useToastActions } from '../../context/ToastContext';
import { tf } from '../../services/i18nFormat';
import {
  createFuelEntryApi, getFuelEntriesApi, getFuelStatsApi, getFuelWatchedApi, rescanFuelApi, setFuelEntryStatusApi,
  setFuelWatchApi, updateFuelEntryApi,
} from '../../services/api';
import { getZaloConversations } from '../../services/zaloApi';
import { Modal } from '../common/Modal';
import { Switch } from '../common/Switch';
import { ExportModal } from '../common/ExportModal';
import { FuelEvidenceModal } from './FuelEvidenceModal';
import type {
  ExportTab, FuelEntriesResponse, FuelEntry, FuelEntryInput, FuelStatRow, FuelStats, FuelStatus, FuelWatchedThread,
  ZaloConversation,
} from '../../types';
import { apiError, todayVnIso } from './fleetUtils';

type View = 'log' | 'stats';
type Filter = 'all' | 'review' | 'dismissed';

const VIEW_KEY = 'fuel.view';
const readView = (): View => {
  try {
    return localStorage.getItem(VIEW_KEY) === 'stats' ? 'stats' : 'log';
  } catch {
    return 'log';
  }
};

const nf = new Intl.NumberFormat('vi-VN', { maximumFractionDigits: 2 });
const num = (v: number | null | undefined) => (v === null || v === undefined ? '' : nf.format(v));
/** '2026-12-03 08:15:00' -> '03/12/2026 08:15' */
const stamp = (s: string) => (s ? `${s.slice(8, 10)}/${s.slice(5, 7)}/${s.slice(0, 4)} ${s.slice(11, 16)}` : '');
/** '2026-12' -> '12/2026' */
const monthLabel = (m: string) => (m ? `${m.slice(5, 7)}/${m.slice(0, 4)}` : '');
const fold = (s: string) => s.normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/đ/gi, 'd').toLowerCase();

/** An empty cell would be exported as "null": show the app's dash instead, as the other fleet tables do */
const fillBlanks = (rows: Record<string, string | number>[], dash: string) =>
  rows.map((r) => Object.fromEntries(Object.entries(r).map(([k, v]) => [k, v === '' ? dash : v])));

const lastDay = (month: string) => {
  const [y, m] = month.split('-').map(Number);
  return `${month}-${String(new Date(y, m, 0).getDate()).padStart(2, '0')}`;
};

const TH = 'px-3 py-2 text-left text-[11px] font-semibold uppercase tracking-wide text-slate-500 dark:text-slate-400 whitespace-nowrap';
const TD = 'px-3 py-2 text-sm text-slate-700 dark:text-slate-200 whitespace-nowrap';
const NUM = `${TD} text-right tabular-nums`;
const BTN = 'inline-flex items-center gap-1.5 px-3 text-xs font-semibold hover:bg-slate-50 dark:hover:bg-slate-800 disabled:opacity-50';
const ICON_BTN = 'p-1.5 rounded-md text-slate-500 hover:bg-slate-100 hover:text-slate-800 dark:hover:bg-slate-800 dark:hover:text-slate-100 disabled:opacity-40';

/** Fuel log (sổ đổ dầu): fills read from the gate guard's Zalo reports or typed by hand, what needs a check, and
 *  litres / km / L-per-100km per truck and month. */
interface FuelTabProps {
  /** opens the Zalo tab on that chat, scrolled to that message (the proof of a fill) */
  onOpenInZalo?: (threadId: string, messageId: number, createdAt: string) => void;
}

export const FuelTab: React.FC<FuelTabProps> = ({ onOpenInZalo }) => {
  const { t } = useApp();
  const F = t.fuel;
  const { addToast } = useToastActions();
  const [view, setView] = useState<View>(readView);
  const [filter, setFilter] = useState<Filter>('all');
  const [month, setMonth] = useState(() => todayVnIso().slice(0, 7));   // '' = all time
  const [query, setQuery] = useState('');
  const [data, setData] = useState<FuelEntriesResponse | null>(null);
  const [stats, setStats] = useState<FuelStats | null>(null);
  const [loading, setLoading] = useState(false);
  const [failed, setFailed] = useState(false);
  const [busyId, setBusyId] = useState<number | null>(null);
  const [form, setForm] = useState<{ open: boolean; entry: FuelEntry | null }>({ open: false, entry: null });
  const [watchOpen, setWatchOpen] = useState(false);
  const [watched, setWatched] = useState<FuelWatchedThread[]>([]);
  const [exportOpen, setExportOpen] = useState(false);
  const [evidenceFor, setEvidenceFor] = useState<FuelEntry | null>(null);

  const range = useMemo(() => (month ? { date_from: `${month}-01`, date_to: lastDay(month) } : {}), [month]);

  const load = useCallback(async () => {
    setLoading(true);
    setFailed(false);
    try {
      const [entries, st, w] = await Promise.all([getFuelEntriesApi({ ...range, view: filter }), getFuelStatsApi(range), getFuelWatchedApi()]);
      setData(entries);
      setStats(st);
      setWatched(w);
    } catch {
      setFailed(true);
    } finally {
      setLoading(false);
    }
  }, [range, filter]);

  useEffect(() => {
    void load();
  }, [load]);

  // photos being read in the background: refresh until they have become rows
  const photosBusy = !!data?.photos && data.photos.reading + data.photos.waiting > 0;
  useEffect(() => {
    if (!photosBusy) return undefined;
    const id = window.setInterval(() => { void load(); }, 8000);
    return () => window.clearInterval(id);
  }, [photosBusy, load]);

  const changeView = (v: View) => {
    setView(v);
    try {
      localStorage.setItem(VIEW_KEY, v);
    } catch { /* private mode */ }
  };

  const rows = useMemo(() => {
    const items = data?.items ?? [];
    const q = fold(query.trim());
    if (!q) return items;
    return items.filter((r) => fold([r.truck, r.plate, r.ticket_no, r.sender_name, r.note, r.raw_text].join(' ')).includes(q));
  }, [data, query]);

  const statRows = useMemo(() => {
    if (!stats) return { byTruck: [] as FuelStatRow[], byMonth: [] as FuelStatRow[] };
    const q = fold(query.trim());
    const keep = (r: FuelStatRow) => !q || fold(r.truck).includes(q);
    return { byTruck: stats.by_truck.filter(keep), byMonth: stats.by_month.filter(keep) };
  }, [stats, query]);

  const act = async (entry: FuelEntry, status: FuelStatus, done: string) => {
    setBusyId(entry.id);
    try {
      await setFuelEntryStatusApi(entry.id, status);
      addToast(done, 'success');
      await load();
    } catch (e) {
      addToast(apiError(e, F.toast.error), 'error');
    } finally {
      setBusyId(null);
    }
  };

  // ---- Excel export: the rows on screen (log) or the per truck & month table (stats) ----
  const exportTab: ExportTab = view === 'log' ? 'fuel_log' : 'fuel_stats';
  const exportColumns = useMemo(() => (view === 'log'
    ? [
      { key: 'STT', label: t.common.stt }, { key: 'at', label: F.cols.at }, { key: 'truck', label: F.cols.truck },
      { key: 'liters', label: F.cols.liters }, { key: 'ticket', label: F.cols.ticket }, { key: 'odo', label: F.cols.odo },
      { key: 'km', label: F.cols.km }, { key: 'lPer100', label: F.cols.lPer100 }, { key: 'sender', label: F.cols.sender },
      { key: 'source', label: F.cols.source }, { key: 'status', label: F.cols.status }, { key: 'warnings', label: F.cols.warnings },
      { key: 'note', label: F.cols.note }, { key: 'raw', label: F.cols.raw },
    ]
    : [
      { key: 'STT', label: t.common.stt }, { key: 'truck', label: F.cols.truck }, { key: 'month', label: F.cols.month },
      { key: 'fills', label: F.cols.fills }, { key: 'liters', label: F.cols.liters }, { key: 'km', label: F.cols.km },
      { key: 'lPer100', label: F.cols.lPer100 }, { key: 'odoRange', label: F.cols.odoRange },
    ]), [view, F, t.common.stt]);
  const exportRows = useMemo(() => {
    if (view === 'log') {
      return fillBlanks(rows.map((r, i) => ({
        STT: i + 1, at: stamp(r.fuel_at), truck: r.truck, liters: r.liters ?? '', ticket: r.ticket_no, odo: r.odo ?? '',
        km: r.interval_km ?? '', lPer100: r.l_per_100km ?? '', sender: r.sender_name, source: F.source[r.source],
        status: F.status[r.status], warnings: r.warnings.map((w) => F.warn[w]).join('; '), note: r.note, raw: r.raw_text,
      })), t.fleet.none);
    }
    const line = (r: FuelStatRow, i: number | string, label?: string) => ({
      STT: i, truck: label ?? (r.truck || F.noTruck), month: monthLabel(r.month) || (month ? monthLabel(month) : F.allTime),
      fills: r.fills, liters: r.liters, km: r.km, lPer100: r.l_per_100km ?? '',
      odoRange: r.odo_min != null ? `${num(r.odo_min)} – ${num(r.odo_max)}` : '',
    });
    const out: Record<string, string | number>[] = statRows.byMonth.map((r, i) => line(r, i + 1));
    if (stats) out.push({ ...line(stats.total, '', F.total), month: '' });
    return fillBlanks(out, t.fleet.none);
  }, [view, rows, statRows, stats, F, month, t.fleet.none]);

  const counts = data?.counts;
  const chips: { id: Filter; label: string; count?: number; tone: string }[] = [
    { id: 'all', label: F.filters.all, count: counts?.all, tone: 'text-slate-700 dark:text-slate-200' },
    { id: 'review', label: F.filters.review, count: counts?.review, tone: 'text-amber-700 dark:text-amber-400' },
    { id: 'dismissed', label: F.filters.dismissed, count: counts?.dismissed, tone: 'text-slate-500' },
  ];

  return (
    <div className="flex-1 flex flex-col h-full overflow-hidden p-4 gap-2.5 bg-slate-50/50 dark:bg-slate-950/50" data-testid="fuel-tab">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2 shrink-0">
        <div role="tablist" className="inline-flex p-1 rounded-xl bg-slate-200/70 dark:bg-slate-800">
          {(['log', 'stats'] as View[]).map((v) => (
            <button key={v} type="button" role="tab" aria-selected={view === v} onClick={() => changeView(v)}
              className={`h-8 px-3.5 rounded-lg text-sm font-semibold whitespace-nowrap transition-colors ${view === v
                ? 'bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100 shadow-sm'
                : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200'}`}>
              {F.views[v]}
              {v === 'log' && !!counts?.review && (
                <span className="ml-1.5 px-1.5 rounded-full bg-amber-500 text-white text-[10px] leading-4">{counts.review}</span>
              )}
            </button>
          ))}
        </div>
        <label className="inline-flex items-center gap-2 text-xs font-semibold text-slate-600 dark:text-slate-300">
          {F.month}
          <input type="month" value={month} onChange={(e) => setMonth(e.target.value)} aria-label={F.month}
            className="h-8 px-2 text-sm rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-800 dark:text-slate-100" />
        </label>
        <button type="button" onClick={() => setMonth('')} aria-pressed={!month} title={F.allTimeHint}
          className={`h-8 px-3 rounded-full text-xs font-semibold border ${!month ? 'border-primary-500 bg-primary-600 text-white'
            : 'border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-600 dark:text-slate-300'}`}>
          {F.allTime}
        </button>
        {view === 'log' && (
          <div role="group" aria-label={F.filters.all} className="flex items-center gap-1.5">
            {chips.map((c) => (
              <button key={c.id} type="button" aria-pressed={filter === c.id} onClick={() => setFilter(c.id)}
                className={`inline-flex items-center gap-1.5 h-8 px-3 rounded-full text-xs font-semibold border transition-colors ${filter === c.id
                  ? 'border-primary-500 bg-primary-600 text-white'
                  : `border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 ${c.tone} ${c.count === 0 ? 'opacity-50' : ''}`}`}>
                {c.label}
                {c.count !== undefined && (
                  <span className={`min-w-[1.25rem] px-1 rounded-full text-[11px] ${filter === c.id ? 'bg-white/25' : 'bg-slate-100 dark:bg-slate-800'}`}>{c.count}</span>
                )}
              </button>
            ))}
          </div>
        )}
        <div className="ml-auto flex items-center gap-2">
          <div className="relative w-56">
            <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-slate-400" />
            <input value={query} onChange={(e) => setQuery(e.target.value)} placeholder={F.search} aria-label={F.search}
              className="w-full h-8 pl-9 pr-8 text-sm rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-800 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-primary-500/40" />
            {query && (
              <button type="button" aria-label={F.actions.cancel} onClick={() => setQuery('')}
                className="absolute right-2 top-1/2 -translate-y-1/2 p-0.5 text-slate-400 hover:text-slate-600"><X className="w-4 h-4" /></button>
            )}
          </div>
          <div role="toolbar"
            className="inline-flex items-stretch h-8 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 divide-x divide-slate-200 dark:divide-slate-700 overflow-hidden">
            <button type="button" onClick={() => setWatchOpen(true)} title={F.watch.hint} className={`${BTN} text-sky-700 dark:text-sky-400`}>
              <MessageCircle className="w-3.5 h-3.5" />{F.watch.button}
              <span className="min-w-[1.1rem] px-1 rounded-full bg-slate-100 dark:bg-slate-800 text-[10px] leading-4 text-center">{watched.length}</span>
            </button>
            <button type="button" onClick={() => setForm({ open: true, entry: null })} className={`${BTN} text-primary-700 dark:text-primary-400`}>
              <Plus className="w-3.5 h-3.5" />{F.actions.add}
            </button>
            <button type="button" onClick={() => setExportOpen(true)} disabled={!exportRows.length}
              className={`${BTN} text-emerald-700 dark:text-emerald-400`}>
              <FileSpreadsheet className="w-3.5 h-3.5" />{t.common.exportExcel}
            </button>
            <button type="button" onClick={() => void load()} disabled={loading} aria-label={F.actions.refresh} title={F.actions.refresh}
              className={`${BTN} text-slate-600 dark:text-slate-300`}>
              <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
            </button>
          </div>
        </div>
      </div>

      {view === 'log' && data?.photos && (data.photos.reading + data.photos.waiting + data.photos.unread > 0) && (
        <p className="flex items-center gap-2 text-xs text-sky-800 dark:text-sky-300 bg-sky-50 dark:bg-sky-950/30 border border-sky-200 dark:border-sky-900 rounded-lg px-3 py-2 shrink-0">
          <Camera className="w-4 h-4 shrink-0" />
          {data.photos.reading > 0 && <span>Đang đọc {data.photos.reading} ảnh báo dầu…</span>}
          {data.photos.waiting > 0 && <span>{data.photos.waiting} ảnh đã đọc, chờ người gửi gửi xong (2 phút) để ghép thành lần đổ.</span>}
          {data.photos.unread > 0 && <span className="text-amber-700 dark:text-amber-400">{data.photos.unread} ảnh chưa đọc được: bấm “Nhóm Zalo” → “Đọc lại tin nhóm”.</span>}
        </p>
      )}
      {view === 'log' && filter === 'review' && (
        <p className="flex items-start gap-2 text-xs text-amber-800 dark:text-amber-300 bg-amber-50 dark:bg-amber-950/30 border border-amber-200 dark:border-amber-900 rounded-lg px-3 py-2 shrink-0">
          <AlertTriangle className="w-4 h-4 shrink-0" />{F.reviewHint}
        </p>
      )}
      {view === 'stats' && (
        <p className="flex items-start gap-2 text-xs text-slate-600 dark:text-slate-400 shrink-0">
          <Info className="w-4 h-4 shrink-0" />{F.statsHint}
        </p>
      )}

      <div className="flex-1 overflow-auto rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900">
        {failed ? (
          <div className="p-8 text-center text-sm text-rose-600">{F.toast.error}</div>
        ) : !data && loading ? (
          <div className="p-8 flex justify-center"><Loader2 className="w-5 h-5 animate-spin text-slate-400" /></div>
        ) : view === 'log' ? (
          rows.length === 0 ? (
            <div className="p-8 text-center text-sm text-slate-500">{filter === 'review' ? F.emptyReview : F.empty}</div>
          ) : (
            <table className="min-w-full divide-y divide-slate-100 dark:divide-slate-800">
              <thead className="sticky top-0 bg-slate-50 dark:bg-slate-800/80 backdrop-blur">
                <tr>
                  <th className={TH}>{F.cols.at}</th>
                  <th className={TH}>{F.cols.truck}</th>
                  <th className={`${TH} text-right`}>{F.cols.liters}</th>
                  <th className={TH}>{F.cols.ticket}</th>
                  <th className={`${TH} text-right`}>{F.cols.odo}</th>
                  <th className={`${TH} text-right`}>{F.cols.km}</th>
                  <th className={`${TH} text-right`}>{F.cols.lPer100}</th>
                  <th className={TH}>{F.cols.sender}</th>
                  <th className={TH}>{F.cols.warnings}</th>
                  <th className={TH} />
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                {rows.map((r) => (
                  <FuelRow key={r.id} r={r} busy={busyId === r.id} onOpen={() => setEvidenceFor(r)}
                    onEdit={() => setForm({ open: true, entry: r })}
                    onConfirm={() => void act(r, 'confirmed', F.toast.confirmed)}
                    onDismiss={() => void act(r, 'dismissed', F.toast.dismissed)}
                    onRestore={() => void act(r, 'new', F.toast.restored)} />
                ))}
              </tbody>
            </table>
          )
        ) : (
          <StatsTables byTruck={statRows.byTruck} byMonth={statRows.byMonth} total={stats?.total ?? null} />
        )}
      </div>

      {form.open && (
        <FuelFormModal entry={form.entry} onClose={() => setForm({ open: false, entry: null })}
          onSaved={() => { setForm({ open: false, entry: null }); void load(); }} />
      )}
      {evidenceFor && (
        <FuelEvidenceModal entry={evidenceFor} onClose={() => setEvidenceFor(null)}
          onOpenInZalo={(threadId, messageId, createdAt) => { setEvidenceFor(null); onOpenInZalo?.(threadId, messageId, createdAt); }} />
      )}
      {watchOpen && (
        <FuelWatchModal watched={watched} onClose={() => setWatchOpen(false)} onChanged={() => void load()} />
      )}
      <ExportModal isOpen={exportOpen} onClose={() => setExportOpen(false)} data={exportRows} allColumns={exportColumns}
        tab={exportTab} filenamePrefix={view === 'log' ? `so_do_dau_${month || 'tat_ca'}` : `thong_ke_dau_${month || 'tat_ca'}`} />
    </div>
  );
};

const FuelRow: React.FC<{
  r: FuelEntry; busy: boolean; onOpen: () => void; onEdit: () => void; onConfirm: () => void; onDismiss: () => void;
  onRestore: () => void;
}> = ({ r, busy, onOpen, onEdit, onConfirm, onDismiss, onRestore }) => {
  const { t } = useApp();
  const F = t.fuel;
  const tone = r.status === 'dismissed' ? 'opacity-50' : r.needs_review ? 'bg-amber-50/60 dark:bg-amber-950/20' : '';
  const plateTitle = r.vehicle_plate && r.vehicle_plate !== r.plate ? `${F.form.raw}: ${r.plate}` : undefined;
  return (
    // a click on the row shows its proof (the Zalo photos / message); the buttons on the right do not
    <tr onClick={onOpen} title={r.evidence.length ? 'Bấm để xem ảnh / tin nhắn gốc và mở trong Zalo' : undefined}
      className={`cursor-pointer hover:bg-slate-50 dark:hover:bg-slate-800/50 ${tone}`}>
      <td className={TD}>{stamp(r.fuel_at)}</td>
      <td className={`${TD} font-semibold`} title={plateTitle}>
        {r.truck || <span className="text-slate-400">—</span>}
      </td>
      <td className={NUM}>{num(r.liters)}</td>
      <td className={TD}>{r.ticket_no}</td>
      <td className={NUM}>{num(r.odo)}</td>
      <td className={NUM}>{num(r.interval_km)}</td>
      <td className={`${NUM} font-semibold ${r.warnings.includes('unusual_consumption') ? 'text-rose-600' : ''}`}>{num(r.l_per_100km)}</td>
      <td className={TD} title={r.raw_text || undefined}>
        <span className="inline-flex items-center gap-1">
          {r.source === 'zalo_photo' ? <Camera className="w-3.5 h-3.5 text-sky-500" />
            : r.source === 'zalo' ? <MessageCircle className="w-3.5 h-3.5 text-sky-500" /> : <Pencil className="w-3.5 h-3.5 text-slate-400" />}
          {r.source === 'zalo_photo' && <span className="text-[10px] text-slate-400">{r.evidence.length} ảnh</span>}
          {r.sender_name || F.source[r.source]}
        </span>
      </td>
      <td className="px-3 py-2">
        <div className="flex flex-wrap gap-1 max-w-xs">
          {r.warnings.map((w) => (
            <span key={w} className={`px-1.5 py-0.5 rounded text-[11px] font-medium ${r.status === 'confirmed'
              ? 'bg-slate-100 text-slate-500 dark:bg-slate-800' : 'bg-amber-100 text-amber-800 dark:bg-amber-900/40 dark:text-amber-300'}`}>
              {F.warn[w]}
            </span>
          ))}
          {r.status === 'confirmed' && !r.warnings.length && <Check className="w-4 h-4 text-emerald-500" aria-label={F.status.confirmed} />}
        </div>
      </td>
      <td className="px-2 py-1 text-right whitespace-nowrap" onClick={(e) => e.stopPropagation()}>
        {busy ? <Loader2 className="inline w-4 h-4 animate-spin text-slate-400" /> : r.status === 'dismissed' ? (
          <button type="button" onClick={onRestore} title={F.actions.restore} aria-label={F.actions.restore} className={ICON_BTN}>
            <RotateCcw className="w-4 h-4" />
          </button>
        ) : (
          <>
            {r.status === 'new' && (
              <button type="button" onClick={onConfirm} title={F.actions.confirm} aria-label={F.actions.confirm} className={`${ICON_BTN} hover:text-emerald-600`}>
                <Check className="w-4 h-4" />
              </button>
            )}
            <button type="button" onClick={onEdit} title={F.actions.edit} aria-label={F.actions.edit} className={ICON_BTN}>
              <Pencil className="w-4 h-4" />
            </button>
            <button type="button" onClick={onDismiss} title={F.actions.dismiss} aria-label={F.actions.dismiss} className={`${ICON_BTN} hover:text-rose-600`}>
              <X className="w-4 h-4" />
            </button>
          </>
        )}
      </td>
    </tr>
  );
};

const StatsTables: React.FC<{ byTruck: FuelStatRow[]; byMonth: FuelStatRow[]; total: FuelStatRow | null }> = ({ byTruck, byMonth, total }) => {
  const { t } = useApp();
  const F = t.fuel;
  if (!byTruck.length) return <div className="p-8 text-center text-sm text-slate-500">{F.empty}</div>;
  const head = (withMonth: boolean) => (
    <thead className="bg-slate-50 dark:bg-slate-800/80">
      <tr>
        <th className={TH}>{F.cols.truck}</th>
        {withMonth && <th className={TH}>{F.cols.month}</th>}
        <th className={`${TH} text-right`}>{F.cols.fills}</th>
        <th className={`${TH} text-right`}>{F.cols.liters}</th>
        <th className={`${TH} text-right`}>{F.cols.km}</th>
        <th className={`${TH} text-right`}>{F.cols.lPer100}</th>
        <th className={`${TH} text-right`}>{F.cols.odoRange}</th>
      </tr>
    </thead>
  );
  const line = (r: FuelStatRow, withMonth: boolean, key: string) => (
    <tr key={key} className="hover:bg-slate-50 dark:hover:bg-slate-800/50">
      <td className={`${TD} font-semibold`}>{r.truck || F.noTruck}</td>
      {withMonth && <td className={TD}>{monthLabel(r.month)}</td>}
      <td className={NUM}>{r.fills}</td>
      <td className={NUM}>{num(r.liters)}</td>
      <td className={NUM}>{num(r.km)}</td>
      <td className={`${NUM} font-semibold`}>{num(r.l_per_100km)}</td>
      <td className={NUM}>{r.odo_min != null ? `${num(r.odo_min)} – ${num(r.odo_max)}` : ''}</td>
    </tr>
  );
  return (
    <div className="p-3 space-y-4">
      <section>
        <h3 className="mb-1.5 text-sm font-semibold text-slate-700 dark:text-slate-200">{F.byTruck}</h3>
        <table className="min-w-full divide-y divide-slate-100 dark:divide-slate-800 border border-slate-100 dark:border-slate-800 rounded-lg">
          {head(false)}
          <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
            {byTruck.map((r) => line(r, false, r.truck))}
            {total && (
              <tr className="bg-slate-50 dark:bg-slate-800/60 font-semibold">
                <td className={`${TD} font-bold`}>{F.total}</td>
                <td className={NUM}>{total.fills}</td>
                <td className={NUM}>{num(total.liters)}</td>
                <td className={NUM}>{num(total.km)}</td>
                <td className={NUM}>{num(total.l_per_100km)}</td>
                <td className={TD} />
              </tr>
            )}
          </tbody>
        </table>
      </section>
      <section>
        <h3 className="mb-1.5 text-sm font-semibold text-slate-700 dark:text-slate-200">{F.byMonth}</h3>
        <table className="min-w-full divide-y divide-slate-100 dark:divide-slate-800 border border-slate-100 dark:border-slate-800 rounded-lg">
          {head(true)}
          <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
            {byMonth.map((r) => line(r, true, `${r.truck}|${r.month}`))}
          </tbody>
        </table>
      </section>
    </div>
  );
};

const INPUT = 'w-full h-9 px-3 text-sm rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-800 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-primary-500/40';

const FuelFormModal: React.FC<{ entry: FuelEntry | null; onClose: () => void; onSaved: () => void }> = ({ entry, onClose, onSaved }) => {
  const { t } = useApp();
  const F = t.fuel;
  const { addToast } = useToastActions();
  const nowLocal = () => {
    const d = new Date();
    return `${todayVnIso(d)}T${new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Ho_Chi_Minh', hour: '2-digit', minute: '2-digit', hour12: false }).format(d)}`;
  };
  const [v, setV] = useState({
    fuel_at: entry ? entry.fuel_at.slice(0, 16).replace(' ', 'T') : nowLocal(),
    plate: entry?.plate ?? '',
    liters: entry?.liters != null ? String(entry.liters).replace('.', ',') : '',
    ticket_no: entry?.ticket_no ?? '',
    odo: entry?.odo != null ? String(entry.odo) : '',
    note: entry?.note ?? '',
  });
  const [saving, setSaving] = useState(false);
  const set = (k: keyof typeof v) => (e: React.ChangeEvent<HTMLInputElement>) => setV({ ...v, [k]: e.target.value });
  const save = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    const body: FuelEntryInput = { ...v, fuel_at: v.fuel_at.replace('T', ' '), liters: v.liters || null, odo: v.odo || null };
    try {
      if (entry) await updateFuelEntryApi(entry.id, body);
      else await createFuelEntryApi(body);
      addToast(F.toast.saved, 'success');
      onSaved();
    } catch (err) {
      addToast(apiError(err, F.toast.error), 'error');
    } finally {
      setSaving(false);
    }
  };
  const field = (label: string, input: React.ReactNode) => (
    <label className="block space-y-1">
      <span className="text-xs font-semibold text-slate-600 dark:text-slate-300">{label}</span>
      {input}
    </label>
  );
  return (
    <Modal isOpen onClose={onClose} title={entry ? F.form.titleEdit : F.form.titleNew} maxWidth="max-w-lg">
      <form onSubmit={save} className="space-y-3">
        {entry?.raw_text && (
          <div className="text-xs rounded-lg bg-slate-50 dark:bg-slate-800 p-2.5 text-slate-600 dark:text-slate-300 whitespace-pre-wrap">
            <div className="font-semibold mb-1">{F.form.raw}{entry.sender_name ? ` — ${entry.sender_name}` : ''}</div>
            {entry.raw_text}
          </div>
        )}
        <div className="grid grid-cols-2 gap-3">
          {field(F.form.at, <input type="datetime-local" required value={v.fuel_at} onChange={set('fuel_at')} className={INPUT} />)}
          {field(F.cols.truck, <input value={v.plate} onChange={set('plate')} placeholder={F.form.plateHint} className={INPUT} />)}
          {field(F.cols.liters, <input value={v.liters} onChange={set('liters')} placeholder={F.form.litersHint} inputMode="decimal" className={INPUT} />)}
          {field(F.cols.ticket, <input value={v.ticket_no} onChange={set('ticket_no')} className={INPUT} />)}
          {field(F.cols.odo, <input value={v.odo} onChange={set('odo')} inputMode="numeric" className={INPUT} />)}
          {field(F.cols.note, <input value={v.note} onChange={set('note')} className={INPUT} />)}
        </div>
        <div className="flex justify-end gap-2 pt-1">
          <button type="button" onClick={onClose} className="h-9 px-4 rounded-lg text-sm font-semibold text-slate-600 hover:bg-slate-100 dark:text-slate-300 dark:hover:bg-slate-800">
            {F.actions.cancel}
          </button>
          <button type="submit" disabled={saving} className="h-9 px-4 rounded-lg text-sm font-semibold bg-primary-600 text-white hover:bg-primary-700 disabled:opacity-50 inline-flex items-center gap-1.5">
            {saving && <Loader2 className="w-4 h-4 animate-spin" />}{F.actions.save}
          </button>
        </div>
      </form>
    </Modal>
  );
};

const FuelWatchModal: React.FC<{ watched: FuelWatchedThread[]; onClose: () => void; onChanged: () => void }> = ({ watched, onClose, onChanged }) => {
  const { t } = useApp();
  const F = t.fuel;
  const { addToast } = useToastActions();
  const [q, setQ] = useState('');
  const [convs, setConvs] = useState<ZaloConversation[] | null>(null);
  const [on, setOn] = useState<Set<string>>(() => new Set(watched.map((w) => w.thread_id)));
  const [busy, setBusy] = useState<string | null>(null);
  const [rescanning, setRescanning] = useState(false);

  useEffect(() => {
    let alive = true;
    const id = window.setTimeout(() => {
      getZaloConversations('all', q).then((r) => { if (alive) setConvs(r.items); }).catch(() => { if (alive) setConvs([]); });
    }, 250);
    return () => { alive = false; window.clearTimeout(id); };
  }, [q]);

  const list = useMemo(() => {
    const items = convs ?? [];
    // watched chats first, then groups (the guard's chat is a group), then the rest
    return [...items].sort((a, b) => Number(on.has(b.thread_id)) - Number(on.has(a.thread_id))
      || Number(b.thread_type === 'group') - Number(a.thread_type === 'group'));
  }, [convs, on]);

  const toggle = async (c: ZaloConversation) => {
    const next = !on.has(c.thread_id);
    setBusy(c.thread_id);
    try {
      const r = await setFuelWatchApi(c.thread_id, next);
      const s = new Set(on);
      if (next) s.add(c.thread_id); else s.delete(c.thread_id);
      setOn(s);
      if (next) addToast(tf(F.watch.added, { count: r.added }), 'success');
      onChanged();
    } catch (e) {
      addToast(apiError(e, F.toast.error), 'error');
    } finally {
      setBusy(null);
    }
  };

  const rescan = async () => {
    setRescanning(true);
    try {
      const r = await rescanFuelApi();
      addToast(tf(F.watch.rescanned, { count: r.added }) + (r.photos ? ` · đọc lại ${r.photos} ảnh` : ''), 'success');
      onChanged();
    } catch (e) {
      addToast(apiError(e, F.toast.error), 'error');
    } finally {
      setRescanning(false);
    }
  };

  return (
    <Modal isOpen onClose={onClose} title={F.watch.title} maxWidth="max-w-lg">
      <div className="space-y-3">
        <p className="text-xs text-slate-600 dark:text-slate-400">{F.watch.hint}</p>
        <div className="flex gap-2">
          <div className="relative flex-1">
            <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-slate-400" />
            <input value={q} onChange={(e) => setQ(e.target.value)} placeholder={F.watch.search} aria-label={F.watch.search}
              className={`${INPUT} pl-9`} />
          </div>
          <button type="button" onClick={() => void rescan()} disabled={rescanning || !on.size}
            className="h-9 px-3 rounded-lg text-xs font-semibold border border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-800 disabled:opacity-50 inline-flex items-center gap-1.5">
            <RefreshCw className={`w-3.5 h-3.5 ${rescanning ? 'animate-spin' : ''}`} />{F.watch.rescan}
          </button>
        </div>
        <div className="max-h-[50vh] overflow-auto divide-y divide-slate-100 dark:divide-slate-800 rounded-lg border border-slate-200 dark:border-slate-700">
          {convs === null ? (
            <div className="p-6 flex justify-center"><Loader2 className="w-5 h-5 animate-spin text-slate-400" /></div>
          ) : list.length === 0 ? (
            <div className="p-6 text-center text-sm text-slate-500">{F.watch.noZalo}</div>
          ) : list.map((c) => (
            <div key={c.thread_id} className="flex items-center gap-3 px-3 py-2">
              {c.avatar
                ? <img src={c.avatar} alt="" className="w-8 h-8 rounded-full object-cover" />
                : <div className="w-8 h-8 rounded-full bg-slate-200 dark:bg-slate-700" />}
              <div className="flex-1 min-w-0">
                <div className="text-sm font-medium text-slate-800 dark:text-slate-100 truncate">{c.display_name || c.thread_id}</div>
                {on.has(c.thread_id) && <div className="text-[11px] text-emerald-600">{F.watch.watching}</div>}
              </div>
              <Switch checked={on.has(c.thread_id)} onChange={() => void toggle(c)} label={c.display_name || c.thread_id}
                busy={busy === c.thread_id} disabled={busy !== null} />
            </div>
          ))}
        </div>
      </div>
    </Modal>
  );
};

export default FuelTab;
