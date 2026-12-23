// Small pieces of the fuel log screen: number / date formats, the state of a row, and the four proof photos.
import React from 'react';
import { Camera, Gauge, MessageCircle, Pencil, ReceiptText, Truck } from 'lucide-react';
import { useApp } from '../../context/AppContext';
import { fuelEvidenceImageUrl } from '../../services/api';
import { zaloMessageMediaUrl } from '../../services/zaloApi';
import type { FuelEntry, FuelProofPhoto, FuelProofSlot, FuelWarning } from '../../types';

export const nf = new Intl.NumberFormat('vi-VN', { maximumFractionDigits: 2 });
export const num = (v: number | null | undefined) => (v === null || v === undefined ? '' : nf.format(v));
/** '2026-12-03 08:15:00' -> '03/12/2026 08:15' */
export const stamp = (s: string) => (s ? `${s.slice(8, 10)}/${s.slice(5, 7)}/${s.slice(0, 4)} ${s.slice(11, 16)}` : '');
/** '2026-12-03 08:15:00' -> '08:15' */
export const clock = (s: string) => s.slice(11, 16);
export const fold = (s: string) => s.normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/đ/gi, 'd').toLowerCase();
export const plateKey = (s: string) => (s || '').toUpperCase().replace(/[^A-Z0-9]/g, '');

/** Warnings worth reading first: the ticket against the gate, then the log's own checks, then what is missing */
const WARN_ORDER: FuelWarning[] = [
  'liters_mismatch', 'odo_mismatch', 'guard_late', 'duplicate_ticket', 'odo_backwards', 'unusual_consumption', 'recalled',
  'unknown_plate', 'missing_liters', 'missing_plate', 'missing_ticket', 'missing_odo',
];
export const byImportance = (ws: FuelWarning[]) => [...ws].sort((a, b) => WARN_ORDER.indexOf(a) - WARN_ORDER.indexOf(b));

export const SLOTS: FuelProofSlot[] = ['ticket', 'plate', 'pump', 'odo'];
/** The photos a row is asked for. Urea is filled without a ticket: that slot shows only when someone sent one. */
export const proofSlots = (r: Pick<FuelEntry, 'product' | 'proof'>): FuelProofSlot[] =>
  r.product === 'urea' && !r.proof.ticket ? SLOTS.filter((s) => s !== 'ticket') : SLOTS;
export const SLOT_ICON: Record<FuelProofSlot, React.ComponentType<{ className?: string }>> = {
  ticket: ReceiptText, plate: Truck, pump: Camera, odo: Gauge,
};

/** Litres on the ticket against litres pumped. `ok`: nothing to look at (within 1 L, or less than the ticket on a full
 * tank). Null when either figure is missing. Same rule as the backend's liters_mismatch warning. */
export interface LitersGap { ticket: number; pumped: number; diff: number; full: boolean; ok: boolean }
export const litersGap = (r: Pick<FuelEntry, 'liters' | 'ticket_liters' | 'full_tank' | 'proof'>): LitersGap | null => {
  const ticket = r.ticket_liters ?? r.proof?.ticket?.liters ?? null;
  const pumped = r.proof?.pump?.liters ?? r.liters ?? null;
  if (ticket == null || pumped == null) return null;
  const diff = Math.round((pumped - ticket) * 100) / 100;
  const full = !!r.full_tank;
  return { ticket, pumped, diff, full, ok: Math.abs(diff) <= 1 || (full && diff < 0) };
};
/** '−110 L' / '+5 L' / '' when the same */
export const litersDiffText = (g: LitersGap) =>
  Math.abs(g.diff) <= 1 ? '' : `${g.diff > 0 ? '+' : '−'}${nf.format(Math.abs(g.diff))} L`;

export const canConfirmFuel = (entry: FuelEntry) =>
  entry.stage === 'filled' && (!entry.reconciliation || entry.reconciliation.state === 'matched');

