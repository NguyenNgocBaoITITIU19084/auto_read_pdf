// Pieces of the Zalo chat: call bubble, quote, mentions, recalled tag, read receipt, the message menu,
// the reply bar, the forward dialog and the @mention picker.
import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { ChevronDown, ChevronUp, Copy, CornerUpLeft, Forward, Droplets, Fuel, Image as ImageIcon, Paperclip, Phone, PhoneMissed, Pin, PinOff, RotateCcw, ScanLine, Search, Users, Video, X } from 'lucide-react';
import { useApp } from '../../context/AppContext';
import type { ZaloConversation, ZaloGroupMember, ZaloMessage, ZaloPinnedMessage, ZaloReceiptSummary } from '../../types';
import { zaloMessageMediaUrl } from '../../services/zaloApi';
import {
  callLabel,
  mentionSegments,
  menuState,
  MENTION_ALL_UID,
  parseCall,
  parseQuote,
  ZALO_REACTIONS,
} from './zaloChat';

const fill = (tpl: string, vars: Record<string, string | number>) =>
  tpl.replace(/\{(\w+)\}/g, (_, k) => String(vars[k] ?? ''));

/** A call log, centred like Zalo's: voice/video icon, red when missed, with its duration. */
export const CallBubble: React.FC<{ m: Pick<ZaloMessage, 'call_json' | 'content' | 'direction'>; time?: string }> = ({ m, time }) => {
  const { t } = useApp();
  const call = parseCall(m.call_json);
  const label = call ? callLabel(call, t.zaloChat) : m.content;
  const Icon = call?.missed ? PhoneMissed : call?.video ? Video : Phone;
  return (
    <div className="flex justify-center" data-testid="call-bubble">
      <div
        className={`inline-flex items-center gap-2 rounded-full border px-3 py-1.5 text-xs shadow-sm ${
          call?.missed
            ? 'border-rose-200 bg-rose-50 text-rose-700 dark:border-rose-900 dark:bg-rose-950/40 dark:text-rose-300'
            : 'border-slate-200 bg-white text-slate-700 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200'
        }`}
      >
        <Icon className="w-3.5 h-3.5 shrink-0" />
        <span className="font-medium">{label}</span>
        {time && <span className="text-[10px] text-slate-400">{time}</span>}
      </div>
    </div>
  );
};

/** The message this one replies to, shown above its text. */
/** The message a reply quotes, above its text: who wrote it ("Bạn" for ours) and its text. Clicking it jumps to
 *  the quoted message when the backend found it (`quote.ref_id`). */
export const QuoteBlock: React.FC<{
  raw?: string;
  quote?: ZaloMessage['quote'];
  isOut: boolean;
  /** Name for a sender id Zalo sent without a name (group members). */
  nameOf?: (uid: string) => string;
  onJump?: (messageId: number) => void;
}> = ({ raw, quote, isOut, nameOf, onJump }) => {
  const { t } = useApp();
  const q = quote ?? parseQuote(raw);
  if (!q || (!q.text && !q.sender_name)) return null;
  const mine = !!quote?.mine;
  const name = mine ? t.zaloChat.you : q.sender_name || (q.sender_id && nameOf ? nameOf(q.sender_id) : '');
  const refId = quote?.ref_id ?? null;
  const jumpable = refId !== null && !!onJump;
  return (
    <div
      data-testid="quote-block"
      role={jumpable ? 'button' : undefined}
      title={jumpable ? t.zaloChat.jumpToQuoted : undefined}
      onClick={jumpable ? () => onJump!(refId!) : undefined}
      className={`mb-1.5 border-l-2 pl-2 py-0.5 text-[11px] rounded-r ${
        isOut ? 'border-blue-200 bg-blue-700/40 text-blue-50' : 'border-blue-500 bg-slate-100 dark:bg-slate-700/60 text-slate-600 dark:text-slate-300'
      } ${jumpable ? 'cursor-pointer hover:brightness-110' : ''}`}
    >
      <div className="font-semibold">{name || t.zaloChat.quotedMessage}</div>
      <div className="line-clamp-2 whitespace-pre-wrap break-words">{q.text}</div>
    </div>
  );
};

