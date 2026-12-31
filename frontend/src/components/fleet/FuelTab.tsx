import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle, ArrowDown, BadgeDollarSign, ArrowUp, ArrowUpDown, Camera, Check, Clock, FileCheck, FileSearch, RotateCcw, Trash2, FileSpreadsheet, Loader2, MessageCircle, Plus, RefreshCw, Search, SlidersHorizontal, X,
} from 'lucide-react';
import { useApp } from '../../context/AppContext';
import { useToastActions } from '../../context/ToastContext';
import { tf } from '../../services/i18nFormat';
import * as api from '../../services/api';
import { FuelUnread } from './FuelUnread';
import { useFuelProduct } from './fuelProduct';
import { getZaloConversations } from '../../services/zaloApi';
import { useRowSelection } from '../../hooks/useRowSelection';
import { SelectCell, SelectHeader, runEach } from './FleetBulk';
import { Pagination } from '../common/Pagination';
import { RowContextMenu, useRowContextMenu, type MenuItem } from '../common/RowContextMenu';
import { Modal } from '../common/Modal';
import { Switch } from '../common/Switch';
import { ExportModal } from '../common/ExportModal';
import { SavedFilters } from '../common/SavedFilters';

type FuelSavedFilter = {
  period: { month: string } | { days: 1 | 7 | 30 } | { from: string; to: string };
  truck?: string; sender?: string; manual?: string; role?: string; q?: string; filter?: FuelView;
};
import { ZaloConvAvatar } from '../zalo/ZaloGroupAvatar';
import { FuelGroupRoles, roleLabels } from './FuelGroupRoles';
import { FuelStatistics } from './FuelStatistics';
import { FuelPricesModal } from './FuelPrices';
import { FuelReviewPanel } from './FuelReviewPanel';
import {
  ProofStrip, StatePill, byImportance, canConfirmFuel, clock, isChecked, litersDiffText, litersGap, nf, num, proofSlots, rowState, sortFuelRows, stamp,
} from './FuelParts';
import type { FuelSort, FuelSortKey } from './FuelParts';
import type {
  ExportTab, FuelFocus, FuelProduct, FuelRole, FuelEntriesResponse, FuelEntry, FuelEntryInput, FuelStatRow, FuelStats, FuelView, FuelWatchedThread,
  ZaloConversation,
} from '../../types';
import { apiError, daysBefore, todayVnIso } from './fleetUtils';
import { useDebouncedValue } from '../../hooks/useDebouncedValue';
import { useMediaQuery } from '../../hooks/useMediaQuery';

type View = 'log' | 'stats';

