import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle, ArrowDown, ArrowUp, ArrowUpDown, Camera, Check, Clock, FileSpreadsheet, Fuel, Info, Loader2, MessageCircle, Plus, RefreshCw, Search, X,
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
import { FuelReviewPanel } from './FuelReviewPanel';
import { ProofStrip, StatePill, byImportance, clock, nf, num, rowState, sortFuelRows, stamp } from './FuelParts';
import type { FuelSort, FuelSortKey } from './FuelParts';
import type {
  ExportTab, FuelEntriesResponse, FuelEntry, FuelEntryInput, FuelStatRow, FuelStats, FuelView, FuelWatchedThread,
  ZaloConversation,
} from '../../types';
import { apiError, todayVnIso } from './fleetUtils';
import { useDebouncedValue } from '../../hooks/useDebouncedValue';

type View = 'log' | 'stats';

const VIEW_KEY = 'fuel.view';
const readView = (): View => {
  try {
    return localStorage.getItem(VIEW_KEY) === 'stats' ? 'stats' : 'log';
  } catch {
    return 'log';
  }
};

/** '2026-12' -> '12/2026' */
const monthLabel = (m: string) => (m ? `${m.slice(5, 7)}/${m.slice(0, 4)}` : '');

/** An empty cell would be exported as "null": show the app's dash instead, as the other fleet tables do */
const fillBlanks = (rows: Record<string, string | number>[], dash: string) =>
  rows.map((r) => Object.fromEntries(Object.entries(r).map(([k, v]) => [k, v === '' ? dash : v])));

const lastDay = (month: string) => {
  const [y, m] = month.split('-').map(Number);
  return `${month}-${String(new Date(y, m, 0).getDate()).padStart(2, '0')}`;
};
const dayBefore = (iso: string) => {
  const d = new Date(`${iso}T12:00:00`);
  d.setDate(d.getDate() - 1);
  return d.toISOString().slice(0, 10);
};

const TH = 'px-3 py-2 text-left text-[11px] font-semibold uppercase tracking-wide text-slate-500 dark:text-slate-400 whitespace-nowrap';
const TD = 'px-3 py-2 text-sm text-slate-700 dark:text-slate-200 whitespace-nowrap';
const NUM = `${TD} text-right tabular-nums`;
const FILTER_INPUT = 'h-8 min-w-0 rounded-lg border border-slate-200 bg-white px-2 text-sm font-normal text-slate-900 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-100';
const FILTER_LABEL = 'flex items-center gap-2 text-xs font-semibold text-slate-600 dark:text-slate-300';
const BTN = 'inline-flex items-center gap-1.5 px-3 text-xs font-semibold hover:bg-slate-50 dark:hover:bg-slate-800 disabled:opacity-50';

/** Fuel log (sổ đổ dầu). One row per ticket: the dispatcher sends the ticket ("Chờ BV báo"), the gate guard sends the
 *  plate / pump / ODO photos after filling and they join the ticket by its code, then the user checks the row against
 *  its four proof photos in the side panel and confirms it. Plus litres / km / L-per-100km per truck and month. */
interface FuelTabProps {
  /** opens the Zalo tab on that chat, scrolled to that message (the proof of a fill) */
  onOpenInZalo?: (threadId: string, messageId: number, createdAt: string, accountUid?: string) => void;
}