/** Text with its @mentions in bold blue; other runs go through `renderText` (links). */
export const MentionText: React.FC<{
  content: string;
  mentionsJson?: string;
  isOut: boolean;
  renderText?: (text: string) => React.ReactNode;
  /** Click on a person's @mention (not @All). */
  onMention?: (uid: string, text: string) => void;
}> = ({ content, mentionsJson, isOut, renderText, onMention }) => {
  const segs = mentionSegments(content, mentionsJson);
  return (
    <>
      {segs.map((s, i) =>
        s.uid !== undefined ? (
          <span
            key={i}
            data-mention={s.uid}
            {...(onMention && s.uid !== MENTION_ALL_UID
              ? {
                  role: 'button',
                  tabIndex: 0,
                  title: 'Xem hồ sơ',
                  onClick: (e: React.MouseEvent) => {
                    e.stopPropagation();
                    onMention(s.uid!, s.text);
                  },
                  onKeyDown: (e: React.KeyboardEvent) => {
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault();
                      onMention(s.uid!, s.text);
                    }
                  },
                }
              : {})}
            className={`font-semibold ${isOut ? 'text-white underline decoration-blue-200' : 'text-blue-600 dark:text-blue-400'} ${
              onMention && s.uid !== MENTION_ALL_UID ? 'cursor-pointer hover:underline' : ''
            }`}
          >
            {s.text}
          </span>
        ) : (
          <React.Fragment key={i}>{renderText ? renderText(s.text) : s.text}</React.Fragment>
        )
      )}
    </>
  );
};

/** Above a pinned message, like Messenger's "Đã ghim". */
export const PinnedTag: React.FC = () => {
  const { t } = useApp();
  return (
    <span data-testid="pinned-tag" className="inline-flex items-center gap-1 mb-0.5 text-[10px] font-medium text-slate-400">
      <Pin className="w-3 h-3 text-rose-500 fill-rose-500 rotate-45" />
      {t.zaloChat.pins.tag}
    </span>
  );
};

/** A line Zalo writes into the chat itself ("X đã ghim tin nhắn ..."), centred like a date line. */
export const NoticeLine: React.FC<{ text: string; time?: string }> = ({ text, time }) => (
  <div data-testid="notice-line" className="flex justify-center px-6">
    <span title={time} className="inline-flex items-center gap-1.5 max-w-full rounded-full bg-slate-100 dark:bg-slate-800/70 px-3 py-1 text-[11px] text-slate-500 dark:text-slate-400">
      {/ghim|pin/i.test(text) && <Pin className="w-3 h-3 shrink-0 text-rose-500 fill-rose-500 rotate-45" />}
      <span className="truncate">{text}</span>
    </span>
  </div>
);

export const RecalledTag: React.FC<{ isOut: boolean }> = ({ isOut }) => {
  const { t } = useApp();
  return (
    <span
      title={t.zaloChat.recalledHint}
      className={`inline-flex items-center gap-1 text-[10px] font-semibold italic ${isOut ? 'text-blue-100' : 'text-slate-400'}`}
    >
      <RotateCcw className="w-3 h-3" />
      {t.zaloChat.recalled}
    </span>
  );
};

