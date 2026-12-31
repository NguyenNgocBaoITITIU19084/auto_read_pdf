import { lazy, Suspense, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { ArrowDown, ArrowUp, ArrowUpDown, Banknote, CheckCircle2, ChevronRight, Gauge, Route, X } from 'lucide-react';
import { useApp } from '../../context/AppContext';
import type { FuelEntry, FuelStatRow, FuelStats } from '../../types';
import { num, stamp } from './FuelParts';
import { useFuelProduct } from './fuelProduct';
import { getFuelEntriesApi, getFuelStatsApi } from '../../services/api';
import { daysBefore, formatIsoDate, todayVnIso } from './fleetUtils';
import { FuelReviewPanel } from './FuelReviewPanel';

type Column = 'truck' | 'month' | 'fills' | 'liters' | 'km' | 'l_per_100km' | 'cost_total' | 'cost_per_km';
const percent = new Intl.NumberFormat('vi-VN', { style: 'percent', maximumFractionDigits: 1 });

interface Props {
  stats: FuelStats | null;
  entries: FuelEntry[];
  onRefresh: () => void;
  onOpenInZalo?: React.ComponentProps<typeof FuelReviewPanel>['onOpenInZalo'];
  /** the filtered period (inclusive ISO dates; empty = open end), so the chart shows the days without a fill too */
  range?: { from: string; to: string };
  /** opens the price list, offered when some fills have no price */
  onSetPrices?: () => void;
}

const monthLabel = (month: string) => month.split('-').reverse().join('/');

const odoRange = (row: FuelStatRow) => {
  if (row.odo_min == null) return '—';
  if (row.odo_max == null || row.odo_min === row.odo_max) return num(row.odo_min);
  return `${num(row.odo_min)} – ${num(row.odo_max)}`;
};

export function FuelStatistics({ stats, entries, onRefresh, onOpenInZalo, range, onSetPrices }: Props) {
  const [selection, select] = useState<Pick<FuelStatRow, 'truck' | 'month'> | null>(null);
  const { t } = useApp();
  const { F, scope, Icon: ProductIcon } = useFuelProduct();
  const labels = F.stats;
  const [monthly, setMonthly] = useState(false);
  const [sort, setSort] = useState<{ key: Column; desc: boolean }>({ key: 'liters', desc: true });
  if (!stats?.by_truck.length) return <p className="p-10 text-center text-sm text-slate-500">{labels.empty}</p>;

  const { total, by_truck, by_month } = stats;
  const metrics = [
    { label: labels.volume, value: total.liters, unit: F.summary.liters, icon: ProductIcon, color: 'text-sky-600 dark:text-sky-400' },
    { label: labels.approved, value: total.fills, unit: '', icon: CheckCircle2, color: 'text-emerald-600 dark:text-emerald-400' },
    { label: labels.distance, value: total.km, unit: 'km', icon: Route, color: 'text-indigo-600 dark:text-indigo-400' },
    { label: labels.average, value: total.l_per_100km, unit: 'L/100 km', icon: Gauge, color: 'text-amber-600 dark:text-amber-400' },
    { label: labels.cost, value: total.cost_total ?? null, unit: 'đ', icon: Banknote, color: 'text-emerald-600 dark:text-emerald-400',
      empty: labels.noPrice, sub: [total.cost_net != null ? `${labels.costNet} ${num(total.cost_net)} đ` : '',
        total.cost_per_km != null ? `${num(total.cost_per_km)} đ/km` : ''].filter(Boolean).join(' · ') },
  ];
  const unpriced = total.unpriced ?? 0;
  const rows = [...(monthly ? by_month : by_truck)].sort((a, b) => {
    const x = a[sort.key], y = b[sort.key];
    if (x == null || y == null) return Number(x == null) - Number(y == null);
    const diff = typeof x === 'number' && typeof y === 'number' ? x - y : String(x).localeCompare(String(y), 'vi', { numeric: true });
    return (sort.desc ? -diff : diff) || a.truck.localeCompare(b.truck) || b.month.localeCompare(a.month);
  });
  const header = (key: Column, label: string) => {
    const active = sort.key === key;
    const Icon = active ? (sort.desc ? ArrowDown : ArrowUp) : ArrowUpDown;
    return <th scope="col" aria-sort={!active ? 'none' : sort.desc ? 'descending' : 'ascending'}
      className={key === 'truck' || key === 'month' ? 'text-left' : 'text-right'}>
      <button type="button" className={`inline-flex items-center gap-1 py-2 hover:text-sky-700 dark:hover:text-sky-300 ${active ? 'text-sky-700 dark:text-sky-400' : ''}`}
        onClick={() => {
          setSort({ key, desc: active ? !sort.desc : key !== 'truck' });
        }}>
        {label}<Icon aria-hidden className={`h-3.5 w-3.5 ${active ? '' : 'opacity-50'}`} />
      </button>
    </th>;
  };
  const selected = rows.find(r => r.truck === selection?.truck && r.month === selection.month);

  return <div className="flex h-full flex-col text-slate-800 dark:text-slate-100">
    <dl className="grid shrink-0 grid-cols-2 gap-y-2 border-b border-slate-200 py-2 dark:border-slate-700 md:grid-cols-5">
      {metrics.map(({ label, value, unit, icon: Icon, color, empty, sub }) => (
        <div key={label} className="border-slate-200 px-4 even:border-l dark:border-slate-700 md:border-l md:first:border-l-0 xl:px-6">
          <dt className="flex items-center gap-2 text-xs font-medium text-slate-600 dark:text-slate-300">
            <Icon aria-hidden className={`h-4 w-4 shrink-0 ${color}`} />{label}
          </dt>
          <dd className="flex flex-wrap items-baseline gap-x-1 text-xl font-semibold tabular-nums tracking-tight">
            {value == null ? <span className="text-base font-medium text-slate-500">{empty ?? labels.insufficient}</span> :
              <>{num(value)} <span className="text-xs font-medium tracking-normal text-slate-500 dark:text-slate-400">{unit}</span></>}
          </dd>
          {sub && <dd className="text-[11px] tabular-nums text-slate-500 dark:text-slate-400">{sub}</dd>}
        </div>
      ))}
    </dl>
    {unpriced > 0 && <p role="status" className="flex shrink-0 flex-wrap items-center gap-2 border-b border-amber-200 bg-amber-50 px-4 py-1.5 text-xs text-amber-800 dark:border-amber-900 dark:bg-amber-950/40 dark:text-amber-200 xl:px-6">
      {labels.unpriced.replace('{count}', num(unpriced))}
      {onSetPrices && <button type="button" onClick={onSetPrices} className="font-semibold text-sky-700 underline-offset-2 hover:underline dark:text-sky-300">{labels.setPrices}</button>}
    </p>}
    <LitresChart entries={entries} range={range} />
    <div className="flex flex-wrap items-center justify-between gap-2 px-3 py-1.5">
      <h3 className="text-base font-semibold">{labels.title}
        <span className="ml-2 text-xs font-normal text-slate-500 dark:text-slate-400">{by_truck.length} {F.summary.trucks}</span>
      </h3>
      <div role="group" aria-label={labels.title} className="flex rounded-lg bg-slate-100 p-1 dark:bg-slate-800">
        {[false, true].map(mode => <button key={String(mode)} type="button" aria-pressed={monthly === mode}
          onClick={() => {
            setMonthly(mode);
            if (!mode && sort.key === 'month') setSort({ key: 'liters', desc: true });
          }}
          className={`rounded-md px-3 py-1.5 text-xs font-semibold ${monthly === mode
            ? 'bg-white text-sky-700 shadow-sm dark:bg-slate-700 dark:text-sky-300'
            : 'text-slate-500 hover:text-slate-800 dark:text-slate-400 dark:hover:text-white'}`}>
          {mode ? F.byMonth : F.byTruck}
        </button>)}
      </div>
    </div>
    <div className="min-h-0 flex-1 overflow-auto border-t border-slate-200 dark:border-slate-700">
      <table aria-label={monthly ? F.byMonth : F.byTruck}
        className="w-full whitespace-nowrap text-right text-sm tabular-nums [&_td]:px-2 [&_th]:px-2">
        <thead className="sticky top-0 z-10 bg-slate-50 text-xs text-slate-600 dark:bg-slate-800 dark:text-slate-300">
          <tr>
            {header('truck', F.cols.truck)}
            {monthly && header('month', F.cols.month)}
            {header('fills', F.cols.fills)}
            {header('liters', F.cols.liters)}
            <th scope="col" className="w-1/5 min-w-24 text-left">{labels.share}</th>
            {header('km', F.cols.km)}
            {header('l_per_100km', F.cols.lPer100)}
            {header('cost_total', F.cols.costTotal)}
            {header('cost_per_km', F.cols.costPerKm)}
            <th scope="col">{F.cols.odoRange}</th>
          </tr>
        </thead>
        <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
          {rows.map(row => {
            const share = total.liters > 0 ? row.liters / total.liters : null;
            return <tr key={JSON.stringify([row.truck, row.month])} onClick={() => select(row)}
              className={`cursor-pointer ${selected === row ? 'bg-sky-50 dark:bg-sky-950' : 'hover:bg-slate-50 dark:hover:bg-slate-800'}`}>
              <th scope="row" className="text-left">
                <button type="button" aria-haspopup="dialog" title={labels.choose}
                  className="flex w-full items-center gap-1 py-2 font-semibold text-sky-700 dark:text-sky-300">
                  <ChevronRight aria-hidden className="h-3.5 w-3.5" />{row.truck || F.noTruck}
                </button>
              </th>
              {monthly && <td className="text-left">{monthLabel(row.month)}</td>}
              <td>{num(row.fills)}</td>
              <td className="font-semibold">{num(row.liters)}</td>
              <td>{share == null ? '—' : <div className="flex items-center gap-3">
                <div aria-hidden className="h-1.5 flex-1 overflow-hidden rounded-full bg-slate-100 dark:bg-slate-700">
                  <div className="h-full rounded-full bg-sky-500" style={{ width: `${100 * share}%` }} />
                </div>
                <span className="w-12 text-xs text-slate-600 dark:text-slate-300">{percent.format(share)}</span>
              </div>}</td>
              <td>{num(row.km)}</td>
              <td className="font-semibold">{row.l_per_100km == null ?
                <span className="text-xs font-normal text-slate-500 dark:text-slate-400">{labels.insufficient}</span> : num(row.l_per_100km)}</td>
              <td title={row.unpriced ? labels.unpriced.replace('{count}', num(row.unpriced)) : undefined}>{row.cost_total == null ?
                <span className="text-xs text-slate-500 dark:text-slate-400">{labels.noPrice}</span>
                : <>{num(row.cost_total)}{!!row.unpriced && <span aria-hidden className="ml-0.5 text-amber-600">*</span>}</>}</td>
              <td>{row.cost_per_km == null ? <span className="text-xs text-slate-500 dark:text-slate-400">—</span> : num(row.cost_per_km)}</td>
              <td className="text-slate-500 dark:text-slate-400">{odoRange(row)}</td>
            </tr>;
          })}
        </tbody>
      </table>
    </div>
    {selected && <TruckHistory row={selected} range={range} onClose={() => select(null)}
      entries={entries} onRefresh={onRefresh} onOpenInZalo={onOpenInZalo} />}
    <details className="border-t border-slate-200 shrink-0 px-3 py-2 text-xs leading-relaxed text-slate-600 dark:border-slate-700 dark:text-slate-300 xl:px-6">
      <summary className="cursor-pointer font-medium">{labels.method}</summary>
      <p className="mt-1 max-w-3xl">{F.statsHint}</p>
    </details>
  </div>;
}


function TruckHistory({ row: selected, entries, range, onRefresh, onOpenInZalo, onClose }: Omit<Props, 'stats'> & {
  row: FuelStatRow;
  onClose: () => void;
}) {
  const { t } = useApp();
  const { F, scope } = useFuelProduct();
  const labels = F.stats;
  const [rate, setRate] = useState(false);
  const [ticket, setTicket] = useState<number | null>(null);
  const [days, setDays] = useState<0 | 7 | 30>(0);
  const [attempt, retry] = useState(0);
  const [snapshot, setSnapshot] = useState<{
    key: string; row?: FuelStatRow; items: FuelEntry[]; failed?: boolean;
  } | null>(null);
  const today = todayVnIso();
  const from = days ? daysBefore(today, days - 1) : range?.from || '';
  const to = days ? today : range?.to || '';
  const truck = selected.truck;
  const key = JSON.stringify([truck, from, to, attempt]);

  // Fetch independently of the overview's month, search and sender filters.
  // A new entries snapshot also refreshes this view after ticket edits or polling.
  useEffect(() => {
    if (!days) return;
    let active = true;
    const params = { ...scope, date_from: from, date_to: to, truck: truck === '(không rõ xe)' ? '' : truck };
    Promise.all([getFuelEntriesApi({ ...params, view: 'confirmed' }), getFuelStatsApi(params)])
      .then(([result, stats]) => {
        if (active) setSnapshot({ key, row: stats.by_truck.find(r => r.truck === truck), items: result.items });
      })
      .catch(() => { if (active) setSnapshot({ key, failed: true, items: [] }); });
    return () => { active = false; };
  }, [days, from, to, truck, key, entries]);

  const current = days ? (snapshot?.key === key ? snapshot : null) : { row: selected, items: entries, failed: false };
  const row = current?.row;
  const history = (current?.items ?? []).filter(e => e.status === 'confirmed' && e.stage === 'filled'
    && (e.truck || '(không rõ xe)') === truck && (!row?.month || e.fuel_at.startsWith(row.month))
    && (!days || (e.fuel_at.slice(0, 10) >= from && e.fuel_at.slice(0, 10) <= to)))
    .sort((a, b) => b.fuel_at.localeCompare(a.fuel_at) || b.id - a.id);
  const index = history.findIndex(e => e.id === ticket);
  const dialog = useRef<HTMLDialogElement>(null);
  useLayoutEffect(() => {
    const el = dialog.current!;
    if (el.showModal) el.showModal();
    else el.setAttribute('open', '');
    return () => el.close?.();
  }, []);

  return <>
    <dialog ref={dialog} aria-labelledby="fuel-history-title"
      onCancel={event => { event.preventDefault(); onClose(); }}
      onClick={event => { if (event.target === event.currentTarget) onClose(); }}
      className="fixed inset-0 m-auto w-[calc(100%-2rem)] max-w-6xl max-h-[calc(100dvh-2rem)] flex-col overflow-auto rounded-2xl border border-slate-200 bg-white p-0 text-sm tabular-nums text-slate-900 shadow-2xl backdrop:bg-slate-950/55 open:flex dark:border-slate-700 dark:bg-slate-900 dark:text-slate-100">
      <header className="flex shrink-0 items-center justify-between gap-3 px-5 py-3">
        <h2 id="fuel-history-title" className="text-lg font-semibold">{labels.details} · <span className="text-sky-700 dark:text-sky-300">{truck || F.noTruck}</span>{!days && selected.month && ' · ' + monthLabel(selected.month)}</h2>
        <button type="button" aria-label={t.common.close} onClick={onClose}
          className="rounded-lg p-2 hover:bg-slate-100 dark:hover:bg-slate-800"><X className="h-5 w-5" /></button>
      </header>
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 px-5 pb-3">
        <div role="group" aria-label={labels.period} className="inline-flex rounded-lg bg-slate-100 p-1 dark:bg-slate-800">
          {([0, 7, 30] as const).map(n => <button key={n} type="button" aria-pressed={days === n}
            title={n === 30 ? labels.last30 : undefined}
            onClick={() => { setDays(n); setSnapshot(null); }} disabled={days === n}
            className={`rounded-md px-3 py-1.5 text-xs font-semibold ${days === n
              ? 'bg-white text-sky-700 shadow-sm dark:bg-slate-700 dark:text-sky-300'
              : 'text-slate-600 hover:text-sky-700 dark:text-slate-300 dark:hover:text-white'}`}>
            {n === 0 ? labels.selectedPeriod : n === 7 ? labels.week : labels.month}
          </button>)}
        </div>
        {(days || !selected.month) && from && to && <span className="text-xs text-slate-500 dark:text-slate-400">
          {formatIsoDate(from)} – {formatIsoDate(to)}
        </span>}
      </div>
      {!current ? <p role="status" className="p-8 text-center">{t.common.loading}</p>
        : current.failed ? <div role="alert" className="p-8 text-center">{t.fleet.loadFailed}
          <button type="button" className="ml-3 font-semibold text-sky-600" onClick={() => retry(n => n + 1)}>{t.fleet.retry}</button>
        </div>
        : !row ? <p className="p-8 text-center text-slate-500 dark:text-slate-400">{labels.empty}</p>
        : <div className="grid shrink-0 border-t border-slate-200 dark:border-slate-700 md:grid-cols-[minmax(0,1.1fr)_minmax(0,0.9fr)]">
          <section aria-label={F.views.stats} className="flex min-w-0 flex-col border-b border-slate-200 dark:border-slate-700 md:border-b-0 md:border-r">
            <dl className="grid shrink-0 grid-cols-2 gap-x-4 gap-y-5 border-b border-slate-200 bg-slate-50 px-5 py-5 dark:border-slate-700 dark:bg-slate-800/50">
              {[
                [labels.volume, num(row.liters) + ' ' + F.summary.liters],
                [labels.distance, num(row.km) + ' km'],
                [labels.average, row.l_per_100km == null ? labels.insufficient : num(row.l_per_100km) + ' L/100 km'],
                [F.cols.odoRange, odoRange(row)],
                [labels.cost, row.cost_total == null ? labels.noPrice : num(row.cost_total) + ' đ'],
                [labels.costNet, row.cost_net == null ? labels.noPrice : num(row.cost_net) + ' đ'],
                [F.cols.costPerKm, row.cost_per_km == null ? '—' : num(row.cost_per_km) + ' đ'],
              ].map(([label, value]) => <div key={label}>
                <dt className="text-xs text-slate-500 dark:text-slate-400">{label}</dt>
                <dd className="mt-1 text-base font-semibold">{value}</dd>
              </div>)}
            </dl>
            <LitresChart expand entries={history} range={row.month ? undefined : { from, to }} />
          </section>
          <section aria-label={labels.history} className="flex min-h-0 min-w-0 flex-col">
            <div className="flex shrink-0 flex-wrap items-center justify-between gap-1 border-b border-slate-200 px-5 py-3 dark:border-slate-700">
              <h3 className="font-semibold">{labels.history} ({row.fills})</h3>
              <div role="group" aria-label={labels.perFill} className="flex gap-1 text-xs">
                {[false, true].map(mode => <button type="button" key={String(mode)} aria-pressed={rate === mode}
                  onClick={() => setRate(mode)} className={`rounded-md px-2 py-1 font-medium ${rate === mode
                    ? 'bg-sky-100 text-sky-800 dark:bg-sky-900 dark:text-sky-200' : 'hover:bg-slate-100 dark:hover:bg-slate-800'}`}>
                  {mode ? labels.rate : labels.volumeShort}
                </button>)}
              </div>
            </div>
            <HistoryList key={key} history={history} rate={rate} open={setTicket} />
          </section>
        </div>}
    </dialog>
    {index >= 0 && <FuelReviewPanel key={ticket} entry={history[index]} hasPrev={index > 0} hasNext={index < history.length - 1}
      onPrev={() => setTicket(history[index - 1].id)} onNext={() => setTicket(history[index + 1].id)}
      onClose={() => setTicket(null)} onChanged={() => { setTicket(null); onRefresh(); }} onOpenInZalo={onOpenInZalo} />}
  </>;
}

const HISTORY_PAGE_SIZE = 20;

function HistoryList({ history, rate, open }: {
  history: FuelEntry[];
  rate: boolean;
  open: (id: number) => void;
}) {
  const { t } = useApp();
  const { F, scope } = useFuelProduct();
  const labels = F.stats;
  const [limit, setLimit] = useState(HISTORY_PAGE_SIZE);
  const value = (e: FuelEntry) => rate ? e.l_per_100km : e.liters;
  const max = history.reduce((n, e) => Math.max(n, value(e) ?? 0), 0);
  return (
    <ol aria-label={labels.history}
      className="min-h-32 max-h-[45dvh] flex-auto divide-y divide-slate-100 overflow-y-auto overscroll-contain dark:divide-slate-800 md:max-h-[min(55dvh,520px)]"
      onScroll={({ currentTarget: list }) => {
        if (limit < history.length && list.scrollHeight - list.scrollTop - list.clientHeight <= 180) {
          setLimit(limit + HISTORY_PAGE_SIZE);
        }
      }}>
      {!history.length && <li className="p-3 text-slate-500">{labels.empty}</li>}
      {history.slice(0, limit).map((e, i) => {
        const amount = value(e);
        return <li key={e.id} aria-posinset={i + 1} aria-setsize={history.length}>
          <button type="button" onClick={() => open(e.id)} title={labels.open}
            className="flex w-full items-center gap-3 px-5 py-3 text-left hover:bg-sky-50 dark:hover:bg-slate-800">
            <span className="min-w-0 flex-1 space-y-1">
              <span className="flex justify-between gap-2">
                <strong className="truncate">{e.ticket_no || labels.open}</strong>
                <span className="shrink-0">{stamp(e.fuel_at)}</span>
              </span>
              <span className="flex justify-between gap-2 text-slate-500 dark:text-slate-400">
                <span className="truncate">{e.reconciliation?.guard_name || e.sender_name}</span>
                <span className="shrink-0">ODO {num(e.odo) || '—'} · {num(e.interval_km) || '—'} km</span>
              </span>
              <span className="flex items-center gap-2">
                <span aria-hidden className="h-1.5 flex-1 rounded-full bg-slate-100 dark:bg-slate-700">
                  <span className={`block h-full rounded-full ${rate ? 'bg-indigo-500' : 'bg-sky-500'}`}
                    style={{ width: `${max && amount ? amount / max * 100 : 0}%` }} />
                </span>
                <strong className="w-32 text-right">{amount == null ? (rate ? labels.insufficient : '—')
                  : num(amount) + (rate ? ' L/100 km' : ' ' + F.summary.liters)}</strong>
              </span>
            </span>
            <ChevronRight aria-hidden className="h-4 w-4 text-slate-400" />
          </button>
        </li>;
      })}
    </ol>
  );
}

const FuelBars = lazy(() => import('./FuelBars'));
const DAY_MS = 86_400_000;
const isoDay = (ms: number) => new Date(ms).toISOString().slice(0, 10);

/** Approved litres per day of the period (per month when it spans more than two months). */
export function LitresChart({ entries, range, expand }: { expand?: boolean; entries: FuelEntry[]; range?: { from: string; to: string } }) {
  const { t } = useApp();
  const { F, scope } = useFuelProduct();
  const fills = entries.filter(e => e.status === 'confirmed' && e.stage === 'filled' && e.fuel_at);
  if (!fills.length) return null;
  const days = fills.map(e => e.fuel_at.slice(0, 10)).sort();
  const from = range?.from || days[0];
  const to = range?.to || days[days.length - 1];
  const start = Date.parse(from + 'T00:00:00Z');
  const end = Date.parse(to + 'T00:00:00Z');
  if (!(end >= start)) return null;
  const monthly = (end - start) / DAY_MS > 62;
  const keys: string[] = [];
  if (monthly) {
    for (let m = from.slice(0, 7); m <= to.slice(0, 7);) {
      keys.push(m);
      const [y, mo] = m.split('-').map(Number);
      m = mo === 12 ? `${y + 1}-01` : `${y}-${String(mo + 1).padStart(2, '0')}`;
    }
  } else {
    for (let d = start; d <= end; d += DAY_MS) keys.push(isoDay(d));
  }
  const points = keys.map(key => ({
    label: monthly ? monthLabel(key) : `${key.slice(8, 10)}/${key.slice(5, 7)}`,
    date: key.split('-').reverse().join('/'),
    litres: 0, fills: 0,
  }));
  const periods = new Map(keys.map((key, i) => [key, points[i]]));
  for (const e of fills) {
    const day = e.fuel_at.slice(0, 10);
    if (day < from || day > to) continue;
    const point = periods.get(day.slice(0, monthly ? 7 : 10));
    if (point) {
      point.litres += e.liters ?? 0;
      point.fills++;
    }
  }
  const peak = points.reduce((best, p) => p.litres > best.litres ? p : best);
  const title = monthly ? F.summary.byMonthChart : F.summary.byDay;
  return <section aria-label={title}
    className={`px-4 py-3 xl:px-6 ${expand ? 'flex flex-1 flex-col' : 'shrink-0 border-b border-slate-200 dark:border-slate-700'}`}>
    <div className="mb-2 flex flex-wrap items-center justify-between gap-x-4 gap-y-1">
      <h3 className="text-sm font-semibold text-slate-800 dark:text-slate-100">{title}</h3>
      {peak.litres > 0 && <p className="flex items-center gap-2 text-xs tabular-nums text-slate-500 dark:text-slate-400">
        {F.summary.peak} · {peak.label}
        <strong className="font-semibold text-sky-700 dark:text-sky-300">{num(peak.litres)} {F.summary.liters}</strong>
      </p>}
    </div>
    <div className={expand ? 'relative min-h-40 flex-1' : 'relative h-[clamp(140px,21vh,220px)]'}>
      <Suspense fallback={<div className="h-full animate-pulse rounded bg-slate-50 dark:bg-slate-800" />}>
        <FuelBars points={points} />
      </Suspense>
    </div>
    <ol className="sr-only">
      {points.map(p => <li key={p.date} title={`${p.label}: ${num(p.litres)} ${F.summary.liters}`}>
        {p.date} · {num(p.litres)} {F.summary.liters} · {p.fills} {F.summary.fillsUnit}
      </li>)}
    </ol>
  </section>;
}
