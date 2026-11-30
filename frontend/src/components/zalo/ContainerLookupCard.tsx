// Floating card that looks containers up on ePort from the Zalo chat (text selected in a message).
// Same search as the Container tab (results are saved to the active collection); SP-ITC asks for its code here.
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { AlertTriangle, Container as ContainerIcon, CornerDownLeft, RefreshCw, Search, X } from 'lucide-react';
import { useApp } from '../../context/AppContext';
import { getSpItcCaptchaApi, searchContainersApi, type SpItcCaptchaResponse } from '../../services/api';
import {
  checkDigitOk,
  containerResultText,
  extractContainerNos,
  latestByContainer,
  type ContainerEventSummary,
} from './containerLookup';

const SITES = ['CTL', 'GNL', 'THP', 'CMS', 'IST', 'TNT', 'ITC'] as const;
const fill = (tpl: string, vars: Record<string, string | number>) =>
  tpl.replace(/\{(\w+)\}/g, (_, k) => String(vars[k] ?? ''));

export const ContainerLookupCard: React.FC<{
  initialQuery: string;
  x: number;
  y: number;
  /** Puts result lines into the message box (no button when absent). */
  onInsert?: (text: string) => void;
  onClose: () => void;
}> = ({ initialQuery, x, y, onInsert, onClose }) => {
  const { t, activeCollection } = useApp();
  const tc = t.zaloCont;
  const cols = t.container.columns as Record<string, string>;
  const [site, setSite] = useState<string>(() => {
    try {
      return localStorage.getItem('last_container_site_id') || 'CTL';
    } catch {
      return 'CTL';
    }
  });
  const [query, setQuery] = useState(initialQuery);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  const [results, setResults] = useState<ContainerEventSummary[]>([]);
  const [captcha, setCaptcha] = useState<SpItcCaptchaResponse | null>(null);
  const [captchaCode, setCaptchaCode] = useState('');
  const [captchaLoading, setCaptchaLoading] = useState(false);
  const ref = useRef<HTMLDivElement | null>(null);
  const isItc = site === 'ITC';

  useEffect(() => {
    const close = (e: MouseEvent) => {
      if (!ref.current?.contains(e.target as Node)) onClose();
    };
    const esc = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    window.addEventListener('mousedown', close);
    window.addEventListener('keydown', esc);
    return () => {
      window.removeEventListener('mousedown', close);
      window.removeEventListener('keydown', esc);
    };
  }, [onClose]);

  const loadCaptcha = useCallback(async () => {
    setCaptchaLoading(true);
    setCaptchaCode('');
    try {
      setCaptcha(await getSpItcCaptchaApi());
    } catch (e: any) {
      setCaptcha(null);
      setError(fill(tc.failed, { error: e?.response?.data?.detail || e?.message || String(e) }));
    } finally {
      setCaptchaLoading(false);
    }
  }, [tc.failed]);

  useEffect(() => {
    if (isItc && !captcha && !captchaLoading) void loadCaptcha();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isItc]);

  const search = async (e?: React.FormEvent) => {
    e?.preventDefault();
    const nos = query.trim();
    if (!nos || loading) return;
    if (!activeCollection) {
      setError(tc.noCollection);
      return;
    }
    if (isItc && (!captcha || !captchaCode.trim())) return;
    setLoading(true);
    setError('');
    setMessage('');
    try {
      try {
        localStorage.setItem('last_container_site_id', site);
      } catch {
        // per-viewer convenience only
      }
      const res = await searchContainersApi(
        activeCollection.id,
        site,
        nos,
        false,
        false,
        isItc ? captchaCode.trim() : undefined,
        isItc ? captcha?.session_id : undefined
      );
      const found = latestByContainer(Array.isArray(res?.items) ? res.items : []).map((r) => ({ ...r, site_id: r.site_id || site }));
      setResults((prev) => {
        const keep = prev.filter((p) => !found.some((f) => f.containerno === p.containerno));
        return [...found, ...keep];
      });
      const remaining: string[] = isItc && Array.isArray(res?.remaining) ? res.remaining : [];
      if (remaining.length > 0) {
        setQuery(remaining.join(', '));
        setCaptcha(res.next_captcha || null);
        setCaptchaCode('');
        if (!res.next_captcha) void loadCaptcha();
        setMessage(fill(tc.captchaNext, { n: remaining.length }));
      } else {
        if (isItc) {
          setCaptcha(null);
          setCaptchaCode('');
          void loadCaptcha();
        }
        if (found.length === 0) setMessage(res?.message || tc.notFound);
      }
    } catch (err: any) {
      setError(fill(tc.failed, { error: err?.response?.data?.detail || err?.message || String(err) }));
      if (isItc) void loadCaptcha();
    } finally {
      setLoading(false);
    }
  };

  // look up right away when the selection holds container numbers (not for SP-ITC: it needs its code first)
  useEffect(() => {
    if (!isItc && extractContainerNos(initialQuery).length > 0) void search();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const badNos = extractContainerNos(query).filter((n) => !checkDigitOk(n));
  const cell = (label: string, value: string) =>
    value ? (
      <div className="min-w-0">
        <div className="text-[9px] uppercase tracking-wide text-slate-400 truncate">{label}</div>
        <div className="text-[11px] font-medium text-slate-700 dark:text-slate-200 truncate" title={value}>
          {value}
        </div>
      </div>
    ) : null;

  return (
    <div
      ref={ref}
      role="dialog"
      aria-label={tc.title}
      style={{ left: Math.max(8, Math.min(x, window.innerWidth - 400)), top: Math.max(8, Math.min(y, window.innerHeight - 460)) }}
      className="fixed z-50 w-[380px] max-h-[440px] flex flex-col rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 shadow-2xl"
    >
      <div className="px-3 py-2 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between">
        <span className="inline-flex items-center gap-1.5 text-xs font-bold text-slate-700 dark:text-slate-200">
          <ContainerIcon className="w-3.5 h-3.5" />
          {tc.title}
        </span>
        <button type="button" onClick={onClose} title={tc.close} className="text-slate-400 hover:text-slate-600 cursor-pointer">
          <X className="w-4 h-4" />
        </button>
      </div>
      <form onSubmit={search} className="p-3 space-y-2 border-b border-slate-100 dark:border-slate-800">
        <div className="flex gap-1.5">
          <select
            aria-label={tc.port}
            value={site}
            onChange={(e) => setSite(e.target.value)}
            className="w-24 shrink-0 text-[11px] font-semibold rounded-md border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 px-1.5 py-1"
          >
            {SITES.map((s) => (
              <option key={s} value={s} title={(t.vessel as unknown as Record<string, string>)[`site${s}`]}>
                {s}
              </option>
            ))}
          </select>
          <input
            value={query}
            onChange={(e) => setQuery(e.target.value.toUpperCase())}
            placeholder={tc.placeholder}
            className="flex-1 min-w-0 text-[11px] font-medium uppercase rounded-md border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 px-2 py-1"
          />
        </div>
        {badNos.length > 0 && (
          <p className="text-[10px] text-amber-600 inline-flex items-center gap-1">
            <AlertTriangle className="w-3 h-3" />
            {badNos.join(', ')}: {tc.badCheckDigit}
          </p>
        )}
        {isItc && (
          <div className="flex items-center gap-1.5">
            <div className="h-9 w-28 shrink-0 rounded border border-slate-200 dark:border-slate-700 bg-white flex items-center justify-center overflow-hidden">
              {captchaLoading ? (
                <RefreshCw className="w-3.5 h-3.5 animate-spin text-slate-400" />
              ) : captcha?.image_data ? (
                <img src={captcha.image_data} alt={tc.captcha} className="h-full object-contain" />
              ) : null}
            </div>
            <input
              value={captchaCode}
              onChange={(e) => setCaptchaCode(e.target.value)}
              placeholder={tc.captchaPlaceholder}
              aria-label={tc.captcha}
              className="flex-1 min-w-0 text-[11px] rounded-md border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 px-2 py-1"
            />
            <button type="button" onClick={() => void loadCaptcha()} title={tc.newCaptcha} className="text-slate-400 hover:text-blue-600 cursor-pointer">
              <RefreshCw className="w-3.5 h-3.5" />
            </button>
          </div>
        )}
        <button
          type="submit"
          disabled={loading || !query.trim() || (isItc && !captchaCode.trim())}
          className="w-full inline-flex items-center justify-center gap-1.5 rounded-md bg-blue-600 hover:bg-blue-700 disabled:opacity-50 text-white text-[11px] font-semibold py-1.5 cursor-pointer"
        >
          {loading ? <RefreshCw className="w-3.5 h-3.5 animate-spin" /> : <Search className="w-3.5 h-3.5" />}
          {loading ? tc.searching : tc.search}
        </button>
      </form>
      <div className="flex-1 overflow-y-auto p-2 space-y-2">
        {error && <p className="text-[11px] text-rose-600 px-1">{error}</p>}
        {message && <p className="text-[11px] text-slate-500 px-1">{message}</p>}
        {onInsert && results.length > 1 && (
          <button
            type="button"
            onClick={() => onInsert(results.map((r) => containerResultText(r, cols)).join('\n'))}
            className="w-full inline-flex items-center justify-center gap-1 rounded-md border border-blue-200 dark:border-blue-900 text-blue-700 dark:text-blue-300 hover:bg-blue-50 dark:hover:bg-blue-950/40 text-[11px] font-semibold py-1 cursor-pointer"
          >
            <CornerDownLeft className="w-3 h-3" />
            {fill(tc.insertAll, { n: results.length })}
          </button>
        )}
        {results.map((r) => (
          <div key={r.containerno} data-testid="cont-result" className="rounded-lg border border-slate-200 dark:border-slate-700 p-2">
            <div className="flex items-center justify-between mb-1">
              <span className="text-xs font-bold text-slate-800 dark:text-slate-100">{r.containerno}</span>
              <span className="flex items-center gap-2">
                <span className="text-[10px] text-slate-400">
                  {r.site_id || site} · {fill(tc.events, { n: r.events })}
                </span>
                {onInsert && (
                  <button
                    type="button"
                    onClick={() => onInsert(containerResultText(r, cols))}
                    title={tc.insert}
                    className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded text-[10px] font-semibold text-blue-600 hover:bg-blue-50 dark:text-blue-400 dark:hover:bg-blue-950/40 cursor-pointer"
                  >
                    <CornerDownLeft className="w-3 h-3" />
                    {tc.insert}
                  </button>
                )}
              </span>
            </div>
            <div className="grid grid-cols-3 gap-x-2 gap-y-1">
              {cell(cols.event_type || 'Event', r.event_type)}
              {cell(cols.event_time || 'Time', r.event_time)}
              {cell(cols.location || 'Location', r.location)}
              {cell(cols.fel || 'F/E', r.fel)}
              {cell(cols.iso || 'ISO', r.iso)}
              {cell(cols.vgm || 'VGM', r.vgm)}
              {cell(cols.gross || 'Gross', r.gross)}
              {cell(cols.truck_vessel || 'Truck/Vessel', r.truck_vessel)}
              {cell(cols.bill_book || 'Bill/Booking', r.bill_book)}
            </div>
          </div>
        ))}
      </div>
    </div>
  );
};