/** "Đã gửi / Đã nhận / Đã xem" under our last message; in a group, the faces of who saw it (names on hover). */
export const ReceiptLine: React.FC<{
  receipt: ZaloReceiptSummary | null;
  isGroup: boolean;
  /** Name / avatar the chat already knows for a uid (group member list), used when the receipt has none. */
  resolve?: (uid: string) => { name?: string; avatar?: string } | undefined;
}> = ({ receipt, isGroup, resolve }) => {
  const { t } = useApp();
  if (!receipt || !receipt.status) return null;
  const label = t.zaloChat.receipt[receipt.status];
  const seers =
    receipt.status !== 'seen'
      ? []
      : receipt.seen_users?.length
      ? receipt.seen_users.map((u) => {
          const known = resolve?.(u.uid);
          return { uid: u.uid, name: u.name || known?.name || '', avatar: u.avatar || known?.avatar || '' };
        })
      : receipt.seen_by.map((n) => {
          const known = resolve?.(n);
          return { uid: n, name: known?.name || n, avatar: known?.avatar || '' };
        });
  const names = seers.map((s) => s.name || 'Thành viên');
  const title = names.length ? fill(t.zaloChat.receipt.seenBy, { names: names.join(', ') }) : undefined;
  const shown = seers.slice(0, SEEN_FACES);
  const faces = isGroup && seers.length > 0;
  const face =
    'w-4 h-4 rounded-full ring-1 ring-white dark:ring-slate-900 overflow-hidden inline-flex items-center justify-center text-[7px] font-bold';
  // Hovering a face names that person, right away (a native tooltip takes a second and shows only once).
  const tip = (text: string) => (
    <span
      role="tooltip"
      className="pointer-events-none absolute bottom-full right-0 mb-1 z-30 hidden group-hover/face:block whitespace-nowrap rounded-md bg-slate-800 dark:bg-slate-700 px-2 py-1 text-[11px] font-medium text-white shadow-lg"
    >
      {text}
    </span>
  );
  return (
    <span
      data-testid="receipt-line"
      title={faces ? undefined : title}
      aria-label={title}
      className={`text-[10px] mt-0.5 inline-flex items-center gap-1 ${receipt.status === 'seen' ? 'text-blue-500 font-semibold' : 'text-slate-400'}`}
    >
      {label}
      {faces && (
        <span className="inline-flex items-center -space-x-1">
          {shown.map((s, i) => (
            <span key={s.uid} className="relative group/face inline-flex" data-testid="seen-face">
              <span className={`${face} bg-slate-300 dark:bg-slate-600 text-white`}>
                {s.avatar ? (
                  <img src={s.avatar} alt={names[i]} referrerPolicy="no-referrer" className="w-full h-full object-cover" />
                ) : (
                  (s.name || '?').trim().slice(0, 1).toUpperCase()
                )}
              </span>
              {tip(names[i])}
            </span>
          ))}
          {seers.length > shown.length && (
            <span className="relative group/face inline-flex" data-testid="seen-face">
              <span className={`${face} bg-slate-200 dark:bg-slate-700 text-slate-600 dark:text-slate-200`}>
                +{seers.length - shown.length}
              </span>
              {tip(names.slice(shown.length).join(', '))}
            </span>
          )}
        </span>
      )}
    </span>
  );
};

const SEEN_FACES = 5;

export type MessageAction = 'reply' | 'copy' | 'copyImage' | 'forward' | 'recall' | 'scan' | 'fuel' | 'urea' | 'attachFuel' | 'pin' | 'unpin' | { react: string };

