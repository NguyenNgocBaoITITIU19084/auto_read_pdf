import React, { useEffect, useRef, useState } from 'react';
import { Loader2, Search } from 'lucide-react';
import type { ZaloGif } from '../../types';

interface Props {
  connected: boolean;
  search?: (payload: { keyword: string }) => Promise<ZaloGif[]>;
  onSendGif: (gif: ZaloGif) => Promise<void>;
}

/** A failed GIF call, in words: an app not restarted after an update has no handler for it yet. */
export function gifError(e: unknown): string {
  const msg = e instanceof Error ? e.message : String(e ?? '');
  if (/No handler registered/i.test(msg)) return 'App cần khởi động lại để dùng GIF (vừa cập nhật).';
  return msg.replace(/^Error invoking remote method '[^']+': (Error: )?/, '') || 'Không tải được GIF.';
}

/** Wait this long after the last keystroke before searching. */
export const GIF_SEARCH_DELAY_MS = 400;

/** GIF tab of the expression panel: Zalo's trending GIFs, or a search; a click sends the GIF at once. */
export const ZaloGifPicker: React.FC<Props> = ({ connected, search, onSendGif }) => {
  const [query, setQuery] = useState('');
  const [gifs, setGifs] = useState<ZaloGif[] | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [sendingId, setSendingId] = useState<string | null>(null);
  const seq = useRef(0);

  useEffect(() => {
    if (!search || !connected) return;
    const word = query.trim();
    const mine = ++seq.current;
    const timer = setTimeout(
      () => {
        setLoading(true);
        setError('');
        search({ keyword: word })
          .then((list) => mine === seq.current && setGifs(list))
          .catch((e: unknown) => mine === seq.current && setError(gifError(e)))
          .finally(() => mine === seq.current && setLoading(false));
      },
      word ? GIF_SEARCH_DELAY_MS : 0
    );
    return () => clearTimeout(timer);
  }, [query, search, connected]);

  const send = async (gif: ZaloGif) => {
    if (sendingId) return;
    setSendingId(gif.id);
    setError('');
    try {
      await onSendGif(gif);
    } catch (e: unknown) {
      setError(gifError(e) || 'Gửi GIF thất bại');
    } finally {
      setSendingId(null);
    }
  };

  return (
    <div className="flex-1 min-h-0 flex flex-col">
      <div className="p-2 shrink-0">
        <div className="relative">
          <Search className="w-3.5 h-3.5 text-slate-400 absolute left-2.5 top-2.5" />
          <input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Tìm GIF (vd: cảm ơn, ok, hello)…"
            aria-label="Tìm GIF"
            className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 pl-8 pr-2 py-2 text-xs text-slate-800 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-blue-500"
          />
        </div>
      </div>
      <div className="flex-1 overflow-y-auto px-2 pb-2">
        {!connected && <p className="text-[11px] text-amber-600 px-1">Zalo chưa kết nối: chưa tìm và gửi được GIF.</p>}
        {connected && !search && <p className="text-[11px] text-amber-600 px-1">App cần khởi động lại để dùng GIF (vừa cập nhật).</p>}
        {error && <p className="text-[11px] text-rose-600 px-1 pb-1">{error}</p>}
        {loading && !gifs ? (
          <div className="flex items-center gap-2 text-[11px] text-slate-400 px-1 py-4">
            <Loader2 className="w-3.5 h-3.5 animate-spin" /> Đang tải GIF…
          </div>
        ) : gifs && gifs.length === 0 ? (
          <p className="text-[11px] text-slate-400 px-1 py-2">Không có GIF cho từ này. Thử từ khác.</p>
        ) : (
          gifs && (
            <div className={`grid grid-cols-2 gap-1 ${loading ? 'opacity-60' : ''}`}>
              {gifs.map((g) => (
                <button
                  key={g.id}
                  type="button"
                  onClick={() => send(g)}
                  disabled={!connected || sendingId !== null}
                  className="relative h-24 rounded-lg overflow-hidden bg-slate-100 dark:bg-slate-800 hover:ring-2 hover:ring-blue-500 disabled:opacity-50 cursor-pointer"
                  aria-label="Gửi GIF"
                >
                  <img src={g.previewUrl} alt="" loading="lazy" className="w-full h-full object-cover" />
                  {sendingId === g.id && (
                    <span className="absolute inset-0 flex items-center justify-center bg-white/60 dark:bg-slate-900/60">
                      <Loader2 className="w-4 h-4 animate-spin text-blue-600" />
                    </span>
                  )}
                </button>
              ))}
            </div>
          )
        )}
      </div>
    </div>
  );
};
