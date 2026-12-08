// Look up any saved Zalo message across every chat: text, photos, files, links, voice clips, stickers, cards.
// Recalled messages are kept and listed with their original content, marked "Đã thu hồi".
import React, { useEffect, useRef, useState } from 'react';
import {
  ArrowUpRight,
  CalendarDays,
  Contact as ContactIcon,
  ExternalLink,
  FileText,
  Image as ImageIcon,
  Layers,
  Link2,
  Loader2,
  MapPin,
  MessageSquareText,
  Mic,
  Phone,
  Search,
  SearchX,
  Smile,
  Undo2,
  X,
} from 'lucide-react';
import {
  searchZaloMessages,
  zaloMessageMediaUrl,
  onArchivedImageError,
  type ZaloSearchHit,
  type ZaloSearchType,
} from '../../services/zaloApi';
import { ZaloVoiceNote } from './ZaloVoiceRecorder';

const PAGE = 100;

type IconType = React.ComponentType<{ className?: string }>;

export const SEARCH_TYPES: { id: ZaloSearchType; label: string; icon: IconType }[] = [
  { id: '', label: 'Tất cả', icon: Layers },
  { id: 'text', label: 'Văn bản', icon: MessageSquareText },
  { id: 'image', label: 'Ảnh', icon: ImageIcon },
  { id: 'file', label: 'Tệp', icon: FileText },
  { id: 'link', label: 'Link', icon: Link2 },
  { id: 'voice', label: 'Tin thoại', icon: Mic },
  { id: 'sticker', label: 'Nhãn dán', icon: Smile },
  { id: 'contact', label: 'Danh thiếp', icon: ContactIcon },
  { id: 'location', label: 'Vị trí', icon: MapPin },
  { id: 'call', label: 'Cuộc gọi', icon: Phone },
];

/** Colour of each kind's badge, so a long list can be scanned by eye. */
const KIND_STYLE: Record<string, string> = {
  'Văn bản': 'bg-slate-100 text-slate-600 dark:bg-slate-800 dark:text-slate-300',
  'Ảnh': 'bg-emerald-50 text-emerald-700 dark:bg-emerald-900/30 dark:text-emerald-300',
  'Tệp': 'bg-amber-50 text-amber-700 dark:bg-amber-900/30 dark:text-amber-300',
  'Link': 'bg-sky-50 text-sky-700 dark:bg-sky-900/30 dark:text-sky-300',
  'Tin thoại': 'bg-violet-50 text-violet-700 dark:bg-violet-900/30 dark:text-violet-300',
  'Nhãn dán': 'bg-pink-50 text-pink-700 dark:bg-pink-900/30 dark:text-pink-300',
  'Danh thiếp': 'bg-indigo-50 text-indigo-700 dark:bg-indigo-900/30 dark:text-indigo-300',
  'Vị trí': 'bg-teal-50 text-teal-700 dark:bg-teal-900/30 dark:text-teal-300',
  'Cuộc gọi': 'bg-orange-50 text-orange-700 dark:bg-orange-900/30 dark:text-orange-300',
};

const STICKER_RE = /^\[\^(\d+),(\d+)\^\]$/;
const ZALO_FILE_HOST = /(^|\.)(zdn\.vn|zadn\.vn|dlfl\.vn|zaloapp\.com)$/i;

/** Zalo's own picture of a sticker stored as "[^categoryId,stickerId^]". */
export function stickerSrc(content: string): string {
  const m = STICKER_RE.exec((content || '').trim());
  return m ? `https://zalo-api.zadn.vn/api/emoticon/sticker/webpc?eid=${m[2]}&size=130` : '';
}

/** What kind of message a hit is, in words, for its badge. */
export function hitKind(m: Pick<ZaloSearchHit, 'msg_type' | 'content' | 'media_url'>): string {
  const content = (m.content || '').trim();
  if (m.msg_type === 'sticker' || STICKER_RE.test(content)) return 'Nhãn dán';
  if (m.msg_type === 'voice' || (m.msg_type === 'file' && content === '[Tin nhắn thoại]')) return 'Tin thoại';
  if (m.msg_type === 'image') {
    try {
      const host = new URL(m.media_url).hostname;
      if (host && !ZALO_FILE_HOST.test(host)) return 'Link';
    } catch {
      /* no link: a photo */
    }
    return 'Ảnh';
  }
  return SEARCH_TYPES.find((t) => t.id && t.id === m.msg_type)?.label || 'Văn bản';
}

