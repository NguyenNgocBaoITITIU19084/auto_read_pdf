import React, { useEffect, useRef, useState } from 'react';
import { Loader2, Search, Smile, Sticker } from 'lucide-react';
import type { ZaloGif, ZaloSticker } from '../../types';
import { ZaloGifPicker } from './ZaloGifPicker';

/** Common emoji by group, the way Zalo's own picker opens. No library: a short list is all a work chat needs. */
export const EMOJI_GROUPS: { title: string; emoji: string[] }[] = [
  {
    title: 'Hay dùng',
    emoji: ['👍', '❤️', '😂', '😮', '😢', '😡', '🙏', '👌', '✅', '🎉', '🔥', '💯', '😊', '😁', '🤝', '👏'],
  },
  {
    title: 'Mặt cười',
    emoji: [
      '😀', '😃', '😄', '😆', '😅', '🤣', '🙂', '🙃', '😉', '😇', '🥰', '😍', '🤩', '😘', '😋', '😛',
      '😜', '🤪', '🤗', '🤭', '🤫', '🤔', '🤐', '😐', '😑', '😶', '😏', '😒', '🙄', '😬', '😌', '😔',
      '😪', '😴', '😷', '🤒', '🤕', '🥵', '🥶', '😵', '🤯', '🥳', '😎', '🤓', '😕', '😟', '🙁', '😯',
      '😲', '😳', '🥺', '😦', '😧', '😨', '😰', '😥', '😭', '😱', '😖', '😣', '😞', '😓', '😩', '😫',
      '🥱', '😤', '😠', '🤬', '😈', '💀', '💩', '🤡',
    ],
  },
  {
    title: 'Tay',
    emoji: ['👋', '🤚', '✋', '🖐️', '👌', '🤌', '✌️', '🤞', '🤟', '🤘', '🤙', '👈', '👉', '👆', '👇', '☝️', '👍', '👎', '✊', '👊', '👏', '🙌', '👐', '🤲', '🙏', '💪', '✍️'],
  },
  {
    title: 'Tim & biểu tượng',
    emoji: ['❤️', '🧡', '💛', '💚', '💙', '💜', '🖤', '🤍', '💔', '💕', '💖', '💯', '✅', '☑️', '❌', '⚠️', '❗', '❓', '‼️', '⭐', '🌟', '✨', '⚡', '🔥', '💥', '🎉', '🎊', '🎁', '🔔', '📌', '📍', '⏰', '⏳', '🆗', '🆕', '🆘'],
  },
  {
    title: 'Công việc & xe',
    emoji: ['🚚', '🚛', '🚗', '🚢', '⛴️', '✈️', '🏗️', '🏭', '📦', '📄', '📋', '📑', '🧾', '📝', '📎', '🖊️', '📅', '🗓️', '📞', '📱', '💻', '🖨️', '📧', '💰', '💵', '🏦', '⛽', '🛣️', '🗺️', '🧭', '🌧️', '☀️'],
  },
];

const RECENT_KEY = 'zalo-recent-stickers';
const RECENT_MAX = 24;

export function loadRecentStickers(): ZaloSticker[] {
  try {
    const list = JSON.parse(localStorage.getItem(RECENT_KEY) || '[]');
    return Array.isArray(list) ? list.filter((s) => s && s.id > 0 && s.url && s.type > 0).slice(0, RECENT_MAX) : [];
  } catch {
    return [];
  }
}

export function rememberSticker(sticker: ZaloSticker): ZaloSticker[] {
  const next = [sticker, ...loadRecentStickers().filter((s) => s.id !== sticker.id)].slice(0, RECENT_MAX);
  try {
    localStorage.setItem(RECENT_KEY, JSON.stringify(next));
  } catch {
    // private window or blocked storage: the list just isn't kept
  }
  return next;
}

type Tab = 'emoji' | 'sticker' | 'gif';

/** A failed sticker call, in words: an app that was not restarted after an update has no handler for it yet. */
export function stickerError(e: unknown): string {
  const msg = e instanceof Error ? e.message : String(e ?? '');
  if (/No handler registered/i.test(msg)) return 'App cần khởi động lại để dùng nhãn dán (vừa cập nhật).';
  return msg.replace(/^Error invoking remote method '[^']+': (Error: )?/, '') || 'Không tải được nhãn dán.';
}