/** Right-click menu of one message. */
export const MessageMenu: React.FC<{
  m: ZaloMessage;
  x: number;
  y: number;
  connected: boolean;
  /** A photo or PDF that can be read for a booking (works offline: the file is in the archive). */
  canScan?: boolean;
  /** A text or photo that can be read into the fuel log (works in any chat, watched or not). */
  canFuel?: boolean;
  /** A text or photo that can be added by hand to a fuel ticket already in the log. */
  canAttachFuel?: boolean;
  /** A photo to put on the clipboard (works offline and on recalled photos). */
  canCopyImage?: boolean;
  onAction: (action: MessageAction) => void;
  onClose: () => void;
}> = ({ m, x, y, connected, canScan = false, canFuel = false, canAttachFuel = false, canCopyImage = false, onAction, onClose }) => {
  const { t } = useApp();
  const ref = useRef<HTMLDivElement | null>(null);
  const state = menuState(m, connected);
  const mine = new Set((m.reactions || []).filter((r) => r.mine).map((r) => r.icon));
  // Keep the whole menu on screen: open it upwards from a message near the bottom.
  const [top, setTop] = useState(y);
  useLayoutEffect(() => {
    const h = ref.current?.offsetHeight || 0;
    setTop(Math.max(8, Math.min(y, window.innerHeight - h - 8)));
  }, [y]);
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
  const reasonText = (r: string) => (r ? (t.zaloChat.menu as Record<string, string>)[r] || '' : '');
  const item = (key: 'reply' | 'copy' | 'forward' | 'recall', Icon: React.ElementType, danger = false) => {
    const s = state[key];
    if (s.hidden) return null;
    return (
      <button
        type="button"
        role="menuitem"
        disabled={s.disabled}
        title={reasonText(s.reason)}
        onClick={() => {
          onAction(key);
          onClose();
        }}
        className={`w-full flex items-center gap-2 px-3 py-1.5 text-xs text-left disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer ${
          danger ? 'text-rose-600 hover:bg-rose-50 dark:hover:bg-rose-950/40' : 'text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800'
        }`}
      >
        <Icon className="w-3.5 h-3.5" />
        {t.zaloChat.menu[key]}
      </button>
    );
  };
  return (
    <div
      ref={ref}
      role="menu"
      style={{ left: Math.min(x, window.innerWidth - 240), top }}
      className="fixed z-50 w-56 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 shadow-xl py-1"
      onContextMenu={(e) => e.preventDefault()}
    >
      <div className="flex items-center justify-between px-2 pb-1 border-b border-slate-100 dark:border-slate-800" title={reasonText(state.react.reason) || t.zaloChat.menu.react}>
        {ZALO_REACTIONS.map((r) => (
          <button
            key={r.icon}
            type="button"
            aria-label={r.emoji}
            disabled={state.react.disabled}
            onClick={() => {
              onAction({ react: mine.has(r.icon) ? '' : r.icon });
              onClose();
            }}
            className={`text-lg leading-none rounded-full p-1 hover:scale-125 transition-transform disabled:opacity-40 disabled:hover:scale-100 cursor-pointer ${
              mine.has(r.icon) ? 'bg-blue-100 dark:bg-blue-900/50' : ''
            }`}
          >
            {r.emoji}
          </button>
        ))}
      </div>
      {item('reply', CornerUpLeft)}
      {item('copy', Copy)}
      {canCopyImage && (
        <button
          type="button"
          role="menuitem"
          onClick={() => {
            onAction('copyImage');
            onClose();
          }}
          className="w-full flex items-center gap-2 px-3 py-1.5 text-xs text-left text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
        >
          <ImageIcon className="w-3.5 h-3.5" />
          {t.zaloChat.menu.copyImage}
        </button>
      )}
      {canScan && (
        <button
          type="button"
          role="menuitem"
          onClick={() => {
            onAction('scan');
            onClose();
          }}
          className="w-full flex items-center gap-2 px-3 py-1.5 text-xs text-left text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
        >
          <ScanLine className="w-3.5 h-3.5" />
          {t.zaloChat.menu.scan}
        </button>
      )}
      {canFuel && (
        <button
          type="button"
          role="menuitem"
          title={t.zaloChat.menu.fuelHint}
          onClick={() => {
            onAction('fuel');
            onClose();
          }}
          className="w-full flex items-center gap-2 px-3 py-1.5 text-xs text-left text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
        >
          <Fuel className="w-3.5 h-3.5 text-amber-500" />
          {t.zaloChat.menu.fuel}
        </button>
      )}
      {canFuel && (
        <button
          type="button"
          role="menuitem"
          title={t.zaloChat.menu.ureaHint}
          onClick={() => {
            onAction('urea');
            onClose();
          }}
          className="w-full flex items-center gap-2 px-3 py-1.5 text-xs text-left text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
        >
          <Droplets className="w-3.5 h-3.5 text-cyan-500" />
          {t.zaloChat.menu.urea}
        </button>
      )}
      {canAttachFuel && (
        <button
          type="button"
          role="menuitem"
          // in a ticket: moved from that ticket's panel ("Chuyển sang phiếu"); being read: the reader places it
          disabled={!!m.fuel_status}
          title={m.fuel_status === 'added' ? t.zaloChat.menu.attachFuelTaken
            : m.fuel_status === 'reading' ? t.zaloChat.menu.attachFuelReading : t.zaloChat.menu.attachFuelHint}
          onClick={() => {
            onAction('attachFuel');
            onClose();
          }}
          className="w-full flex items-center gap-2 px-3 py-1.5 text-xs text-left text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer"
        >
          <Paperclip className="w-3.5 h-3.5 text-amber-500" />
          {t.zaloChat.menu.attachFuel}
        </button>
      )}
      {/* local to the app: works offline, on recalled messages and on ones synced from the phone */}
      <button
        type="button"
        role="menuitem"
        title={m.pinned ? undefined : t.zaloChat.menu.pinHint}
        onClick={() => {
          onAction(m.pinned ? 'unpin' : 'pin');
          onClose();
        }}
        className="w-full flex items-center gap-2 px-3 py-1.5 text-xs text-left text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
      >
        {m.pinned ? <PinOff className="w-3.5 h-3.5" /> : <Pin className="w-3.5 h-3.5" />}
        {m.pinned ? t.zaloChat.menu.unpin : t.zaloChat.menu.pin}
      </button>
      {item('forward', Forward)}
      {item('recall', RotateCcw, true)}
    </div>
  );
};