/** The line shown for a hit: its text, or the link / a placeholder when it has none. */
export function hitText(m: Pick<ZaloSearchHit, 'msg_type' | 'content' | 'media_url' | 'recalled_at'>): string {
  const content = (m.content || '').trim();
  if (m.recalled_at && !content && !m.media_url) return '(Bị thu hồi trước khi app nhận được, Zalo không gửi lại nội dung)';
  if (STICKER_RE.test(content)) return '[Nhãn dán]';
  const kind = hitKind(m);
  if (kind === 'Link') return content && content !== m.media_url ? `${content} — ${m.media_url}` : m.media_url;
  return content || `[${kind}]`;
}

/** One character without its accent, lower case: same length, so positions in the folded text match the original. */
const foldChar = (ch: string) =>
  ch === 'đ' || ch === 'Đ' ? 'd' : ch.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().charAt(0) || ch;

/** `text` with the searched words marked, accents and case ignored (as the search itself does). */
export function highlight(text: string, q: string): React.ReactNode {
  const words = q
    .split(/\s+/)
    .map((w) => Array.from(w).map(foldChar).join(''))
    .filter(Boolean);
  if (!text || words.length === 0) return text;
  const chars = Array.from(text);
  const folded = chars.map(foldChar).join('');
  const marks = new Array(chars.length).fill(false);
  for (const w of words) {
    let i = folded.indexOf(w);
    while (i !== -1) {
      for (let k = i; k < i + w.length; k++) marks[k] = true;
      i = folded.indexOf(w, i + w.length);
    }
  }
  const out: React.ReactNode[] = [];
  let start = 0;
  for (let i = 1; i <= chars.length; i++) {
    if (i === chars.length || marks[i] !== marks[start]) {
      const piece = chars.slice(start, i).join('');
      out.push(
        marks[start] ? (
          <mark key={start} className="bg-yellow-200/80 dark:bg-yellow-500/40 text-inherit rounded px-0.5">
            {piece}
          </mark>
        ) : (
          piece
        ),
      );
      start = i;
    }
  }
  return out;
}

const pad = (n: number) => String(n).padStart(2, '0');
const ymd = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;

/** "Hôm nay", "Hôm qua" or "Thứ Hai, 01/12/2026" for a day heading. */
export function dayLabel(createdAt: string, now = new Date()): string {
  const day = (createdAt || '').slice(0, 10);
  if (day === ymd(now)) return 'Hôm nay';
  const y = new Date(now);
  y.setDate(y.getDate() - 1);
  if (day === ymd(y)) return 'Hôm qua';
  const [yy, mm, dd] = day.split('-').map(Number);
  if (!yy) return day;
  const names = ['Chủ nhật', 'Thứ Hai', 'Thứ Ba', 'Thứ Tư', 'Thứ Năm', 'Thứ Sáu', 'Thứ Bảy'];
  return `${names[new Date(yy, mm - 1, dd).getDay()]}, ${pad(dd)}/${pad(mm)}/${yy}`;
}

const initials = (name: string) =>
  (name || '?')
    .trim()
    .split(/\s+/)
    .slice(-2)
    .map((w) => w.charAt(0))
    .join('')
    .toUpperCase() || '?';

/** The sender's Zalo picture; their initials when there is none or it fails to load. */
const HitAvatar: React.FC<{ src: string; name: string; isOut: boolean }> = ({ src, name, isOut }) => {
  const [failed, setFailed] = useState(false);
  if (src && !failed) {
    return (
      <img
        src={src}
        alt={name}
        loading="lazy"
        referrerPolicy="no-referrer"
        onError={() => setFailed(true)}
        className="w-8 h-8 shrink-0 rounded-full object-cover bg-slate-200 dark:bg-slate-700 ring-1 ring-slate-900/5"
      />
    );
  }
  return (
    <span
      className={`w-8 h-8 shrink-0 rounded-full flex items-center justify-center text-[11px] font-semibold ${
        isOut ? 'bg-blue-600 text-white' : 'bg-slate-200 text-slate-700 dark:bg-slate-700 dark:text-slate-200'
      }`}
    >
      {initials(name)}
    </span>
  );
};

