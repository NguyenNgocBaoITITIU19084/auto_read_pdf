import { useLayoutEffect, useRef, useState } from 'react';
import { ArrowDown, ArrowUp, ArrowUpDown, CheckCircle2, ChevronRight, Fuel, Gauge, Route, X } from 'lucide-react';
import { useApp } from '../../context/AppContext';
import type { FuelEntry, FuelStatRow, FuelStats } from '../../types';
import { num, stamp } from './FuelParts';
import { FuelReviewPanel } from './FuelReviewPanel';

type Column = 'truck' | 'month' | 'fills' | 'liters' | 'km' | 'l_per_100km';
const percent = new Intl.NumberFormat('vi-VN', { style: 'percent', maximumFractionDigits: 1 });

interface Props {
  stats: FuelStats | null;
  entries: FuelEntry[];
  onRefresh: () => void;
  onOpenInZalo?: React.ComponentProps<typeof FuelReviewPanel>['onOpenInZalo'];
  /** the filtered period (inclusive ISO dates; empty = open end), so the chart shows the days without a fill too */
  range?: { from: string; to: string };
}

const monthLabel = (month: string) => month.split('-').reverse().join('/');

const odoRange = (row: FuelStatRow) => {
  if (row.odo_min == null) return '—';
  if (row.odo_max == null || row.odo_min === row.odo_max) return num(row.odo_min);
  return `${num(row.odo_min)} – ${num(row.odo_max)}`;
};

export function FuelStatistics({ stats, entries, onRefresh, onOpenInZalo, range }: Props) {
  const [selection, select] = useState<Pick<FuelStatRow, 'truck' | 'month'> | null>(null);
  const { t } = useApp();
  const F = t.fuel;
  const labels = F.stats;
  const [monthly, setMonthly] = useState(false);
  const [sort, setSort] = useState<{ key: Column; desc: boolean }>({ key: 'liters', desc: true });
  if (!stats?.by_truck.length) return <p className="p-10 text-center text-sm text-slate-500">{labels.empty}</p>;

  const { total, by_truck, by_month } = stats;
  const metrics = [
    { label: labels.volume, value: total.liters, unit: F.summary.liters, icon: Fuel, color: 'text-sky-600 dark:text-sky-400' },
    { label: labels.approved, value: total.fills, unit: '', icon: CheckCircle2, color: 'text-emerald-600 dark:text-emerald-400' },
    { label: labels.distance, value: total.km, unit: 'km', icon: Route, color: 'text-indigo-600 dark:text-indigo-400' },
    { label: labels.average, value: total.l_per_100km, unit: 'L/100 km', icon: Gauge, color: 'text-amber-600 dark:text-amber-400' },
  ];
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
    <dl className="grid shrink-0 grid-cols-2 gap-y-2 border-b border-slate-200 py-2 dark:border-slate-700 md:grid-cols-4">
      {metrics.map(({ label, value, unit, icon: Icon, color }) => (
        <div key={label} className="border-slate-200 px-4 even:border-l dark:border-slate-700 md:border-l md:first:border-l-0 xl:px-6">
          <dt className="flex items-center gap-2 text-xs font-medium text-slate-600 dark:text-slate-300">
            <Icon aria-hidden className={`h-4 w-4 shrink-0 ${color}`} />{label}
          </dt>
          <dd className="flex flex-wrap items-baseline gap-x-1 text-xl font-semibold tabular-nums tracking-tight">
            {value == null ? <span className="text-base font-medium text-slate-500">{labels.insufficient}</span> :
              <>{num(value)} <span className="text-xs font-medium tracking-normal text-slate-500 dark:text-slate-400">{unit}</span></>}
          </dd>
        </div>
      ))}
    </dl>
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
              <td className="text-slate-500 dark:text-slate-400">{odoRange(row)}</td>
            </tr>;
          })}
        </tbody>
      </table>
    </div>
    {selected && <TruckHistory row={selected} onClose={() => select(null)}
      entries={entries} onRefresh={onRefresh} onOpenInZalo={onOpenInZalo} />}
    <details className="border-t border-slate-200 shrink-0 px-3 py-2 text-xs leading-relaxed text-slate-600 dark:border-slate-700 dark:text-slate-300 xl:px-6">
      <summary className="cursor-pointer font-medium">{labels.method}</summary>
      <p className="mt-1 max-w-3xl">{F.statsHint}</p>
    </details>
  </div>;
}