/** What a row needs from the user, in the order they are worked through */
export type RowState = 'waiting' | 'review' | 'new' | 'confirmed' | 'dismissed';
export const rowState = (r: FuelEntry): RowState => {
  if (r.status === 'dismissed') return 'dismissed';
  if (r.status === 'confirmed') return 'confirmed';
  if (r.reconciliation && r.reconciliation.state !== 'matched') return r.reconciliation.state;
  if (r.stage === 'waiting' && !r.needs_review) return 'waiting';
  return r.needs_review ? 'review' : 'new';
};
/** Rows already dealt with (checked, or set aside) go below the ones still to check */
export const isChecked = (r: FuelEntry) => { const st = rowState(r); return st === 'confirmed' || st === 'dismissed'; };

export type FuelSortKey = 'at' | 'truck' | 'liters' | 'ticket' | 'odo' | 'lPer100' | 'status';
/** null: the default order (by day, newest first; in each day the rows to check first, then the newest) */
export type FuelSort = { key: FuelSortKey; dir: 'asc' | 'desc' } | null;

/** The status column sorts the rows needing a look first */
const STATE_RANK: Record<string, number> = { review: 0, new: 1, waiting: 2, confirmed: 3, dismissed: 4 };
const sortValue = (r: FuelEntry, key: FuelSortKey): string | number | null => {
  switch (key) {
    case 'at': return r.fuel_at || null;
    case 'truck': return r.truck || null;
    case 'liters': return (r.reconciliation ? r.reconciliation.actual_liters : r.liters) ?? null;
    case 'ticket': return r.ticket_no || null;
    case 'odo': return r.odo ?? null;
    case 'lPer100': return r.l_per_100km ?? null;
    case 'status': { const st = rowState(r); return STATE_RANK[st] ?? 0; }
    default: return null;
  }
};
const newestFirst = (a: FuelEntry, b: FuelEntry) => (b.fuel_at || '').localeCompare(a.fuel_at || '') || b.id - a.id;
const compareValues = (a: string | number, b: string | number) =>
  typeof a === 'number' && typeof b === 'number' ? a - b : String(a).localeCompare(String(b), 'vi', { numeric: true, sensitivity: 'base' });

/** The rows in the order shown. Blank cells always go last, whichever way the column is sorted. */
export const sortFuelRows = (rows: FuelEntry[], sort: FuelSort): FuelEntry[] => {
  const out = [...rows];
  if (!sort) {
    return out.sort((a, b) => b.fuel_at.slice(0, 10).localeCompare(a.fuel_at.slice(0, 10))
      || Number(isChecked(a)) - Number(isChecked(b)) || newestFirst(a, b));
  }
  const sign = sort.dir === 'asc' ? 1 : -1;
  return out.sort((a, b) => {
    const va = sortValue(a, sort.key);
    const vb = sortValue(b, sort.key);
    if (va === null || vb === null) return va === vb ? newestFirst(a, b) : va === null ? 1 : -1;
    return sign * compareValues(va, vb) || newestFirst(a, b);
  });
};

export const STATE_TONE: Record<RowState, string> = {
  waiting: 'bg-sky-50 text-sky-700 ring-sky-200 dark:bg-sky-950/40 dark:text-sky-300 dark:ring-sky-900',
  review: 'bg-amber-50 text-amber-800 ring-amber-200 dark:bg-amber-950/40 dark:text-amber-300 dark:ring-amber-900',
  new: 'bg-slate-50 text-slate-600 ring-slate-200 dark:bg-slate-800 dark:text-slate-300 dark:ring-slate-700',
  confirmed: 'bg-emerald-50 text-emerald-700 ring-emerald-200 dark:bg-emerald-950/40 dark:text-emerald-300 dark:ring-emerald-900',
  dismissed: 'bg-slate-100 text-slate-500 ring-slate-200 dark:bg-slate-800 dark:text-slate-400 dark:ring-slate-700',
};
export const StatePill: React.FC<{ state: RowState }> = ({ state }) => {
  const { t } = useApp();
  return (
    <span className={`inline-flex items-center px-2 h-6 rounded-full text-[11px] font-semibold ring-1 ring-inset whitespace-nowrap ${STATE_TONE[state]}`}>
      {t.fuel.stage[state]}
    </span>
  );
};