/** The photo, sticker, voice clip, file or link of a hit, shown so it can be seen/played/opened right there. */
const HitPreview: React.FC<{ m: ZaloSearchHit; q: string }> = ({ m, q }) => {
  const kind = hitKind(m);
  const hasMedia = !!m.media_url || m.archive_status === 'saved';
  if (kind === 'Nhãn dán') {
    const src = stickerSrc(m.content);
    return src ? <img src={src} alt="Nhãn dán" className="w-20 h-20 object-contain" loading="lazy" /> : null;
  }
  if (kind === 'Ảnh' && hasMedia) {
    const src = zaloMessageMediaUrl(m);
    return (
      <a href={src} target="_blank" rel="noreferrer" title="Bấm để xem ảnh lớn" className="inline-block">
        <img
          src={src}
          alt="Ảnh"
          loading="lazy"
          className="h-32 max-w-[220px] rounded-xl border border-slate-200 dark:border-slate-700 object-cover bg-slate-100 dark:bg-slate-800 hover:opacity-90 transition-opacity"
          onError={(e) => onArchivedImageError(e.currentTarget, m)}
        />
      </a>
    );
  }
  if (kind === 'Tin thoại' && hasMedia) {
    return (
      <div className="max-w-[280px]">
        <ZaloVoiceNote src={zaloMessageMediaUrl(m)} isOut={false} />
      </div>
    );
  }
  if (kind === 'Tệp' && hasMedia) {
    return (
      <a
        href={zaloMessageMediaUrl(m)}
        target="_blank"
        rel="noreferrer"
        className="inline-flex items-center gap-2.5 max-w-full pl-2.5 pr-3 py-2 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800/60 hover:border-amber-300 hover:bg-amber-50/50 dark:hover:bg-slate-800 transition-colors"
      >
        <span className="w-8 h-8 shrink-0 rounded-lg bg-amber-100 dark:bg-amber-900/40 text-amber-700 dark:text-amber-300 flex items-center justify-center">
          <FileText className="w-4 h-4" />
        </span>
        <span className="min-w-0">
          <span className="block text-xs font-medium text-slate-800 dark:text-slate-100 truncate">
            {highlight(m.content || 'Tệp đính kèm', q)}
          </span>
          <span className="block text-[11px] text-slate-500">
            {m.archive_status === 'saved' ? 'Đã lưu trên máy · bấm để mở' : 'Bấm để mở'}
          </span>
        </span>
      </a>
    );
  }
  if (kind === 'Link') {
    const title = m.content && m.content !== m.media_url ? m.content : '';
    let host = '';
    try {
      host = new URL(m.media_url).hostname.replace(/^www\./, '');
    } catch {
      host = '';
    }
    return (
      <a
        href={m.media_url}
        target="_blank"
        rel="noreferrer"
        className="flex items-start gap-2.5 max-w-xl p-2.5 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800/60 hover:border-sky-300 hover:bg-sky-50/50 dark:hover:bg-slate-800 transition-colors"
      >
        <span className="w-8 h-8 shrink-0 rounded-lg bg-sky-100 dark:bg-sky-900/40 text-sky-700 dark:text-sky-300 flex items-center justify-center">
          <Link2 className="w-4 h-4" />
        </span>
        <span className="min-w-0">
          {title && (
            <span className="block text-xs font-medium text-slate-800 dark:text-slate-100 line-clamp-2">{highlight(title, q)}</span>
          )}
          <span className="flex items-center gap-1 text-[11px] text-sky-700 dark:text-sky-400">
            <ExternalLink className="w-3 h-3 shrink-0" />
            <span className="truncate">{host || m.media_url}</span>
          </span>
          <span className="sr-only">{m.media_url}</span>
        </span>
      </a>
    );
  }
  return null;
};

interface Props {
  open: boolean;
  onClose: () => void;
  onOpenChat: (threadId: string) => void;
  currentThreadId?: string | null;
  /** Start limited to the open chat (from that chat's "Ảnh, file, link" panel). */
  initialThisChat?: boolean;
  /** Name of the open chat, shown in the title when the lookup is limited to it. */
  currentChatName?: string;
}