const VIEW_KEY = { diesel: 'fuel.view', urea: 'urea.view' };
const readView = (product: FuelProduct): View => {
  try {
    return localStorage.getItem(VIEW_KEY[product]) === 'stats' ? 'stats' : 'log';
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
const TH = 'px-2 lg:px-3 py-2 text-left text-[11px] font-semibold uppercase tracking-wide text-slate-500 dark:text-slate-400 whitespace-nowrap';
const TD = 'px-2 lg:px-3 py-2 text-sm text-slate-700 dark:text-slate-200 whitespace-nowrap';
const NUM = `${TD} text-right tabular-nums`;
const FILTER_INPUT = 'h-8 min-w-0 rounded-lg border border-slate-200 bg-white px-2 text-sm font-normal text-slate-900 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-100';
const FILTER_LABEL = 'flex items-center gap-2 text-xs font-semibold text-slate-600 dark:text-slate-300';
const BTN = 'inline-flex items-center gap-1.5 px-3 text-xs font-semibold hover:bg-slate-50 dark:hover:bg-slate-800 disabled:opacity-50';

/** Fuel log (sổ đổ dầu). One row per ticket: the dispatcher sends the ticket ("Chờ BV báo"), the gate guard sends the
 *  plate / pump / ODO photos after filling and they join the ticket by its code, then the user checks the row against
 *  its four proof photos in the side panel and confirms it. Plus litres / km / L-per-100km per truck and month. */
interface FuelTabProps {
  focus?: FuelFocus;
  onFocused?: () => void;
  /** opens the Zalo tab on that chat, scrolled to that message (the proof of a fill) */
  onOpenInZalo?: (threadId: string, messageId: number, createdAt: string, accountUid?: string) => void;
}

export const FuelTab: React.FC<FuelTabProps> = ({ onOpenInZalo, focus, onFocused }) => {
  const [unreadOpen, setUnreadOpen] = useState(false);
  const { t } = useApp();
  const { F, say, product, scope, Icon: ProductIcon } = useFuelProduct();
  const { addToast } = useToastActions();
  const [view, setView] = useState<View>(() => readView(product));
  const [moreFilters, setMoreFilters] = useState(false);
  const [filter, setFilter] = useState<FuelView>('all');
  const today = todayVnIso();
  const [period, setPeriod] = useState<
    { month: string } | { days: 1 | 7 | 30 } | { from: string; to: string }
  >(() => ({ month: today.slice(0, 7) }));
  const month = 'month' in period ? period.month : '';
  const rollingDays = 'days' in period ? period.days : null;
  // Both ends are inclusive in the log and statistics APIs.
  const dateFrom = rollingDays ? daysBefore(today, rollingDays - 1) : 'from' in period ? period.from : '';
  const dateTo = rollingDays ? today : 'to' in period ? period.to : '';
  const exportPeriod = month || (dateFrom || dateTo ? `${dateFrom}_${dateTo}` : 'tat_ca');
  const [truck, setTruck] = useState('');
  const [manual, setManual] = useState('');
  const [role, setRole] = useState('');
  const [sender, setSender] = useState('');
  const [query, setQuery] = useState('');
  const search = useDebouncedValue(query.trim());
  const [data, setData] = useState<FuelEntriesResponse | null>(null);
  const [stats, setStats] = useState<FuelStats | null>(null);
  const [loading, setLoading] = useState(false);
  const [failed, setFailed] = useState(false);
  const [adding, setAdding] = useState(false);
  const [trashOpen, setTrashOpen] = useState(false);
  const [watchOpen, setWatchOpen] = useState(false);
  const [watched, setWatched] = useState<FuelWatchedThread[]>([]);
  const [exportOpen, setExportOpen] = useState(false);
  const [pricesOpen, setPricesOpen] = useState(false);
  const [selectedId, setSelectedId] = useState<number | null>(null);
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(10);
  const scrollArea = useRef<HTMLDivElement>(null);
  const menu = useRowContextMenu<number>();
  const [changing, setChanging] = useState(false);
  const [sort, setSort] = useState<FuelSort>(null);
  // Narrow windows fold the ticket and reporter columns under the plate instead of scrolling sideways.
  const wide = useMediaQuery('(min-width: 1024px)');
  const ticketCol = wide && product !== 'urea';      // urea is filled without a ticket
  const senderCol = useMediaQuery('(min-width: 1280px)');
  /** a header click: ascending, then descending, then back to the default order */
  const toggleSort = (key: FuelSortKey) =>
    setSort((cur) => (cur?.key !== key ? { key, dir: 'asc' } : cur.dir === 'asc' ? { key, dir: 'desc' } : null));

  const validFrom = /^\d{4}-\d{2}-\d{2}$/.test(dateFrom) && dateFrom >= '1000-01-01' ? dateFrom : '';
  const validTo = /^\d{4}-\d{2}-\d{2}$/.test(dateTo) && dateTo >= '1000-01-01' ? dateTo : '';
  const invalidRange = !!(validFrom && validTo && validFrom > validTo);
  const params = useMemo(() => ({
    ...scope,
    ...(month ? { date_from: `${month}-01`, date_to: lastDay(month) } : {
      ...(validFrom && { date_from: validFrom }),
      ...(!invalidRange && validTo && { date_to: validTo }),
    }),
    ...(manual && { manual }),
    ...(role && { role }),
    ...(truck && { truck }),
    ...(sender && { sender }),
    ...(search && { q: search }),
  }), [month, validFrom, validTo, invalidRange, truck, sender, search, manual, role, scope]);

  const extraFilters = [sender, role, manual].filter(Boolean).length;
  const loadVersion = useRef(0);
  const load = useCallback(async (quiet = false) => {
    const version = ++loadVersion.current;
    if (!quiet) {
      setLoading(true);
      setFailed(false);
    }
    try {
      const needConfirmed = filter !== 'all' && filter !== 'confirmed';
      const [entries, st, w] = await Promise.all([
        api.getFuelEntriesApi({ ...params, view: filter, ...(needConfirmed && { include_confirmed: true }) }),
        api.getFuelStatsApi(params),
        api.getFuelWatchedApi(scope),
      ]);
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
  }, [params, filter, scope]);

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
    setSelectedId(null);
    try {
      localStorage.setItem(VIEW_KEY[product], v);
    } catch { /* private mode */ }
  };

  const rows = useMemo(() => sortFuelRows(data?.items ?? [], sort), [data, sort]);
  const trucks = data?.filter_options?.trucks ?? [];
  const senders = data?.filter_options?.senders ?? [];
  const truckOptions = truck && !trucks.includes(truck) ? [truck, ...trucks] : trucks;
  const senderOptions = sender && !senders.includes(sender) ? [sender, ...senders] : senders;
  const clearFilters = () => {
    setPeriod({ from: '', to: '' });
    setTruck('');
    setSender('');
    setRole('');
    setManual('');
    setQuery('');
    setFilter('all');
    setSelectedId(null);
  };

  useEffect(() => {
    if (!focus) return;
    clearFilters();
    if ('id' in focus) {
      changeView('log');
      setSelectedId(focus.id);
    } else {
      if (focus.days) {
        setPeriod({ days: focus.days });
        setTruck(focus.truck ?? '');
      }
      changeView(focus.view === 'stats' ? 'stats' : 'log');
      if (focus.view !== 'stats') setFilter(focus.view);
    }
    onFocused?.();
  }, [focus]);

  const selection = useRowSelection(rows, r => r.id, [view, filter, params]);
  const at = selectedId == null ? -1 : rows.findIndex(r => r.id === selectedId);
  const selected = at >= 0 ? rows[at] : null;
  const lastPage = Math.max(1, Math.ceil(rows.length / pageSize));
  const currentPage = at >= 0 ? Math.floor(at / pageSize) + 1 : Math.min(page, lastPage);
  useEffect(() => { setPage(1); }, [params, filter, sort, pageSize]);
  useEffect(() => {
    if (view === 'log' && (at >= 0 || page > lastPage)) setPage(currentPage);
  }, [currentPage, view, at, page, lastPage]);
  const scrollPositions = useRef({ log: 0, stats: 0 });
  useLayoutEffect(() => {
    scrollPositions.current = { log: 0, stats: 0 };
  }, [params, filter]);
  useLayoutEffect(() => {
    scrollPositions.current.log = 0;
  }, [currentPage, pageSize, sort]);
  useLayoutEffect(() => {
    const area = scrollArea.current;
    if (!area) return;
    area.scrollTop = scrollPositions.current[view];
    menu.close();
  }, [currentPage, pageSize, params, filter, sort, view, menu.close]);

  const pageRows = useMemo(() => rows.slice((currentPage - 1) * pageSize, currentPage * pageSize),
    [rows, currentPage, pageSize]);

  // Paginate after sorting. A date split across pages keeps its full daily totals.
  const days = useMemo(() => {
    if (view !== 'log') return [];
    if (sort) return [{ day: '', rows: pageRows, liters: 0, count: pageRows.length }];
    const groups = new Map<string, { day: string; rows: FuelEntry[]; liters: number; count: number }>();
    for (const r of pageRows) {
      const day = r.fuel_at.slice(0, 10);
      if (!groups.has(day)) groups.set(day, { day, rows: [], liters: 0, count: 0 });
      groups.get(day)!.rows.push(r);
    }
    for (const r of rows) {
      const group = groups.get(r.fuel_at.slice(0, 10));
      if (!group) continue;
      group.count++;
      if (r.status === 'confirmed' && r.stage === 'filled') group.liters += r.liters ?? 0;
    }
    return [...groups.values()];
  }, [rows, sort, pageRows, view]);
  const dayLabel = (day: string) => {
    const d = `${day.slice(8, 10)}/${day.slice(5, 7)}`;
    if (day === today) return `${F.summary.today} · ${d}`;
    if (day === daysBefore(today, 1)) return `${F.summary.yesterday} · ${d}`;
    return `${d}/${day.slice(0, 4)}`;
  };

  const latestLoad = useRef(load);
  useEffect(() => { latestLoad.current = load; }, [load]);
  // A right-click outside the selection acts only on that row.
  const menuRow = menu.state && !selected && !loading && !failed ? rows.find(r => r.id === menu.state?.row) : null;
  const targets = menuRow ? (selection.isSelected(menuRow.id) ? selection.selectedRows : [menuRow]) : [];
  const bulk = targets.length > 1;
  const updateRows = async (eligible: FuelEntry[], save: (id: number) => Promise<unknown>, message: string) => {
    if (changing || !eligible.length) return;
    setChanging(true);
    try {
      const completed: number[] = [];
      const { ok, errors } = await runEach(eligible, async r => {
        await save(r.id);
        completed.push(r.id);
      }, F.toast.error);
      selection.selectIds(completed, false);
      const result = bulk ? tf(F.quick.result, {
        ok, skipped: targets.length - eligible.length, failed: eligible.length - ok,
      }) : message;
      if (errors.length) addToast([bulk ? result : '', errors[0]].filter(Boolean).join(' · '), 'error');
      else addToast(result, 'success');
      if (ok) await latestLoad.current();
    } finally {
      setChanging(false);
    }
  };
  const actions = (row: FuelEntry): MenuItem[] => {
    const items: MenuItem[] = [
      { key: 'open', label: [F.stats.open, bulk && (row.ticket_no || row.truck)].filter(Boolean).join(' '),
        icon: FileSearch, onClick: () => setSelectedId(row.id) },
    ];
    const add = (key: string, label: string, icon: MenuItem['icon'], eligible: FuelEntry[],
      save: (id: number) => Promise<unknown>, message: string, title?: string) => {
      if (!eligible.length && !(key === 'approve' && targets.some(r => r.status === 'new'))) return;
      items.push({ key, label: bulk ? `(${eligible.length}/${targets.length}) ${label}` : label,
        icon, disabled: !eligible.length, danger: key === 'dismiss',
        title: !eligible.length ? F.quick.blocked : title,
        onClick: () => updateRows(eligible, save, message) });
    };
    add('approve', F.panel.confirm, Check, targets.filter(r => r.status === 'new' && canConfirmFuel(r)),
      id => api.setFuelEntryStatusApi(id, 'confirmed'), F.toast.confirmed);
    add('undo', F.quick.undo, RotateCcw, targets.filter(r => r.status === 'confirmed'),
      id => api.setFuelEntryStatusApi(id, 'new'), F.quick.revoked);
    add('restore', F.actions.restore, RotateCcw, targets.filter(r => r.status === 'dismissed'),
      id => api.setFuelEntryStatusApi(id, 'new'), F.toast.restored);
    const newApp = targets.filter(r => r.reconciliation?.app_kind === 'new');
    add('mark', F.quick.mark, FileCheck, newApp.filter(r => !r.manual_created_at),
      id => api.setFuelManualCreatedApi(id, true), F.quick.updated);
    add('unmark', F.quick.unmark, FileCheck, newApp.filter(r => r.manual_created_at),
      id => api.setFuelManualCreatedApi(id, false), F.quick.updated);
    add('dismiss', F.panel.dismiss, Trash2, targets.filter(r => r.status !== 'dismissed'),
      id => api.setFuelEntryStatusApi(id, 'dismissed'), F.toast.dismissed, F.actions.dismiss);
    return items;
  };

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

  // Exports contain only approved fills.
  const exportTab: ExportTab = product === 'urea' ? (view === 'log' ? 'urea_log' : 'urea_stats') : view === 'log' ? 'fuel_log' : 'fuel_stats';
  const exportColumns = useMemo(() => (view === 'log'
    ? [
      { key: 'STT', label: t.common.stt }, { key: 'issued', label: 'Giờ tạo phiếu' }, { key: 'at', label: 'Giờ đổ thực tế' }, { key: 'truck', label: F.cols.truck },
      { key: 'liters', label: F.cols.liters }, { key: 'ticket', label: F.cols.ticket }, { key: 'odo', label: F.cols.odo },
      { key: 'km', label: F.cols.km }, { key: 'lPer100', label: F.cols.lPer100 },
      { key: 'unitPrice', label: F.cols.unitPrice }, { key: 'vatRate', label: F.cols.vatRate }, { key: 'costNet', label: F.cols.costNet },
      { key: 'costVat', label: F.cols.costVat }, { key: 'costTotal', label: F.cols.costTotal }, { key: 'sender', label: F.cols.sender },
      { key: 'source', label: F.cols.source }, { key: 'status', label: F.cols.status }, { key: 'warnings', label: F.cols.warnings },
      { key: 'note', label: F.cols.note }, { key: 'raw', label: F.cols.raw },
    ]
    : [
      { key: 'STT', label: t.common.stt }, { key: 'truck', label: F.cols.truck }, { key: 'month', label: F.cols.month },
      { key: 'fills', label: F.cols.fills }, { key: 'liters', label: F.cols.liters }, { key: 'km', label: F.cols.km },
      { key: 'lPer100', label: F.cols.lPer100 }, { key: 'costNet', label: F.cols.costNet }, { key: 'costVat', label: F.cols.costVat },
      { key: 'costTotal', label: F.cols.costTotal }, { key: 'costPerKm', label: F.cols.costPerKm }, { key: 'odoRange', label: F.cols.odoRange },
    ]), [view, F, t.common.stt]);
  const exportRows = useMemo(() => {
    if (!exportOpen) return [];
    if (view === 'log') {
      return fillBlanks(rows.filter(r => r.status === 'confirmed' && r.stage === 'filled').map((r, i) => ({
        STT: i + 1, issued: stamp(r.reconciliation?.issued_at || ''), at: stamp(actualTime(r)), truck: r.truck, liters: r.liters ?? '', ticket: r.ticket_no, odo: r.odo ?? '',
        km: r.interval_km ?? '', lPer100: r.l_per_100km ?? '', unitPrice: r.unit_price ?? '', vatRate: r.vat_rate ?? '',
        costNet: r.cost_net ?? '', costVat: r.cost_vat ?? '', costTotal: r.cost_total ?? '', sender: r.reconciliation?.guard_name || r.sender_name, source: F.source[r.source],
        status: F.stage[rowState(r)], warnings: r.warnings.map((w) => F.warn[w]).join('; '), note: r.note, raw: r.raw_text,
      })), t.fleet.none);
    }
    const line = (r: FuelStatRow, i: number | string, label?: string) => ({
      STT: i, truck: label ?? (r.truck || F.noTruck), month: monthLabel(r.month) || (month ? monthLabel(month) : F.allTime),
      fills: r.fills, liters: r.liters, km: r.km, lPer100: r.l_per_100km ?? '',
      costNet: r.cost_net ?? '', costVat: r.cost_vat ?? '', costTotal: r.cost_total ?? '', costPerKm: r.cost_per_km ?? '',
      odoRange: r.odo_min != null ? `${num(r.odo_min)} – ${num(r.odo_max)}` : '',
    });
    const out: Record<string, string | number>[] = (stats?.by_month ?? []).map((r, i) => line(r, i + 1));
    if (stats) out.push({ ...line(stats.total, '', F.total), month: '' });
    return fillBlanks(out, t.fleet.none);
  }, [exportOpen, view, rows, stats, F, month, t.fleet.none]);

  const fileWord = product === 'urea' ? 'ure' : 'dau';
  const canExport = view === 'log'
    ? rows.some(r => r.status === 'confirmed' && r.stage === 'filled')
    : !!stats?.by_truck.length;
  const counts = data?.counts;
  const totals = data?.totals;
  // the cards on top are the filters: what waits for the guard, what needs a look, what is checked
  const cards: { id: FuelView; icon: React.ComponentType<{ className?: string }>; tone: string; active: string }[] = [
    { id: 'waiting', icon: Clock, tone: 'text-sky-600 dark:text-sky-400', active: 'ring-sky-400 bg-sky-50/70 dark:bg-sky-950/30' },
    { id: 'review', icon: AlertTriangle, tone: 'text-amber-600 dark:text-amber-400', active: 'ring-amber-400 bg-amber-50/70 dark:bg-amber-950/30' },
    { id: 'pending', icon: Clock, tone: 'text-violet-600 dark:text-violet-400', active: 'ring-violet-400 bg-violet-50/70 dark:bg-violet-950/30' },
    { id: 'confirmed', icon: Check, tone: 'text-emerald-600 dark:text-emerald-400', active: 'ring-emerald-400 bg-emerald-50/70 dark:bg-emerald-950/30' },
  ];
  const dateFilters = <>
    <label className={FILTER_LABEL}>
      {F.narrow.from}
      <input type="date" value={dateFrom} min="1000-01-01" max={validTo || undefined} className={FILTER_INPUT} onChange={e => {
        setPeriod({ from: e.target.value, to: dateTo });
      }} />
    </label>
    <label className={FILTER_LABEL}>
      {F.narrow.to}
      <input type="date" value={dateTo} min={validFrom || '1000-01-01'} className={FILTER_INPUT} onChange={e => {
        setPeriod({ from: dateFrom, to: e.target.value });
      }} />
    </label>
  </>;
  const senderFilters = <>
    <label className={FILTER_LABEL}>
      {F.narrow.sender}
      <select value={sender} onChange={e => setSender(e.target.value)} className={`${FILTER_INPUT} max-w-48`}>
        <option value="">{F.narrow.anySender}</option>
        {senderOptions.map(option => <option key={option}>{option}</option>)}
      </select>
    </label>
    <select aria-label="Vai trò gửi" className={FILTER_INPUT} value={role} onChange={e => setRole(e.target.value)}>
      <option value="">Mọi vai trò</option>
      {Object.entries(roleLabels).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
    </select>
    <select aria-label="Nhập app cũ" className={FILTER_INPUT} value={manual} onChange={e => setManual(e.target.value)}>
      <option value="">Tất cả mẫu phiếu</option>
      <option value="pending">Chưa tạo phiếu thủ công</option>
      <option value="done">Đã tạo phiếu thủ công</option>
    </select>
  </>;

  const pickFilter = (f: FuelView) => {
    setFilter(filter === f ? 'all' : f);
    setSelectedId(null);
  };

  return (
    <div className="flex-1 flex flex-col h-full min-h-0 overflow-auto p-2 gap-2 bg-slate-50/50 dark:bg-slate-950/50" data-testid="fuel-tab">
      <div className="flex items-center gap-2 shrink-0 overflow-x-auto">
        <div role="tablist" className="inline-flex shrink-0 p-1 rounded-xl bg-slate-200/70 dark:bg-slate-800">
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
        {view === 'log' && rows.length > 0 && !failed && (
          <button type="button" onClick={() => selection.selectAll(true)}
            disabled={selection.isAllSelected || changing || loading || invalidRange || search !== query.trim()}
            className="h-8 min-w-0 truncate rounded-lg border border-sky-200 px-2.5 text-xs font-semibold text-sky-700 hover:bg-sky-50 disabled:opacity-50 dark:border-sky-800 dark:text-sky-300 dark:hover:bg-sky-950">
            {tf(F.quick.selectFiltered, { count: rows.length, pages: lastPage })}
          </button>
        )}
        <div className="ml-auto shrink-0">
          <div role="toolbar"
            className="inline-flex items-stretch h-8 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 divide-x divide-slate-200 dark:divide-slate-700 overflow-hidden">
            <button type="button" onClick={() => setTrashOpen(true)} className={`${BTN} text-slate-600 dark:text-slate-300`}>
              <Trash2 className="h-3.5 w-3.5" />Thùng rác
            </button>
            <button type="button" onClick={() => setWatchOpen(true)} title={F.watch.hint} className={`${BTN} text-sky-700 dark:text-sky-400`}>
              <MessageCircle className="w-3.5 h-3.5" /><span className="hidden lg:inline">{F.watch.button}</span>
              <span className="min-w-[1.1rem] px-1 rounded-full bg-slate-100 dark:bg-slate-800 text-[10px] leading-4 text-center">{watched.length}</span>
            </button>
            <button type="button" onClick={() => setPricesOpen(true)} title={F.prices.title} className={`${BTN} text-amber-700 dark:text-amber-400`}>
              <BadgeDollarSign className="w-3.5 h-3.5" /><span className="hidden lg:inline">{F.prices.button}</span>
            </button>
            <button type="button" onClick={() => setAdding(true)} title={F.actions.add} className={`${BTN} text-primary-700 dark:text-primary-400`}>
              <Plus className="w-3.5 h-3.5" /><span className="hidden lg:inline">{F.actions.add}</span>
            </button>
            <button type="button" onClick={() => setExportOpen(true)} disabled={loading || failed || !canExport} title={t.common.exportExcel}
              className={`${BTN} text-emerald-700 dark:text-emerald-400`}>
              <FileSpreadsheet className="w-3.5 h-3.5" /><span className="hidden lg:inline">{t.common.exportExcel}</span>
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
        <div role="group" aria-label={F.stats.period} className="inline-flex rounded-lg bg-slate-100 p-0.5 dark:bg-slate-800">
          {([1, 7, 30] as const).map(days => (
            <button key={days} type="button" aria-pressed={rollingDays === days}
              title={days === 30 ? F.stats.last30 : undefined}
              onClick={() => setPeriod({ days })}
              className={`rounded-md px-3 py-1.5 text-xs font-semibold ${rollingDays === days
                ? 'bg-white text-sky-700 shadow-sm dark:bg-slate-700 dark:text-sky-300'
                : 'text-slate-600 hover:text-sky-700 dark:text-slate-300 dark:hover:text-white'}`}>
              {days === 1 ? F.summary.today : days === 7 ? F.stats.week : F.stats.month}
            </button>
          ))}
        </div>
        <label className={FILTER_LABEL}>
          {F.month}
          <input type="month" value={month} className={FILTER_INPUT} onChange={e => {
            setPeriod({ month: e.target.value });
          }} />
        </label>
        <label className={FILTER_LABEL}>
          {F.narrow.truck}
          <select value={truck} onChange={e => setTruck(e.target.value)} className={`${FILTER_INPUT} max-w-40`}>
            <option value="">{F.narrow.anyTruck}</option>
            {truckOptions.map(option => <option key={option}>{option}</option>)}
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
        <button type="button" aria-expanded={moreFilters} onClick={() => setMoreFilters(!moreFilters)}
          className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-slate-200 px-2.5 text-xs font-medium dark:border-slate-700">
          <SlidersHorizontal className="h-3.5 w-3.5" />{F.stats.more}
          {!moreFilters && (dateFrom || dateTo) && (dateFrom === dateTo ? [dateFrom] : [dateFrom, dateTo]).map(day => day ? day.split('-').reverse().join('/') : '…').join(' – ')}
          {extraFilters > 0 && ` (${extraFilters})`}
        </button>
        <SavedFilters<FuelSavedFilter>
          storageKey={`${product}_saved_filters`}
          labels={t.common.savedFilters}
          canSave={!!(rollingDays || dateFrom || dateTo || truck || sender || manual || role || query.trim() || filter !== 'all')}
          current={{ period, truck, sender, manual, role, q: query.trim(), filter }}
          describe={(f) => ['days' in f.period ? `${f.period.days} ngày` : 'month' in f.period ? f.period.month.split('-').reverse().join('/')
            : [f.period.from, f.period.to].filter(Boolean).join(' – '), f.truck, f.sender, f.q && `"${f.q}"`].filter(Boolean).join(' · ')}
          onApply={(f) => {
            setPeriod(f.period);
            setTruck(f.truck ?? '');
            setSender(f.sender ?? '');
            setManual(f.manual ?? '');
            setRole(f.role ?? '');
            setQuery(f.q ?? '');
            setFilter(f.filter ?? 'all');
            setPage(1);
            setSelectedId(null);
          }}
        />
        <button type="button" onClick={clearFilters}
          disabled={!month && !dateFrom && !dateTo && !truck && !sender && !manual && !role && !query && filter === 'all'}
          className="px-2 py-1 text-xs font-semibold text-sky-700 hover:underline disabled:text-slate-400 disabled:no-underline dark:text-sky-300">
          {F.narrow.clear}
        </button>
        {moreFilters && <div className="flex w-full flex-wrap items-center gap-2">
          {dateFilters}
          {senderFilters}
        </div>}
      </div>

      {invalidRange && <p role="status" className="text-xs text-amber-700 dark:text-amber-300">{F.narrow.invalidRange}</p>}

      {view === 'log' && (
        <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-5 gap-2 shrink-0">
          <button type="button" onClick={() => pickFilter('all')} aria-pressed={filter === 'all'} title={F.filterHints.all}
            className={`col-span-2 sm:col-span-1 flex items-center gap-2 text-left rounded-xl px-3 py-1.5 bg-white dark:bg-slate-900 ring-1 transition ${filter === 'all'
              ? 'ring-primary-400' : 'ring-slate-200 dark:ring-slate-800 hover:ring-slate-300'}`}>
            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-1.5 text-xs font-semibold text-slate-500"><ProductIcon className="w-3.5 h-3.5 shrink-0 text-primary-600" />{F.summary.fills}</div>
              <div className="truncate text-[11px] text-slate-500">{totals?.fills ?? 0} {F.summary.fillsUnit} · {totals?.trucks ?? 0} {F.summary.trucks}</div>
            </div>
            <div className="flex shrink-0 items-baseline gap-1 text-slate-900 dark:text-slate-50">
              <span className="text-xl font-bold tabular-nums">{nf.format(totals?.liters ?? 0)}</span>
              <span className="text-xs text-slate-500">{F.summary.liters}</span>
            </div>
          </button>
          {cards.map((c) => {
            const Icon = c.icon;
            const n = counts?.[c.id] ?? 0;
            return (
              <button key={c.id} type="button" onClick={() => pickFilter(c.id)} aria-pressed={filter === c.id} title={F.filterHints[c.id]}
                className={`flex items-center gap-2 text-left rounded-xl px-3 py-1.5 bg-white dark:bg-slate-900 ring-1 transition ${filter === c.id
                  ? c.active : 'ring-slate-200 dark:ring-slate-800 hover:ring-slate-300'}`}>
                <div className="flex min-w-0 flex-1 items-center gap-1.5 text-xs font-semibold text-slate-500">
                  <Icon className={`w-3.5 h-3.5 shrink-0 ${c.tone}`} /><span className="truncate">{F.filters[c.id]}</span>
                </div>
                <div className={`shrink-0 text-xl font-bold tabular-nums ${n ? c.tone : 'text-slate-300 dark:text-slate-600'}`}>{n}</div>
              </button>
            );
          })}
        </div>
      )}

      {view === 'log' && data?.photos && (data.photos.reading + data.photos.waiting + data.photos.unread > 0) && (
        <div className="flex flex-wrap items-center gap-2 text-xs text-sky-800 dark:text-sky-300 bg-sky-50 dark:bg-sky-950/30 border border-sky-200 dark:border-sky-900 rounded-lg shrink-0">
          {!data.photos.unread && <Camera className="my-2 ml-3 h-4 w-4 shrink-0" />}
          {data.photos.reading > 0 && <span>{say(`Đang đọc ${data.photos.reading} ảnh báo dầu…`)}</span>}
          {data.photos.waiting > 0 && <span>{data.photos.waiting} ảnh đã đọc, chờ người gửi gửi xong (2 phút) để ghép thành lần đổ.</span>}
          {data.photos.unread > 0 && <button type="button" onClick={() => setUnreadOpen(true)}
            className="flex min-w-fit flex-1 items-center gap-3 rounded-lg px-3 py-2.5 text-left font-semibold text-amber-800 hover:bg-sky-100 dark:text-amber-300 dark:hover:bg-sky-900">
            <Camera className="h-4 w-4 shrink-0 text-sky-700 dark:text-sky-300" />
            <span className="mr-auto">{data.photos.unread} ảnh chưa đọc được</span>
            <span className="text-sky-700 underline underline-offset-2 dark:text-sky-300">Xem ảnh và xử lý →</span>
          </button>}
        </div>
      )}
      {view === 'log' && selection.count > 0 && (
        <div className="flex shrink-0 items-center gap-3 rounded-lg bg-sky-50 px-3 py-1.5 text-xs text-sky-800 dark:bg-sky-950 dark:text-sky-200">
          <strong role="status">{tf(F.quick.selected, { count: selection.count })}</strong>
          {changing ? <Loader2 className="h-4 w-4 animate-spin" /> : <span>{F.quick.hint}</span>}
          <button type="button" disabled={changing} onClick={selection.clear} className="ml-auto font-semibold hover:underline">
            {t.bulk.clearSelection}
          </button>
        </div>
      )}
      <div className="relative flex-1 flex min-h-[240px] gap-3">
        <div ref={scrollArea} onScroll={e => { scrollPositions.current[view] = e.currentTarget.scrollTop; }} className="flex-1 min-w-0 overflow-auto rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900">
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
                    <SelectHeader checked={selection.isPageAllSelected(pageRows)} partial={selection.isPagePartiallySelected(pageRows)}
                      disabled={changing || loading} onChange={() => selection.selectPage(pageRows, !selection.isPageAllSelected(pageRows))} />
                    <th className={TH}>Giờ tạo phiếu</th>
                    <SortTh col="at" label="Giờ đổ thực tế" sort={sort} onSort={toggleSort} />
                    <SortTh col="truck" label={F.cols.truck} sort={sort} onSort={toggleSort} />
                    <SortTh col="liters" label={F.cols.liters} sort={sort} onSort={toggleSort} right />
                    {ticketCol && <SortTh col="ticket" label={F.cols.ticket} sort={sort} onSort={toggleSort} />}
                    <SortTh col="odo" label={F.cols.odo} sort={sort} onSort={toggleSort} right />
                    <SortTh col="lPer100" label={F.cols.lPer100} sort={sort} onSort={toggleSort} right />
                    <th className={TH}>{F.proofCol}</th>
                    <SortTh col="status" label={F.cols.status} sort={sort} onSort={toggleSort} />
                    {senderCol && <th className={TH}>{F.cols.sender}</th>}
                  </tr>
                </thead>
                {days.map((g) => (
                  <tbody key={g.day || 'sorted'} className="divide-y divide-slate-100 dark:divide-slate-800">
                    {g.day && <tr className="bg-slate-50/70 dark:bg-slate-800/40">
                      <td colSpan={9 + Number(ticketCol) + Number(senderCol)} className="px-3 py-1.5 text-xs font-semibold text-slate-600 dark:text-slate-300">
                        {dayLabel(g.day)}
                        <span className="ml-2 font-normal text-slate-400">{g.count} {F.summary.tickets} · {nf.format(g.liters)} {F.summary.liters}</span>
                      </td>
                    </tr>}
                    {g.rows.map((r, i) => (
                      <React.Fragment key={r.id}>
                        {/* the rows to check come first in each day: mark where the handled ones start */}
                        {g.day && i > 0 && isChecked(r) && !isChecked(g.rows[i - 1]) && (
                          <tr aria-hidden>
                            <td colSpan={9 + Number(ticketCol) + Number(senderCol)} className="px-3 pt-2 pb-1 text-[11px] font-semibold uppercase tracking-wide text-slate-400">
                              {F.summary.checked} · {g.rows.length - i} {F.summary.tickets}
                            </td>
                          </tr>
                        )}
                        <FuelRow r={r} ticketCol={ticketCol} senderCol={senderCol} selected={r.id === selectedId || r.id === menuRow?.id}
                          checked={selection.isSelected(r.id)} disabled={changing || loading}
                          onToggle={shift => selection.toggle(r.id, shift)}
                          onMenu={(x, y) => { if (!changing && !loading) menu.open(r.id, x, y); }}
                          onOpen={() => { if (!changing) setSelectedId(r.id); }} />
                      </React.Fragment>
                    ))}
                  </tbody>
                ))}
              </table>
            )
          ) : (
            <FuelStatistics stats={stats} entries={data?.confirmed_items ?? data?.items ?? []}
              range={{ from: params.date_from ?? '', to: params.date_to ?? '' }} onOpenInZalo={onOpenInZalo} onRefresh={() => void load()}
              onSetPrices={() => setPricesOpen(true)} />
          )}
        </div>
        {view === 'log' && selected && (
          <FuelReviewPanel key={selected.id} entry={selected} hasPrev={at > 0} hasNext={at < rows.length - 1}
            onPrev={() => setSelectedId(rows[at - 1].id)} onNext={() => setSelectedId(rows[at + 1].id)}
            onClose={() => setSelectedId(null)} onChanged={(advance) => void afterChange(advance)} onOpenInZalo={onOpenInZalo} />
        )}
      </div>
      {view === 'log' && menuRow && <RowContextMenu position={menu.state} onClose={menu.close}
        groups={[{ label: bulk ? tf(F.quick.selected, { count: targets.length }) : [menuRow.truck, menuRow.ticket_no].filter(Boolean).join(' · '), items: actions(menuRow) }]} />}
      {view === 'log' && rows.length > 0 && <Pagination className="-mt-2 rounded-lg"
        currentPage={currentPage} totalItems={rows.length} pageSize={pageSize} pageSizeOptions={[10, 25, 50, 100]}
        onPageChange={setPage} onPageSizeChange={setPageSize} />}
      {trashOpen && <FuelTrash close={() => setTrashOpen(false)} changed={() => void load(true)} />}
      {unreadOpen && <FuelUnread close={() => setUnreadOpen(false)} changed={() => void load(true)} openSource={onOpenInZalo} />}
      {adding && (
        <FuelFormModal entry={null} onClose={() => setAdding(false)} onSaved={() => { setAdding(false); void load(); }} />
      )}
      {watchOpen && (
        <FuelWatchModal watched={watched} onClose={() => setWatchOpen(false)} onChanged={() => void load()} />
      )}
      {pricesOpen && <FuelPricesModal onClose={() => setPricesOpen(false)} onChanged={() => void load()} />}
      {exportOpen && <ExportModal isOpen onClose={() => setExportOpen(false)} data={exportRows} allColumns={exportColumns}
        tab={exportTab} filenamePrefix={view === 'log' ? `so_do_${fileWord}_${exportPeriod}` : `thong_ke_${fileWord}_${exportPeriod}`} />}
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

const FuelRow: React.FC<{
  r: FuelEntry; selected: boolean; checked: boolean; disabled: boolean; ticketCol: boolean; senderCol: boolean;
  onOpen: () => void; onMenu: (x: number, y: number) => void; onToggle: (shift: boolean) => void;
}> = ({
  r, selected, checked, disabled, ticketCol, senderCol, onOpen, onMenu, onToggle,
}) => {
  const { t } = useApp();
  const { F } = useFuelProduct();
  const state = rowState(r);
  const plateTitle = r.vehicle_plate && r.vehicle_plate !== r.plate ? `${F.form.raw}: ${r.plate}` : undefined;
  const gap = litersGap(r);
  const category = r.vehicle_category === 'truck' || r.vehicle_category === 'tractor' ? F.category[r.vehicle_category] : '';
  const shown = state === 'confirmed' ? [] : byImportance(r.warnings);
  const reporter = r.reconciliation?.guard_name ? 'BV · ' + r.reconciliation.guard_name
    : r.reconciliation?.issuer ? `${r.reconciliation.issuer_role === 'manager' ? 'QL' : 'ĐĐ'} · ${r.reconciliation.issuer}` : r.sender_name;
  return (
    <tr onClick={event => {
      if (disabled) return;
      if (event.shiftKey || event.ctrlKey || event.metaKey) onToggle(event.shiftKey);
      else onOpen();
    }} aria-selected={checked} tabIndex={0} aria-haspopup="menu" title={F.quick.hint}
      onContextMenu={event => {
        event.preventDefault();
        onMenu(event.clientX, event.clientY);
      }}
      onKeyDown={event => {
        if (disabled) return;
        if (event.target === event.currentTarget && event.key === 'Enter') onOpen();
        if (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) {
          event.preventDefault();
          const rect = event.currentTarget.getBoundingClientRect();
          onMenu(rect.left + 20, rect.bottom);
        }
      }}
      className={`cursor-pointer transition-colors ${selected || checked ? 'bg-primary-50 dark:bg-primary-950/30 shadow-[inset_3px_0_0] shadow-primary-500'
        : 'hover:bg-slate-50 dark:hover:bg-slate-800/50'} ${state === 'dismissed' ? 'opacity-50' : ''}`}>
      <SelectCell checked={checked} disabled={disabled} onToggle={onToggle}
        label={tf(t.fleet.bulk.rowLabel, { name: r.ticket_no || r.truck || r.id })} />
      <td className={`${TD} tabular-nums text-slate-500`} title={stamp(r.reconciliation?.issued_at || '')}>
        {r.reconciliation?.issued_at ? (r.reconciliation.issued_at.slice(0, 10) === r.fuel_at.slice(0, 10)
          ? clock(r.reconciliation.issued_at) : stamp(r.reconciliation.issued_at)) : '—'}
      </td>
      <td className={`${TD} tabular-nums text-slate-500`} title={stamp(actualTime(r))}>{clock(actualTime(r)) || '—'}</td>
      <td className={TD} title={plateTitle}>
        <div className="font-semibold text-slate-900 dark:text-slate-50">{r.truck || <span className="text-slate-400">—</span>}</div>
        {category && <div className="text-[10px] uppercase tracking-wide text-slate-400">{category}</div>}
        {!ticketCol && r.ticket_no && <div className="font-mono text-[11px] text-slate-500">{r.ticket_no}</div>}
        {!senderCol && reporter && <div className="max-w-40 truncate text-[11px] text-slate-500" title={reporter}>{reporter}</div>}
      </td>
      <td className={`${NUM} text-base font-semibold text-slate-900 dark:text-slate-50`}>
        {num(r.reconciliation ? r.reconciliation.actual_liters : r.liters)}
        {gap ? (
          <div className={`text-[11px] font-normal ${gap.ok ? 'text-slate-500' : 'text-amber-700 dark:text-amber-400'}`}>
            {F.panel.ticketShort} {num(gap.ticket)} L{litersDiffText(gap) && ` · ${litersDiffText(gap)}`}
            {gap.full && <span className="ml-1 rounded bg-sky-100 px-1 font-medium text-sky-800 dark:bg-sky-950/50 dark:text-sky-300">{F.panel.fullTank}</span>}
          </div>
        ) : r.reconciliation?.issued_liters != null && (
          <div className="text-[11px] font-normal text-slate-500">Cấp {num(r.reconciliation.issued_liters)} L</div>
        )}
      </td>
      {ticketCol && <td className={`${TD} font-mono text-xs`}>{r.ticket_no}</td>}
      <td className={NUM}>
        <div>{num(r.odo)}</div>
        {r.interval_km != null && <div className="text-[11px] text-slate-400">+{num(r.interval_km)} km</div>}
      </td>
      <td className={`${NUM} font-semibold ${r.warnings.includes('unusual_consumption') ? 'text-rose-600' : ''}`}>{num(r.l_per_100km)}</td>
      <td className="px-2 py-1.5 lg:px-3">
        <ProofStrip r={r} />
        {r.reconciliation && <div className="mt-1.5 flex gap-2 whitespace-nowrap text-[11px] tabular-nums text-slate-600 dark:text-slate-300">
          {!!r.reconciliation.counts.manager && <span title={r.reconciliation.issuer}>QL 1/1</span>}
          {!!r.reconciliation.counts.dispatcher && <span title={r.reconciliation.issuer}>ĐĐ 1/1</span>}
          <span title="Bảo vệ">BV {r.reconciliation.counts.guard}/{proofSlots(r).length}</span>
        </div>}
      </td>
      <td className="px-2 py-2 lg:px-3">
        <StatePill state={state} />
        {r.reconciliation?.app_kind === 'new' && <p className={`mt-1 max-w-[8rem] truncate text-xs lg:max-w-none ${r.manual_created_at ? 'text-emerald-600' : 'text-amber-700 dark:text-amber-300'}`}>
          {r.manual_created_at ? 'Đã tạo phiếu thủ công' : 'Chưa tạo phiếu thủ công'}
        </p>}
        {r.reconciliation?.app_kind === 'old' && <p className="text-xs text-slate-500">App cũ</p>}
        {r.reconciliation?.app_kind === 'unknown' && <p className="text-xs text-amber-600">Chưa rõ mẫu phiếu</p>}
        {shown.length > 0 && (
          <div className="mt-0.5 text-[11px] text-amber-700 dark:text-amber-400 max-w-[8rem] lg:max-w-[14rem] truncate" title={shown.map((w) => F.warn[w]).join('\n')}>
            {F.warn[shown[0]]}{shown.length > 1 ? ` +${shown.length - 1}` : ''}
          </div>
        )}
      </td>
      {senderCol && <td className="max-w-44 px-3 py-2 text-xs">
        <div className="truncate">{r.reconciliation?.guard_name ? 'BV · ' + r.reconciliation.guard_name : !r.reconciliation?.issuer && r.sender_name}</div>
        {r.reconciliation?.issuer && <div className="truncate text-slate-500">
          {r.reconciliation.issuer_role === 'manager' ? 'QL' : 'ĐĐ'} · {r.reconciliation.issuer}
        </div>}
      </td>}
    </tr>
  );
};

const actualTime = (row: FuelEntry) => row.reconciliation?.guard_sent_at ?? row.fuel_at;

const INPUT = 'w-full h-9 px-3 text-sm rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-800 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-primary-500/40';

const FuelFormModal: React.FC<{ entry: FuelEntry | null; onClose: () => void; onSaved: () => void }> = ({ entry, onClose, onSaved }) => {
  const { F, scope, product } = useFuelProduct();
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
    ticket_liters: entry?.ticket_liters != null ? String(entry.ticket_liters).replace('.', ',') : '',
    full_tank: !!entry?.full_tank,
  });
  const [saving, setSaving] = useState(false);
  const set = (k: keyof typeof v) => (e: React.ChangeEvent<HTMLInputElement>) => setV({ ...v, [k]: e.target.value });
  const save = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    const body: FuelEntryInput = {
      ...v, fuel_at: v.fuel_at.replace('T', ' '), liters: v.liters || null, odo: v.odo || null, ticket_liters: v.ticket_liters || null,
    };
    try {
      if (entry) await api.updateFuelEntryApi(entry.id, body);
      else await api.createFuelEntryApi({ ...body, ...scope });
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
          {(product !== 'urea' || !!entry?.ticket_no) && field(F.cols.ticket, <input value={v.ticket_no} onChange={set('ticket_no')} className={INPUT} />)}
          {field(F.cols.odo, <input value={v.odo} onChange={set('odo')} inputMode="numeric" className={INPUT} />)}
          {field(F.panel.ticketLiters, <input value={v.ticket_liters} onChange={set('ticket_liters')} inputMode="decimal" className={INPUT} />)}
          <label className="flex items-end gap-2 pb-2 text-sm" title={F.panel.fullTankHint}>
            <input type="checkbox" checked={v.full_tank} onChange={(e) => setV({ ...v, full_tank: e.target.checked })} className="h-4 w-4 rounded border-slate-300" />
            {F.panel.fullTank}
          </label>
          <div className="col-span-2">{field(F.cols.note, <input value={v.note} onChange={set('note')} className={INPUT} />)}</div>
        </div>
        <div className="flex justify-end gap-2 pt-1">
          <button type="button" onClick={onClose} className="h-9 px-4 rounded-lg text-sm font-semibold text-slate-600 hover:bg-slate-100 dark:text-slate-300 dark:hover:bg-slate-800">
            {F.actions.cancel}
          </button>
          <button type="submit" disabled={saving} className="h-9 px-4 rounded-lg text-sm font-semibold bg-primary-600 text-white hover:bg-primary-700 disabled:opacity-50 inline-flex items-center gap-1.5">
            {saving && <Loader2 className="w-4 h-4 animate-spin" />}{F.panel.confirm}
          </button>
        </div>
      </form>
    </Modal>
  );
};

