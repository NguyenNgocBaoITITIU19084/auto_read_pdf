import React, { useEffect, useMemo, useRef, useState } from 'react';
import { AlertTriangle, Loader2, X } from 'lucide-react';
import { ZaloPcDryRun, ZaloPcImportStats, ZaloPcScan } from '../../types';
import {
  cancelZaloPcImportApi, dryRunZaloPcApi, getZaloPcImportApi, resumeZaloPcImportApi, scanZaloPcApi, startZaloPcImportApi,
} from '../../services/api';
import { useApp } from '../../context/AppContext';
import { tf } from '../../services/i18nFormat';
import { sizeText } from './StorageCard';

type Step = 'pick' | 'choose' | 'check' | 'run';

const DEFAULT_ROOT = 'D:\\Zalo Data';

const errText = (e: any): string => e?.response?.data?.detail || e?.message || '';

interface Props {
  open: boolean;
  onClose: () => void;
  onStarted: () => void;
}

/** Four steps: pick Zalo PC's folder → choose chats → check (dry run) → run in the background. */
export const ZaloPcImportModal: React.FC<Props> = ({ open, onClose, onStarted }) => {
  const { t, addToast } = useApp();
  const s = t.dashboard.storage;
  const dyn = s as unknown as Record<string, string>;
  const electronAPI = typeof window !== 'undefined' ? window.electronAPI : undefined;

  const [step, setStep] = useState<Step>('pick');
  const [root, setRoot] = useState('');
  const [scan, setScan] = useState<ZaloPcScan | null>(null);
  const [busy, setBusy] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const [error, setError] = useState('');
  const [query, setQuery] = useState('');
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [withDocs, setWithDocs] = useState(false);
  const [dry, setDry] = useState<ZaloPcDryRun | null>(null);
  const [stats, setStats] = useState<ZaloPcImportStats | null>(null);
  // The backend remembers the folder of the last successful scan
  const [savedRoot, setSavedRoot] = useState('');
  const alive = useRef(true);

  useEffect(() => {
    alive.current = true;
    return () => { alive.current = false; };
  }, []);

  useEffect(() => {
    if (!open) return undefined;
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape' && !busy) onClose(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, onClose, busy]);

  // Reopening while a job is running or paused goes straight to its progress
  useEffect(() => {
    if (!open) return;
    getZaloPcImportApi().then((cur) => {
      if (!alive.current || !cur) return;
      setSavedRoot(cur.saved_root || '');
      if (cur.state !== 'running' && cur.state !== 'paused') return;
      setStats(cur);
      setStep((prev) => (prev === 'pick' ? 'run' : prev));
    }).catch(() => undefined);
  }, [open]);

  const running = step === 'run' && (stats?.state === 'running' || stats?.state === 'paused');
  useEffect(() => {
    if (!open || !running) return undefined;
    const id = window.setInterval(async () => {
      try {
        const next = await getZaloPcImportApi();
        if (alive.current) setStats(next);
      } catch {
        /* keep the last numbers; the next tick tries again */
      }
    }, 2000);
    return () => window.clearInterval(id);
  }, [open, running]);

  const decoderOk = scan?.decoder_ok ?? true;
  const folders = useMemo(() => (scan ? scan.chats.filter((c) => selected.has(c.folder)).map((c) => c.folder) : []), [scan, selected]);
  const selectedBytes = useMemo(
    () => (scan ? scan.chats.filter((c) => selected.has(c.folder)).reduce((n, c) => n + c.bytes, 0) : 0),
    [scan, selected],
  );
  const visible = useMemo(() => {
    const q = query.trim().toLowerCase();
    return (scan?.chats ?? []).filter((c) => !q || c.name.toLowerCase().includes(q) || c.thread_id.includes(q));
  }, [scan, query]);

  if (!open) return null;

  const scanFolder = async (folder: string) => {
    setError('');
    setRoot(folder);
    setBusy(true);
    try {
      const result = await scanZaloPcApi(folder);
      setSavedRoot(folder);
      setScan(result);
      setSelected(new Set());
      setWithDocs(false);
      setStep('choose');
    } catch (e: any) {
      setError(errText(e) || t.common.error);
    } finally {
      setBusy(false);
    }
  };

  const pickFolder = async () => {
    if (!electronAPI?.selectFolder) return;
    setError('');
    const picked = await electronAPI.selectFolder(savedRoot || DEFAULT_ROOT).catch(() => null);
    if (picked) await scanFolder(picked);
  };

  const toggle =(folder: string) => setSelected((prev) => {
    const next = new Set(prev);
    if (next.has(folder)) next.delete(folder); else next.add(folder);
    return next;
  });

  const check = async () => {
    setBusy(true);
    setError('');
    try {
      setDry(await dryRunZaloPcApi(root, folders, withDocs));
      setStep('check');
    } catch (e: any) {
      setError(errText(e) || t.common.error);
    } finally {
      setBusy(false);
    }
  };

  const start = async () => {
    setBusy(true);
    setError('');
    try {
      setStats(await startZaloPcImportApi(root, folders, withDocs));
      setStep('run');
      onStarted();
      addToast(s.pcImportStarted, 'success');
    } catch (e: any) {
      setError(errText(e) || t.common.error);
    } finally {
      setBusy(false);
    }
  };

  const cancel = async () => {
    if (cancelling) return;
    setCancelling(true);
    try {
      setStats(await cancelZaloPcImportApi());
    } catch (e: any) {
      setError(errText(e) || t.common.error);
    } finally {
      setCancelling(false);
    }
  };

  const retry = async () => {
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      setStats(await resumeZaloPcImportApi());
    } catch (e: any) {
      setError(errText(e) || t.common.error);
    } finally {
      setBusy(false);
    }
  };

  const notEnough = !!dry && dry.free_bytes !== null && dry.need_bytes > dry.free_bytes;
  const btn = 'px-3 py-1.5 rounded-md text-xs font-semibold disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer';
  const primary = `${btn} bg-primary-600 text-white hover:bg-primary-700`;
  const secondary = `${btn} border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800`;

  const body = () => {
    if (step === 'pick') {
      return (
        <div className="space-y-3">
          <p className="text-xs text-slate-600 dark:text-slate-300">{s.pcImportPickHint}</p>
          {electronAPI?.platform !== 'win32' && (
            <p className="text-[11px] text-amber-600 dark:text-amber-400">{s.pcImportWindowsNote}</p>
          )}
          {busy ? (
            <span className="flex items-center gap-1 text-xs text-slate-600 dark:text-slate-300">
              <Loader2 className="w-3 h-3 animate-spin" />{s.pcImportScanning}
            </span>
          ) : savedRoot ? (
            <div className="space-y-2">
              <p className="text-xs text-slate-600 dark:text-slate-300">
                {s.pcImportSavedFolder}{' '}
                <span className="font-mono font-semibold text-slate-800 dark:text-slate-100 break-all">{savedRoot}</span>
              </p>
              <div className="flex flex-wrap gap-2">
                <button type="button" className={primary} onClick={() => void scanFolder(savedRoot)}>{s.pcImportUseSaved}</button>
                <button type="button" className={secondary} onClick={() => void pickFolder()} disabled={!electronAPI?.selectFolder}>
                  {s.pcImportPickOther}
                </button>
              </div>
            </div>
          ) : (
            <button type="button" className={primary} onClick={() => void pickFolder()} disabled={!electronAPI?.selectFolder}>
              {s.pcImportPick}
            </button>
          )}
        </div>
      );
    }
    if (step === 'choose' && scan) {
      return (
        <div className="space-y-2">
          {!decoderOk && (
            <div className="flex items-start gap-1 text-[11px] font-semibold text-amber-600 dark:text-amber-400">
              <AlertTriangle className="w-3 h-3 shrink-0 mt-0.5" />
              <span>{s.pcImportNoDecoder}</span>
            </div>
          )}
          <div className="flex items-center gap-2">
            <input
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder={s.pcImportSearch}
              className="flex-1 min-w-0 px-2 py-1 text-xs rounded-md border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900"
            />
            <button type="button" className={secondary} disabled={!decoderOk}
              onClick={() => setSelected((prev) => new Set([...prev, ...visible.map((c) => c.folder)]))}>{s.pcImportSelectAll}</button>
            <button type="button" className={secondary} onClick={() => setSelected(new Set())}>{s.pcImportSelectNone}</button>
          </div>
          <div className="max-h-64 overflow-y-auto divide-y divide-slate-100 dark:divide-slate-800/60 border border-slate-100 dark:border-slate-800 rounded-md">
            {visible.map((c) => (
              <label key={c.folder} className="flex items-center gap-2 px-2 py-1 text-xs cursor-pointer">
                <input type="checkbox" aria-label={c.name} disabled={!decoderOk}
                  checked={selected.has(c.folder)} onChange={() => toggle(c.folder)} />
                <span className="min-w-0 flex-1 truncate text-slate-700 dark:text-slate-200">{c.name}</span>
                {c.is_group && (
                  <span className="shrink-0 px-1 rounded bg-slate-100 dark:bg-slate-800 text-[10px] text-slate-500">{s.pcImportGroup}</span>
                )}
                <span className="shrink-0 text-[10px] text-slate-400 tabular-nums">
                  {tf(s.pcImportPhotos, { n: c.photos })} · {sizeText(c.bytes)}
                  {c.saved > 0 && ` · ${tf(s.pcImportSaved, { n: c.saved })}`}
                </span>
              </label>
            ))}
          </div>
          <label className="flex items-center gap-2 text-xs cursor-pointer">
            <input type="checkbox" aria-label={tf(s.pcImportDocuments, { n: scan.documents.count })}
              disabled={scan.documents.count === 0}
              checked={withDocs} onChange={(e) => setWithDocs(e.target.checked)} />
            <span className="text-slate-700 dark:text-slate-200">
              {tf(s.pcImportDocuments, { n: scan.documents.count })} · {sizeText(scan.documents.bytes)}
            </span>
          </label>
          <div className="flex items-center justify-between pt-1">
            <span className="text-xs font-semibold text-slate-700 dark:text-slate-200">
              {tf(s.pcImportTotal, { n: folders.length, size: sizeText(selectedBytes) })}
            </span>
            <button type="button" className={primary} onClick={() => void check()}
              disabled={busy || (folders.length === 0 && !withDocs)}>
              {busy ? s.pcImportChecking : s.pcImportCheck}
            </button>
          </div>
        </div>
      );
    }
    if (step === 'check' && dry) {
      return (
        <div className="space-y-2 text-xs text-slate-700 dark:text-slate-200">
          <div>{tf(s.pcImportMatched, { n: dry.matched })}</div>
          <div>{tf(s.pcImportPlaceholders, { n: dry.placeholders })}</div>
          <div>{tf(s.pcImportAlreadySaved, { n: dry.already_saved })}</div>
          {withDocs && (
            <>
              <div>{tf(s.pcImportDocsMatched, { n: dry.documents_matched })}</div>
              <div>{tf(s.pcImportDocsUnmatched, { n: dry.documents_unmatched })}</div>
            </>
          )}
          <div className="font-semibold">
            {tf(s.pcImportNeed, { need: sizeText(dry.need_bytes), free: dry.free_bytes === null ? '?' : sizeText(dry.free_bytes) })}
          </div>
          {notEnough && (
            <div className="flex items-center gap-1 font-semibold text-rose-600 dark:text-rose-400">
              <AlertTriangle className="w-3 h-3 shrink-0" />
              <span>{s.pcImportNotEnough}</span>
            </div>
          )}
          <div className="flex justify-end gap-2 pt-1">
            <button type="button" className={secondary} onClick={() => { setError(''); setStep('choose'); }}>{s.pcImportBack}</button>
            <button type="button" className={primary} onClick={() => void start()} disabled={busy || notEnough}>{s.pcImportStart}</button>
          </div>
        </div>
      );
    }
    if (step === 'run' && stats) {
      const pct = stats.total > 0 ? Math.min(100, Math.round((stats.done / stats.total) * 100)) : 0;
      return (
        <div className="space-y-2 text-xs text-slate-700 dark:text-slate-200">
          <div className="flex items-center justify-between">
            <span className="font-semibold">{dyn[`pcImportState_${stats.state}`] ?? stats.state}</span>
            <span className="tabular-nums">{tf(s.pcImportProgressLabel, { done: stats.done, total: stats.total })}</span>
          </div>
          <div role="progressbar" aria-valuenow={stats.done} aria-valuemin={0} aria-valuemax={stats.total}
            className="h-1.5 rounded-full bg-slate-100 dark:bg-slate-800 overflow-hidden">
            <div className="h-full bg-primary-500" style={{ width: `${pct}%` }} />
          </div>
          {stats.current && <div className="text-[11px] text-slate-500 truncate">{stats.current}</div>}
          <ul className="text-[11px] text-slate-500 space-y-0.5">
            {Object.entries(stats.counts).filter(([, n]) => n > 0).map(([k, n]) => (
              <li key={k}>{dyn[`pcImportCount_${k}`] ?? k}: {n}</li>
            ))}
          </ul>
          {stats.error && (
            <div className="flex items-center gap-1 font-semibold text-rose-600 dark:text-rose-400">
              <AlertTriangle className="w-3 h-3 shrink-0" />
              <span>{stats.error}</span>
            </div>
          )}
          <p className="text-[10px] text-slate-400">{s.pcImportCloseHint}</p>
          <div className="flex justify-end gap-2 pt-1">
            {stats.state === 'paused' && (
              <button type="button" className={secondary} onClick={() => void retry()} disabled={busy}>{s.pcImportRetry}</button>
            )}
            {(stats.state === 'running' || stats.state === 'paused') && (
              <button type="button" className={secondary} onClick={() => void cancel()} disabled={cancelling}>{s.pcImportCancel}</button>
            )}
            <button type="button" className={primary} onClick={onClose}>{s.pcImportClose}</button>
          </div>
        </div>
      );
    }
    return null;
  };

  return (
    <div className="fixed inset-0 z-50 bg-black/50 flex items-center justify-center p-4"
      onMouseDown={(e) => { if (e.target === e.currentTarget && step !== 'run' && !busy) onClose(); }}>
      <div role="dialog" aria-modal="true" aria-label={s.pcImportTitle}
        className="w-full max-w-lg bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl shadow-xl p-4 space-y-3">
        <div className="flex items-center justify-between">
          <h3 className="text-sm font-bold text-slate-900 dark:text-slate-100">{s.pcImportTitle}</h3>
          <button type="button" onClick={onClose} aria-label={s.pcImportClose}
            className="p-1 rounded-md text-slate-500 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer">
            <X className="w-4 h-4" />
          </button>
        </div>
        {body()}
        {error && <p className="text-[11px] font-semibold text-rose-600 dark:text-rose-400">{error}</p>}
      </div>
    </div>
  );
};