/** Pinned messages at the top of the chat: the latest pin, or all of them when opened. A click jumps to the message. */
export const PinnedBar: React.FC<{
  pins: ZaloPinnedMessage[];
  onJump: (pin: ZaloPinnedMessage) => void;
  onUnpin: (pin: ZaloPinnedMessage) => void;
}> = ({ pins, onJump, onUnpin }) => {
  const { t } = useApp();
  const [open, setOpen] = useState(false);
  if (!pins.length) return null;
  const tp = t.zaloChat.pins;
  const shown = open ? pins : pins.slice(0, 1);
  const who = (p: ZaloPinnedMessage) => (p.direction === 'out' ? t.zaloChat.you : p.sender_name || '');
  const text = (p: ZaloPinnedMessage) => (p.recalled_at && !p.content ? tp.recalled : p.preview);
  return (
    <div data-testid="pinned-bar" className="border-b border-slate-200 dark:border-slate-800 bg-amber-50/70 dark:bg-amber-950/20 px-3 py-1.5">
      {open && (
        <div className="flex items-center justify-between pb-1 text-[11px] font-semibold text-amber-800 dark:text-amber-300">
          <span>
            {tp.title} ({pins.length})
          </span>
          <button type="button" onClick={() => setOpen(false)} className="flex items-center gap-0.5 hover:underline cursor-pointer">
            {tp.collapse}
            <ChevronUp className="w-3.5 h-3.5" />
          </button>
        </div>
      )}
      <div className={open ? 'max-h-56 overflow-y-auto space-y-0.5' : ''}>
        {shown.map((p) => (
          <div key={p.id} className="group flex items-center gap-2 rounded-md hover:bg-amber-100/70 dark:hover:bg-amber-900/30">
            <button
              type="button"
              title={tp.jump}
              onClick={() => onJump(p)}
              className="flex-1 min-w-0 flex items-center gap-2 px-1 py-0.5 text-left cursor-pointer"
            >
              <span title={p.on_zalo ? tp.onZalo : tp.appOnly} className="shrink-0">
                <Pin className={`w-3.5 h-3.5 ${p.on_zalo ? 'text-amber-600 fill-amber-500' : 'text-slate-400'}`} />
              </span>
              <span className="min-w-0 flex-1">
                {who(p) && <span className="text-[11px] font-semibold text-slate-700 dark:text-slate-200">{who(p)}: </span>}
                <span className={`text-[11px] ${p.recalled_at && !p.content ? 'italic text-slate-400' : 'text-slate-600 dark:text-slate-300'}`}>
                  {text(p)}
                </span>
              </span>
            </button>
            <button
              type="button"
              title={tp.unpin}
              aria-label={tp.unpin}
              onClick={() => onUnpin(p)}
              className="p-1 text-slate-400 hover:text-rose-500 opacity-60 group-hover:opacity-100 cursor-pointer"
            >
              <PinOff className="w-3.5 h-3.5" />
            </button>
          </div>
        ))}
      </div>
      {!open && pins.length > 1 && (
        <button
          type="button"
          title={tp.showAll}
          onClick={() => setOpen(true)}
          className="ml-6 flex items-center gap-0.5 text-[11px] text-amber-700 dark:text-amber-300 hover:underline cursor-pointer"
        >
          {fill(tp.more, { n: pins.length - 1 })}
          <ChevronDown className="w-3.5 h-3.5" />
        </button>
      )}
    </div>
  );
};