const FuelWatchModal: React.FC<{ watched: FuelWatchedThread[]; onClose: () => void; onChanged: () => void }> = ({ watched, onClose, onChanged }) => {
  const { t } = useApp();
  const { F, scope, product } = useFuelProduct();
  const { addToast } = useToastActions();
  const [q, setQ] = useState('');
  const [group, setGroup] = useState<ZaloConversation | null>(null);
  const [drafts, setDrafts] = useState<Record<string, Record<string, FuelRole>>>({});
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

  useEffect(() => {
    if (!group) setGroup(list.find(c => c.thread_type === 'group' && on.has(c.thread_id)) ?? null);
  }, [list, group, on]);

  const toggle = async (c: ZaloConversation) => {
    const next = !on.has(c.thread_id);
    setBusy(c.thread_id);
    try {
      const r = await api.setFuelWatchApi(c.thread_id, next, scope);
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
      const r = await api.rescanFuelApi();
      addToast(tf(F.watch.rescanned, { count: r.added }) + (r.photos ? ` · đọc lại ${r.photos} ảnh` : ''), 'success');
      onChanged();
    } catch (e) {
      addToast(apiError(e, F.toast.error), 'error');
    } finally {
      setRescanning(false);
    }
  };

  return (
    <Modal isOpen onClose={onClose} title={F.watch.title} maxWidth="max-w-5xl">
      <p className="mb-4 text-xs text-slate-600 dark:text-slate-400">{product === 'urea' && `${t.fuel.watch.ureaHint} `}{F.watch.hint}</p>
      <div className="grid gap-5 md:h-[min(62vh,620px)] md:grid-cols-[minmax(0,0.95fr)_minmax(0,1.05fr)]">
      <section aria-label="Hội thoại Zalo" className="flex min-h-0 min-w-0 flex-col gap-3">
        <h4 className="text-sm font-semibold">Hội thoại Zalo</h4>
        <div className="flex gap-2">
          <div className="relative flex-1">
            <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-slate-400" />
            <input value={q} onChange={(e) => setQ(e.target.value)} placeholder={F.watch.search} aria-label={F.watch.search}
              className={`${INPUT} pl-9`} />
          </div>
          <button type="button" onClick={() => void rescan()} disabled={rescanning}
            className="h-9 px-3 rounded-lg text-xs font-semibold border border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-800 disabled:opacity-50 inline-flex items-center gap-1.5">
            <RefreshCw className={`w-3.5 h-3.5 ${rescanning ? 'animate-spin' : ''}`} />{F.watch.rescan}
          </button>
        </div>
        <div className="max-h-[30vh] min-h-0 overflow-auto md:max-h-none md:flex-1 divide-y divide-slate-100 dark:divide-slate-800 rounded-lg border border-slate-200 dark:border-slate-700">
          {convs === null ? (
            <div className="p-6 flex justify-center"><Loader2 className="w-5 h-5 animate-spin text-slate-400" /></div>
          ) : list.length === 0 ? (
            <div className="p-6 text-center text-sm text-slate-500">{F.watch.noZalo}</div>
          ) : list.map(c => {
            const name = c.display_name || c.thread_id;
            const isGroup = c.thread_type === 'group';
            const selected = group?.thread_id === c.thread_id;
            const identity = <>
              <ZaloConvAvatar conv={c} title={name} />
              <span className="min-w-0 flex-1">
                <span className="block truncate text-sm font-medium" title={name}>{name}</span>
                <span className="flex flex-wrap gap-x-2 text-[11px] text-slate-500 dark:text-slate-400">
                  <span>{isGroup ? (c.member_count ? `${c.member_count} thành viên` : 'Nhóm') : 'Tin riêng'}</span>
                  {on.has(c.thread_id) && <span className="text-emerald-600">{F.watch.watching}</span>}
                  {drafts[c.thread_id] && <span className="text-amber-600">Chưa lưu</span>}
                </span>
              </span>
            </>;
            return <div key={c.thread_id} className={`flex items-center gap-3 px-3 ${selected
              ? 'bg-sky-50 text-sky-900 shadow-[inset_3px_0_0_#0284c7] dark:bg-sky-950 dark:text-sky-100'
              : 'text-slate-800 dark:text-slate-100 hover:bg-slate-50 dark:hover:bg-slate-800'}`}>
              {isGroup ? <button type="button" aria-pressed={selected} aria-label={`Phân vai ${name}`}
                className="flex min-w-0 flex-1 items-center gap-3 py-2.5 text-left" onClick={() => setGroup(c)}>
                {identity}
              </button> : <div className="flex min-w-0 flex-1 items-center gap-3 py-2.5">{identity}</div>}
              <Switch checked={on.has(c.thread_id)} onChange={() => void toggle(c)} label={name}
                busy={busy === c.thread_id} disabled={busy !== null} />
            </div>;
          })}
        </div>
      </section>
      <section aria-label="Phân vai thành viên" className="flex min-h-0 min-w-0 flex-col gap-3 border-slate-200 dark:border-slate-700 md:border-l md:pl-5">
        <h4 className="text-sm font-semibold">Phân vai thành viên</h4>
        {group ? <FuelGroupRoles key={group.thread_id} group={group} draft={drafts[group.thread_id]}
          onDraft={roles => setDrafts(prev => ({ ...prev, [group.thread_id]: roles }))}
          saved={() => {
            setDrafts(prev => {
              const next = { ...prev };
              delete next[group.thread_id];
              return next;
            });
            addToast('Đã lưu phân vai', 'success');
            onChanged();
          }} /> : (
          <div className="flex flex-1 flex-col items-center justify-center gap-3 rounded-xl border border-dashed border-slate-300 p-6 text-center text-sm text-slate-500 dark:border-slate-700">
            <MessageCircle className="h-7 w-7 text-sky-600" />
            Chọn tên nhóm để phân vai Quản lý, Điều phối và Bảo vệ.
          </div>
        )}
      </section>
      </div>
    </Modal>
  );
};

