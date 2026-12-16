import React, { useEffect, useState } from 'react';
import {
  AlertTriangle, Check, ChevronDown, ChevronUp, ExternalLink, Loader2, MessageCircle, RotateCcw, Sparkles, X,
} from 'lucide-react';
import { useApp } from '../../context/AppContext';
import { useToastActions } from '../../context/ToastContext';
import { getFuelEvidenceApi, setFuelEntryStatusApi, updateFuelEntryApi } from '../../services/api';
import type { FuelEntry, FuelEntryInput, FuelEvidence, FuelProofSlot } from '../../types';
import { apiError } from './fleetUtils';
import { SLOTS, SLOT_ICON, StatePill, byImportance, nf, plateKey, proofSrc, proofValue, rowState, stamp } from './FuelParts';

const INPUT = 'w-full h-9 px-2.5 text-sm rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-800 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-primary-500/40';

interface Props {
  entry: FuelEntry;
  hasPrev: boolean;
  hasNext: boolean;
  onPrev: () => void;
  onNext: () => void;
  onClose: () => void;
  /** after a confirm / save / dismiss: reload, and move on to the next row when `advance` */
  onChanged: (advance: boolean) => void;
  onOpenInZalo?: (threadId: string, messageId: number, createdAt: string) => void;
}

const formOf = (e: FuelEntry) => ({
  fuel_at: e.fuel_at.slice(0, 16).replace(' ', 'T'),
  plate: e.plate,
  liters: e.liters != null ? String(e.liters).replace('.', ',') : '',
  ticket_no: e.ticket_no,
  odo: e.odo != null ? String(e.odo) : '',
  note: e.note,
});

/** One fill checked side by side with its proof: the four photos large, the ticket against what the gate saw, the
 *  figures to log (editable), and confirm / dismiss. Mounted with key={entry.id} so it starts fresh on each row. */