/** Above the composer while replying. */
export const ReplyBar: React.FC<{ m: ZaloMessage; onCancel: () => void }> = ({ m, onCancel }) => {
  const { t } = useApp();
  const name = m.direction === 'out' ? t.zaloChat.you : m.sender_name || '';
  return (
    <div data-testid="reply-bar" className="flex items-start gap-2 rounded-lg border-l-2 border-blue-500 bg-blue-50 dark:bg-blue-950/30 px-2.5 py-1.5">
      <CornerUpLeft className="w-3.5 h-3.5 mt-0.5 text-blue-600 shrink-0" />
      <div className="flex-1 min-w-0">
        <div className="text-[11px] font-semibold text-blue-700 dark:text-blue-300">{fill(t.zaloChat.replyingTo, { name })}</div>
        <div className="text-[11px] text-slate-600 dark:text-slate-300 truncate">{m.content}</div>
      </div>
      <button type="button" onClick={onCancel} title={t.zaloChat.cancelReply} className="text-slate-400 hover:text-rose-500 cursor-pointer">
        <X className="w-3.5 h-3.5" />
      </button>
    </div>
  );
};

/** A chat's picture, or its first two letters when it has none or the link no longer loads. */
export const ConvAvatar: React.FC<{ src?: string | null; name: string; size?: string }> = ({ src, name, size = 'w-8 h-8' }) => {
  const [broken, setBroken] = useState(false);
  return (
    <span
      className={`${size} rounded-full bg-slate-200 dark:bg-slate-700 flex items-center justify-center text-[10px] font-bold text-slate-700 dark:text-slate-200 shrink-0 overflow-hidden`}
    >
      {src && !broken ? (
        <img src={src} alt="" loading="lazy" className="w-full h-full object-cover" onError={() => setBroken(true)} />
      ) : (
        name.trim().slice(0, 2).toUpperCase()
      )}
    </span>
  );
};

const STICKER_PREVIEW = /^\[\^(\d+),(\d+)\^\]$/;

