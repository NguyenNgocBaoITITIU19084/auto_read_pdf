import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  FileArchive,
  FileAudio,
  FileImage,
  FileSpreadsheet,
  FileText,
  FileVideo,
  FolderOpen,
  Link2,
  Loader2,
  Search,
  X,
} from 'lucide-react';
import type { ZaloConversation, ZaloMediaItem, ZaloMediaKind, ZaloMediaSender, ZaloMessage } from '../../types';
import {
  getZaloConversationMedia,
  getZaloMediaSenders,
  onArchivedImageError,
  openZaloChatArchiveFolder,
  zaloMessageMediaUrl,
} from '../../services/zaloApi';
import { useToast } from '../../context/ToastContext';
import { ZaloMessageSearch } from './ZaloMessageSearch';
import { sizeText } from '../dashboard/StorageCard';

const PAGE = 60;
const TABS: { id: ZaloMediaKind; label: string }[] = [
  { id: 'image', label: 'Ảnh' },
  { id: 'file', label: 'File' },
  { id: 'link', label: 'Link' },
];

/** "Hôm nay" / "Hôm qua" / "12 tháng 11, 2026" from a stored "2026-11-12 08:00:00". */
export function mediaDayLabel(createdAt: string, now: Date = new Date()): string {
  const day = (createdAt || '').slice(0, 10);
  const iso = (d: Date) =>
    `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  const yesterday = new Date(now);
  yesterday.setDate(now.getDate() - 1);
  if (day === iso(now)) return 'Hôm nay';
  if (day === iso(yesterday)) return 'Hôm qua';
  const [y, m, d] = day.split('-').map(Number);
  return y && m && d ? `${d} tháng ${m}, ${y}` : day;
}

/** Items grouped under their day label, keeping the newest-first order. */
export function groupByDay(items: ZaloMediaItem[], now?: Date): { label: string; items: ZaloMediaItem[] }[] {
  const groups: { label: string; items: ZaloMediaItem[] }[] = [];
  for (const it of items) {
    const label = mediaDayLabel(it.created_at, now);
    const last = groups[groups.length - 1];
    if (last && last.label === label) last.items.push(it);
    else groups.push({ label, items: [it] });
  }
  return groups;
}

/** The photo as the image viewer expects a message. */
export const asViewerMessage = (it: ZaloMediaItem, threadId: string): ZaloMessage => ({
  id: it.id,
  msg_id: null,
  thread_id: threadId,
  direction: it.direction,
  sender_id: it.sender_id,
  sender_name: it.sender_name,
  msg_type: 'image',
  content: '',
  media_url: it.media_url,
  booking_no: '',
  status: '',
  created_at: it.created_at,
  archive_status: it.archive_status,
});

/** Zalo no longer has it and the archive never got a copy. */
const isGone = (it: ZaloMediaItem) => it.archive_status === 'expired';

function fileIcon(name: string) {
  const ext = (name.split('.').pop() || '').toLowerCase();
  if (['xls', 'xlsx', 'csv'].includes(ext)) return FileSpreadsheet;
  if (['mp4', 'mov', 'avi', 'mkv', 'webm'].includes(ext)) return FileVideo;
  if (['mp3', 'm4a', 'aac', 'amr', 'wav', 'ogg'].includes(ext)) return FileAudio;
  if (['jpg', 'jpeg', 'png', 'gif', 'webp', 'heic'].includes(ext)) return FileImage;
  if (['zip', 'rar', '7z'].includes(ext)) return FileArchive;
  return FileText;
}

function hostOf(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./, '');
  } catch {
    return url;
  }
}

function timeOf(createdAt: string): string {
  return (createdAt || '').slice(11, 16);
}

interface Props {
  conv: ZaloConversation;
  onClose: () => void;
  /** Open the image viewer on `id`, walking `photos` with previous/next */
  onOpenPhoto: (photos: ZaloMessage[], id: number) => void;
}

/** One chat's photos, files and links, newest first, grouped by day (like Zalo's "Ảnh, file, link"). */
export const ZaloMediaPanel: React.FC<Props> = ({ conv, onClose, onOpenPhoto }) => {
  const [lookupOpen, setLookupOpen] = useState(false);
  const { addToast } = useToast();
  const [kind, setKind] = useState<ZaloMediaKind>('image');
  const [senders, setSenders] = useState<ZaloMediaSender[]>([]);
  const [senderId, setSenderId] = useState('');
  const [query, setQuery] = useState('');
  const [q, setQ] = useState('');
  const [items, setItems] = useState<ZaloMediaItem[]>([]);
  const [next, setNext] = useState<number | null>(null);
  const [loading, setLoading] = useState(false);
  const [failed, setFailed] = useState(false);
  const requestRef = useRef(0);

  const threadId = conv.thread_id;
  const nameOf = (s: { sender_name: string; is_me?: boolean; direction?: string }) =>
    s.is_me || s.direction === 'out' ? 'Bạn' : s.sender_name || 'Không rõ';

  // A new chat starts fresh: first tab, everyone, no search.
  useEffect(() => {
    setKind('image');
    setSenderId('');
    setQuery('');
    setQ('');
    getZaloMediaSenders(threadId).then(setSenders).catch(() => setSenders([]));
  }, [threadId]);

  useEffect(() => {
    const id = window.setTimeout(() => setQ(query.trim()), 300);
    return () => window.clearTimeout(id);
  }, [query]);

  const load = useCallback(
    async (beforeId?: number) => {
      const req = ++requestRef.current;
      setLoading(true);
      setFailed(false);
      try {
        const page = await getZaloConversationMedia(threadId, {
          kind,
          sender_id: senderId || undefined,
          q: q || undefined,
          before_id: beforeId,
          limit: PAGE,
        });
        if (req !== requestRef.current) return; // a newer filter won
        setItems((prev) => (beforeId ? [...prev, ...page.items] : page.items));
        setNext(page.next_before_id);
      } catch {
        if (req === requestRef.current) setFailed(true);
      } finally {
        if (req === requestRef.current) setLoading(false);
      }
    },
    [threadId, kind, senderId, q],
  );

  useEffect(() => {
    setItems([]);
    setNext(null);
    void load();
  }, [load]);

  const onScroll = (e: React.UIEvent<HTMLDivElement>) => {
    const box = e.currentTarget;
    if (next !== null && !loading && box.scrollHeight - box.scrollTop - box.clientHeight < 200) void load(next);
  };

  const openFolder = async () => {
    try {
      await openZaloChatArchiveFolder(threadId);
    } catch (e: any) {
      addToast(e?.response?.data?.detail || 'Không mở được thư mục', 'error');
    }
  };

  const groups = useMemo(() => groupByDay(items), [items]);
  const photos = useMemo(
    () => items.filter((it) => !isGone(it)).map((it) => asViewerMessage(it, threadId)),
    [items, threadId],
  );

  const renderPhoto = (it: ZaloMediaItem) =>
    isGone(it) ? (
      <div
        key={it.key}
        className="aspect-square bg-slate-100 dark:bg-slate-800 flex items-center justify-center text-[10px] text-slate-400 text-center px-1"
        title="Zalo đã xoá ảnh này và kho chưa kịp lưu"
      >
        Zalo đã xoá
      </div>
    ) : (
      <button
        key={it.key}
        type="button"
        onClick={() => onOpenPhoto(photos, it.id)}
        className="aspect-square bg-slate-100 dark:bg-slate-800 overflow-hidden cursor-zoom-in"
        title={`${nameOf(it)} • ${timeOf(it.created_at)}`}
      >
        <img
          src={zaloMessageMediaUrl(it)}
          referrerPolicy="no-referrer"
          loading="lazy"
          alt={`Ảnh của ${nameOf(it)} lúc ${timeOf(it.created_at)}`}
          onError={(e) => onArchivedImageError(e.currentTarget, it, 'opacity')}
          className="w-full h-full object-cover"
        />
      </button>
    );

  const renderFile = (it: ZaloMediaItem) => {
    const Icon = fileIcon(it.name);
    const meta = [it.size ? sizeText(it.size) : '', nameOf(it), timeOf(it.created_at)].filter(Boolean).join(' · ');
    const body = (
      <>
        <Icon className="w-8 h-8 shrink-0 text-blue-500" />
        <div className="min-w-0 flex-1">
          <div className={`text-xs font-medium truncate ${isGone(it) ? 'line-through text-slate-400' : 'text-slate-800 dark:text-slate-100'}`}>
            {it.name || 'Tệp đính kèm'}
          </div>
          <div className="text-[10px] text-slate-400 truncate">{isGone(it) ? `Zalo đã xoá · ${meta}` : meta}</div>
        </div>
      </>
    );
    return isGone(it) ? (
      <div key={it.key} className="flex items-center gap-2 px-2 py-1.5">{body}</div>
    ) : (
      <a
        key={it.key}
        href={zaloMessageMediaUrl(it)}
        target="_blank"
        rel="noreferrer"
        className="flex items-center gap-2 px-2 py-1.5 rounded-lg hover:bg-slate-50 dark:hover:bg-slate-800"
        title={it.name}
      >
        {body}
      </a>
    );
  };

  const renderLink = (it: ZaloMediaItem) => (
    <a
      key={it.key}
      href={it.url}
      target="_blank"
      rel="noreferrer"
      className="flex items-start gap-2 px-2 py-1.5 rounded-lg hover:bg-slate-50 dark:hover:bg-slate-800"
      title={it.url}
    >
      <Link2 className="w-4 h-4 mt-0.5 shrink-0 text-blue-500" />
      <div className="min-w-0 flex-1">
        <div className="text-xs font-semibold text-slate-800 dark:text-slate-100 truncate">{hostOf(it.url)}</div>
        {it.name && it.name !== it.url && (
          <div className="text-[11px] text-slate-500 dark:text-slate-400 line-clamp-2 break-words">{it.name}</div>
        )}
        <div className="text-[10px] text-slate-400 truncate">
          {nameOf(it)} · {timeOf(it.created_at)}
        </div>
      </div>
    </a>
  );

  const empty = { image: 'Chưa có ảnh nào', file: 'Chưa có file nào', link: 'Chưa có link nào' }[kind];

  return (
    <div className="flex flex-col h-full min-h-0" aria-label="Ảnh, file, link">
      <div className="px-3 py-2.5 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between gap-2">
        <span className="text-xs font-bold text-slate-700 dark:text-slate-200">Ảnh, file, link</span>
        <div className="flex items-center gap-1">
          <button
            type="button"
            onClick={() => setLookupOpen(true)}
            aria-label="Tìm mọi loại tin"
            title="Tìm văn bản, ảnh, tệp, link, tin thoại, nhãn dán, danh thiếp, vị trí, cuộc gọi trong chat này"
            className="p-1 rounded-md text-slate-500 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
          >
            <Search className="w-4 h-4" />
          </button>
          <button
            type="button"
            onClick={openFolder}
            aria-label="Mở thư mục chat này"
            title="Mở thư mục chat này trong kho Zalo"
            className="p-1 rounded-md text-slate-500 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
          >
            <FolderOpen className="w-4 h-4" />
          </button>
          <button
            type="button"
            onClick={onClose}
            aria-label="Đóng"
            title="Đóng, quay về Việc hôm nay"
            className="p-1 rounded-md text-slate-500 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      </div>
      <button
        type="button"
        onClick={() => setLookupOpen(true)}
        className="mx-3 mt-2 inline-flex items-center justify-center gap-1.5 px-2 py-1.5 text-[11px] font-semibold rounded-lg border border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
      >
        <Search className="w-3.5 h-3.5" />
        Tìm tin: văn bản, tin thoại, nhãn dán, danh thiếp...
      </button>
      {lookupOpen && (
        <ZaloMessageSearch
          open
          initialThisChat
          currentThreadId={conv.thread_id}
          currentChatName={conv.display_name}
          onClose={() => setLookupOpen(false)}
          onOpenChat={() => {}}
        />
      )}

      <div className="flex border-b border-slate-200 dark:border-slate-800" role="tablist">
        {TABS.map((tab) => (
          <button
            key={tab.id}
            type="button"
            role="tab"
            aria-selected={kind === tab.id}
            onClick={() => setKind(tab.id)}
            className={`flex-1 py-2 text-xs font-semibold border-b-2 cursor-pointer ${
              kind === tab.id
                ? 'border-blue-600 text-slate-900 dark:text-slate-100'
                : 'border-transparent text-slate-400 hover:text-slate-600'
            }`}
          >
            {tab.label}
          </button>
        ))}
      </div>

      <div className="p-2 space-y-1.5 border-b border-slate-100 dark:border-slate-800">
        {senders.length > 1 && (
          <select
            value={senderId}
            onChange={(e) => setSenderId(e.target.value)}
            aria-label="Theo người gửi"
            className="w-full text-xs rounded-md border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 px-2 py-1"
          >
            <option value="">Theo người gửi: tất cả</option>
            {senders.map((s) => (
              <option key={s.sender_id} value={s.sender_id}>
                {nameOf(s)} ({s.count})
              </option>
            ))}
          </select>
        )}
        {kind !== 'image' && (
          <label className="flex items-center gap-1.5 rounded-md border border-slate-200 dark:border-slate-700 px-2 py-1">
            <Search className="w-3.5 h-3.5 text-slate-400" />
            <input
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder={kind === 'file' ? 'Tìm tên file...' : 'Tìm link...'}
              aria-label="Tìm"
              className="flex-1 min-w-0 bg-transparent text-xs outline-none"
            />
          </label>
        )}
      </div>

      <div className="flex-1 overflow-y-auto min-h-0" onScroll={onScroll} data-testid="media-scroll">
        {groups.map((g) => (
          <div key={g.label}>
            <div className="px-3 pt-3 pb-1.5 text-[11px] font-semibold text-slate-500 dark:text-slate-400">{g.label}</div>
            {kind === 'image' ? (
              <div className="grid grid-cols-3 gap-0.5 px-0.5">{g.items.map(renderPhoto)}</div>
            ) : (
              <div className="px-1">{g.items.map(kind === 'file' ? renderFile : renderLink)}</div>
            )}
          </div>
        ))}
        {loading && (
          <div className="flex justify-center py-4">
            <Loader2 className="w-4 h-4 animate-spin text-slate-400" />
          </div>
        )}
        {!loading && failed && (
          <button
            type="button"
            onClick={() => void load(items.length ? next ?? undefined : undefined)}
            className="w-full py-4 text-xs text-rose-600 hover:underline cursor-pointer"
          >
            Không tải được — bấm để thử lại
          </button>
        )}
        {!loading && !failed && items.length === 0 && (
          <p className="py-8 text-center text-xs text-slate-400">{q ? 'Không tìm thấy' : empty}</p>
        )}
        {!loading && !failed && items.length > 0 && next === null && (
          <p className="py-4 text-center text-[11px] text-slate-400">
            {items.length} mục · chỉ gồm tin đã có trong app
          </p>
        )}
      </div>
    </div>
  );
};
