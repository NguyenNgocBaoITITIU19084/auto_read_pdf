import { lazy, Suspense, useState } from 'react';
import { ArrowRight, ChevronRight } from 'lucide-react';
import { useApp } from '../../context/AppContext';
import type { DashboardSummary, FuelDashboardFocus } from '../../types';
import { formatIsoDate } from '../fleet/fleetUtils';
import { productText, useFuelProduct } from '../fleet/fuelProduct';

const FuelBars = lazy(() => import('../fleet/FuelBars'));
const number = new Intl.NumberFormat('vi-VN', { maximumFractionDigits: 2 });

/** Diesel or urea, by the FuelProductContext around it */
export function FuelOverview({ fuel, open }: {
  fuel: DashboardSummary['fuel'];
  open: (target: FuelDashboardFocus) => void;
}) {
  const { t } = useApp();
  const [days, setDays] = useState<7 | 30>(7);
  const { product, F, Icon } = useFuelProduct();
  const labels = productText(t.dashboard.fuel, product);
  const data = days === 7 ? fuel?.week : fuel?.month;
  const title = <h2 className="flex items-center gap-2 text-sm font-bold">
    <Icon aria-hidden className="h-4 w-4 text-sky-600 dark:text-sky-400" />{labels.title}
  </h2>;
  const card = 'rounded-xl border border-slate-200 bg-white text-slate-900 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-100';
  if (!data) return <section className={`${card} p-4`}>{title}
    <p className="mt-2 text-xs text-slate-500">{t.dashboard.messaging.unavailable}</p>
  </section>;

  const { total, daily, counts, top_trucks } = data;
  const points = daily.map(day => ({
    date: formatIsoDate(day.date), label: formatIsoDate(day.date).slice(0, 5),
    litres: day.liters, fills: day.fills,
  }));
  const metrics = [
    [F.stats.volume, number.format(total.liters), F.summary.liters],
    [F.stats.approved, number.format(total.fills), ''],
    [F.stats.distance, number.format(total.km), 'km'],
    [F.stats.average, total.l_per_100km == null ? F.stats.insufficient : number.format(total.l_per_100km),
      total.l_per_100km == null ? '' : 'L/100 km'],
    [F.stats.cost, total.cost_total == null ? F.stats.noPrice : number.format(total.cost_total), total.cost_total == null ? '' : 'đ',
      total.cost_per_km == null ? '' : `${number.format(total.cost_per_km)} đ/km`],
  ];
  return <section aria-label={labels.title} className={`${card} tabular-nums`}>
    <header className="flex flex-wrap items-center gap-3 px-4 py-3">
      {title}
      <div role="group" aria-label={F.stats.period} className="flex rounded-lg bg-slate-100 p-0.5 dark:bg-slate-800">
        {([7, 30] as const).map(n => <button key={n} type="button" aria-pressed={days === n}
          title={n === 30 ? F.stats.last30 : undefined} onClick={() => setDays(n)}
          className={`rounded-md px-3 py-1 text-xs font-semibold ${days === n
            ? 'bg-white text-sky-700 shadow-sm dark:bg-slate-700 dark:text-sky-300'
            : 'text-slate-500 hover:text-sky-600 dark:text-slate-400'}`}>
          {n === 7 ? F.stats.week : F.stats.month}
        </button>)}
      </div>
      {points.length > 0 && <span className="text-xs text-slate-500 dark:text-slate-400">
        {points[0].date} – {points[points.length - 1].date}
      </span>}
      <button type="button" onClick={() => open({ days, view: 'stats' })}
        className="ml-auto flex items-center gap-1 text-xs font-semibold text-sky-700 hover:underline dark:text-sky-400">
        {labels.open}<ArrowRight className="h-4 w-4" />
      </button>
    </header>
    <dl className="grid grid-cols-2 gap-y-2 border-y border-slate-100 bg-slate-50/70 py-3 dark:border-slate-800 dark:bg-slate-800/40 md:grid-cols-5">
      {metrics.map(([label, value, unit, sub]) => <div key={label} className="border-slate-200 px-4 even:border-l dark:border-slate-700 md:border-l md:first:border-l-0">
        <dt className="text-xs text-slate-500 dark:text-slate-400">{label}</dt>
        <dd className="mt-1 text-lg font-bold">{value} <span className="text-xs font-medium text-slate-500 dark:text-slate-400">{unit}</span></dd>
        {sub && <dd className="text-[11px] text-slate-500 dark:text-slate-400">{sub}</dd>}
      </div>)}
    </dl>
    {!!total.unpriced && <p role="status" className="border-b border-amber-200 bg-amber-50 px-4 py-1.5 text-xs text-amber-800 dark:border-amber-900 dark:bg-amber-950/40 dark:text-amber-200">
      {F.stats.unpriced.replace('{count}', number.format(total.unpriced))}
    </p>}
    {total.fills ? <div className="grid gap-5 p-4 lg:grid-cols-[minmax(0,2fr)_minmax(260px,1fr)]">
      <div className="min-w-0">
        <h3 className="text-xs font-semibold">{F.summary.byDay}</h3>
        <div className="relative mt-1 h-36">
          <Suspense fallback={<div className="h-full animate-pulse rounded bg-slate-100 dark:bg-slate-800" />}>
            <FuelBars points={points} />
          </Suspense>
        </div>
        <ul className="sr-only">{points.map(p => <li key={p.date}>{p.date} · {number.format(p.litres)} {F.summary.liters}</li>)}</ul>
      </div>
      <div className="lg:border-l lg:border-slate-200 lg:pl-5 dark:lg:border-slate-700">
        <h3 className="mb-2 text-xs font-semibold">{labels.top}</h3>
        {!top_trucks.length && <p className="text-xs text-slate-500">{labels.noTruck}</p>}
        {top_trucks.map(row => <button key={row.truck} type="button" onClick={() => open({ days, view: 'stats', truck: row.truck })}
          className="group block w-full rounded-md py-2 text-left text-xs">
          <span className="flex items-center gap-2 font-semibold">
            <span className="mr-auto group-hover:text-sky-500">{row.truck}</span>
            {number.format(row.liters)} {F.summary.liters}<ChevronRight className="h-3.5 w-3.5 text-slate-400" />
          </span>
          <span className="mt-1.5 block h-1.5 rounded-full bg-slate-100 dark:bg-slate-800">
            <span className="block h-full rounded-full bg-sky-500" style={{ width: `${total.liters ? row.liters / total.liters * 100 : 0}%` }} />
          </span>
        </button>)}
      </div>
    </div> : <p className="px-4 py-5 text-sm text-slate-500 dark:text-slate-400">{F.stats.empty}</p>}
    <div className="grid grid-cols-3 divide-x divide-slate-200 border-t border-slate-200 dark:divide-slate-700 dark:border-slate-700">
      {(['waiting', 'pending', 'review'] as const).map(view => <button type="button" key={view} onClick={() => open({ days, view })}
        className="flex flex-wrap items-center justify-center gap-2 px-2 py-3 text-xs font-medium hover:text-sky-600 dark:hover:text-sky-300">
        {F.filters[view]} <strong className={counts[view] ? 'text-amber-700 dark:text-amber-400' : 'text-slate-400'}>{counts[view]}</strong>
        <ChevronRight className="h-3.5 w-3.5 text-slate-400" />
      </button>)}
    </div>
  </section>;
}