/** What is being forwarded: the sticker, the photo, the link, or the text. */
const ForwardPreview: React.FC<{ m: ZaloMessage }> = ({ m }) => {
  const box = 'rounded-lg bg-slate-100 dark:bg-slate-800 px-3 py-2 text-xs text-slate-600 dark:text-slate-300';
  const sticker = STICKER_PREVIEW.exec((m.content || '').trim());
  if (sticker) {
    return (
      <div className={box}>
        <img src={`https://zalo-api.zadn.vn/api/emoticon/sticker/webpc?eid=${sticker[2]}&size=130`} alt="Nhãn dán" className="h-16 w-16 object-contain" />
      </div>
    );
  }
  if (m.msg_type === 'image') {
    const src = zaloMessageMediaUrl(m);
    let isLink = false;
    try {
      isLink = !/(^|\.)(zdn\.vn|zadn\.vn|dlfl\.vn|zaloapp\.com)$/i.test(new URL(m.media_url).hostname);
    } catch {
      isLink = false;
    }
    if (isLink) {
      return (
        <div className={`${box} space-y-0.5`}>
          {m.content && <div className="font-semibold line-clamp-2">{m.content}</div>}
          <div className="text-blue-600 dark:text-blue-300 truncate">{m.media_url}</div>
        </div>
      );
    }
    return (
      <div className={box}>
        <img src={src} alt="Ảnh" className="max-h-28 rounded object-contain" />
      </div>
    );
  }
  return <div className={`${box} line-clamp-3 whitespace-pre-wrap`}>{m.content}</div>;
};

/** Pick chats to forward a message to (text, photo, link or sticker). */
export const ForwardDialog: React.FC<{
  m: ZaloMessage;
  conversations: ZaloConversation[];
  busy: boolean;
  onSend: (targets: ZaloConversation[]) => void;
  onClose: () => void;
}> = ({ m, conversations, busy, onSend, onClose }) => {
  const { t } = useApp();
  const [q, setQ] = useState('');
  const [picked, setPicked] = useState<string[]>([]);
  const list = useMemo(() => {
    const needle = q.trim().toLowerCase();
    return conversations.filter((c) => {
      const name = `${c.driver_name || ''} ${c.display_name || ''} ${c.phone || ''}`.toLowerCase();
      return !needle || name.includes(needle);
    });
  }, [conversations, q]);
  const toggle = (id: string) => setPicked((p) => (p.includes(id) ? p.filter((x) => x !== id) : [...p, id]));
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40" onMouseDown={onClose}>
      <div
        role="dialog"
        aria-label={t.zaloChat.forward.title}
        onMouseDown={(e) => e.stopPropagation()}
        className="w-[420px] max-h-[80vh] flex flex-col rounded-xl bg-white dark:bg-slate-900 shadow-2xl border border-slate-200 dark:border-slate-700"
      >
        <div className="px-4 py-3 border-b border-slate-200 dark:border-slate-700 flex items-center justify-between">
          <h3 className="text-sm font-bold text-slate-800 dark:text-slate-100">{t.zaloChat.forward.title}</h3>
          <button type="button" onClick={onClose} className="text-slate-400 hover:text-slate-600 cursor-pointer">
            <X className="w-4 h-4" />
          </button>
        </div>
        <div className="px-4 pt-3">
          <ForwardPreview m={m} />
          <div className="relative mt-2">
            <Search className="w-3.5 h-3.5 absolute left-2.5 top-2 text-slate-400" />
            <input
              value={q}
              onChange={(e) => setQ(e.target.value)}
              placeholder={t.zaloChat.forward.search}
              className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 pl-8 pr-2 py-1.5 text-xs"
            />
          </div>
        </div>
        <ul className="flex-1 overflow-y-auto px-2 py-2">
          {list.map((c) => (
            <li key={c.thread_id}>
              <label className="flex items-center gap-2 rounded-md px-2 py-1.5 hover:bg-slate-50 dark:hover:bg-slate-800 cursor-pointer text-xs">
                <input type="checkbox" checked={picked.includes(c.thread_id)} onChange={() => toggle(c.thread_id)} />
                <ConvAvatar src={c.avatar} name={c.driver_name || c.display_name || c.thread_id} />
                <span className="flex-1 truncate text-slate-700 dark:text-slate-200">{c.driver_name || c.display_name || c.thread_id}</span>
                {c.thread_type === 'group' && (
                  <span className="inline-flex items-center gap-0.5 text-[10px] text-slate-400">
                    <Users className="w-3 h-3" />
                    {t.zaloChat.forward.group}
                  </span>
                )}
              </label>
            </li>
          ))}
        </ul>
        <div className="px-4 py-3 border-t border-slate-200 dark:border-slate-700 flex justify-end gap-2">
          <button type="button" onClick={onClose} className="px-3 py-1.5 rounded-md text-xs text-slate-600 hover:bg-slate-100 dark:text-slate-300 dark:hover:bg-slate-800 cursor-pointer">
            {t.zaloChat.forward.cancel}
          </button>
          <button
            type="button"
            disabled={picked.length === 0 || busy}
            onClick={() => onSend(conversations.filter((c) => picked.includes(c.thread_id)))}
            className="px-3 py-1.5 rounded-md bg-blue-600 hover:bg-blue-700 disabled:opacity-50 text-white text-xs font-semibold cursor-pointer"
          >
            {fill(t.zaloChat.forward.send, { n: picked.length })}
          </button>
        </div>
      </div>
    </div>
  );
};

