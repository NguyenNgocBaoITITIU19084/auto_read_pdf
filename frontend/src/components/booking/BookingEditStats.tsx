import { useEffect, useState } from 'react';
import { useApp } from '../../context/AppContext';
import { getBookingEditStatsApi } from '../../services/api';
import { tf } from '../../services/i18nFormat';
import type { BookingEditStats } from '../../types';
import { Modal } from '../common/Modal';

const pct = new Intl.NumberFormat('vi-VN', { style: 'percent', maximumFractionDigits: 0 });
const day = (stamp: string) => (stamp ? `${stamp.slice(8, 10)}/${stamp.slice(5, 7)}/${stamp.slice(0, 4)}` : '');

/** How often each field of bookings read from a file was fixed by hand, per carrier (backend core/booking_edits.py). */
export function BookingEditStatsModal({ collectionId, onClose }: { collectionId?: number; onClose: () => void }) {
  const { t } = useApp();
  const L = t.booking.editStats;
  const cols = t.booking.columns as Record<string, string>;
  const [data, setData] = useState<BookingEditStats | null>(null);
  const [error, setError] = useState('');
  useEffect(() => {
    let alive = true;
    getBookingEditStatsApi(collectionId).then((d) => alive && setData(d)).catch(() => alive && setError(L.error));
    return () => { alive = false; };
  }, [collectionId, L.error]);

  const rate = (edited: number, read: number) => (read ? pct.format(edited / read) : '—');
  const fields = data?.fields ?? [];
  return <Modal isOpen onClose={onClose} title={L.title} maxWidth="max-w-4xl">
    <div className="space-y-4 text-sm text-slate-800 dark:text-slate-100">
      {error && <p role="alert" className="text-rose-600">{error}</p>}
      {!data && !error && <p className="text-slate-500">{t.common.loading}</p>}
      {data && <>
        <p className="text-xs leading-relaxed text-slate-600 dark:text-slate-300">{tf(L.since, { date: day(data.since) })} {L.caveat}</p>
        {!data.read ? <p className="text-slate-500">{L.empty}</p> : <>
          <dl className="grid grid-cols-3 gap-2">
            {[[L.read, data.read], [L.edited, data.edited], [L.rate, rate(data.edited, data.read)]].map(([k, v]) =>
              <div key={String(k)} className="rounded-xl border border-slate-200 px-3 py-2 dark:border-slate-700">
                <dt className="text-xs text-slate-500">{k}</dt><dd className="text-xl font-bold tabular-nums">{v}</dd>
              </div>)}
          </dl>
          {!data.edited ? <p className="text-slate-500">{L.noEdits}</p> : <>
            <section>
              <h3 className="mb-1 text-xs font-semibold text-slate-500">{L.byField}</h3>
              <ul className="space-y-1">
                {fields.map((f) => <li key={f.field} className="flex items-center gap-3 text-xs">
                  <span className="w-40 shrink-0 truncate">{cols[f.field] ?? f.field}</span>
                  <span aria-hidden className="h-1.5 flex-1 overflow-hidden rounded-full bg-slate-100 dark:bg-slate-800">
                    <span className="block h-full rounded-full bg-amber-500" style={{ width: `${(f.bookings / data.read) * 100}%` }} />
                  </span>
                  <span className="w-28 shrink-0 text-right tabular-nums">{f.bookings} {L.bookings} · {rate(f.bookings, data.read)}</span>
                </li>)}
              </ul>
            </section>
            <section className="overflow-x-auto">
              <h3 className="mb-1 text-xs font-semibold text-slate-500">{L.byCarrier}</h3>
              <table className="w-full whitespace-nowrap text-xs tabular-nums [&_td]:px-2 [&_td]:py-1 [&_th]:px-2 [&_th]:py-1">
                <thead className="text-slate-500"><tr>
                  <th className="text-left">{L.carrier}</th><th className="text-right">{L.read}</th><th className="text-right">{L.edited}</th>
                  <th className="text-right">{L.rate}</th>
                  {fields.map((f) => <th key={f.field} className="text-right">{cols[f.field] ?? f.field}</th>)}
                </tr></thead>
                <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                  {data.carriers.map((c) => <tr key={c.carrier}>
                    <td className="font-semibold">{c.carrier || L.noCarrier}</td>
                    <td className="text-right">{c.read}</td><td className="text-right">{c.edited}</td>
                    <td className={`text-right ${c.read && c.edited / c.read >= 0.3 ? 'font-bold text-rose-600' : ''}`}>{rate(c.edited, c.read)}</td>
                    {fields.map((f) => <td key={f.field} className="text-right">{c.fields[f.field] || ''}</td>)}
                  </tr>)}
                </tbody>
              </table>
            </section>
          </>}
        </>}
      </>}
    </div>
  </Modal>;
}