export const FuelTab: React.FC<FuelTabProps> = ({ onOpenInZalo }) => {
  const { t } = useApp();
  const F = t.fuel;
  const { addToast } = useToastActions();
  const [view, setView] = useState<View>(readView);
  const [filter, setFilter] = useState<FuelView>('all');
  const [month, setMonth] = useState(() => todayVnIso().slice(0, 7));   // '' = all time
  const [dateFrom, setDateFrom] = useState('');
  const [dateTo, setDateTo] = useState('');
  const [truck, setTruck] = useState('');
  const [sender, setSender] = useState('');
  const [query, setQuery] = useState('');
  const search = useDebouncedValue(query.trim());
  const [data, setData] = useState<FuelEntriesResponse | null>(null);
  const [stats, setStats] = useState<FuelStats | null>(null);
  const [loading, setLoading] = useState(false);
  const [failed, setFailed] = useState(false);
  const [busyId, setBusyId] = useState<number | null>(null);
  const [adding, setAdding] = useState(false);
  const [watchOpen, setWatchOpen] = useState(false);
  const [watched, setWatched] = useState<FuelWatchedThread[]>([]);
  const [exportOpen, setExportOpen] = useState(false);
  const [selectedId, setSelectedId] = useState<number | null>(null);
  const [sort, setSort] = useState<FuelSort>(null);
  /** a header click: ascending, then descending, then back to the default order */
  const toggleSort = (key: FuelSortKey) =>
    setSort((cur) => (cur?.key !== key ? { key, dir: 'asc' } : cur.dir === 'asc' ? { key, dir: 'desc' } : null));

  const validFrom = /^\d{4}-\d{2}-\d{2}$/.test(dateFrom) && dateFrom >= '1000-01-01' ? dateFrom : '';
  const validTo = /^\d{4}-\d{2}-\d{2}$/.test(dateTo) && dateTo >= '1000-01-01' ? dateTo : '';
  const invalidRange = !!(validFrom && validTo && validFrom > validTo);
  const params = useMemo(() => ({
    ...(month ? { date_from: `${month}-01`, date_to: lastDay(month) } : {
      ...(validFrom && { date_from: validFrom }),
      ...(!invalidRange && validTo && { date_to: validTo }),
    }),
    ...(truck && { truck }),
    ...(sender && { sender }),
    ...(search && { q: search }),
  }), [month, validFrom, validTo, invalidRange, truck, sender, search]);

  const loadVersion = useRef(0);
  const load = useCallback(async (quiet = false) => {
    const version = ++loadVersion.current;
    if (!quiet) {
      setLoading(true);
      setFailed(false);
    }
    try {
      const [entries, st, w] = await Promise.all([getFuelEntriesApi({ ...params, view: filter }), getFuelStatsApi(params), getFuelWatchedApi()]);
      if (version !== loadVersion.current) return null;
      setFailed(false);
      setData(entries);
      setStats(st);
      setWatched(w);
      return entries;
    } catch {
      if (!quiet && version === loadVersion.current) setFailed(true);
      return null;
    } finally {
      if (version === loadVersion.current) setLoading(false);
    }
  }, [params, filter]);

  useEffect(() => {
    void load();
  }, [load]);

  // Pick up new Zalo reports even when the queue was empty at the previous refresh.
  const photosBusy = !!data?.photos && data.photos.reading + data.photos.waiting > 0;
  useEffect(() => {
    if (loading) return undefined;
    const id = window.setInterval(() => { if (!document.hidden) void load(true); }, photosBusy ? 8000 : 20000);
    return () => window.clearInterval(id);
  }, [photosBusy, load, loading]);

  const changeView = (v: View) => {
    setView(v);
    try {
      localStorage.setItem(VIEW_KEY, v);
    } catch { /* private mode */ }
  };

  const rows = useMemo(() => sortFuelRows(data?.items ?? [], sort), [data, sort]);
  const trucks = data?.filter_options?.trucks ?? [];
  const senders = data?.filter_options?.senders ?? [];
  const truckOptions = truck && !trucks.includes(truck) ? [truck, ...trucks] : trucks;
  const senderOptions = sender && !senders.includes(sender) ? [sender, ...senders] : senders;
  const clearFilters = () => {
    setMonth('');
    setDateFrom('');
    setDateTo('');
    setTruck('');
    setSender('');
    setQuery('');
    setFilter('all');
    setSelectedId(null);
  };

  // rows by day, newest first, each day with its litres (a column sort shows one flat list instead)
  const today = todayVnIso();
  const days = useMemo(() => {
    const out: { day: string; rows: FuelEntry[]; liters: number }[] = [];
    if (sort) return [{ day: '', rows, liters: 0 }];
    for (const r of rows) {
      const day = r.fuel_at.slice(0, 10);
      if (out[out.length - 1]?.day !== day) out.push({ day, rows: [], liters: 0 });
      const g = out[out.length - 1];
      g.rows.push(r);
      if (r.status === 'confirmed' && r.stage === 'filled' && (!r.reconciliation || r.reconciliation.state === 'matched')) g.liters += r.liters ?? 0;
    }
    return out;
  }, [rows, sort]);
  const dayLabel = (day: string) => {
    const d = `${day.slice(8, 10)}/${day.slice(5, 7)}`;
    if (day === today) return `${F.summary.today} · ${d}`;
    if (day === dayBefore(today)) return `${F.summary.yesterday} · ${d}`;
    return `${d}/${day.slice(0, 4)}`;
  };

  const selected = rows.find((r) => r.id === selectedId) ?? null;
  const at = selected ? rows.indexOf(selected) : -1;

  /** After the panel changed a row: reload, and with `advance` open the next row still in the list */
  const afterChange = async (advance: boolean) => {
    const after = rows.slice(at + 1).map((r) => r.id);
    const before = rows.slice(0, Math.max(at, 0)).map((r) => r.id).reverse();
    const fresh = await load();
    if (!advance || !fresh) return;
    // the next row below that still needs a look (then above), else simply the next row still listed
    const byId = new Map(sortFuelRows(fresh.items, sort).map((r) => [r.id, r]));
    const order = [...after, ...before].filter((id) => byId.has(id));
    const todo = order.find((id) => { const st = rowState(byId.get(id)!); return st === 'review' || st === 'new'; });
    setSelectedId(todo ?? order[0] ?? null);
  };

  const quickConfirm = async (entry: FuelEntry) => {
    setBusyId(entry.id);
    try {
      await setFuelEntryStatusApi(entry.id, 'confirmed');
      addToast(F.toast.confirmed, 'success');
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
        status: F.stage[rowState(r)], warnings: r.warnings.map((w) => F.warn[w]).join('; '), note: r.note, raw: r.raw_text,
      })), t.fleet.none);
    }
    const line = (r: FuelStatRow, i: number | string, label?: string) => ({
      STT: i, truck: label ?? (r.truck || F.noTruck), month: monthLabel(r.month) || (month ? monthLabel(month) : F.allTime),
      fills: r.fills, liters: r.liters, km: r.km, lPer100: r.l_per_100km ?? '',
      odoRange: r.odo_min != null ? `${num(r.odo_min)} – ${num(r.odo_max)}` : '',
    });
    const out: Record<string, string | number>[] = (stats?.by_month ?? []).map((r, i) => line(r, i + 1));
    if (stats) out.push({ ...line(stats.total, '', F.total), month: '' });
    return fillBlanks(out, t.fleet.none);
  }, [view, rows, stats, F, month, t.fleet.none]);

  const counts = data?.counts;
  const totals = data?.totals;
  // the cards on top are the filters: what waits for the guard, what needs a look, what is checked
  const cards: { id: FuelView; icon: React.ComponentType<{ className?: string }>; tone: string; active: string }[] = [
    { id: 'waiting', icon: Clock, tone: 'text-sky-600 dark:text-sky-400', active: 'ring-sky-400 bg-sky-50/70 dark:bg-sky-950/30' },
    { id: 'review', icon: AlertTriangle, tone: 'text-amber-600 dark:text-amber-400', active: 'ring-amber-400 bg-amber-50/70 dark:bg-amber-950/30' },
    { id: 'confirmed', icon: Check, tone: 'text-emerald-600 dark:text-emerald-400', active: 'ring-emerald-400 bg-emerald-50/70 dark:bg-emerald-950/30' },
  ];
  const pickFilter = (f: FuelView) => {
    setFilter(filter === f ? 'all' : f);
    setSelectedId(null);
  };

  return (
    <div className="flex-1 flex flex-col h-full overflow-hidden p-4 gap-3 bg-slate-50/50 dark:bg-slate-950/50" data-testid="fuel-tab">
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
        <div className="ml-auto">
          <div role="toolbar"
            className="inline-flex items-stretch h-8 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 divide-x divide-slate-200 dark:divide-slate-700 overflow-hidden">
            <button type="button" onClick={() => setWatchOpen(true)} title={F.watch.hint} className={`${BTN} text-sky-700 dark:text-sky-400`}>
              <MessageCircle className="w-3.5 h-3.5" />{F.watch.button}
              <span className="min-w-[1.1rem] px-1 rounded-full bg-slate-100 dark:bg-slate-800 text-[10px] leading-4 text-center">{watched.length}</span>
            </button>
            <button type="button" onClick={() => setAdding(true)} className={`${BTN} text-primary-700 dark:text-primary-400`}>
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

      <div role="group" aria-label={F.narrow.label}
        className="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-2 rounded-xl border border-slate-200 bg-white px-3 py-2.5 dark:border-slate-800 dark:bg-slate-900">
        <label className={FILTER_LABEL}>
          {F.month}
          <input type="month" value={month} className={FILTER_INPUT} onChange={e => {
            setMonth(e.target.value);
            setDateFrom('');
            setDateTo('');
          }} />
        </label>
        <label className={FILTER_LABEL}>
          {F.narrow.from}
          <input type="date" value={dateFrom} min="1000-01-01" max={validTo || undefined} className={FILTER_INPUT} onChange={e => {
            const day = e.target.value;
            setMonth('');
            setDateFrom(day);
          }} />
        </label>
        <label className={FILTER_LABEL}>
          {F.narrow.to}
          <input type="date" value={dateTo} min={validFrom || '1000-01-01'} className={FILTER_INPUT} onChange={e => {
            const day = e.target.value;
            setMonth('');
            setDateTo(day);
          }} />
        </label>
        <label className={FILTER_LABEL}>
          {F.narrow.truck}
          <select value={truck} onChange={e => setTruck(e.target.value)} className={`${FILTER_INPUT} max-w-40`}>
            <option value="">{F.narrow.anyTruck}</option>
            {truckOptions.map(option => <option key={option}>{option}</option>)}
          </select>
        </label>
        <label className={FILTER_LABEL}>
          {F.narrow.sender}
          <select value={sender} onChange={e => setSender(e.target.value)} className={`${FILTER_INPUT} max-w-48`}>
            <option value="">{F.narrow.anySender}</option>
            {senderOptions.map(option => <option key={option}>{option}</option>)}
          </select>
        </label>
        <div className="relative min-w-40 flex-1">
          <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-slate-400" />
          <input type="search" maxLength={250} value={query} onChange={(e) => setQuery(e.target.value)} placeholder={F.search} aria-label={F.search}
            className="w-full h-8 pl-9 pr-8 text-sm rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-800 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-primary-500/40 [&::-webkit-search-cancel-button]:appearance-none" />
          {query && (
            <button type="button" aria-label={F.actions.cancel} onClick={() => setQuery('')}
              className="absolute right-2 top-1/2 -translate-y-1/2 p-0.5 text-slate-400 hover:text-slate-600"><X className="w-4 h-4" /></button>
          )}
        </div>
        <button type="button" onClick={clearFilters}
          disabled={!month && !dateFrom && !dateTo && !truck && !sender && !query && filter === 'all'}
          className="px-2 py-1 text-xs font-semibold text-sky-700 hover:underline disabled:text-slate-400 disabled:no-underline dark:text-sky-300">
          {F.narrow.clear}
        </button>
      </div>

      {invalidRange && <p role="status" className="text-xs text-amber-700 dark:text-amber-300">{F.narrow.invalidRange}</p>}

      {view === 'log' && (
        <div className="grid grid-cols-2 lg:grid-cols-4 gap-2.5 shrink-0">
          <button type="button" onClick={() => pickFilter('all')} aria-pressed={filter === 'all'} title={F.filterHints.all}
            className={`text-left rounded-xl px-3.5 py-2.5 bg-white dark:bg-slate-900 ring-1 transition ${filter === 'all'
              ? 'ring-primary-400' : 'ring-slate-200 dark:ring-slate-800 hover:ring-slate-300'}`}>
            <div className="flex items-center gap-1.5 text-xs font-semibold text-slate-500"><Fuel className="w-3.5 h-3.5 text-primary-600" />{F.summary.fills}</div>
            <div className="mt-0.5 flex items-baseline gap-1.5 text-slate-900 dark:text-slate-50">
              <span className="text-2xl font-bold tabular-nums">{nf.format(totals?.liters ?? 0)}</span>
              <span className="text-xs text-slate-500">{F.summary.liters}</span>
            </div>
            <div className="text-[11px] text-slate-500">{totals?.fills ?? 0} {F.summary.fillsUnit} · {totals?.trucks ?? 0} {F.summary.trucks}</div>
          </button>
          {cards.map((c) => {
            const Icon = c.icon;
            const n = counts?.[c.id] ?? 0;
            return (
              <button key={c.id} type="button" onClick={() => pickFilter(c.id)} aria-pressed={filter === c.id} title={F.filterHints[c.id]}
                className={`text-left rounded-xl px-3.5 py-2.5 bg-white dark:bg-slate-900 ring-1 transition ${filter === c.id
                  ? c.active : 'ring-slate-200 dark:ring-slate-800 hover:ring-slate-300'}`}>
                <div className="flex items-center gap-1.5 text-xs font-semibold text-slate-500"><Icon className={`w-3.5 h-3.5 ${c.tone}`} />{F.filters[c.id]}</div>
                <div className={`mt-0.5 text-2xl font-bold tabular-nums ${n ? c.tone : 'text-slate-300 dark:text-slate-600'}`}>{n}</div>
                <div className="text-[11px] text-slate-500 truncate">{F.filterHints[c.id]}</div>
              </button>
            );
          })}
        </div>
      )}

      {view === 'log' && data?.photos && (data.photos.reading + data.photos.waiting + data.photos.unread > 0) && (
        <p className="flex items-center gap-2 text-xs text-sky-800 dark:text-sky-300 bg-sky-50 dark:bg-sky-950/30 border border-sky-200 dark:border-sky-900 rounded-lg px-3 py-2 shrink-0">
          <Camera className="w-4 h-4 shrink-0" />
          {data.photos.reading > 0 && <span>Đang đọc {data.photos.reading} ảnh báo dầu…</span>}
          {data.photos.waiting > 0 && <span>{data.photos.waiting} ảnh đã đọc, chờ người gửi gửi xong (2 phút) để ghép thành lần đổ.</span>}
          {data.photos.unread > 0 && <span className="text-amber-700 dark:text-amber-400">{data.photos.unread} ảnh chưa đọc được: bấm “Nhóm Zalo” → “Đọc lại tin nhóm”.</span>}
        </p>
      )}
      {view === 'stats' && (
        <p className="flex items-start gap-2 text-xs text-slate-600 dark:text-slate-400 shrink-0">
          <Info className="w-4 h-4 shrink-0" />{F.statsHint}
        </p>
      )}

      <div className="relative flex-1 min-h-0 flex gap-3">
        <div className="flex-1 min-w-0 overflow-auto rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900">
          {failed ? (
            <div className="p-8 text-center text-sm text-rose-600">{F.toast.error}</div>
          ) : !data && loading ? (
            <div className="p-8 flex justify-center"><Loader2 className="w-5 h-5 animate-spin text-slate-400" /></div>
          ) : view === 'log' ? (
            rows.length === 0 ? (
              <div className="p-8 text-center text-sm text-slate-500">{filter === 'all' ? F.empty : F.emptyReview}</div>
            ) : (
              <table className="min-w-full">
                <thead className="sticky top-0 z-10 bg-slate-50 dark:bg-slate-800/90 backdrop-blur">
                  <tr>
                    <SortTh col="at" label={F.cols.at} sort={sort} onSort={toggleSort} />
                    <SortTh col="truck" label={F.cols.truck} sort={sort} onSort={toggleSort} />
                    <SortTh col="liters" label={F.cols.liters} sort={sort} onSort={toggleSort} right />
                    <SortTh col="ticket" label={F.cols.ticket} sort={sort} onSort={toggleSort} />
                    <SortTh col="odo" label={F.cols.odo} sort={sort} onSort={toggleSort} right />
                    <SortTh col="lPer100" label={F.cols.lPer100} sort={sort} onSort={toggleSort} right />
                    <th className={TH}>{F.proofCol}</th>
                    <SortTh col="status" label={F.cols.status} sort={sort} onSort={toggleSort} />
                    <th className={TH} />
                  </tr>
                </thead>
                {days.map((g) => (
                  <tbody key={g.day || 'sorted'} className="divide-y divide-slate-100 dark:divide-slate-800">
                    {g.day && <tr className="bg-slate-50/70 dark:bg-slate-800/40">
                      <td colSpan={9} className="px-3 py-1.5 text-xs font-semibold text-slate-600 dark:text-slate-300">
                        {dayLabel(g.day)}
                        <span className="ml-2 font-normal text-slate-400">{g.rows.length} {F.summary.tickets} · {nf.format(g.liters)} {F.summary.liters}</span>
                      </td>
                    </tr>}
                    {g.rows.map((r) => (
                      <FuelRow key={r.id} r={r} selected={r.id === selectedId} busy={busyId === r.id}
                        onOpen={() => setSelectedId(r.id === selectedId ? null : r.id)} onConfirm={() => void quickConfirm(r)} />
                    ))}
                  </tbody>
                ))}
              </table>
            )
          ) : (
            <StatsTables byTruck={stats?.by_truck ?? []} byMonth={stats?.by_month ?? []} total={stats?.total ?? null} />
          )}
        </div>
        {view === 'log' && selected && (
          <FuelReviewPanel key={selected.id} entry={selected} hasPrev={at > 0} hasNext={at < rows.length - 1}
            onPrev={() => setSelectedId(rows[at - 1].id)} onNext={() => setSelectedId(rows[at + 1].id)}
            onClose={() => setSelectedId(null)} onChanged={(advance) => void afterChange(advance)} onOpenInZalo={onOpenInZalo} />
        )}
      </div>
      {view === 'log' && !!counts?.dismissed && (
        <div className="shrink-0 -mt-1 text-right">
          <button type="button" onClick={() => pickFilter('dismissed')} aria-pressed={filter === 'dismissed'}
            className={`text-xs ${filter === 'dismissed' ? 'font-semibold text-primary-700' : 'text-slate-500 hover:text-slate-700'}`}>
            {F.filters.dismissed} ({counts.dismissed})
          </button>
        </div>
      )}

      {adding && (
        <FuelFormModal entry={null} onClose={() => setAdding(false)} onSaved={() => { setAdding(false); void load(); }} />
      )}
      {watchOpen && (
        <FuelWatchModal watched={watched} onClose={() => setWatchOpen(false)} onChanged={() => void load()} />
      )}
      <ExportModal isOpen={exportOpen} onClose={() => setExportOpen(false)} data={exportRows} allColumns={exportColumns}
        tab={exportTab} filenamePrefix={view === 'log' ? `so_do_dau_${month || 'tat_ca'}` : `thong_ke_dau_${month || 'tat_ca'}`} />
    </div>
  );
};