export const proofSrc = (p: FuelProofPhoto) =>
  zaloMessageMediaUrl({ id: p.message_id, media_url: p.media_url, archive_status: p.archive_status || null });

/** The value a proof photo stands for, e.g. "400 lít" for the pump */
export const proofValue = (slot: FuelProofSlot, p: FuelProofPhoto): string => {
  if (slot === 'ticket') return [p.ticket_no, p.liters != null ? `${nf.format(p.liters)} L` : ''].filter(Boolean).join(' · ');
  if (slot === 'plate') return p.plate;
  if (slot === 'pump') return p.liters != null ? `${nf.format(p.liters)} L` : '';
  return p.odo != null ? nf.format(p.odo) : '';
};

/** The four proof photos of a row as small squares: a thumbnail where there is one, a dashed box where not. */
export const ProofStrip: React.FC<{ r: FuelEntry }> = ({ r }) => {
  const { t } = useApp();
  const F = t.fuel;
  if (r.source === 'manual') {
    return <span className="inline-flex items-center gap-1 text-xs text-slate-400"><Pencil className="w-3.5 h-3.5" />{F.source.manual}</span>;
  }
  if (r.source === 'zalo' && !SLOTS.some((s) => r.proof[s])) {
    return <span className="inline-flex items-center gap-1 text-xs text-slate-500"><MessageCircle className="w-3.5 h-3.5 text-sky-500" />{F.source.zalo}</span>;
  }
  return (
    <div className="flex items-center gap-1" aria-label={F.panel.messages}>
      {proofSlots(r).map((slot) => {
        const p = r.proof[slot];
        const Icon = SLOT_ICON[slot];
        const label = p ? `${F.slots[slot]}${proofValue(slot, p) ? `: ${proofValue(slot, p)}` : ''}` : F.slotMissing[slot];
        const savedSrc = p ? fuelEvidenceImageUrl(p.message_id) : "";
        const src = p ? proofSrc(p) || savedSrc : savedSrc;
        return p ? (
          <span key={slot} title={label} data-slot={slot}
            className="relative w-8 h-8 rounded-md overflow-hidden ring-1 ring-slate-200 dark:ring-slate-700 bg-slate-100 dark:bg-slate-800">
            <img key={src} src={src} alt={label} loading="lazy" className="w-full h-full object-cover"
              onError={({ currentTarget }) => {
                if (currentTarget.getAttribute('src') !== savedSrc) currentTarget.src = savedSrc;
                else currentTarget.style.visibility = 'hidden';
              }} />
            <span className="absolute bottom-0 right-0 p-0.5 rounded-tl bg-white/90 dark:bg-slate-900/90"><Icon className="w-2.5 h-2.5 text-emerald-600" /></span>
          </span>
        ) : (
          <span key={slot} title={label} data-slot={slot} data-missing="true"
            className="w-8 h-8 rounded-md border border-dashed border-slate-300 dark:border-slate-600 flex items-center justify-center">
            <Icon className="w-3.5 h-3.5 text-slate-300 dark:text-slate-600" />
          </span>
        );
      })}
    </div>
  );
};

export function FuelReviewColumns({ evidence, numbers }: { evidence: React.ReactNode; numbers: React.ReactNode }) {
  return (
    <div className="min-h-0 flex-1 overflow-y-auto md:grid md:grid-cols-[minmax(0,1.65fr)_minmax(0,1fr)] md:overflow-hidden">
      <div className="min-h-0 min-w-0 space-y-4 px-5 py-4 md:overflow-y-auto md:overscroll-contain">{evidence}</div>
      <div className="min-h-0 min-w-0 space-y-4 border-t border-slate-200 bg-slate-50/60 px-4 py-4 md:overflow-y-auto md:overscroll-contain md:border-l md:border-t-0 dark:border-slate-800 dark:bg-slate-950/25">{numbers}</div>
    </div>
  );
}
