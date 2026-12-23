/** Attaching a Zalo message in no ticket yet to a fuel ticket by hand (POST /fuel/entries/{id}/evidence/{message_id}):
 * - FuelEntryPicker: from a message's right-click menu, pick the ticket (search by truck / ticket code, nearest in time first).
 * - FuelChatPicker: from a ticket's review panel ("Thêm ảnh từ chat"), pick photos / texts sent around the fill. */
import React, { useEffect, useMemo, useState } from 'react';
import { Check, Image as ImageIcon, Loader2, MessageSquare, Search, X } from 'lucide-react';
import { useApp } from '../../context/AppContext';
import { useToastActions } from '../../context/ToastContext';
import * as api from '../../services/api';
import { zaloMessageMediaUrl } from '../../services/zaloApi';
import type { FuelAttachCandidate, FuelEntry, FuelProduct } from '../../types';
import { apiError, fold } from './fleetUtils';
import { FuelProductContext, PRODUCT_ICON, useFuelProduct } from './fuelProduct';

/** 'YYYY-MM-DD HH:MM:SS' (Vietnam wall clock) -> ms; only differences are used, so the zone does not matter. */
const ms = (at: string) => {
  const v = Date.parse(String(at || '').slice(0, 19).replace(' ', 'T') + 'Z');
  return Number.isNaN(v) ? NaN : v;
};

/** The day `days` before / after the date of `at`, as 'YYYY-MM-DD'. */
export const shiftDay = (at: string, days: number): string => {
  const base = ms(String(at || '').slice(0, 10) + ' 00:00:00');
  if (Number.isNaN(base)) return '';
  return new Date(base + days * 86_400_000).toISOString().slice(0, 10);
};

const codeKey = (v: unknown) => fold(v).replace(/[^a-z0-9]/g, '');

/** Tickets matching the search (every word in the truck, plate or ticket code; dots and dashes ignored), nearest to
 * `at` first. Dismissed tickets are left out. */
export const rankFuelEntries = (entries: FuelEntry[], at: string, query: string): FuelEntry[] => {
  const words = fold(query).split(/\s+/).filter(Boolean);
  const when = ms(at);
  const gap = (e: FuelEntry) => (Number.isNaN(when) || Number.isNaN(ms(e.fuel_at)) ? Infinity : Math.abs(ms(e.fuel_at) - when));
  return entries
    .filter((e) => e.status !== 'dismissed')
    .filter((e) => {
      if (!words.length) return true;
      const text = fold([e.truck, e.plate, e.ticket_no].join(' '));
      const codes = codeKey([e.truck, e.plate, e.ticket_no].join(''));
      return words.every((w) => text.includes(w) || (!!codeKey(w) && codes.includes(codeKey(w))));
    })
    .sort((a, b) => gap(a) - gap(b) || b.id - a.id);
};

const nf = (n: number | null | undefined) => (n == null ? '—' : n.toLocaleString('vi-VN'));
const hm = (at: string) => `${at.slice(8, 10)}/${at.slice(5, 7)} ${at.slice(11, 16)}`;

const Shell: React.FC<{ title: string; onClose: () => void; children: React.ReactNode; hint?: string }> = ({ title, onClose, children, hint }) => {
  const { F, Icon } = useFuelProduct();
  // Keys stay here: inside the fuel review panel (a modal <dialog>) Escape would close the panel, ↑ ↓ change ticket.
  const onKeyDown = (e: React.KeyboardEvent) => {
    e.stopPropagation();
    if (e.key === 'Escape') {
      e.preventDefault();
      onClose();
    }
  };
  return (
    <div className="fixed inset-0 z-[60] flex items-center justify-center bg-slate-900/40 p-4" onKeyDown={onKeyDown}
      onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div role="dialog" aria-modal="true" aria-label={title}
        className="w-full max-w-md max-h-[80vh] flex flex-col rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 shadow-2xl">
        <div className="flex items-center justify-between px-4 py-3 border-b border-slate-100 dark:border-slate-800">
          <div>
            <h3 className="text-sm font-semibold text-slate-800 dark:text-slate-100 flex items-center gap-1.5">
              <Icon className="w-4 h-4 text-amber-500" />{title}
            </h3>
            {hint && <p className="text-xs text-slate-500 mt-0.5">{hint}</p>}
          </div>
          <button type="button" autoFocus onClick={onClose} aria-label={F.attach.close} className="p-1 rounded hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer">
            <X className="w-4 h-4" />
          </button>
        </div>
        {children}
      </div>
    </div>
  );
};

interface PickerProps {
  message: { id: number; created_at: string; content?: string };
  onClose: () => void;
  onAttached?: (entryId: number) => void;
}