export default FuelTab;

function FuelTrash({ close, changed }: { close: () => void; changed: () => void }) {
  const [items, setItems] = useState<FuelEntry[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const { addToast } = useToastActions();
  const { say, scope } = useFuelProduct();

  useEffect(() => {
    let active = true;
    api.getFuelEntriesApi({ ...scope, view: 'dismissed' }).then(result => {
      if (active) setItems([...result.items].sort((a, b) => (b.deleted_at || '').localeCompare(a.deleted_at || '')));
    }).catch(e => { if (active) setError(apiError(e, 'Không tải được thùng rác')); });
    return () => { active = false; };
  }, [scope]);

  const restore = async (row: FuelEntry, reread = false) => {
    setBusy(true);
    setError('');
    try {
      if (reread) await api.rereadFuelEntryApi(row.id);
      else await api.setFuelEntryStatusApi(row.id, 'new');
      setItems(current => current?.filter(item => item.id !== row.id) ?? []);
      addToast(reread ? 'Đã khôi phục và đưa ảnh vào hàng đợi đọc lại' : 'Đã khôi phục phiếu', 'success');
      changed();
    } catch (e) {
      setError(apiError(e, 'Không khôi phục được phiếu'));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal isOpen title={say('Thùng rác đổ dầu')} onClose={close} maxWidth="max-w-4xl">
      <p className="mb-4 text-sm text-slate-600 dark:text-slate-300">
        {say('Phiếu và ảnh lưu trong module đổ dầu sẽ tự động bị xóa vĩnh viễn sau 30 ngày. Tin nhắn và ảnh gốc trên Zalo vẫn được giữ.')}
      </p>
      {error && <p role="alert" className="text-sm text-rose-600">{error}</p>}
      {!items && !error && <p>Đang tải…</p>}
      {items?.length === 0 && <p className="py-8 text-center text-sm text-slate-500">Thùng rác trống</p>}
      <ul className="divide-y divide-slate-200 text-sm dark:divide-slate-700 dark:text-slate-100">
        {items?.map(row => (
          <li key={row.id} className="flex flex-wrap items-center gap-4 py-3">
            <div className="min-w-40 flex-1">
              <p className="font-semibold">{[row.truck, row.ticket_no].filter(Boolean).join(' · ') || `Phiếu #${row.id}`}</p>
              <p className="text-xs text-slate-500">{stamp(row.fuel_at)} {row.liters != null && `· ${num(row.liters)} L`}</p>
            </div>
            <div className="text-xs leading-5">
              <p>Đã xóa lúc {stamp(row.deleted_at || '')}</p>
              <p className="text-amber-700 dark:text-amber-300">Xóa vĩnh viễn lúc {stamp(row.expires_at || '')}</p>
            </div>
            <div className="flex flex-wrap gap-2">
              {row.has_photos && <button type="button" disabled={busy} onClick={() => void restore(row, true)}
                className="rounded-md border px-3 py-2 text-xs font-medium disabled:opacity-50 dark:border-slate-700">
                Khôi phục và đọc lại
              </button>}
              <button type="button" disabled={busy} onClick={() => void restore(row)}
                className="rounded-md bg-sky-700 px-3 py-2 text-xs font-medium text-white disabled:opacity-50">
                Khôi phục
              </button>
            </div>
          </li>
        ))}
      </ul>
    </Modal>
  );
}