export const FuelReviewPanel: React.FC<Props> = ({ entry, hasPrev, hasNext, onPrev, onNext, onClose, onChanged, onOpenInZalo }) => {
  const { t } = useApp();
  const F = t.fuel;
  const P = F.panel;
  const { addToast } = useToastActions();
  const [v, setV] = useState(() => formOf(entry));
  const [busy, setBusy] = useState(false);
  const [big, setBig] = useState<string | null>(null);
  const [messages, setMessages] = useState<FuelEvidence[] | null>(null);
  const state = rowState(entry);
  const initial = formOf(entry);
  const dirty = (Object.keys(v) as (keyof typeof v)[]).some((k) => v[k] !== initial[k]);
  // a ticket the guard has not reported yet: confirming is possible (reported elsewhere) but not the usual step
  const early = entry.stage === 'waiting' && !dirty;

  useEffect(() => {
    let alive = true;
    if (!entry.evidence.length) {
      setMessages([]);
      return undefined;
    }
    getFuelEvidenceApi(entry.id).then((r) => { if (alive) setMessages(r); }).catch(() => { if (alive) setMessages([]); });
    return () => { alive = false; };
  }, [entry.id, entry.evidence.length]);

  const run = async (fn: () => Promise<unknown>, done: string, advance: boolean) => {
    setBusy(true);
    try {
      await fn();
      addToast(done, 'success');
      onChanged(advance);
    } catch (e) {
      addToast(apiError(e, F.toast.error), 'error');
    } finally {
      setBusy(false);
    }
  };
  const confirm = () => {
    if (dirty) {
      const body: FuelEntryInput = { ...v, fuel_at: v.fuel_at.replace('T', ' '), liters: v.liters || null, odo: v.odo || null };
      // a row fixed by hand counts as checked
      return run(() => updateFuelEntryApi(entry.id, body), F.toast.saved, true);
    }
    return run(() => setFuelEntryStatusApi(entry.id, 'confirmed'), F.toast.confirmed, true);
  };
  const dismiss = () => run(() => setFuelEntryStatusApi(entry.id, 'dismissed'), F.toast.dismissed, true);
  const restore = () => run(() => setFuelEntryStatusApi(entry.id, 'new'), F.toast.restored, false);

  // Ctrl/Cmd+Enter confirms, from anywhere in the panel (inputs included)
  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey) && !busy && state !== 'dismissed') {
      e.preventDefault();
      void confirm();
    }
  };

  const set = (k: keyof typeof v) => (e: React.ChangeEvent<HTMLInputElement>) => setV({ ...v, [k]: e.target.value });
  const pf = entry.proof;
  const compare: { label: string; ticket: string; actual: string; same: boolean | null }[] = [
    {
      label: P.liters, ticket: num1(pf.ticket?.liters), actual: num1(pf.pump?.liters),
      same: pf.ticket?.liters != null && pf.pump?.liters != null ? Math.abs(pf.ticket.liters - pf.pump.liters) <= 1 : null,
    },
    {
      label: P.odo, ticket: num1(pf.ticket?.odo), actual: num1(pf.odo?.odo),
      same: pf.ticket?.odo != null && pf.odo?.odo != null ? Math.abs(pf.ticket.odo - pf.odo.odo) <= 50 : null,
    },
    {
      label: P.plate, ticket: pf.ticket?.plate || '', actual: pf.plate?.plate || '',
      same: pf.ticket?.plate && pf.plate?.plate ? plateKey(pf.ticket.plate) === plateKey(pf.plate.plate) : null,
    },
  ].filter((c) => c.ticket || c.actual);
  const anchor = messages?.find((m) => m.id === entry.message_id) ?? messages?.[0];
  const category = entry.vehicle_category === 'truck' || entry.vehicle_category === 'tractor' ? F.category[entry.vehicle_category] : '';
  const steps = [
    { label: F.steps.ticket, done: !!pf.ticket || entry.source !== 'zalo_photo' },
    { label: F.steps.guard, done: entry.stage === 'filled' },
    { label: F.steps.checked, done: entry.status === 'confirmed' },
  ];

  return (
    <aside onKeyDown={onKeyDown} aria-label={entry.truck || F.noTruck} data-testid="fuel-panel"
      className="w-[460px] shrink-0 flex flex-col rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 overflow-hidden">
      {/* header */}
      <div className="px-4 pt-3 pb-2.5 border-b border-slate-100 dark:border-slate-800">
        <div className="flex items-start gap-2">
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-2">
              <h3 className="text-lg font-bold text-slate-900 dark:text-slate-50 truncate">{entry.truck || F.noTruck}</h3>
              {category && <span className="px-1.5 rounded text-[10px] font-semibold uppercase bg-slate-100 dark:bg-slate-800 text-slate-500">{category}</span>}
              <StatePill state={state} />
            </div>
            <div className="text-xs text-slate-500 mt-0.5">
              {entry.ticket_no ? <>{F.cols.ticket} <b className="text-slate-700 dark:text-slate-200">{entry.ticket_no}</b> · </> : null}
              {stamp(entry.fuel_at)}{entry.sender_name ? ` · ${entry.sender_name}` : ''}
            </div>
          </div>
          <button type="button" onClick={onPrev} disabled={!hasPrev} aria-label={P.prev} title={P.prev}
            className="p-1.5 rounded-md text-slate-500 hover:bg-slate-100 dark:hover:bg-slate-800 disabled:opacity-30"><ChevronUp className="w-4 h-4" /></button>
          <button type="button" onClick={onNext} disabled={!hasNext} aria-label={P.next} title={P.next}
            className="p-1.5 rounded-md text-slate-500 hover:bg-slate-100 dark:hover:bg-slate-800 disabled:opacity-30"><ChevronDown className="w-4 h-4" /></button>
          <button type="button" onClick={onClose} aria-label={F.actions.cancel}
            className="p-1.5 rounded-md text-slate-500 hover:bg-slate-100 dark:hover:bg-slate-800"><X className="w-4 h-4" /></button>
        </div>
        {/* where this fill is in the process */}
        <ol className="mt-2.5 flex items-center gap-1.5 text-[11px] font-medium">
          {steps.map((s, i) => (
            <li key={s.label} className="flex items-center gap-1.5">
              {i > 0 && <span className={`w-5 h-px ${s.done ? 'bg-emerald-400' : 'bg-slate-200 dark:bg-slate-700'}`} />}
              <span className={`inline-flex items-center justify-center w-4 h-4 rounded-full text-[9px] ${s.done ? 'bg-emerald-500 text-white' : 'bg-slate-200 dark:bg-slate-700 text-slate-500'}`}>
                {s.done ? <Check className="w-2.5 h-2.5" /> : i + 1}
              </span>
              <span className={s.done ? 'text-slate-700 dark:text-slate-200' : 'text-slate-400'}>{s.label}</span>
            </li>
          ))}
        </ol>
      </div>

      <div className="flex-1 overflow-auto p-4 space-y-4">
        {entry.stage === 'waiting' && (
          <p className="text-xs text-sky-800 dark:text-sky-300 bg-sky-50 dark:bg-sky-950/30 rounded-lg px-3 py-2">{P.waitingNote}</p>
        )}
        {entry.warnings.length > 0 && state !== 'confirmed' && (
          <ul className="space-y-1">
            {byImportance(entry.warnings).map((w) => (
              <li key={w} className="flex items-start gap-1.5 text-xs text-amber-800 dark:text-amber-300">
                <AlertTriangle className="w-3.5 h-3.5 mt-px shrink-0" />{F.warn[w]}
              </li>
            ))}
          </ul>
        )}

        {/* the four proof photos */}
        {entry.source === 'manual' ? (
          <p className="text-xs text-slate-500">{P.manualNote}</p>
        ) : entry.source === 'zalo' && !SLOTS.some((s) => pf[s]) ? (
          // the guard typed the figures: the message is the proof
          <div className="rounded-lg bg-slate-50 dark:bg-slate-800 p-3 text-sm whitespace-pre-wrap text-slate-700 dark:text-slate-200">
            <div className="flex items-center gap-1 mb-1 text-[11px] font-semibold text-slate-500"><MessageCircle className="w-3.5 h-3.5 text-sky-500" />{P.textNote}</div>
            {entry.raw_text || '—'}
          </div>
        ) : (
          <div className="grid grid-cols-2 gap-2">
            {SLOTS.map((slot) => <ProofTile key={slot} slot={slot} entry={entry} onOpen={setBig} />)}
          </div>
        )}

        {/* the ticket against what the gate saw */}
        {entry.source === 'zalo_photo' && (
          <section>
            <h4 className="text-[11px] font-semibold uppercase tracking-wide text-slate-500 mb-1.5">{P.compare}</h4>
            {compare.length === 0 ? (
              <p className="text-xs text-slate-400">{P.noCompare}</p>
            ) : (
              <table className="w-full text-sm">
                <thead>
                  <tr className="text-[11px] text-slate-400">
                    <th className="text-left font-medium pb-1" />
                    <th className="text-right font-medium pb-1">{P.onTicket}</th>
                    <th className="text-right font-medium pb-1">{P.actual}</th>
                    <th className="w-6" />
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                  {compare.map((c) => (
                    <tr key={c.label}>
                      <td className="py-1.5 text-slate-500">{c.label}</td>
                      <td className="py-1.5 text-right tabular-nums text-slate-700 dark:text-slate-200">{c.ticket || '—'}</td>
                      <td className={`py-1.5 text-right tabular-nums font-semibold ${c.same === false ? 'text-amber-700 dark:text-amber-400' : 'text-slate-800 dark:text-slate-100'}`}>{c.actual || '—'}</td>
                      <td className="py-1.5 text-right">
                        {c.same === true && <Check className="inline w-4 h-4 text-emerald-500" aria-label="khớp" />}
                        {c.same === false && <AlertTriangle className="inline w-4 h-4 text-amber-500" aria-label="lệch" />}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </section>
        )}

        {/* the figures logged, editable */}
        <section>
          <h4 className="text-[11px] font-semibold uppercase tracking-wide text-slate-500 mb-1.5">{P.fields}</h4>
          <div className="grid grid-cols-2 gap-2">
            <Field label={F.cols.truck}><input value={v.plate} onChange={set('plate')} placeholder={F.form.plateHint} className={INPUT} /></Field>
            <Field label={F.cols.liters}><input value={v.liters} onChange={set('liters')} inputMode="decimal" placeholder={F.form.litersHint} className={INPUT} /></Field>
            <Field label={F.cols.ticket}><input value={v.ticket_no} onChange={set('ticket_no')} className={INPUT} /></Field>
            <Field label={F.cols.odo}><input value={v.odo} onChange={set('odo')} inputMode="numeric" className={INPUT} /></Field>
            <Field label={F.form.at}><input type="datetime-local" value={v.fuel_at} onChange={set('fuel_at')} className={INPUT} /></Field>
            <Field label={F.cols.note}><input value={v.note} onChange={set('note')} className={INPUT} /></Field>
          </div>
          {(entry.interval_km != null || entry.l_per_100km != null) && (
            <p className="mt-2 text-xs text-slate-500">
              {F.cols.km}: <b className="text-slate-700 dark:text-slate-200">{nf.format(entry.interval_km ?? 0)}</b>
              {entry.l_per_100km != null && <> · {F.cols.lPer100}: <b className={entry.warnings.includes('unusual_consumption') ? 'text-rose-600' : 'text-slate-700 dark:text-slate-200'}>{nf.format(entry.l_per_100km)}</b></>}
            </p>
          )}
        </section>

        {/* every message the row was read from */}
        {entry.evidence.length > 0 && (
          <section>
            <h4 className="text-[11px] font-semibold uppercase tracking-wide text-slate-500 mb-1.5">{P.messages} ({entry.evidence.length})</h4>
            {messages === null ? (
              <Loader2 className="w-4 h-4 animate-spin text-slate-400" />
            ) : (
              <ul className="space-y-1">
                {messages.map((m) => (
                  <li key={m.id} className="flex items-center gap-2 text-xs text-slate-600 dark:text-slate-300">
                    <span className="w-24 shrink-0 truncate font-medium">{m.kind_label}</span>
                    {m.engine === 'gemini' && <Sparkles className="w-3 h-3 text-violet-500 shrink-0" aria-label="Gemini" />}
                    <span className="flex-1 min-w-0 truncate text-slate-400">{m.sender_name} · {stamp(m.created_at)}{m.recalled_at ? ' · đã thu hồi' : ''}</span>
                    {onOpenInZalo && (
                      <button type="button" onClick={() => onOpenInZalo(m.thread_id, m.id, m.created_at)} title={P.openZalo}
                        className="p-1 rounded text-sky-600 hover:bg-sky-50 dark:hover:bg-sky-950/40"><ExternalLink className="w-3.5 h-3.5" /></button>
                    )}
                  </li>
                ))}
              </ul>
            )}
          </section>
        )}
      </div>

      {/* actions: the main one on its own full-width line, clear of the floating assistant button */}
      <div className="px-4 pt-3 pb-2 border-t border-slate-100 dark:border-slate-800 space-y-1.5">
        {state !== 'dismissed' && (state !== 'confirmed' || dirty) && (
          <button type="button" onClick={() => void confirm()} disabled={busy}
            className={`w-full h-10 rounded-lg text-sm font-semibold disabled:opacity-50 inline-flex items-center justify-center gap-1.5 ${early
              ? 'border border-slate-300 dark:border-slate-600 text-slate-600 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-800'
              : 'bg-emerald-600 text-white hover:bg-emerald-700'}`}>
            {busy ? <Loader2 className="w-4 h-4 animate-spin" /> : <Check className="w-4 h-4" />}
            {dirty ? P.saveConfirm : early ? P.confirmEarly : P.confirm}
            {!early && <kbd className="ml-1 px-1 rounded bg-white/20 text-[10px] font-normal">Ctrl+Enter</kbd>}
          </button>
        )}
        <div className="flex items-center gap-1">
          {state === 'dismissed' ? (
            <button type="button" onClick={() => void restore()} disabled={busy}
              className="h-8 px-2.5 rounded-lg text-xs font-semibold text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 inline-flex items-center gap-1.5">
              <RotateCcw className="w-3.5 h-3.5" />{F.actions.restore}
            </button>
          ) : (
            <button type="button" onClick={() => void dismiss()} disabled={busy} title={F.actions.dismiss}
              className="h-8 px-2.5 rounded-lg text-xs font-semibold text-slate-500 hover:text-rose-600 hover:bg-rose-50 dark:hover:bg-rose-950/30">
              {P.dismiss}
            </button>
          )}
          {anchor && onOpenInZalo && (
            <button type="button" onClick={() => onOpenInZalo(anchor.thread_id, anchor.id, anchor.created_at)}
              className="h-8 px-2.5 rounded-lg text-xs font-semibold text-sky-700 dark:text-sky-400 hover:bg-sky-50 dark:hover:bg-sky-950/30 inline-flex items-center gap-1.5">
              <ExternalLink className="w-3.5 h-3.5" />{P.openZalo}
            </button>
          )}
          <span className="ml-2 text-[10px] text-slate-400 truncate">{P.keys}</span>
        </div>
      </div>

      {big && (
        <div className="fixed inset-0 z-[200] bg-black/80 flex items-center justify-center p-6" onClick={() => setBig(null)}>
          <img src={big} alt="" className="max-w-full max-h-full object-contain rounded-lg" />
          <button type="button" aria-label={F.actions.cancel} onClick={() => setBig(null)}
            className="absolute top-4 right-4 p-2 rounded-full bg-white/15 text-white hover:bg-white/25"><X className="w-5 h-5" /></button>
        </div>
      )}
    </aside>
  );
};

const num1 = (v: number | null | undefined) => (v == null ? '' : nf.format(v));

const Field: React.FC<{ label: string; children: React.ReactNode }> = ({ label, children }) => (
  <label className="block space-y-0.5">
    <span className="text-[11px] font-semibold text-slate-500">{label}</span>
    {children}
  </label>
);

const ProofTile: React.FC<{ slot: FuelProofSlot; entry: FuelEntry; onOpen: (src: string) => void }> = ({ slot, entry, onOpen }) => {
  const { t } = useApp();
  const F = t.fuel;
  const p = entry.proof[slot];
  const Icon = SLOT_ICON[slot];
  if (!p) {
    return (
      <div data-slot={slot} className="h-36 rounded-lg border border-dashed border-slate-300 dark:border-slate-600 flex flex-col items-center justify-center gap-1 text-slate-400">
        <Icon className="w-5 h-5" />
        <span className="text-[11px]">{F.slotMissing[slot]}</span>
      </div>
    );
  }
  const src = proofSrc(p);
  const value = proofValue(slot, p);
  return (
    <button type="button" data-slot={slot} onClick={() => src && onOpen(src)} title={F.slots[slot]}
      className="group relative h-36 rounded-lg overflow-hidden ring-1 ring-slate-200 dark:ring-slate-700 bg-slate-100 dark:bg-slate-800 text-left">
      {src && <img src={src} alt={F.slots[slot]} loading="lazy" className="w-full h-full object-cover group-hover:scale-[1.02] transition-transform" />}
      <span className="absolute inset-x-0 bottom-0 px-2 py-1.5 bg-gradient-to-t from-black/75 to-transparent text-white">
        <span className="flex items-center gap-1 text-[10px] uppercase tracking-wide opacity-80"><Icon className="w-3 h-3" />{F.slots[slot]}</span>
        <span className="block text-sm font-semibold tabular-nums truncate">{value || '—'}</span>
      </span>
    </button>
  );
};
