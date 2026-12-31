import { useEffect, useState } from 'react';
import { Pencil, Plus, Trash2 } from 'lucide-react';
import { Modal } from '../common/Modal';
import { tf } from '../../services/i18nFormat';
import { deleteFuelPriceApi, getFuelPricesApi, saveFuelPriceApi } from '../../services/api';
import type { FuelPrice } from '../../types';
import { apiError, formatIsoDate, todayVnIso } from './fleetUtils';
import { num } from './FuelParts';
import { useFuelProduct } from './fuelProduct';

interface Draft { id?: number; effective_from: string; price: string; vat_rate: string; note: string }

const blank = (): Draft => ({ effective_from: todayVnIso(), price: '', vat_rate: '10', note: '' });

/** The price list of the current log (diesel or urea): each price holds from its day until the next one.
 * `onChanged` reloads the log and the statistics, whose costs are worked out from these prices. */
export function FuelPricesModal({ onClose, onChanged }: { onClose: () => void; onChanged: () => void }) {
  const { F, scope } = useFuelProduct();
  const P = F.prices;
  const [items, setItems] = useState<FuelPrice[] | null>(null);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    let active = true;
    getFuelPricesApi(scope).then(list => {
      if (!active) return;
      setItems(list);
      if (!list.length) setDraft(blank());
    }).catch(e => { if (active) { setItems([]); setError(apiError(e, F.toast.error)); } });
    return () => { active = false; };
  }, [scope, F.toast.error]);

  const today = todayVnIso();
  const current = items?.find(p => p.effective_from <= today);

  const act = async (run: () => Promise<unknown>) => {
    setBusy(true);
    setError('');
    try {
      await run();
      setItems(await getFuelPricesApi(scope));
      setDraft(null);
      onChanged();
    } catch (e) {
      setError(apiError(e, F.toast.error));
    } finally {
      setBusy(false);
    }
  };
  const save = () => draft && act(() => saveFuelPriceApi(
    { effective_from: draft.effective_from, price: draft.price, vat_rate: draft.vat_rate, note: draft.note }, scope, draft.id));
  const remove = (p: FuelPrice) => {
    if (!window.confirm(tf(P.confirmRemove, { day: formatIsoDate(p.effective_from) }))) return;
    void act(() => deleteFuelPriceApi(p.id));
  };

  const input = 'w-full rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-sm dark:border-slate-600 dark:bg-slate-900';
  const form = draft && <form className="grid grid-cols-2 gap-3 rounded-xl border border-sky-200 bg-sky-50/60 p-3 text-sm dark:border-sky-900 dark:bg-sky-950/40 sm:grid-cols-4"
    onSubmit={e => { e.preventDefault(); void save(); }}>
    <label className="flex flex-col gap-1">{P.from}
      <input type="date" required className={input} value={draft.effective_from}
        onChange={e => setDraft({ ...draft, effective_from: e.target.value })} />
    </label>
    <label className="flex flex-col gap-1">{P.price}
      <input inputMode="decimal" required autoFocus placeholder={P.placeholder} className={`${input} text-right tabular-nums`}
        value={draft.price} onChange={e => setDraft({ ...draft, price: e.target.value })} />
    </label>
    <label className="flex flex-col gap-1">{P.vat}
      <input inputMode="decimal" className={`${input} text-right tabular-nums`} value={draft.vat_rate}
        onChange={e => setDraft({ ...draft, vat_rate: e.target.value })} />
    </label>
    <label className="flex flex-col gap-1">{P.note}
      <input maxLength={200} className={input} value={draft.note} onChange={e => setDraft({ ...draft, note: e.target.value })} />
    </label>
    <div className="col-span-full flex justify-end gap-2">
      {!!items?.length && <button type="button" onClick={() => { setDraft(null); setError(''); }}
        className="rounded-lg px-3 py-1.5 font-semibold text-slate-600 hover:bg-slate-100 dark:text-slate-300 dark:hover:bg-slate-800">{P.cancel}</button>}
      <button type="submit" disabled={busy || !draft.price.trim() || !draft.effective_from}
        className="rounded-lg bg-sky-700 px-4 py-1.5 font-semibold text-white disabled:opacity-50">{P.save}</button>
    </div>
  </form>;

  return <Modal isOpen onClose={onClose} title={P.title} maxWidth="max-w-3xl">
    <div className="flex flex-col gap-3 text-sm text-slate-800 dark:text-slate-100">
      <p className="text-xs leading-relaxed text-slate-600 dark:text-slate-300">{P.hint}</p>
      {draft && !draft.id && form}
      {items === null ? <p className="text-slate-500">…</p> : !items.length ? <p className="text-slate-500">{P.empty}</p> :
        <table className="w-full text-sm tabular-nums">
          <thead className="text-xs text-slate-600 dark:text-slate-300">
            <tr className="border-b border-slate-200 dark:border-slate-700 [&_th]:py-1.5 [&_th]:px-2">
              <th className="text-left">{P.from}</th><th className="text-right">{P.price}</th><th className="text-right">{P.vat}</th>
              <th className="text-right">{P.withVat}</th><th className="text-left">{P.note}</th><th><span className="sr-only">{P.edit}</span></th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
            {items.map(p => draft?.id === p.id ? <tr key={p.id}><td colSpan={6} className="py-2">{form}</td></tr> :
              <tr key={p.id} className="[&_td]:py-1.5 [&_td]:px-2">
                <td className="text-left">{formatIsoDate(p.effective_from)}
                  {p === current && <span className="ml-2 rounded-full bg-emerald-100 px-1.5 text-[10px] font-semibold text-emerald-700 dark:bg-emerald-900 dark:text-emerald-300">{P.current}</span>}
                </td>
                <td className="text-right font-semibold">{num(p.price)}</td>
                <td className="text-right">{num(p.vat_rate)}</td>
                <td className="text-right">{num(p.price_with_vat)}</td>
                <td className="max-w-48 truncate text-left text-slate-500" title={p.note}>{p.note}</td>
                <td className="whitespace-nowrap text-right">
                  <button type="button" disabled={busy} aria-label={`${P.edit} ${formatIsoDate(p.effective_from)}`} title={P.edit}
                    onClick={() => setDraft({ id: p.id, effective_from: p.effective_from, price: String(p.price).replace('.', ','),
                      vat_rate: String(p.vat_rate).replace('.', ','), note: p.note })}
                    className="rounded p-1 text-slate-500 hover:bg-slate-100 hover:text-sky-700 dark:hover:bg-slate-800"><Pencil className="h-3.5 w-3.5" /></button>
                  <button type="button" disabled={busy} aria-label={`${P.remove} ${formatIsoDate(p.effective_from)}`} title={P.remove}
                    onClick={() => remove(p)}
                    className="rounded p-1 text-slate-500 hover:bg-rose-50 hover:text-rose-600 dark:hover:bg-rose-950"><Trash2 className="h-3.5 w-3.5" /></button>
                </td>
              </tr>)}
          </tbody>
        </table>}
      {error && <p role="alert" className="text-rose-600">{error}</p>}
      {!draft && <button type="button" onClick={() => setDraft(blank())}
        className="inline-flex items-center gap-1.5 self-start rounded-lg border border-sky-200 px-3 py-1.5 font-semibold text-sky-700 hover:bg-sky-50 dark:border-sky-800 dark:text-sky-300 dark:hover:bg-sky-950">
        <Plus className="h-3.5 w-3.5" />{P.add}</button>}
    </div>
  </Modal>;
}
