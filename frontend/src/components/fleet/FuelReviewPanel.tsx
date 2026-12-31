import React, { useEffect, useRef, useState } from 'react';
import {
  AlertTriangle, Check, ChevronDown, ChevronUp, ExternalLink, ImagePlus, Loader2, MessageCircle, Pencil, RotateCcw, Trash2, Sparkles, X,
} from 'lucide-react';
import { useApp } from '../../context/AppContext';
import { useToastActions } from '../../context/ToastContext';
import * as api from '../../services/api';
import type { FuelEntry, FuelEntryInput, FuelEvidence, FuelProofSlot } from '../../types';
import { apiError } from './fleetUtils';
import { FuelReconciliation } from './FuelReconciliation';
import { FuelChatPicker } from './FuelAttach';
import { PRODUCT_ICON, useFuelProduct } from './fuelProduct';
import {
  FuelReviewColumns, SLOTS, SLOT_ICON, StatePill, byImportance, canConfirmFuel, litersDiffText, litersGap, nf, plateKey, proofSlots, proofSrc, proofValue,
  rowState, stamp,
} from './FuelParts';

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
  onOpenInZalo?: (threadId: string, messageId: number, createdAt: string, accountUid?: string) => void;
}

const formOf = (e: FuelEntry) => ({
  fuel_at: e.fuel_at.slice(0, 16).replace(' ', 'T'),
  plate: e.plate,
  liters: e.liters != null ? String(e.liters).replace('.', ',') : '',
  ticket_no: e.ticket_no,
  odo: e.odo != null ? String(e.odo) : '',
  note: e.note,
  ticket_liters: e.ticket_liters != null ? String(e.ticket_liters).replace('.', ',') : '',
  full_tank: !!e.full_tank,
});