function TruckHistory({ row, entries, onRefresh, onOpenInZalo, onClose }: Omit<Props, 'stats'> & {
  row: FuelStatRow;
  onClose: () => void;
}) {
  const { t } = useApp();
  const F = t.fuel;
  const labels = F.stats;
  const [rate, setRate] = useState(false);
  const [ticket, setTicket] = useState<number | null>(null);
  const history = entries.filter(e => e.status === 'confirmed' && e.stage === 'filled'
    && (e.truck || '(không rõ xe)') === row.truck && (!row.month || e.fuel_at.startsWith(row.month)))
    .sort((a, b) => b.fuel_at.localeCompare(a.fuel_at) || b.id - a.id);
  const index = history.findIndex(e => e.id === ticket);
  const value = (e: FuelEntry) => rate ? e.l_per_100km : e.liters;
  const max = history.reduce((n, e) => Math.max(n, value(e) ?? 0), 0);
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
      className="fixed inset-0 m-auto w-[calc(100%-2rem)] max-w-3xl max-h-[calc(100dvh-2rem)] flex-col overflow-auto rounded-2xl border border-slate-200 bg-white p-0 text-sm tabular-nums text-slate-900 shadow-2xl backdrop:bg-slate-950/55 open:flex dark:border-slate-700 dark:bg-slate-900 dark:text-slate-100">
      <header className="flex shrink-0 items-center justify-between gap-3 px-5 py-3">
        <h2 id="fuel-history-title" className="text-lg font-semibold">{labels.details} · <span className="text-sky-700 dark:text-sky-300">{row.truck || F.noTruck}</span>{row.month && ' · ' + monthLabel(row.month)}</h2>
        <button type="button" aria-label={t.common.close} onClick={onClose}
          className="rounded-lg p-2 hover:bg-slate-100 dark:hover:bg-slate-800"><X className="h-5 w-5" /></button>
      </header>
      <dl className="grid shrink-0 grid-cols-2 gap-3 bg-slate-50 px-5 py-3 dark:bg-slate-800 sm:grid-cols-4">
        {[
          [labels.volume, num(row.liters) + ' ' + F.summary.liters],
          [labels.distance, num(row.km) + ' km'],
          [labels.average, row.l_per_100km == null ? labels.insufficient : num(row.l_per_100km) + ' L/100 km'],
          [F.cols.odoRange, odoRange(row)],
        ].map(([label, value]) => <div key={label}>
          <dt className="text-xs text-slate-500 dark:text-slate-400">{label}</dt>
          <dd className="mt-1 font-semibold">{value}</dd>
        </div>)}
      </dl>
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-1 border-b border-slate-200 px-5 py-3 dark:border-slate-700">
        <h5 className="font-semibold">{labels.history} ({row.fills})</h5>
        <div role="group" aria-label={labels.perFill} className="flex gap-1">
          {[false, true].map(mode => <button type="button" key={String(mode)} aria-pressed={rate === mode}
            onClick={() => setRate(mode)} className={`rounded-md px-2 py-1 font-medium ${rate === mode
              ? 'bg-sky-100 text-sky-800 dark:bg-sky-900 dark:text-sky-200' : 'hover:bg-slate-100 dark:hover:bg-slate-800'}`}>
            {mode ? labels.rate : labels.volumeShort}
          </button>)}
        </div>
      </div>
      <ol className="min-h-32 divide-y divide-slate-100 overflow-auto dark:divide-slate-800">
        {!history.length && <li className="p-3 text-slate-500">{labels.empty}</li>}
        {history.map(e => {
          const amount = value(e);
          return <li key={e.id}>
            <button type="button" onClick={() => setTicket(e.id)} title={labels.open}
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
    </dialog>
    {index >= 0 && <FuelReviewPanel key={ticket} entry={history[index]} hasPrev={index > 0} hasNext={index < history.length - 1}
      onPrev={() => setTicket(history[index - 1].id)} onNext={() => setTicket(history[index + 1].id)}
      onClose={() => setTicket(null)} onChanged={() => { setTicket(null); onRefresh(); }} onOpenInZalo={onOpenInZalo} />}
  </>;
}

const DAY_MS = 86_400_000;
const isoDay = (ms: number) => new Date(ms).toISOString().slice(0, 10);

/** Approved litres per day of the period (per month when it spans more than two months). */
export function LitresChart({ entries, range }: { entries: FuelEntry[]; range?: { from: string; to: string } }) {
  const { t } = useApp();
  const F = t.fuel;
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
  const litres = new Map(keys.map(k => [k, 0]));
  for (const e of fills) {
    const k = e.fuel_at.slice(0, monthly ? 7 : 10);
    if (litres.has(k)) litres.set(k, litres.get(k)! + (e.liters ?? 0));
  }
  const max = Math.max(...litres.values());
  const label = (k: string) => monthly ? monthLabel(k) : `${k.slice(8, 10)}/${k.slice(5, 7)}`;
  const every = Math.ceil(keys.length / 16);
  return <section aria-label={monthly ? F.summary.byMonthChart : F.summary.byDay}
    className="shrink-0 border-b border-slate-200 px-3 pb-2 pt-2 dark:border-slate-700 xl:px-6">
    <h3 className="text-xs font-semibold text-slate-600 dark:text-slate-300">{monthly ? F.summary.byMonthChart : F.summary.byDay}</h3>
    <ol className="mt-1 flex h-28 items-end gap-px">
      {keys.map((k, i) => {
        const v = litres.get(k)!;
        return <li key={k} title={`${label(k)}: ${num(v)} ${F.summary.liters}`} className="flex h-full min-w-0 flex-1 flex-col items-center justify-end">
          {v > 0 && keys.length <= 31 && <span className="mb-0.5 text-[10px] tabular-nums text-slate-500 dark:text-slate-400">{num(v)}</span>}
          <span className={`w-full max-w-8 rounded-t ${v > 0 ? 'bg-sky-500' : 'bg-slate-100 dark:bg-slate-800'}`}
            style={{ height: v > 0 ? `${Math.max(4, (v / max) * 80)}%` : '2px' }} />
          <span className={`mt-0.5 text-[10px] tabular-nums text-slate-400 ${i % every ? 'invisible' : ''}`}>{label(k)}</span>
        </li>;
      })}
    </ol>
  </section>;
}