/** Members matching what is typed after "@" ("@Tất cả" first). */
export function mentionOptions(members: ZaloGroupMember[], query: string, everyone: string): ZaloGroupMember[] {
  const fold = (s: string) => s.normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/đ/g, 'd').replace(/Đ/g, 'D').toLowerCase();
  const q = fold(query.trim());
  const all = { uid: MENTION_ALL_UID, name: everyone, avatar: '' };
  return [all, ...members].filter((m) => !q || fold(m.name).includes(q)).slice(0, 8);
}

export const MentionPicker: React.FC<{
  options: ZaloGroupMember[];
  active: number;
  loading: boolean;
  onPick: (m: ZaloGroupMember) => void;
  onHover: (i: number) => void;
}> = ({ options, active, loading, onPick, onHover }) => {
  const { t } = useApp();
  return (
    <ul
      role="listbox"
      className="absolute bottom-full left-0 mb-1 w-72 max-h-60 overflow-y-auto rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 shadow-lg p-1 z-20"
    >
      {options.map((m, i) => (
        <li key={m.uid}>
          <button
            type="button"
            role="option"
            aria-selected={i === active}
            onMouseDown={(e) => {
              e.preventDefault();
              onPick(m);
            }}
            onMouseEnter={() => onHover(i)}
            className={`w-full flex items-center gap-2 rounded-md px-2 py-1.5 text-left text-xs cursor-pointer ${i === active ? 'bg-blue-50 dark:bg-blue-950/40' : ''}`}
          >
            <span className="w-6 h-6 rounded-full bg-slate-200 dark:bg-slate-700 overflow-hidden flex items-center justify-center text-[10px] font-bold shrink-0">
              {m.avatar ? <img src={m.avatar} alt="" className="w-full h-full object-cover" /> : m.uid === MENTION_ALL_UID ? '@' : m.name.slice(0, 1).toUpperCase()}
            </span>
            <span className="flex-1 truncate font-medium text-slate-700 dark:text-slate-200">{m.name}</span>
            {m.uid === MENTION_ALL_UID && <span className="text-[10px] text-slate-400">{t.zaloChat.mention.everyoneHint}</span>}
          </button>
        </li>
      ))}
      {loading && <li className="px-2 py-1 text-[10px] text-slate-400">{t.zaloChat.mention.loading}</li>}
      {!loading && options.length === 0 && <li className="px-2 py-1 text-[10px] text-slate-400">{t.zaloChat.mention.empty}</li>}
      <li className="px-2 pt-1 text-[10px] text-slate-400">{t.zaloChat.mention.hint}</li>
    </ul>
  );
};