export const FuelReviewPanel: React.FC<Props> = ({ entry, hasPrev, hasNext, onPrev, onNext, onClose, onChanged, onOpenInZalo }) => {
  const { t } = useApp();
  const { F, product } = useFuelProduct();
  const M = t.fuel.panel;      // names both logs: not reworded
  const P = F.panel;
  const { addToast } = useToastActions();
  const [v, setV] = useState(() => formOf(entry));
  const [action, setAction] = useState<'delete' | 'reread' | null>(null);
  const reading = entry.reconciliation?.issues.includes('reading');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const dialogRef = useRef<HTMLDialogElement>(null);
  const [big, setBig] = useState<string | null>(null);
  const [messages, setMessages] = useState<FuelEvidence[] | null>(null);
  const [addFromChat, setAddFromChat] = useState(false);
  const state = rowState(entry);
  const initial = formOf(entry);
  const dirty = entry.reconciliation
    ? v.note !== entry.note || v.full_tank !== initial.full_tank
    : (Object.keys(v) as (keyof typeof v)[]).some((k) => v[k] !== initial[k]);
  // photo rows take their figures from the photos: only the note and "full tank" are typed
  const bodyOf = (): FuelEntryInput => (entry.reconciliation ? { note: v.note, full_tank: v.full_tank } : {
    ...v, fuel_at: v.fuel_at.replace('T', ' '), liters: v.liters || null, odo: v.odo || null, ticket_liters: v.ticket_liters || null,
  });
  const pendingGap = litersGap({ ...entry, full_tank: v.full_tank });
  const rec = entry.reconciliation;
  // ticking "Đầy bình" clears a ticket-vs-pump difference: approving saves the tick with it (the backend checks again)
  const canConfirm = canConfirmFuel(entry) || (entry.stage === 'filled' && v.full_tank && !entry.full_tank && !!pendingGap?.ok
    && rec?.state === 'review' && rec.missing.length === 0 && rec.issues.every((i) => i === 'liters'));

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (typeof dialog.showModal === 'function') dialog.showModal();
    else dialog.setAttribute('open', '');
    return () => {
      if (typeof dialog.close === 'function') dialog.close();
      else dialog.removeAttribute('open');
    };
  }, []);

  useEffect(() => {
    let alive = true;
    if (!entry.evidence.length) {
      setMessages([]);
      return undefined;
    }
    api.getFuelEvidenceApi(entry.id).then((r) => { if (alive) setMessages(r); }).catch(() => { if (alive) setMessages([]); });
    return () => { alive = false; };
  }, [entry.id, entry.evidence.length, reading]);

  const run = async (fn: () => Promise<unknown>, done: string, advance: boolean) => {
    setBusy(true);
    setError('');
    try {
      await fn();
      addToast(done, 'success');
      onChanged(advance);
    } catch (e) {
      setError(apiError(e, F.toast.error));
    } finally {
      setBusy(false);
    }
  };
  const reset = () => {
    const deleting = action === 'delete';
    return run(async () => {
      if (deleting) await api.deleteFuelEntryApi(entry.id);
      else await api.rereadFuelEntryApi(entry.id);
      onClose();
    }, deleting ? F.toast.dismissed : 'Đã đưa ảnh vào hàng đợi đọc lại', false);
  };
  const confirm = () => {
    if (!canConfirm) return;
    if (dirty) {
      return run(() => api.updateFuelEntryApi(entry.id, bodyOf(), true), F.toast.confirmed, true);
    }
    return run(() => api.setFuelEntryStatusApi(entry.id, 'confirmed'), F.toast.confirmed, true);
  };
  // a pump or plate photo does not say what was filled: the user moves the row when it is in the wrong log
  const other = product === 'urea' ? 'diesel' : 'urea';
  const OtherIcon = PRODUCT_ICON[other];
  const move = () => run(async () => {
    await api.updateFuelEntryApi(entry.id, { product: other });
    onClose();
  }, M.moved[other], false);
  const restore = () => run(() => api.setFuelEntryStatusApi(entry.id, 'new'), F.toast.restored, false);

  const onKeyDown = (e: React.KeyboardEvent<HTMLDialogElement>) => {
    const target = e.target as HTMLElement;
    if (action || big || target.closest('[role="dialog"]')) return;
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey) && !busy && state !== 'dismissed') {
      e.preventDefault();
      void confirm();
      return;
    }
    if (target.closest('input, textarea, select, [contenteditable="true"]')) return;
    if ((e.key === 'ArrowDown' && hasNext) || (e.key === 'ArrowUp' && hasPrev)) {
      e.preventDefault();
      if (e.key === 'ArrowDown') onNext();
      else onPrev();
    }
  };

  const set = (k: keyof typeof v) => (e: React.ChangeEvent<HTMLInputElement>) => setV({ ...v, [k]: e.target.value });
  const pf = entry.proof;
  const gap = pendingGap;
  const compare: { label: string; ticket: string; actual: string; same: boolean | null; note?: string }[] = [
    {
      label: P.liters, ticket: num1(gap?.ticket ?? pf.ticket?.liters), actual: num1(gap?.pumped ?? pf.pump?.liters),
      same: gap ? gap.ok : null,
      note: gap && (gap.full || !gap.ok) ? [gap.full ? P.fullTank : '', litersDiffText(gap)].filter(Boolean).join(' · ') : '',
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
  const warnings = (
    <>
      {!entry.reconciliation && entry.stage === 'waiting' && (
        <p className="text-xs text-sky-800 dark:text-sky-300 bg-sky-50 dark:bg-sky-950/30 rounded-lg px-3 py-2">{P.waitingNote}</p>
      )}
      {entry.warnings.length > 0 && state !== 'confirmed' && (
        <ul aria-label={F.cols.status} className="space-y-1 rounded-lg border border-amber-200/70 bg-amber-50/70 px-3 py-2.5 dark:border-amber-900/60 dark:bg-amber-950/25">
          {byImportance(entry.warnings).map((w) => (
            <li key={w} className="flex items-start gap-1.5 text-xs text-amber-800 dark:text-amber-300">
              <AlertTriangle className="w-3.5 h-3.5 mt-px shrink-0" />{F.warn[w]}
            </li>
          ))}
        </ul>
      )}
    </>
  );
  const comparison = (
    <>
      {(entry.source === 'zalo_photo' || gap) && (
        <section className="rounded-xl border border-slate-200 px-3.5 py-3 dark:border-slate-800">
          <h4 className="mb-2.5 text-sm font-semibold">{P.compare}</h4>
          {compare.length === 0 ? (
            <p className="text-xs text-slate-400">{P.noCompare}</p>
          ) : (
            <table className="w-full text-sm tabular-nums">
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
                    <td className={`py-1.5 text-right tabular-nums font-semibold ${c.same === false ? 'text-amber-700 dark:text-amber-400' : 'text-slate-800 dark:text-slate-100'}`}>
                      {c.actual || '—'}
                      {c.note && (
                        <div data-testid="liters-gap" className={`text-[11px] font-medium ${c.same === false ? 'text-amber-700 dark:text-amber-400' : 'text-sky-700 dark:text-sky-400'}`}>{c.note}</div>
                      )}
                    </td>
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
    </>
  );
  const editDetails = (
    <>
      <details className="group rounded-lg border border-slate-200 dark:border-slate-800" open>
        <summary className="flex cursor-pointer list-none items-center gap-2 px-3 py-2.5 text-sm font-medium [&::-webkit-details-marker]:hidden">
          <Pencil className="h-3.5 w-3.5 text-slate-500" />{entry.reconciliation ? F.cols.note : P.fields}
          <ChevronDown className="ml-auto h-4 w-4 text-slate-400 group-open:rotate-180" />
        </summary>
        <div className="grid grid-cols-2 gap-2 px-3 pb-3">
          {!entry.reconciliation && <>
          <Field label={F.cols.truck}><input value={v.plate} onChange={set('plate')} placeholder={F.form.plateHint} className={INPUT} /></Field>
          <Field label={F.cols.liters}><input value={v.liters} onChange={set('liters')} inputMode="decimal" placeholder={F.form.litersHint} className={INPUT} /></Field>
          {(entry.product !== 'urea' || entry.ticket_no) && <Field label={F.cols.ticket}><input value={v.ticket_no} onChange={set('ticket_no')} className={INPUT} /></Field>}
          <Field label={F.cols.odo}><input value={v.odo} onChange={set('odo')} inputMode="numeric" className={INPUT} /></Field>
          <Field label={F.form.at}><input type="datetime-local" value={v.fuel_at} onChange={set('fuel_at')} className={INPUT} /></Field>
          <Field label={P.ticketLiters}><input value={v.ticket_liters} onChange={set('ticket_liters')} inputMode="decimal" className={INPUT} /></Field>
    </>}
        <label className="col-span-2 flex items-start gap-2 text-sm" title={P.fullTankHint}>
          <input type="checkbox" checked={v.full_tank} disabled={state === 'dismissed'} onChange={(e) => setV({ ...v, full_tank: e.target.checked })}
            className="mt-0.5 h-4 w-4 rounded border-slate-300" />
          <span>{P.fullTank}<span className="block text-[11px] text-slate-500">{P.fullTankHint}</span></span>
        </label>
        <Field label={F.cols.note}><input value={v.note} onChange={set('note')} className={INPUT} /></Field>
      </div>
      {(entry.interval_km != null || entry.l_per_100km != null) && (
        <p className="px-3 pb-3 text-xs text-slate-500">
          {F.cols.km}: <b className="text-slate-700 dark:text-slate-200">{nf.format(entry.interval_km ?? 0)}</b>
          {entry.l_per_100km != null && <> · {F.cols.lPer100}: <b className={entry.warnings.includes('unusual_consumption') ? 'text-rose-600' : 'text-slate-700 dark:text-slate-200'}>{nf.format(entry.l_per_100km)}</b></>}
        </p>
      )}
      {entry.cost_total != null && (
        <p className="px-3 pb-3 text-xs text-slate-500">
          {F.cols.costTotal}: <b className="text-slate-700 dark:text-slate-200">{nf.format(entry.cost_total)}</b>
          {' '}({nf.format(entry.liters ?? 0)} L × {nf.format(entry.unit_price ?? 0)} đ + VAT {nf.format(entry.vat_rate ?? 0)}%)
        </p>
      )}
    </details>

    {/* every message the row was read from */}
    {entry.evidence.length > 0 && (!entry.reconciliation || messages?.some(m => m.msg_type !== 'image')) && (
      <details className="rounded-lg border border-slate-200 px-3 py-2.5 dark:border-slate-800">
        <summary className="cursor-pointer text-sm font-medium">{P.messages} ({entry.evidence.length})</summary>
        {messages === null ? (
          <Loader2 className="w-4 h-4 animate-spin text-slate-400" />
        ) : (
          <ul className="mt-2 space-y-1">
            {messages.filter(m => !entry.reconciliation || m.msg_type !== 'image').map((m) => (
              <li key={m.id} className="flex items-center gap-2 text-xs text-slate-600 dark:text-slate-300">
                {m.msg_type === 'text' ? <span className="max-w-[60%] whitespace-pre-wrap font-medium">{m.content}</span>
                  : <span className="w-24 shrink-0 truncate font-medium">{m.kind_label}</span>}
                {m.engine === 'gemini' && <Sparkles className="w-3 h-3 text-violet-500 shrink-0" aria-label="Gemini" />}
                <span className="flex-1 min-w-0 truncate text-slate-400">{m.sender_name} · {stamp(m.created_at)}{m.recalled_at ? ' · đã thu hồi' : ''}</span>
                {onOpenInZalo && (
                  <button type="button" onClick={() => onOpenInZalo(m.thread_id, m.id, m.created_at, m.account_uid)} title={P.openZalo}
                    className="p-1 rounded text-sky-600 hover:bg-sky-50 dark:hover:bg-sky-950/40"><ExternalLink className="w-3.5 h-3.5" /></button>
                )}
              </li>
            ))}
          </ul>
        )}
      </details>
    )}
    </>
  );
  const legacyEvidence = entry.source === 'manual' ? (
    <p className="text-xs text-slate-500">{P.manualNote}</p>
  ) : entry.source === 'zalo' && !SLOTS.some(slot => pf[slot]) ? (
    <div className="rounded-lg bg-slate-50 p-3 text-sm whitespace-pre-wrap text-slate-700 dark:bg-slate-800 dark:text-slate-200">
      <div className="mb-1 flex items-center gap-1 text-[11px] font-semibold text-slate-500">
        <MessageCircle className="h-3.5 w-3.5 text-sky-500" />{P.textNote}
      </div>
      {entry.raw_text || '—'}
    </div>
  ) : (
    <section className="space-y-2">
      <h4 className="text-sm font-semibold">{F.proofCol}</h4>
      <div className="grid grid-cols-2 gap-3">
        {proofSlots(entry).map(slot => <ProofTile key={slot} slot={slot} entry={entry} onOpen={setBig} />)}
      </div>
    </section>
  );
  return (
    <dialog ref={dialogRef} onKeyDown={onKeyDown} aria-label={entry.truck || F.noTruck} data-testid="fuel-panel"
      onCancel={event => {
        event.preventDefault();
        if (big) setBig(null);
        else onClose();
      }}
      onClick={event => { if (event.target === event.currentTarget) onClose(); }}
      className="fixed inset-0 m-auto max-h-[calc(100dvh-2rem)] w-[calc(100%-2rem)] max-w-6xl flex-col md:h-[min(840px,calc(100dvh-2rem))] overflow-hidden rounded-2xl border border-slate-200 bg-white p-0 text-slate-900 shadow-2xl backdrop:bg-slate-950/55 open:flex dark:border-slate-700 dark:bg-slate-900 dark:text-slate-100">
      {/* header */}
      <div className="shrink-0 border-b border-slate-200 bg-slate-50/80 px-5 py-4 dark:border-slate-800 dark:bg-slate-900">
        <div className="flex items-start gap-2">
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-2">
              <h3 className="text-xl font-semibold tracking-tight text-slate-900 dark:text-slate-50 truncate">{entry.truck || F.noTruck}</h3>
              {category && <span className="px-1.5 rounded text-[10px] font-semibold uppercase bg-slate-100 dark:bg-slate-800 text-slate-500">{category}</span>}
              <StatePill state={state} />
            </div>
            <div className="mt-1.5 flex flex-wrap items-baseline gap-x-2 gap-y-0.5 text-xs text-slate-500">
              {entry.ticket_no && <span className="font-mono font-medium text-slate-700 dark:text-slate-200">{entry.ticket_no}</span>}
              {!entry.reconciliation && <time>{stamp(entry.fuel_at)}</time>}{entry.sender_name && <span>{entry.sender_name}</span>}
            </div>
          </div>
          <button type="button" onClick={onPrev} disabled={!hasPrev} aria-label={P.prev} title={P.prev}
            className="p-1.5 rounded-md text-slate-500 hover:bg-slate-100 dark:hover:bg-slate-800 disabled:opacity-30"><ChevronUp className="w-4 h-4" /></button>
          <button type="button" onClick={onNext} disabled={!hasNext} aria-label={P.next} title={P.next}
            className="p-1.5 rounded-md text-slate-500 hover:bg-slate-100 dark:hover:bg-slate-800 disabled:opacity-30"><ChevronDown className="w-4 h-4" /></button>
          <button type="button" onClick={onClose} aria-label={F.actions.cancel}
            className="p-1.5 rounded-md text-slate-500 hover:bg-slate-100 dark:hover:bg-slate-800"><X className="w-4 h-4" /></button>
        </div>
        {(action || (entry.source === 'zalo_photo' && entry.has_photos !== false)) && (
          <div className="mt-3 flex flex-wrap items-center gap-3 text-xs">
            {action ? <>
              <p className="max-w-2xl">{action === 'delete'
                ? 'Chuyển phiếu vào thùng rác? Bạn có thể khôi phục hoặc đọc lại trong 30 ngày trước khi phiếu bị xóa vĩnh viễn.'
                : 'Đọc lại toàn bộ ảnh của phiếu? Các chỉnh sửa đã lưu trên ảnh vẫn được giữ.'}
                {action === 'reread' && entry.status === 'confirmed' && ' Phiếu sẽ bị loại khỏi thống kê cho đến khi duyệt lại.'}
                {dirty && ' Thay đổi chưa lưu sẽ mất.'}</p>
              <button type="button" disabled={busy} onClick={() => setAction(null)}>{F.actions.cancel}</button>
              <button type="button" disabled={busy || reading} onClick={() => void reset()}
                className="rounded-md bg-slate-800 px-3 py-2 font-semibold text-white disabled:opacity-50 dark:bg-slate-700">
                {action === 'delete' ? 'Xác nhận xóa' : 'Xác nhận đọc lại'}
              </button>
            </> : <button type="button" disabled={busy || reading}
              onClick={() => setAction('reread')} className="flex items-center gap-1.5 rounded-md border px-2.5 py-1.5 font-medium disabled:opacity-50 dark:border-slate-700">
              <RotateCcw className="h-3.5 w-3.5" />{reading ? 'Đang đọc lại…' : 'Đọc lại phiếu và ảnh bảo vệ'}
            </button>}
          </div>
        )}
      </div>

      {entry.reconciliation ? (
        <FuelReconciliation entry={entry} messages={messages} onPreview={setBig}
          onSource={photo => onOpenInZalo?.(photo.thread_id, photo.id, photo.created_at, photo.account_uid)}
          onChanged={items => { setMessages(items); onChanged(false); }}
          warnings={<>
            {entry.reconciliation.app_kind === 'new' && <div className="rounded-lg border border-amber-300 p-3 text-sm">
              <p className="font-semibold">App mới · {entry.manual_created_at ? 'Đã tạo phiếu thủ công' : 'Chưa tạo phiếu thủ công'}</p>
              <p className="my-1 text-xs">Tạo phiếu trên app cũ để đối soát cuối tháng. Thao tác này không duyệt báo cáo.</p>
              <button type="button" disabled={busy} className="mt-1 text-xs font-semibold text-sky-700 dark:text-sky-300"
                onClick={() => void run(() => api.setFuelManualCreatedApi(entry.id, !entry.manual_created_at), F.quick.updated, false)}>
                {entry.manual_created_at ? F.quick.unmark : F.quick.mark}
              </button>
            </div>}
            {warnings}
          </>} editDetails={editDetails} fallbackComparison={comparison} />
      ) : (
        <FuelReviewColumns evidence={legacyEvidence} numbers={<>{comparison}{warnings}{editDetails}</>} />
      )}

      {error && <p role="alert" className="shrink-0 border-t border-rose-200 bg-rose-50 px-5 py-2 text-sm text-rose-800 dark:border-rose-900 dark:bg-rose-950/30 dark:text-rose-300">{error}</p>}
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-t border-slate-200 bg-white px-4 py-3 dark:border-slate-800 dark:bg-slate-900">
        <div className="flex flex-wrap items-center gap-1">
          {state === 'dismissed' ? (
            <button type="button" onClick={() => void restore()} disabled={busy}
              className="h-8 px-2.5 rounded-lg text-xs font-semibold text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 inline-flex items-center gap-1.5">
              <RotateCcw className="w-3.5 h-3.5" />{F.actions.restore}
            </button>
          ) : (
            <button type="button" onClick={() => setAction('delete')} disabled={busy || reading || !!action} title={F.actions.dismiss}
              className="h-8 px-2.5 rounded-lg text-xs font-semibold inline-flex items-center gap-1.5 text-rose-600 hover:bg-rose-50 dark:hover:bg-rose-950/30">
              <Trash2 className="h-3.5 w-3.5" />{P.dismiss}
            </button>
          )}
          {state !== 'dismissed' && (
            <button type="button" onClick={() => void move()} disabled={busy || reading || dirty} title={M.moveHint}
              className="h-8 px-2.5 rounded-lg text-xs font-semibold text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 disabled:opacity-50 inline-flex items-center gap-1.5">
              <OtherIcon className="w-3.5 h-3.5" />{M.move[other]}
            </button>
          )}
          {anchor && onOpenInZalo && (
            <button type="button" onClick={() => onOpenInZalo(anchor.thread_id, anchor.id, anchor.created_at, anchor.account_uid)}
              className="h-8 px-2.5 rounded-lg text-xs font-semibold text-sky-700 dark:text-sky-400 hover:bg-sky-50 dark:hover:bg-sky-950/30 inline-flex items-center gap-1.5">
              <ExternalLink className="w-3.5 h-3.5" />{P.openZalo}
            </button>
          )}
          {state !== 'dismissed' && (entry.thread_id || entry.evidence.length > 0) && (
            <button type="button" onClick={() => setAddFromChat(true)} disabled={busy}
              title={F.attach.fromChatHint}
              className="h-8 px-2.5 rounded-lg text-xs font-semibold text-amber-700 dark:text-amber-400 hover:bg-amber-50 dark:hover:bg-amber-950/30 inline-flex items-center gap-1.5">
              <ImagePlus className="w-3.5 h-3.5" />{F.attach.fromChat}
            </button>
          )}
        </div>
        {dirty && state !== 'dismissed' && <button type="button" disabled={busy} className="text-xs font-semibold text-sky-700"
          onClick={() => void run(() => api.updateFuelEntryApi(entry.id, bodyOf()), 'Đã lưu nháp', false)}>Lưu nháp</button>}
        {state !== 'dismissed' && (state !== 'confirmed' || dirty) && (
          <button type="button" onClick={() => void confirm()} disabled={busy || !canConfirm}
            className={`min-h-9 px-3 rounded-md text-xs font-semibold disabled:cursor-not-allowed disabled:bg-slate-100 disabled:text-slate-500 dark:disabled:bg-slate-800 dark:disabled:text-slate-400 inline-flex items-center justify-center gap-1.5 bg-emerald-600 text-white hover:bg-emerald-700`}>
            {busy ? <Loader2 className="w-4 h-4 animate-spin" /> : <Check className="w-4 h-4" />}
            {!canConfirm ? `Kiểm tra ${entry.product === 'urea' ? 3 : 4} ảnh Bảo vệ` : dirty ? P.saveConfirm : P.confirm}
            {canConfirm && <kbd className="ml-1 px-1 rounded bg-white/20 text-[10px] font-normal">Ctrl+Enter</kbd>}
          </button>
        )}
      </div>

      {addFromChat && (
        // inside the <dialog>: a modal dialog makes everything outside it inert
        <FuelChatPicker entry={entry} onClose={() => setAddFromChat(false)} onAttached={() => onChanged(false)} />
      )}
      {big && (
        <div className="fixed inset-0 z-[200] bg-black/80 flex items-center justify-center p-6" onClick={() => setBig(null)}>
          <img src={big} alt="" className="max-w-full max-h-full object-contain rounded-lg" />
          <button type="button" autoFocus aria-label={F.actions.cancel} onClick={() => setBig(null)}
            className="absolute top-4 right-4 p-2 rounded-full bg-white/15 text-white hover:bg-white/25"><X className="w-5 h-5" /></button>
        </div>
      )}
    </dialog>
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
  const { F } = useFuelProduct();
  const p = entry.proof[slot];
  const Icon = SLOT_ICON[slot];
  if (!p) {
    return (
      <div data-slot={slot} className="flex min-h-24 items-center justify-center gap-2 rounded-lg border border-dashed border-slate-200 px-2.5 text-slate-500 dark:border-slate-700">
        <Icon className="h-4 w-4 shrink-0" />
        <span className="text-xs">{F.slotMissing[slot]}</span>
      </div>
    );
  }
  const src = proofSrc(p);
  const value = proofValue(slot, p);
  return (
    <button type="button" data-slot={slot} disabled={!src} onClick={() => src && onOpen(src)} title={F.slots[slot]}
      className="group min-w-0 overflow-hidden rounded-lg border border-slate-200 text-left hover:border-sky-500 focus-visible:outline-sky-500 dark:border-slate-700">
      <span className="flex h-36 items-center justify-center overflow-hidden bg-slate-100 sm:h-52 lg:h-64 dark:bg-slate-800">
        {src ? <img src={src} alt={F.slots[slot]} loading="lazy" className="block max-h-full max-w-full object-contain" /> : <Icon className="h-4 w-4" />}
      </span>
      <span className="block min-w-0 px-3 py-2">
        <span className="block text-xs text-slate-500">{F.slots[slot]}</span>
        <span className="block break-words text-xs font-semibold tabular-nums">{value || '—'}</span>
      </span>
    </button>
  );
};