/** Pick the fuel or urea ticket a chat message goes into. */
export const FuelEntryPicker: React.FC<PickerProps> = (props) => {
  const { t } = useApp();
  const [product, setProduct] = useState<FuelProduct>(/(^|[^a-z])(ure|urea|adblue)(?![a-z])/.test(fold(props.message.content)) ? 'urea' : 'diesel');
  return (
    <FuelProductContext.Provider value={product}>
      <EntryPicker key={product} {...props} tabs={(
        <div role="group" className="mb-2 inline-flex rounded-lg bg-slate-100 p-0.5 dark:bg-slate-800">
          {(['diesel', 'urea'] as const).map((p) => {
            const Icon = PRODUCT_ICON[p];
            return (
              <button key={p} type="button" aria-pressed={product === p} onClick={() => setProduct(p)}
                className={`inline-flex items-center gap-1 rounded-md px-2.5 py-1 text-xs font-semibold ${product === p
                  ? 'bg-white text-sky-700 shadow-sm dark:bg-slate-700 dark:text-sky-300' : 'text-slate-600 dark:text-slate-300'}`}>
                <Icon className="h-3.5 w-3.5" />{p === 'urea' ? t.tabs.urea : t.tabs.fuel}
              </button>
            );
          })}
        </div>
      )} />
    </FuelProductContext.Provider>
  );
};

const EntryPicker: React.FC<PickerProps & { tabs: React.ReactNode }> = ({ message, onClose, onAttached, tabs }) => {
  const { F, scope } = useFuelProduct();
  const A = F.attach;
  const { addToast } = useToastActions();
  const [entries, setEntries] = useState<FuelEntry[] | null>(null);
  const [query, setQuery] = useState('');
  const [busy, setBusy] = useState<number | null>(null);
  const [error, setError] = useState('');

  useEffect(() => {
    let alive = true;
    api.getFuelEntriesApi({ ...scope, date_from: shiftDay(message.created_at, -2), date_to: shiftDay(message.created_at, 2), view: 'all' })
      .then((r) => alive && setEntries(r.items))
      .catch((e) => {
        if (!alive) return;
        setEntries([]);
        setError(apiError(e, A.failed));
      });
    return () => { alive = false; };
  }, [message.created_at, A.failed, scope]);

  const near = useMemo(() => rankFuelEntries(entries || [], message.created_at, query), [entries, message.created_at, query]);
  // a search with nothing near the message looks through the whole log (an older ticket), still nearest first
  const [far, setFar] = useState<{ q: string; items: FuelEntry[] } | null>(null);
  const wide = entries !== null && !near.length && query.trim().length >= 2;
  useEffect(() => {
    if (!wide) return undefined;
    let alive = true;
    const q = query.trim();
    const timer = window.setTimeout(() => {
      api.getFuelEntriesApi({ ...scope, q, view: 'all' }).then((r) => alive && setFar({ q, items: r.items })).catch(() => {});
    }, 300);
    return () => {
      alive = false;
      window.clearTimeout(timer);
    };
  }, [wide, query, scope]);
  const shown = (wide && far?.q === query.trim() ? rankFuelEntries(far.items, message.created_at, query) : near).slice(0, 50);

  const attach = async (entry: FuelEntry) => {
    setBusy(entry.id);
    setError('');
    try {
      const r = await api.attachFuelEvidenceApi(entry.id, message.id);
      addToast(r.reading ? A.reading : A.done, 'success');
      onAttached?.(entry.id);
      onClose();
    } catch (e) {
      setError(apiError(e, A.failed));
    } finally {
      setBusy(null);
    }
  };

  return (
    <Shell title={A.title} onClose={onClose}>
      <div className="px-4 pt-3">
        {tabs}
        <label className="relative block">
          <Search className="w-4 h-4 absolute left-2.5 top-2.5 text-slate-400" />
          <input autoFocus value={query} onChange={(e) => setQuery(e.target.value)} placeholder={A.search} aria-label={A.search}
            className="w-full h-9 pl-8 pr-2.5 text-sm rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 focus:outline-none focus:ring-2 focus:ring-primary-500/40" />
        </label>
        {error && <p role="alert" className="mt-2 text-xs text-rose-600">{error}</p>}
      </div>
      <ul className="flex-1 overflow-y-auto p-2 space-y-1" aria-label={A.title}>
        {entries === null && <li className="p-3 text-xs text-slate-500 flex items-center gap-1.5"><Loader2 className="w-3.5 h-3.5 animate-spin" />{A.loading}</li>}
        {entries !== null && !shown.length && <li className="p-3 text-xs text-slate-500">{A.empty}</li>}
        {shown.map((e) => (
          <li key={e.id}>
            <button type="button" disabled={busy !== null} onClick={() => void attach(e)} data-entry={e.id}
              className="w-full text-left rounded-lg px-3 py-2 hover:bg-slate-100 dark:hover:bg-slate-800 disabled:opacity-50 cursor-pointer">
              <div className="flex items-center justify-between gap-2 text-sm">
                <span className="font-semibold text-slate-800 dark:text-slate-100">{e.truck || e.plate || '—'}</span>
                <span className="text-xs text-slate-500">{hm(e.fuel_at)}</span>
              </div>
              <div className="flex items-center gap-2 text-xs text-slate-500">
                <span>#{e.id}</span>
                {e.ticket_no && <span className="font-mono">{e.ticket_no}</span>}
                <span>{nf(e.liters)} L</span>
                {e.status === 'confirmed' && <span className="text-emerald-600 flex items-center gap-0.5"><Check className="w-3 h-3" />{A.approved}</span>}
                {busy === e.id && <Loader2 className="w-3 h-3 animate-spin" />}
              </div>
            </button>
          </li>
        ))}
      </ul>
    </Shell>
  );
};