export const ZaloMessageSearch: React.FC<Props> = ({
  open,
  onClose,
  onOpenChat,
  currentThreadId,
  initialThisChat = false,
  currentChatName = '',
}) => {
  const [q, setQ] = useState('');
  const [type, setType] = useState<ZaloSearchType>('');
  const [recalledOnly, setRecalledOnly] = useState(false);
  const [thisChatOnly, setThisChatOnly] = useState(initialThisChat);
  const [dateFrom, setDateFrom] = useState('');
  const [dateTo, setDateTo] = useState('');
  const [items, setItems] = useState<ZaloSearchHit[]>([]);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState('');
  const seq = useRef(0);
  const inputRef = useRef<HTMLInputElement>(null);

  const threadId = thisChatOnly && currentThreadId ? currentThreadId : '';
  const hasFilters = !!(q || type || recalledOnly || dateFrom || dateTo);

  const run = async (offset: number) => {
    const my = ++seq.current;
    setLoading(true);
    setError('');
    try {
      const res = await searchZaloMessages({
        q: q.trim(),
        msg_type: type,
        recalled_only: recalledOnly,
        thread_id: threadId,
        date_from: dateFrom,
        date_to: dateTo,
        limit: PAGE,
        offset,
      });
      if (my !== seq.current) return;
      setItems((prev) => (offset === 0 ? res.items : [...prev, ...res.items]));
      setTotal(res.total);
      setLoaded(true);
    } catch {
      if (my === seq.current) setError('Không tra cứu được, vui lòng thử lại.');
    } finally {
      if (my === seq.current) setLoading(false);
    }
  };

  useEffect(() => {
    if (!open) return;
    const t = setTimeout(() => run(0), 300);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, q, type, recalledOnly, threadId, dateFrom, dateTo]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, onClose]);

  if (!open) return null;

  const clearAll = () => {
    setQ('');
    setType('');
    setRecalledOnly(false);
    setDateFrom('');
    setDateTo('');
    inputRef.current?.focus();
  };

  const openChat = (tid: string) => {
    onOpenChat(tid);
    onClose();
  };

  const dateInput =
    'bg-transparent text-xs text-slate-700 dark:text-slate-200 focus:outline-none [color-scheme:light] dark:[color-scheme:dark]';

  const toggle = (on: boolean, tone: 'rose' | 'blue') =>
    `inline-flex items-center gap-1.5 h-8 px-3 rounded-full text-xs font-medium border cursor-pointer select-none transition-colors ${
      on
        ? tone === 'rose'
          ? 'bg-rose-50 border-rose-200 text-rose-700 dark:bg-rose-900/30 dark:border-rose-800 dark:text-rose-300'
          : 'bg-blue-50 border-blue-200 text-blue-700 dark:bg-blue-900/30 dark:border-blue-800 dark:text-blue-300'
        : 'bg-white border-slate-200 text-slate-600 hover:bg-slate-50 dark:bg-slate-900 dark:border-slate-700 dark:text-slate-300 dark:hover:bg-slate-800'
    }`;

  // Results grouped under a heading per day
  const groups: { label: string; rows: ZaloSearchHit[] }[] = [];
  for (const m of items) {
    const label = dayLabel(m.created_at);
    const last = groups[groups.length - 1];
    if (last && last.label === label) last.rows.push(m);
    else groups.push({ label, rows: [m] });
  }

  return (
    <div
      className="fixed inset-0 z-50 flex items-start justify-center bg-slate-900/50 backdrop-blur-[2px] p-4 pt-[6vh]"
      onClick={onClose}
    >
      <div
        role="dialog"
        aria-label="Tra cứu tin nhắn Zalo"
        className="w-full max-w-3xl max-h-[88vh] flex flex-col overflow-hidden rounded-2xl bg-white dark:bg-slate-900 shadow-2xl ring-1 ring-slate-900/5 dark:ring-white/10"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="flex items-start gap-3 px-5 pt-4 pb-3">
          <div className="w-9 h-9 shrink-0 rounded-xl bg-blue-600 text-white flex items-center justify-center shadow-sm">
            <Search className="w-4.5 h-4.5" />
          </div>
          <div className="min-w-0 flex-1">
            <h2 className="text-[15px] font-semibold text-slate-900 dark:text-white truncate">
              Tra cứu tin nhắn đã lưu
              {thisChatOnly && currentChatName && (
                <span className="font-normal text-slate-500 dark:text-slate-400"> — {currentChatName}</span>
              )}
            </h2>
            <p className="text-xs text-slate-500 dark:text-slate-400">
              Mọi tin đều được giữ lại, kể cả tin đã thu hồi. Gõ không dấu cũng tìm được.
            </p>
          </div>
          <button
            onClick={onClose}
            aria-label="Đóng"
            title="Đóng (Esc)"
            className="p-1.5 -mr-1.5 rounded-lg text-slate-400 hover:text-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800 dark:hover:text-slate-200 cursor-pointer"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* Search + filters */}
        <div className="px-5 pb-3 space-y-3 border-b border-slate-200 dark:border-slate-800">
          <div className="relative">
            <Search className="w-4 h-4 text-slate-400 absolute left-3.5 top-1/2 -translate-y-1/2" />
            <input
              ref={inputRef}
              autoFocus
              type="text"
              value={q}
              onChange={(e) => setQ(e.target.value)}
              placeholder="Tìm nội dung, tên tệp, link, người gửi..."
              className="w-full h-11 pl-10 pr-10 text-sm rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 text-slate-900 dark:text-slate-100 placeholder:text-slate-400 focus:bg-white dark:focus:bg-slate-800 focus:outline-none focus:ring-2 focus:ring-blue-500/40 focus:border-blue-500 transition"
            />
            {q && (
              <button
                onClick={() => {
                  setQ('');
                  inputRef.current?.focus();
                }}
                aria-label="Xoá từ khoá"
                className="absolute right-2.5 top-1/2 -translate-y-1/2 p-1 rounded-full text-slate-400 hover:text-slate-700 hover:bg-slate-200 dark:hover:bg-slate-700 cursor-pointer"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            )}
          </div>

          <div className="flex flex-wrap gap-1.5">
            {SEARCH_TYPES.map(({ id, label, icon: Icon }) => {
              const active = type === id;
              return (
                <button
                  key={id || 'all'}
                  onClick={() => setType(id)}
                  aria-pressed={active}
                  className={`shrink-0 inline-flex items-center gap-1.5 h-8 px-3 rounded-full text-xs font-medium cursor-pointer transition-colors ${
                    active
                      ? 'bg-blue-600 text-white shadow-sm'
                      : 'bg-slate-100 text-slate-600 hover:bg-slate-200 dark:bg-slate-800 dark:text-slate-300 dark:hover:bg-slate-700'
                  }`}
                >
                  <Icon className="w-3.5 h-3.5" />
                  {label}
                </button>
              );
            })}
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <div className="inline-flex items-center gap-2 h-8 px-3 rounded-full border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900">
              <CalendarDays className="w-3.5 h-3.5 text-slate-400" />
              <input type="date" value={dateFrom} onChange={(e) => setDateFrom(e.target.value)} className={dateInput} aria-label="Từ ngày" />
              <span className="text-slate-300 dark:text-slate-600">→</span>
              <input type="date" value={dateTo} onChange={(e) => setDateTo(e.target.value)} className={dateInput} aria-label="Đến ngày" />
            </div>
            <label className={toggle(recalledOnly, 'rose')}>
              <input type="checkbox" className="sr-only" checked={recalledOnly} onChange={(e) => setRecalledOnly(e.target.checked)} />
              <Undo2 className="w-3.5 h-3.5" />
              Chỉ tin đã thu hồi
            </label>
            {currentThreadId && (
              <label className={toggle(thisChatOnly, 'blue')}>
                <input type="checkbox" className="sr-only" checked={thisChatOnly} onChange={(e) => setThisChatOnly(e.target.checked)} />
                <MessageSquareText className="w-3.5 h-3.5" />
                Chỉ hội thoại đang mở
              </label>
            )}
            {hasFilters && (
              <button onClick={clearAll} className="ml-auto text-xs font-medium text-blue-600 dark:text-blue-400 hover:underline cursor-pointer">
                Xoá bộ lọc
              </button>
            )}
          </div>
        </div>

        {/* Results */}
        <div className="flex-1 overflow-y-auto bg-slate-50/60 dark:bg-slate-950/30">
          <div className="sticky top-0 z-10 flex items-center gap-2 px-5 py-2 text-xs text-slate-500 dark:text-slate-400 bg-white/90 dark:bg-slate-900/90 backdrop-blur border-b border-slate-100 dark:border-slate-800">
            {loading && <Loader2 className="w-3.5 h-3.5 animate-spin text-blue-600" />}
            {error ? (
              <span className="text-rose-600">{error}</span>
            ) : (
              <span>
                {loaded ? (
                  <>
                    Tìm thấy <b className="text-slate-700 dark:text-slate-200">{total.toLocaleString('vi-VN')}</b> tin nhắn
                  </>
                ) : (
                  'Đang tìm...'
                )}
              </span>
            )}
          </div>

          {loaded && !loading && items.length === 0 && !error && (
            <div className="flex flex-col items-center justify-center text-center py-16 px-6">
              <div className="w-14 h-14 rounded-2xl bg-slate-100 dark:bg-slate-800 flex items-center justify-center mb-3">
                <SearchX className="w-7 h-7 text-slate-400" />
              </div>
              <p className="text-sm font-medium text-slate-700 dark:text-slate-200">Không có tin nhắn nào phù hợp</p>
              <p className="text-xs text-slate-500 mt-1">Thử từ khoá khác, hoặc bỏ bớt bộ lọc.</p>
              {hasFilters && (
                <button onClick={clearAll} className="mt-3 text-xs font-medium text-blue-600 dark:text-blue-400 hover:underline cursor-pointer">
                  Xoá bộ lọc
                </button>
              )}
            </div>
          )}

          {groups.map((g) => (
            <section key={g.label}>
              <div className="px-5 pt-3 pb-1.5 text-[11px] font-semibold uppercase tracking-wide text-slate-400 dark:text-slate-500">
                {g.label}
              </div>
              <ul className="px-3 space-y-1.5">
                {g.rows.map((m) => {
                  const recalled = !!m.recalled_at;
                  const kind = hitKind(m);
                  const KindIcon = SEARCH_TYPES.find((t) => t.label === kind)?.icon || MessageSquareText;
                  const who = m.direction === 'out' ? 'Bạn' : m.sender_name || m.conversation_name;
                  const showText =
                    ['Văn bản', 'Danh thiếp', 'Vị trí', 'Cuộc gọi'].includes(kind) || (recalled && !m.content && !m.media_url);
                  return (
                    <li
                      key={m.id}
                      className={`group rounded-xl border bg-white dark:bg-slate-900 transition-shadow hover:shadow-md ${
                        recalled ? 'border-rose-200 dark:border-rose-900/60' : 'border-slate-200 dark:border-slate-800'
                      }`}
                    >
                      <button
                        onClick={() => openChat(m.thread_id)}
                        title="Mở hội thoại này"
                        className="w-full text-left flex items-start gap-3 px-3 pt-2.5 pb-1 cursor-pointer"
                      >
                        <HitAvatar src={m.sender_avatar || ''} name={who} isOut={m.direction === 'out'} />
                        <span className="min-w-0 flex-1">
                          <span className="flex items-center gap-1.5 text-xs">
                            <span className="font-semibold text-slate-800 dark:text-slate-100 truncate">{who}</span>
                            {!thisChatOnly && (
                              <>
                                <span className="text-slate-300 dark:text-slate-600">trong</span>
                                <span className="text-slate-600 dark:text-slate-300 truncate">{m.conversation_name}</span>
                              </>
                            )}
                            <span className="ml-auto shrink-0 text-[11px] text-slate-400 tabular-nums">{m.created_at.slice(11, 16)}</span>
                          </span>
                          <span className="mt-1 flex flex-wrap items-center gap-1.5">
                            <span className={`inline-flex items-center gap-1 px-1.5 py-0.5 rounded-md text-[10px] font-semibold ${KIND_STYLE[kind] || KIND_STYLE['Văn bản']}`}>
                              <KindIcon className="w-3 h-3" />
                              {kind}
                            </span>
                            {recalled && (
                              <span
                                title={`Người gửi đã thu hồi lúc ${m.recalled_at} — nội dung gốc vẫn được giữ lại`}
                                className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-md text-[10px] font-semibold bg-rose-100 text-rose-700 dark:bg-rose-900/40 dark:text-rose-300"
                              >
                                <Undo2 className="w-3 h-3" />
                                Đã thu hồi
                              </span>
                            )}
                          </span>
                          {showText && (
                            <span
                              className={`mt-1.5 block text-[13px] leading-relaxed break-words line-clamp-4 ${
                                recalled && !m.content ? 'italic text-slate-400' : 'text-slate-800 dark:text-slate-100'
                              }`}
                            >
                              {highlight(hitText(m), q)}
                            </span>
                          )}
                        </span>
                        <ArrowUpRight className="w-4 h-4 shrink-0 mt-1 text-slate-300 opacity-0 group-hover:opacity-100 transition-opacity" />
                      </button>
                      <div className="pl-14 pr-3 pb-2.5 pt-1 empty:hidden">
                        <HitPreview m={m} q={q} />
                      </div>
                    </li>
                  );
                })}
              </ul>
            </section>
          ))}

          {items.length < total && (
            <div className="p-4 text-center">
              <button
                onClick={() => run(items.length)}
                disabled={loading}
                className="inline-flex items-center gap-2 h-9 px-4 text-xs font-medium rounded-full border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 disabled:opacity-60 cursor-pointer"
              >
                {loading && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                Xem thêm ({(total - items.length).toLocaleString('vi-VN')} tin nữa)
              </button>
            </div>
          )}
          <div className="h-3" />
        </div>
      </div>
    </div>
  );
};