interface Props {
  onClose: () => void;
  onPickEmoji: (emoji: string) => void;
  onSendSticker: (sticker: ZaloSticker) => Promise<void>;
  connected: boolean;
  keywords?: () => Promise<string[]>;
  search?: (payload: { keyword: string }) => Promise<ZaloSticker[]>;
  /** GIF tab: shown when both are given. */
  searchGifs?: (payload: { keyword: string }) => Promise<ZaloGif[]>;
  onSendGif?: (gif: ZaloGif) => Promise<void>;
  /** The composer button that opens the panel: a click on it toggles instead of counting as outside. */
  toggleRef?: React.RefObject<HTMLElement | null>;
}

/** Emoji and Zalo sticker panel, docked above the composer. Emoji go into the text; a sticker is sent at once. */
export const ZaloExpressionPanel: React.FC<Props> = ({
  onClose,
  onPickEmoji,
  onSendSticker,
  connected,
  keywords,
  search,
  searchGifs,
  onSendGif,
  toggleRef,
}) => {
  const rootRef = useRef<HTMLDivElement>(null);
  const [tab, setTab] = useState<Tab>('emoji');
  const [recent, setRecent] = useState<ZaloSticker[]>(() => loadRecentStickers());
  const [words, setWords] = useState<string[]>([]);
  const [query, setQuery] = useState('');
  const [activeWord, setActiveWord] = useState('');
  const [results, setResults] = useState<ZaloSticker[] | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [sendingId, setSendingId] = useState<number | null>(null);
  const searchSeq = useRef(0);

  useEffect(() => {
    const onPointer = (e: PointerEvent) => {
      const target = e.target as Node | null;
      if (!target || rootRef.current?.contains(target) || toggleRef?.current?.contains(target)) return;
      onClose();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('pointerdown', onPointer);
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('pointerdown', onPointer);
      window.removeEventListener('keydown', onKey);
    };
  }, [onClose, toggleRef]);

  const runSearch = async (word: string) => {
    const w = word.trim();
    setActiveWord(w);
    if (!w) {
      setResults(null);
      setError('');
      return;
    }
    if (!search || !connected) {
      setError('Kết nối Zalo để tìm nhãn dán.');
      return;
    }
    const seq = ++searchSeq.current;
    setLoading(true);
    setError('');
    try {
      const found = await search({ keyword: w });
      if (seq === searchSeq.current) setResults(found);
    } catch (e: any) {
      if (seq === searchSeq.current) setError(stickerError(e));
    } finally {
      if (seq === searchSeq.current) setLoading(false);
    }
  };

  // First open of the sticker tab: Zalo's suggested keywords, and the first one's stickers when nothing was sent yet.
  useEffect(() => {
    if (tab !== 'sticker' || words.length || !keywords || !connected) return;
    let alive = true;
    keywords()
      .then((list) => {
        if (!alive) return;
        setWords(list);
        if (recent.length === 0 && list[0]) void runSearch(list[0]);
      })
      .catch((e: any) => {
        if (alive) setError(stickerError(e));
      });
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tab, connected]);

  const send = async (sticker: ZaloSticker) => {
    if (sendingId !== null) return;
    setSendingId(sticker.id);
    try {
      await onSendSticker(sticker);
      setRecent(rememberSticker(sticker));
    } catch (e: any) {
      setError(e?.message || 'Gửi nhãn dán thất bại');
    } finally {
      setSendingId(null);
    }
  };

  const grid = (list: ZaloSticker[]) => (
    <div className="grid grid-cols-5 sm:grid-cols-6 gap-1">
      {list.map((s) => (
        <button
          key={s.id}
          type="button"
          onClick={() => send(s)}
          disabled={!connected || sendingId !== null}
          className="relative aspect-square rounded-lg p-1 hover:bg-slate-100 dark:hover:bg-slate-800 disabled:opacity-50 cursor-pointer"
          title={s.text ? `Gửi nhãn dán "${s.text}"` : 'Gửi nhãn dán'}
          aria-label={s.text ? `Gửi nhãn dán ${s.text}` : 'Gửi nhãn dán'}
        >
          <img src={s.url} alt="" loading="lazy" className="w-full h-full object-contain" />
          {sendingId === s.id && (
            <span className="absolute inset-0 flex items-center justify-center bg-white/60 dark:bg-slate-900/60 rounded-lg">
              <Loader2 className="w-4 h-4 animate-spin text-blue-600" />
            </span>
          )}
        </button>
      ))}
    </div>
  );

  const tabBtn = (id: Tab, icon: React.ReactNode, label: string) => (
    <button
      type="button"
      role="tab"
      aria-selected={tab === id}
      onClick={() => setTab(id)}
      className={`flex-1 inline-flex items-center justify-center gap-1.5 py-2 text-xs font-semibold border-b-2 cursor-pointer ${
        tab === id
          ? 'border-blue-600 text-blue-600 dark:text-blue-400'
          : 'border-transparent text-slate-500 hover:text-slate-700 dark:hover:text-slate-200'
      }`}
    >
      {icon}
      {label}
    </button>
  );

  return (
    <div
      ref={rootRef}
      role="dialog"
      aria-label="Biểu tượng cảm xúc và nhãn dán"
      className="absolute bottom-full left-0 mb-2 z-30 w-[min(360px,calc(100vw-24px))] h-80 flex flex-col rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 shadow-xl overflow-hidden"
    >
      <div className="flex border-b border-slate-200 dark:border-slate-800 shrink-0" role="tablist">
        {tabBtn('emoji', <Smile className="w-4 h-4" />, onSendGif ? 'Biểu tượng' : 'Biểu tượng cảm xúc')}
        {tabBtn('sticker', <Sticker className="w-4 h-4" />, 'Nhãn dán')}
        {onSendGif && tabBtn('gif', <span className="text-[10px] font-bold leading-none border border-current rounded px-0.5">GIF</span>, 'GIF')}
      </div>

      {tab === 'gif' && onSendGif ? (
        <ZaloGifPicker connected={connected} search={searchGifs} onSendGif={onSendGif} />
      ) : tab === 'emoji' ? (
        <div className="flex-1 overflow-y-auto p-2 space-y-2">
          {EMOJI_GROUPS.map((g) => (
            <section key={g.title}>
              <h4 className="px-1 pb-1 text-[10px] font-semibold uppercase tracking-wide text-slate-400">{g.title}</h4>
              <div className="grid grid-cols-8 gap-0.5">
                {g.emoji.map((e, i) => (
                  <button
                    key={`${e}-${i}`}
                    type="button"
                    onClick={() => onPickEmoji(e)}
                    className="h-9 rounded-lg text-xl leading-none hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
                    aria-label={`Chèn ${e}`}
                  >
                    {e}
                  </button>
                ))}
              </div>
            </section>
          ))}
        </div>
      ) : (
        <div className="flex-1 min-h-0 flex flex-col">
          <form
            className="p-2 shrink-0"
            onSubmit={(e) => {
              e.preventDefault();
              void runSearch(query);
            }}
          >
            <div className="relative">
              <Search className="w-3.5 h-3.5 text-slate-400 absolute left-2.5 top-2.5" />
              <input
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="Tìm nhãn dán (vd: cảm ơn, ok, vui)… Enter"
                className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 pl-8 pr-2 py-2 text-xs text-slate-800 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-blue-500"
              />
            </div>
            {words.length > 0 && (
              <div className="flex gap-1 mt-2 overflow-x-auto pb-0.5">
                {words.map((w) => (
                  <button
                    key={w}
                    type="button"
                    onClick={() => {
                      setQuery(w);
                      void runSearch(w);
                    }}
                    className={`px-2 py-1 rounded-full text-[11px] whitespace-nowrap cursor-pointer ${
                      activeWord === w
                        ? 'bg-blue-600 text-white'
                        : 'bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300 hover:bg-slate-200 dark:hover:bg-slate-700'
                    }`}
                  >
                    {w}
                  </button>
                ))}
              </div>
            )}
          </form>
          <div className="flex-1 overflow-y-auto px-2 pb-2 space-y-2">
            {!connected && <p className="text-[11px] text-amber-600 px-1">Zalo chưa kết nối: chưa gửi được nhãn dán.</p>}
            {error && <p className="text-[11px] text-rose-600 px-1">{error}</p>}
            {activeWord ? (
              <section>
                <h4 className="px-1 pb-1 text-[10px] font-semibold uppercase tracking-wide text-slate-400">"{activeWord}"</h4>
                {loading ? (
                  <div className="flex items-center gap-2 text-[11px] text-slate-400 px-1 py-4">
                    <Loader2 className="w-3.5 h-3.5 animate-spin" /> Đang tìm nhãn dán…
                  </div>
                ) : results && results.length === 0 ? (
                  <p className="text-[11px] text-slate-400 px-1 py-2">Không có nhãn dán cho từ này. Thử từ khác.</p>
                ) : (
                  results && grid(results)
                )}
              </section>
            ) : null}
            {recent.length > 0 && (
              <section>
                <h4 className="px-1 pb-1 text-[10px] font-semibold uppercase tracking-wide text-slate-400">Gần đây</h4>
                {grid(recent)}
              </section>
            )}
            {!activeWord && recent.length === 0 && connected && !error && (
              <p className="text-[11px] text-slate-400 px-1 py-2">Gõ một từ hoặc chọn gợi ý ở trên để tìm nhãn dán.</p>
            )}
          </div>
        </div>
      )}
    </div>
  );
};