/** Pick photos / texts sent around a ticket's fill to add to it ("Thêm ảnh từ chat"). */
export const FuelChatPicker: React.FC<{
  entry: FuelEntry;
  onClose: () => void;
  onAttached?: () => void;
}> = ({ entry, onClose, onAttached }) => {
  const { F } = useFuelProduct();
  const A = F.attach;
  const { addToast } = useToastActions();
  const [items, setItems] = useState<FuelAttachCandidate[] | null>(null);
  const [busy, setBusy] = useState<number | null>(null);
  const [error, setError] = useState('');

  useEffect(() => {
    let alive = true;
    api.getFuelAttachCandidatesApi(entry.id)
      .then((r) => alive && setItems(r))
      .catch((e) => {
        if (!alive) return;
        setItems([]);
        setError(apiError(e, A.failed));
      });
    return () => { alive = false; };
  }, [entry.id, A.failed]);

  const attach = async (m: FuelAttachCandidate) => {
    setBusy(m.id);
    setError('');
    try {
      const r = await api.attachFuelEvidenceApi(entry.id, m.id);
      addToast(r.reading ? A.reading : A.done, 'success');
      setItems((rows) => (rows || []).filter((x) => x.id !== m.id));
      onAttached?.();
    } catch (e) {
      setError(apiError(e, A.failed));
    } finally {
      setBusy(null);
    }
  };

  return (
    <Shell title={A.fromChatTitle} hint={A.fromChatHint} onClose={onClose}>
      {error && <p role="alert" className="px-4 pt-2 text-xs text-rose-600">{error}</p>}
      <ul className="flex-1 overflow-y-auto p-2 space-y-1" aria-label={A.fromChatTitle}>
        {items === null && <li className="p-3 text-xs text-slate-500 flex items-center gap-1.5"><Loader2 className="w-3.5 h-3.5 animate-spin" />{A.loading}</li>}
        {items !== null && !items.length && <li className="p-3 text-xs text-slate-500">{A.noCandidates}</li>}
        {(items || []).map((m) => (
          <li key={m.id} data-message={m.id} className="flex items-center gap-2 rounded-lg px-2 py-1.5 hover:bg-slate-50 dark:hover:bg-slate-800/60">
            {m.msg_type === 'image'
              ? <img src={zaloMessageMediaUrl({ ...m, archive_status: m.archive_status || null })} alt="" className="w-14 h-14 object-cover rounded border border-slate-200 dark:border-slate-700" />
              : <MessageSquare className="w-5 h-5 mx-4 text-slate-400 shrink-0" />}
            <div className="flex-1 min-w-0">
              <div className="text-xs text-slate-500">{m.sender_name} · {hm(m.created_at)}</div>
              <div className="text-sm text-slate-700 dark:text-slate-200 truncate">
                {m.msg_type === 'image' ? <span className="inline-flex items-center gap-1"><ImageIcon className="w-3.5 h-3.5" />{m.content || ''}</span> : m.content}
              </div>
            </div>
            <button type="button" disabled={busy !== null} onClick={() => void attach(m)}
              className="shrink-0 h-8 px-3 text-xs font-semibold rounded-lg bg-amber-500 text-white hover:bg-amber-600 disabled:opacity-50 cursor-pointer">
              {busy === m.id ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : A.attach}
            </button>
          </li>
        ))}
      </ul>
    </Shell>
  );
};