/** A header that sorts the log by its column: ascending, descending, then back to the default order */
const SortTh: React.FC<{ col: FuelSortKey; label: string; sort: FuelSort; onSort: (k: FuelSortKey) => void; right?: boolean }> = ({
  col, label, sort, onSort, right = false,
}) => {
  const { t } = useApp();
  const dir = sort?.key === col ? sort.dir : null;
  const Icon = dir === 'asc' ? ArrowUp : dir === 'desc' ? ArrowDown : ArrowUpDown;
  return (
    <th className={`${TH} ${right ? 'text-right' : ''}`} aria-sort={dir === 'asc' ? 'ascending' : dir === 'desc' ? 'descending' : 'none'}>
      <button type="button" onClick={() => onSort(col)} title={t.fuel.sortHint}
        className={`group inline-flex items-center gap-1 uppercase tracking-wide cursor-pointer hover:text-slate-800 dark:hover:text-slate-100 ${
          dir ? 'text-primary-700 dark:text-primary-300' : ''}`}>
        {label}
        <Icon className={`w-3 h-3 ${dir ? '' : 'opacity-0 group-hover:opacity-60'}`} />
      </button>
    </th>
  );
};

const FuelRow: React.FC<{ r: FuelEntry; selected: boolean; busy: boolean; onOpen: () => void; onConfirm: () => void }> = ({
  r, selected, busy, onOpen, onConfirm,
}) => {
  const { t } = useApp();
  const F = t.fuel;
  const state = rowState(r);
  const plateTitle = r.vehicle_plate && r.vehicle_plate !== r.plate ? `${F.form.raw}: ${r.plate}` : undefined;
  const category = r.vehicle_category === 'truck' || r.vehicle_category === 'tractor' ? F.category[r.vehicle_category] : '';
  const shown = state === 'confirmed' ? [] : byImportance(r.warnings);
  return (
    <tr onClick={onOpen} aria-selected={selected}
      className={`cursor-pointer transition-colors ${selected ? 'bg-primary-50 dark:bg-primary-950/30 shadow-[inset_3px_0_0] shadow-primary-500'
        : 'hover:bg-slate-50 dark:hover:bg-slate-800/50'} ${state === 'dismissed' ? 'opacity-50' : ''}`}>
      <td className={`${TD} tabular-nums text-slate-500`}>{clock(r.fuel_at)}</td>
      <td className={TD} title={plateTitle}>
        <div className="font-semibold text-slate-900 dark:text-slate-50">{r.truck || <span className="text-slate-400">—</span>}</div>
        {category && <div className="text-[10px] uppercase tracking-wide text-slate-400">{category}</div>}
      </td>
      <td className={`${NUM} text-base font-semibold text-slate-900 dark:text-slate-50`}>
        {num(r.reconciliation ? r.reconciliation.actual_liters : r.liters)}
        {r.reconciliation?.issued_liters != null && (
          <div className="text-[11px] font-normal text-slate-500">Cấp {num(r.reconciliation.issued_liters)} L</div>
        )}
      </td>
      <td className={`${TD} font-mono text-xs`}>{r.ticket_no}</td>
      <td className={NUM}>
        <div>{num(r.odo)}</div>
        {r.interval_km != null && <div className="text-[11px] text-slate-400">+{num(r.interval_km)} km</div>}
      </td>
      <td className={`${NUM} font-semibold ${r.warnings.includes('unusual_consumption') ? 'text-rose-600' : ''}`}>{num(r.l_per_100km)}</td>
      <td className="px-3 py-1.5">
        <ProofStrip r={r} />
        {r.reconciliation && <div className="mt-1.5 flex gap-2 whitespace-nowrap text-[11px] tabular-nums text-slate-600 dark:text-slate-300">
          <span title="Quản lý">QL {r.reconciliation.counts.manager}/1</span>
          <span title="Tài xế">TX {r.reconciliation.counts.driver}/4</span>
          <span title="Bảo vệ">BV {r.reconciliation.counts.guard}/4</span>
        </div>}
      </td>
      <td className="px-3 py-2">
        <StatePill state={state} />
        {shown.length > 0 && (
          <div className="mt-0.5 text-[11px] text-amber-700 dark:text-amber-400 max-w-[14rem] truncate" title={shown.map((w) => F.warn[w]).join('\n')}>
            {F.warn[shown[0]]}{shown.length > 1 ? ` +${shown.length - 1}` : ''}
          </div>
        )}
      </td>
      <td className="px-2 py-1 text-right whitespace-nowrap" onClick={(e) => e.stopPropagation()}>
        {busy ? <Loader2 className="inline w-4 h-4 animate-spin text-slate-400" /> : (state === 'new' || state === 'review') && r.stage === 'filled' && (!r.reconciliation || r.reconciliation.state === 'matched') && (
          <button type="button" onClick={onConfirm} title={F.actions.confirm} aria-label={F.actions.confirm}
            className="p-1.5 rounded-md text-slate-400 hover:bg-emerald-50 hover:text-emerald-600 dark:hover:bg-emerald-950/30">
            <Check className="w-4 h-4" />
          </button>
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
