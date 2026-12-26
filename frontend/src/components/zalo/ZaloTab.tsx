import { useZaloDraft, discardAccountDrafts, rememberChat, resumeChat } from './useZaloDraft';
import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { copyImageToClipboard, extractClipboardFiles, isImageFile } from '../booking/clipboard';
import { ZaloVoiceNote, ZaloVoiceRecorder } from './ZaloVoiceRecorder';
import { ZaloExpressionPanel } from './ZaloExpressionPanel';
import { ZaloDrawingModal } from './ZaloDrawingModal';
import { ZaloFeatureMenu } from './ZaloFeatureMenu';
import { ZaloHeaderMenu } from './ZaloHeaderMenu';
import { UnscannedFuelButton } from './UnscannedFuelButton';
import { LabelDot, LabelFilter, LabelManager, LabelPills } from './ZaloLabels';
import {
  ContactCardBlock,
  ContactPickerModal,
  LocationCardBlock,
  LocationModal,
  parseCard,
  type ContactCard,
  type SavedPlace,
} from './ZaloCards';
import { ZaloProfileCard, type ProfileTarget } from './ZaloProfileCard';
import { BookingDetailModal } from '../booking/BookingDetailModal';
import { ZaloConvAvatar } from './ZaloGroupAvatar';
import { MessageScanStatus } from './MessageScanStatus';
import { IconTip } from './IconTip';
import { ReactionBar, mergeReactions } from './ZaloReactions';
import type { TabId } from '../common/Tabs';
import {
  CheckCircle2,
  ChevronLeft,
  ClipboardList,
  Droplets,
  Fuel,
  Smile as SmileIcon,
  ChevronRight,
  Clock,
  ExternalLink,
  Eye,
  EyeOff,
  FileText,
  Images,
  Link2,
  Loader2,
  Unlink,
  LogOut,
  MessageCircle,
  Paperclip,
  Plus,
  Spline,
  Tag,
  Check,
  Pencil,
  Contact as ContactIcon,
  MapPin,
  QrCode,
  RefreshCw,
  Search,
  Send,
  Settings2,
  ShieldCheck,
  Truck,
  UserPlus,
  Users,
  Volume2,
  VolumeX,
  X,
} from 'lucide-react';
import { useToast } from '../../context/ToastContext';
import { useApp } from '../../context/AppContext';
import { useImageQueue } from '../../context/ImageQueueContext';
import { ImageBookingModal } from '../booking/ImageBookingModal';
import { getBookingTasksApi, getFuelEntryForMessage, getZaloArchiveApi, readFuelMessageApi, setFuelWatchApi, type UnscannedFuelPhoto } from '../../services/api';
import { ZaloTemplateManager, type TemplateSelection } from './ZaloTemplateManager';
import { QuickBookingList } from './QuickBookingList';
import { BookingFillSearch } from './BookingFillSearch';
import { ZaloMediaPanel } from './ZaloMediaPanel';
import { ZaloMessageSearch } from './ZaloMessageSearch';
import { isZaloSoundOn, playZaloDing, setZaloSoundOn } from './zaloSound';
import { ChatImagePending } from './ChatImagePending';
import { CreateGroupDialog, ZaloGroupPanel } from './ZaloGroupPanel';
import { ContainerLookupCard } from './ContainerLookupCard';
import { lookupQuery } from './containerLookup';
import {
  CallBubble,
  ForwardDialog,
  MentionPicker,
  MentionText,
  MessageMenu,
  QuoteBlock,
  RecalledTag,
  ReceiptLine,
  NoticeLine,
  PinnedBar,
  PinnedTag,
  ReplyBar,
  mentionOptions,
  type MessageAction,
} from './ZaloChatParts';
import { FuelEntryPicker } from '../fleet/FuelAttach';
import { productText } from '../fleet/fuelProduct';
import {
  activeMentionQuery,
  insertMention,
  pruneMentions,
  senderDisplayName,
  startsSenderRun,
  isActionNotice,
} from './zaloChat';
import {
  BOOKING_FIELD_KEYS,
  categoryOf,
  fillPlaceholders,
  findPlaceholders,
  shortcutMatches,
  taskPlaceholderValues,
} from './zaloTemplates';
import {
  dismissZaloScan,
  getZaloBookingFile,
  getZaloBookingFileUrl,
  getZaloBookingQueue,
  getZaloBookingSettings,
  getZaloBookingSummary,
  getZaloConversation,
  getZaloConversations,
  getZaloLinkCandidates,
  zaloMessageMediaUrl,
  getZaloMediaUrl,
  onArchivedImageError,
  messageHasImage,
  getZaloMessages,
  getZaloReceipts,
  getZaloSession,
  getZaloTemplates,
  getZaloUnlinkedDrivers,
  markZaloConversationRead,
  markZaloConversationUnread,
  saveZaloPeople,
  patchZaloConversation,
  saveZaloBookingSettings,
  scanZaloHistory,
  scanZaloMessage,
  setZaloWatch,
  getZaloLabels,
  createZaloLabel,
  updateZaloLabel,
  deleteZaloLabel,
  setZaloConversationLabels,
  getZaloPins,
  setZaloMessagePinned,
  ZaloFilter,
  ZaloHistoryCounts,
  ZaloImageScanMode,
  ZaloLinkCandidate,
} from '../../services/zaloApi';
import type {
  BookingTask,
  ZaloLabel,
  ZaloLabelColor,
  ImageExtractEngine,
  FuelProduct,
  ZaloBookingScan,
  ZaloBridgeState,
  ZaloConversation,
  ZaloMessage,
  ZaloPinnedMessage,
  ZaloGif,
  ZaloPerson,
  ZaloSticker,
  ZaloTemplate,
  ZaloUnlinkedDriver,
  ZaloGroupMember,
  ZaloReceiptSummary,
} from '../../types';

export interface ZaloDraftRequest {
  id: number;
  text: string;
  threadId?: string;
  bookingNo?: string;
}

/** Open a chat scrolled to one message (the proof of a fuel fill); `nonce` makes the same message open again. */
export interface ZaloFocusRequest {
  threadId: string;
  messageId: number;
  /** the message's time: older pages are loaded by time, and synced history can have ids out of time order */
  createdAt?: string;
  accountUid?: string;
  nonce: number;
}

/** How many pages of older messages to load while looking for a message to open */
const FOCUS_MAX_PAGES = 40;

interface ZaloTabProps {
  initialThreadId?: string;
  onThreadHandled?: () => void;
  focusMessage?: ZaloFocusRequest | null;
  /** the focus request was taken: the parent drops it so coming back to the tab does not jump again */
  onFocusHandled?: () => void;
  draftRequest?: ZaloDraftRequest | null;
  onDraftHandled?: (id: number) => void;
  onUnreadCountChange?: (count: number) => void;
  /** Pop-out window: show only this conversation, no list or side panel. */
  soloThreadId?: string;
  /** Lets the booking detail opened from "Việc hôm nay" jump to the Vessels tab */
  onNavigateTab?: (tab: TabId, query?: string) => void;
}

const FILTER_OPTIONS: { id: Exclude<ZaloFilter, 'hidden'>; label: string }[] = [
  { id: 'all', label: 'Tất cả' },
  { id: 'drivers', label: 'Tài xế' },
  { id: 'unread', label: 'Chưa đọc' },
  { id: 'pending', label: 'Chờ xử lý' },
  { id: 'watching', label: 'Theo dõi' },
];

const IMAGE_MODE_OPTIONS: { id: ZaloImageScanMode; label: string; desc: string }[] = [
  { id: 'manual', label: 'Bấm tay (mặc định)', desc: 'Nhấp chuột phải vào ảnh rồi chọn "Quét booking". Không gửi ảnh lên Gemini khi chạy nền.' },
  {
    id: 'caption',
    label: 'Tự quét khi lời nhắn có chữ booking',
    desc: 'Tự đọc ảnh bằng Gemini nếu lời nhắn kèm theo có "booking", "BKG" hoặc số booking.',
  },
  { id: 'auto', label: 'Tự quét mọi ảnh', desc: 'Mọi ảnh trong hội thoại theo dõi đều gửi Gemini để đọc. Tốn quota khi tài xế gửi nhiều ảnh cont, seal.' },
];

/** A PDF file or a photo: what the booking watch can read. */
const isBookingCandidate = (m: ZaloMessage) =>
  !!m.media_url && (m.msg_type === 'image' || (m.msg_type === 'file' && /\.pdf$/i.test(m.content || '')));


const MESSAGE_PAGE = 50;
const MAX_ATTACHMENTS = 10;
const MAX_ATTACHMENT_MB = 50;

let attachmentSequence = 0;

function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(0)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

async function readAttachment(file: File) {
  const data = new Uint8Array(await file.arrayBuffer());
  let width: number | undefined;
  let height: number | undefined;
  if (file.type.startsWith('image/')) {
    // Zalo wants an image's pixel size with the upload.
    try {
      const bmp = await createImageBitmap(file);
      width = bmp.width;
      height = bmp.height;
      bmp.close();
    } catch {
      // not decodable here: sent without size
    }
  }
  return { name: file.name, data, size: file.size, width, height };
}
const OLDER_SYNC_OPTIONS = [
  { days: 90, label: '90 ngày' },
  { days: 365, label: '1 năm' },
];

/** Union of two message lists, ordered like the chat (oldest first by time, then id). */
function mergeMessages(a: ZaloMessage[], b: ZaloMessage[]): ZaloMessage[] {
  const byId = new Map<number, ZaloMessage>();
  for (const m of a) byId.set(m.id, m);
  for (const m of b) byId.set(m.id, m);
  return [...byId.values()].sort((x, y) =>
    x.created_at === y.created_at ? x.id - y.id : x.created_at < y.created_at ? -1 : 1
  );
}

// Zalo stores a sticker as "[^categoryId,stickerId^]" (phone sync, and the bridge for live ones).
const STICKER_RE = /^\[\^(\d+),(\d+)\^\]$/;

function stickerImageUrl(content: string): string {
  const m = STICKER_RE.exec((content || '').trim());
  return m ? `https://zalo-api.zadn.vn/api/emoticon/sticker/webpc?eid=${m[2]}&size=130` : '';
}

/** A Zalo voice clip with a link to play. Older rows stored it as a file named "[Tin nhắn thoại]". */
const isVoiceMessage = (m: ZaloMessage) =>
  !!m.media_url && (m.msg_type === 'voice' || (m.msg_type === 'file' && m.content === '[Tin nhắn thoại]'));

/** Text Zalo puts on a photo that has no caption ("[Hình ảnh]"): not worth showing under the photo. */
const isPhotoPlaceholder = (text: string) => /^\[(hình ảnh|ảnh|photo|image)\]$/i.test((text || '').trim());

/** A photo with no caption of its own: the kind Zalo lays out together when several are sent at once. */
const isBarePhoto = (m: ZaloMessage) =>
  m.msg_type === 'image' && !!m.media_url && (!m.content?.trim() || isPhotoPlaceholder(m.content));

// Photos sent in one go reach us as separate messages a few seconds apart.
const PHOTO_GROUP_GAP_MS = 60_000;
const msgTime = (m: ZaloMessage) => Date.parse((m.created_at || '').replace(' ', 'T')) || 0;

/** Runs of caption-less photos from the same sender, close in time, become one group (drawn as a grid). */
function groupPhotos(list: ZaloMessage[]): ZaloMessage[][] {
  const out: ZaloMessage[][] = [];
  for (const m of list) {
    const last = out[out.length - 1];
    const prev = last?.[last.length - 1];
    if (
      prev && isBarePhoto(prev) && isBarePhoto(m) &&
      prev.direction === m.direction && prev.sender_id === m.sender_id &&
      Math.abs(msgTime(m) - msgTime(prev)) <= PHOTO_GROUP_GAP_MS
    ) {
      last.push(m);
    } else {
      out.push([m]);
    }
  }
  return out;
}

/** List preview: stickers read as "[Sticker]" instead of their raw code. */
function previewText(text: string): string {
  return STICKER_RE.test((text || '').trim()) ? '[Sticker]' : text;
}

const URL_RE = /(https?:\/\/[^\s<>"']+)/g;

/** Message text with http(s) links clickable; Electron opens them in the system browser. */
const LinkifiedText: React.FC<{ text: string; isOut: boolean }> = ({ text, isOut }) => (
  <>
    {text.split(URL_RE).map((part, i) =>
      i % 2 === 1 ? (
        <a
          key={i}
          href={part}
          target="_blank"
          rel="noreferrer"
          className={`underline break-all ${isOut ? 'text-white hover:text-blue-100' : 'text-blue-600 dark:text-blue-300 hover:text-blue-700'}`}
        >
          {part}
        </a>
      ) : (
        <React.Fragment key={i}>{part}</React.Fragment>
      )
    )}
  </>
);

function formatZaloDateTime(iso?: string, shortOnly = false): string {
  if (!iso) return '';
  const m = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})/.exec(iso);
  if (!m) return iso;
  const [, , month, day, hour, minute] = m;
  if (shortOnly) return `${day}/${month} ${hour}:${minute}`;
  return `${hour}:${minute} • ${day}/${month}`;
}

const actionColors = {
  neutral: 'bg-slate-100 text-slate-600 hover:bg-slate-200 dark:bg-slate-800 dark:text-slate-300 dark:hover:bg-slate-700',
  blue: 'bg-sky-100 text-sky-700 hover:bg-sky-200 dark:bg-sky-950 dark:text-sky-300 dark:hover:bg-sky-900',
  amber: 'bg-amber-100 text-amber-800 hover:bg-amber-200 dark:bg-amber-950/60 dark:text-amber-300 dark:hover:bg-amber-900',
  green: 'bg-emerald-100 text-emerald-700 hover:bg-emerald-200 dark:bg-emerald-950 dark:text-emerald-300 dark:hover:bg-emerald-900',
};

function ChatAction({ label, pressed, tone = pressed ? 'blue' : 'neutral', onClick, children }: {
  label: string;
  pressed?: boolean;
  tone?: keyof typeof actionColors;
  onClick: () => void;
  children: React.ReactNode;
}) {
  return (
    <button type="button" aria-label={label} aria-pressed={pressed} data-tip={label} onClick={onClick}
      className={`inline-flex h-8 w-8 items-center justify-center rounded-lg cursor-pointer focus-visible:ring-2 focus-visible:ring-blue-400 [&>svg]:size-4 ${actionColors[tone]}`}>
      {children}
    </button>
  );
}

export const ZaloTab: React.FC<ZaloTabProps> = ({
  initialThreadId,
  onThreadHandled,
  focusMessage,
  onFocusHandled,
  draftRequest,
  onDraftHandled,
  onUnreadCountChange,
  soloThreadId,
  onNavigateTab,
}) => {
  const { addToast } = useToast();
  const { t, collections, activeCollection } = useApp();
  const imageQueue = useImageQueue();
  const electronAPI = typeof window !== 'undefined' ? window.electronAPI : undefined;
  const hasZaloBridge = !!electronAPI?.zaloLoginQR;

  const [bridgeState, setBridgeState] = useState<ZaloBridgeState>({
    status: 'disconnected',
    uid: '',
    displayName: '',
    phone: '',
    avatar: '',
    lastError: '',
  });
  const [qrModalOpen, setQrModalOpen] = useState(false);
  const [setupStep, setSetupStep] = useState<1 | 2 | 3>(1);
  const [setupStatusText, setSetupStatusText] = useState('');
  const [setupError, setSetupError] = useState('');
  const [qrState, setQrState] = useState<{
    stage: 'loading' | 'generated' | 'scanned' | 'expired' | 'declined';
    image?: string;
    displayName?: string;
  }>({ stage: 'loading' });

  const [filter, setFilter] = useState<ZaloFilter>('all');
  const [search, setSearch] = useState('');
  const [conversations, setConversations] = useState<ZaloConversation[]>([]);
  const [counts, setCounts] = useState({ all: 0, drivers: 0, unread: 0, pending: 0, unread_messages: 0, hidden: 0, watching: 0 });
  const [selectedThreadId, setSelectedThreadId] = useState<string>('');
  // The open conversation can drop out of the filtered list (e.g. "Chưa đọc" once it is read): keep its
  // last known row so the chat stays open.
  const [selectedConvSnapshot, setSelectedConvSnapshot] = useState<ZaloConversation | null>(null);
  const [reconnecting, setReconnecting] = useState(false);
  const [messages, setMessages] = useState<ZaloMessage[]>([]);
  const [loadingMessages, setLoadingMessages] = useState(false);
  const [hasOlder, setHasOlder] = useState(false);
  const [loadingOlder, setLoadingOlder] = useState(false);

  const {
    composerText, setComposerText, attachments, setAttachments, replyTo, setReplyTo,
    mentionPicks, setMentionPicks, getDraft, clearSentDraft,
  } = useZaloDraft(bridgeState.uid, selectedThreadId);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const [dragOver, setDragOver] = useState(false);
  const [lightboxId, setLightboxId] = useState<number | null>(null);
  const [lightboxList, setLightboxList] = useState<ZaloMessage[] | null>(null);
  // The right panel shows the open chat's photos, files and links instead of today's tasks.
  const [mediaPanelOpen, setMediaPanelOpen] = useState(false);
  const [messageSearchOpen, setMessageSearchOpen] = useState(false);
  const [soundOn, setSoundOn] = useState(isZaloSoundOn);
  useEffect(() => {
    const onChange = (e: Event) => setSoundOn(!!(e as CustomEvent<boolean>).detail);
    window.addEventListener('zalo-sound-changed', onChange);
    return () => window.removeEventListener('zalo-sound-changed', onChange);
  }, []);
  const [groupPanelOpen, setGroupPanelOpen] = useState(false);
  // "Việc hôm nay" side panel starts folded to a thin strip every time; it opens only when clicked
  const [tasksPanelOpen, setTasksPanelOpen] = useState(false);
  const toggleTasksPanel = () => setTasksPanelOpen((v) => !v);
  const [createGroupOpen, setCreateGroupOpen] = useState(false);
  // Bumped when Zalo reports a change in the open group, so its panel reloads.
  const [groupRefreshKey, setGroupRefreshKey] = useState(0);
  // Text selected in a message → a "look up container" button above it, which opens the lookup card.
  const [selLookup, setSelLookup] = useState<{ x: number; y: number; text: string } | null>(null);
  const [contCard, setContCard] = useState<{ x: number; y: number; query: string } | null>(null);
  const [linkTarget, setLinkTarget] = useState<ZaloConversation | null>(null);
  const [bookingSummary, setBookingSummary] = useState({ pending_review: 0, in_progress: 0 });
  // The Booking tab's "Đọc & Kiểm Tra Booking" window, opened here on bookings read from Zalo
  const [reviewOpen, setReviewOpen] = useState(false);
  const [reviewFocusId, setReviewFocusId] = useState<string | null>(null);
  const [loadingReview, setLoadingReview] = useState(false);
  const [showBookingSettings, setShowBookingSettings] = useState(false);
  const [archivePaused, setArchivePaused] = useState('');
  useEffect(() => {
    let alive = true;
    const check = () => getZaloArchiveApi().then((a) => alive && setArchivePaused(a.paused)).catch(() => {});
    check();
    const id = window.setInterval(check, 120_000);
    return () => {
      alive = false;
      window.clearInterval(id);
    };
  }, []);
  const [bookingSettings, setBookingSettings] = useState<{ collection_id: number | null; image_mode: ZaloImageScanMode }>({
    collection_id: null,
    image_mode: 'manual',
  });
  const [historyPrompt, setHistoryPrompt] = useState<{ conv: ZaloConversation; counts: ZaloHistoryCounts } | null>(null);
  const [ctxMenu, setCtxMenu] = useState<{ x: number; y: number; conv: ZaloConversation } | null>(null);
  const ctxMenuRef = useRef<HTMLDivElement>(null);
  const [ctxPos, setCtxPos] = useState<{ left: number; top: number } | null>(null);
  const [ctxLabelsOpen, setCtxLabelsOpen] = useState(false);
  const [labels, setLabels] = useState<ZaloLabel[]>([]);
  const [labelFilter, setLabelFilter] = useState<number | null>(null);
  const [labelCounts, setLabelCounts] = useState<Record<string, number>>({});
  const [showLabelManager, setShowLabelManager] = useState(false);
  // Right-click menu of a message, the message being replied to / forwarded, and where our last message stands.
  const [msgMenu, setMsgMenu] = useState<{ x: number; y: number; m: ZaloMessage } | null>(null);
  const [attachFuelFor, setAttachFuelFor] = useState<ZaloMessage | null>(null);
  const [forwardFor, setForwardFor] = useState<ZaloMessage | null>(null);
  const [forwarding, setForwarding] = useState(false);
  const [receipt, setReceipt] = useState<ZaloReceiptSummary | null>(null);
  const [pins, setPins] = useState<ZaloPinnedMessage[]>([]);
  // @mentions: the people picked so far, the open group's members, the "@query" being typed.
  const [groupMembers, setGroupMembers] = useState<{ groupId: string; list: ZaloGroupMember[] } | null>(null);
  const [membersLoading, setMembersLoading] = useState(false);
  const [mentionQuery, setMentionQuery] = useState<{ start: number; query: string } | null>(null);
  const [mentionActive, setMentionActive] = useState(0);
  const composerRef = useRef<HTMLTextAreaElement | null>(null);
  const membersTriedRef = useRef<Record<string, number>>({});
  // The incoming message we last told Zalo we saw, per chat (so a refresh does not repeat it).
  const seenSentRef = useRef<Record<string, string>>({});
  const [linkCandidates, setLinkCandidates] = useState<ZaloLinkCandidate[]>([]);
  const [linkSearch, setLinkSearch] = useState('');
  const [linkingDriverId, setLinkingDriverId] = useState<number | null>(null);
  const [sending, setSending] = useState(false);

  const [templates, setTemplates] = useState<ZaloTemplate[]>([]);
  const [templateManager, setTemplateManager] = useState<TemplateSelection | null>(null);
  const [shortcutPick, setShortcutPick] = useState(0);

  const [unlinkedDrivers, setUnlinkedDrivers] = useState<ZaloUnlinkedDriver[]>([]);
  const [showFindDriverModal, setShowFindDriverModal] = useState(false);
  const [findingDriverId, setFindingDriverId] = useState<number | null>(null);

  const [showBatchModal, setShowBatchModal] = useState(false);
  const [batchSelectedIds, setBatchSelectedIds] = useState<string[]>([]);
  const [batchText, setBatchText] = useState('');
  const [batchSending, setBatchSending] = useState(false);
  const [syncingContacts, setSyncingContacts] = useState(false);
  const [syncingMessages, setSyncingMessages] = useState(false);
  const [syncProgressText, setSyncProgressText] = useState('');

  const [todayTasks, setTodayTasks] = useState<BookingTask[]>([]);
  // The booking a "Việc hôm nay" card was clicked for: shown whole in the booking detail modal
  const [taskDetail, setTaskDetail] = useState<BookingTask | null>(null);
  const messagesBoxRef = useRef<HTMLDivElement | null>(null);
  const messagesRef = useRef<ZaloMessage[]>([]);
  messagesRef.current = messages;
  // Follow new messages only while the user is at the bottom; reading older ones must not be yanked down.
  const stickToBottomRef = useRef(true);
  // Set before prepending an older page so the visible messages stay put.
  const scrollRestoreRef = useRef<{ height: number; top: number } | null>(null);
  const loadingOlderRef = useRef(false);
  const autoQrTriggeredRef = useRef(false);
  const qrGeneratedRef = useRef(false);
  const selectedThreadIdRef = useRef('');
  selectedThreadIdRef.current = selectedThreadId;

  const selectedConv = useMemo(
    () =>
      conversations.find((c) => c.thread_id === selectedThreadId) ||
      (selectedConvSnapshot?.thread_id === selectedThreadId ? selectedConvSnapshot : null),
    [conversations, selectedThreadId, selectedConvSnapshot]
  );
  const isConnected = bridgeState.status === 'connected' && !!electronAPI?.zaloSendMessage;
  // Logged in = an account is attached, even while its connection drops for a moment. Logged out shows nothing:
  // the account's chats stay on this computer and come back when it logs in again.
  const loggedIn = !!bridgeState.uid;
  const composerPlaceholders = useMemo(() => findPlaceholders(composerText), [composerText]);
  const composerNeedsBooking = composerPlaceholders.some((p) => BOOKING_FIELD_KEYS.has(p.slice(1, -1)));

  const loadConversations = useCallback(async () => {
    try {
      const res = await getZaloConversations(filter, search, labelFilter);
      setConversations(res.items);
      const { labels: perLabel, ...rest } = res.counts;
      setCounts({ ...rest, hidden: rest.hidden || 0, watching: rest.watching || 0 });
      setLabelCounts(perLabel || {});
      onUnreadCountChange?.(res.counts.unread_messages);
    } catch {
      // ignore transient fetch errors
    }
  }, [filter, search, labelFilter, onUnreadCountChange]);

  const deferredReadThread = useRef<string | null>(null);

  // `silent` refreshes an already open chat (new message arrived) without the loading placeholder.
  const loadMessages = useCallback(
    async (threadId: string, conv?: ZaloConversation | null, silent = false) => {
      if (!threadId) {
        setMessages([]);
        return;
      }
      if (!silent) setLoadingMessages(true);
      try {
        // A silent refresh re-reads what is on screen (up to 200), so reactions on older loaded messages update too.
        const want = silent ? Math.min(200, Math.max(MESSAGE_PAGE, messagesRef.current.length)) : MESSAGE_PAGE;
        const focus = !silent && focusRef.current?.threadId === threadId ? focusRef.current : null;
        const around = focus?.accountUid ? { id: focus.messageId, accountUid: focus.accountUid } : undefined;
        let rows = await getZaloMessages(threadId, want, undefined, around);
        if (rows.length === 0 && conv?.thread_type === 'group' && electronAPI?.zaloFetchGroupHistory && bridgeState.status === 'connected') {
          const fetched = await electronAPI.zaloFetchGroupHistory(threadId).catch(() => ({ inserted: 0 }));
          if (fetched.inserted > 0) {
            rows = await getZaloMessages(threadId, MESSAGE_PAGE);
          }
        }
        if (selectedThreadIdRef.current !== threadId) return;
        // Opening a group also fills in what was missed while disconnected; the bridge announces new rows itself.
        if (!silent && rows.length > 0 && conv?.thread_type === 'group' && bridgeState.status === 'connected') {
          electronAPI?.zaloFetchGroupHistory?.(threadId).catch(() => {});
        }
        if (silent) {
          // Keep older pages the user already scrolled through; only add what is new.
          setMessages((prev) => mergeMessages(prev, rows));
        } else {
          stickToBottomRef.current = true;
          setMessages(rows);
          setHasOlder(around ? rows.length >= 50 : rows.length === MESSAGE_PAGE);
        }
        getZaloReceipts(threadId)
          .then((r) => {
            if (selectedThreadIdRef.current === threadId) setReceipt(r);
          })
          .catch(() => {});
        // On opening a chat, also match its pins to Zalo's (pinned or unpinned on the phone).
        const pinsFrom =
          !silent && electronAPI?.zaloSyncPins && bridgeState.status === 'connected'
            ? electronAPI.zaloSyncPins({ threadId, threadType: conv?.thread_type === 'group' ? 'group' : 'user' }).catch(() => getZaloPins(threadId))
            : getZaloPins(threadId);
        pinsFrom
          .then((p) => {
            if (selectedThreadIdRef.current !== threadId) return;
            setPins(p);
            const ids = new Set(p.map((x) => x.id));
            setMessages((prev) => prev.map((x) => (!!x.pinned === ids.has(x.id) ? x : { ...x, pinned: ids.has(x.id) })));
          })
          .catch(() => {});
        // A raised pop-out can be visible while the user is typing elsewhere.
        const focused = document.hasFocus();
        deferredReadThread.current = !around && !focused ? threadId : null;
        // Tell Zalo we saw the newest incoming message, once per message, only while the app is in front.
        const latestIn = around ? undefined : [...rows].reverse().find((r) => r.direction === 'in' && r.cli_msg_id);
        if (
          latestIn?.msg_id &&
          seenSentRef.current[threadId] !== latestIn.msg_id &&
          electronAPI?.zaloSendSeen &&
          bridgeState.status === 'connected' &&
          focused
        ) {
          seenSentRef.current[threadId] = latestIn.msg_id;
          electronAPI.zaloSendSeen({ threadId }).catch(() => {
            delete seenSentRef.current[threadId];
          });
        }
        const read = around || !focused ? null : await markZaloConversationRead(threadId).catch(() => null);
        if (read && selectedThreadIdRef.current === threadId) setSelectedConvSnapshot(read);
        loadConversations();
      } catch (error) {
        const detail = (error as { response?: { data?: { detail?: string } } }).response?.data?.detail;
        if (!silent) addToast(detail || 'Không tải được lịch sử tin nhắn', 'error');
      } finally {
        if (!silent) setLoadingMessages(false);
      }
    },
    [addToast, electronAPI, bridgeState.status, loadConversations]
  );

  const loadOlderMessages = useCallback(async () => {
    const threadId = selectedThreadIdRef.current;
    const oldest = messagesRef.current[0];
    if (!threadId || !oldest || loadingOlderRef.current) return;
    loadingOlderRef.current = true;
    setLoadingOlder(true);
    try {
      const rows = await getZaloMessages(threadId, MESSAGE_PAGE, oldest.id);
      if (selectedThreadIdRef.current !== threadId) return;
      const box = messagesBoxRef.current;
      if (box && rows.length > 0) scrollRestoreRef.current = { height: box.scrollHeight, top: box.scrollTop };
      setMessages((prev) => mergeMessages(rows, prev));
      setHasOlder(rows.length === MESSAGE_PAGE);
    } catch {
      addToast('Không tải được tin nhắn cũ hơn', 'error');
    } finally {
      loadingOlderRef.current = false;
      setLoadingOlder(false);
    }
  }, [addToast]);

  // Images and stickers get their height only once loaded: stay pinned to the newest message.
  const keepPinnedToBottom = () => {
    const box = messagesBoxRef.current;
    if (box && stickToBottomRef.current) box.scrollTop = box.scrollHeight;
  };

  const handleMessagesScroll = (e: React.UIEvent<HTMLDivElement>) => {
    const box = e.currentTarget;
    stickToBottomRef.current = box.scrollHeight - box.scrollTop - box.clientHeight < 80;
    if (box.scrollTop < 40 && hasOlder && !loadingOlderRef.current) void loadOlderMessages();
  };

  // Latest loaders for the long-lived Electron event subscriptions below.
  // Rows whose chat just received a message flash for a moment. The first load only records where things stand.
  const lastSeenAtRef = useRef<Record<string, string> | null>(null);
  const [freshThreadIds, setFreshThreadIds] = useState<Set<string>>(() => new Set());
  useEffect(() => {
    const prev = lastSeenAtRef.current;
    const next: Record<string, string> = { ...(prev || {}) };
    const fresh: string[] = [];
    for (const c of conversations) {
      const before = prev?.[c.thread_id];
      if (before !== undefined && c.last_message_at && c.last_message_at !== before && c.last_direction === 'in') {
        fresh.push(c.thread_id);
      }
      next[c.thread_id] = c.last_message_at || '';
    }
    lastSeenAtRef.current = next;
    if (fresh.length === 0) return;
    setFreshThreadIds((s) => new Set([...s, ...fresh]));
    window.setTimeout(() => {
      setFreshThreadIds((s) => {
        const left = new Set(s);
        fresh.forEach((id) => left.delete(id));
        return left;
      });
    }, 2300);
  }, [conversations]);

  const loadConversationsRef = useRef(loadConversations);
  loadConversationsRef.current = loadConversations;
  const loadMessagesRef = useRef(loadMessages);
  loadMessagesRef.current = loadMessages;

  useEffect(() => {
    const onFocus = () => {
      const threadId = deferredReadThread.current;
      if (threadId && threadId === selectedThreadIdRef.current) {
        loadMessagesRef.current(threadId, undefined, true);
      }
    };
    window.addEventListener('focus', onFocus);
    return () => window.removeEventListener('focus', onFocus);
  }, []);

  const loadTemplatesAndDrivers = useCallback(async () => {
    try {
      const [tpls, drivers] = await Promise.all([getZaloTemplates(), getZaloUnlinkedDrivers()]);
      setTemplates(tpls);
      setUnlinkedDrivers(drivers);
    } catch {
      // ignore
    }
  }, []);

  useEffect(() => {
    loadConversations();
  }, [loadConversations]);

  useEffect(() => {
    loadTemplatesAndDrivers();
    getBookingTasksApi()
      .then((res) => setTodayTasks([...(res.late || []), ...(res.today || [])].slice(0, 15)))
      .catch(() => {});
  }, [loadTemplatesAndDrivers]);

  useEffect(() => {
    if (initialThreadId) {
      setSelectedThreadId(initialThreadId);
      onThreadHandled?.();
    }
  }, [initialThreadId, onThreadHandled]);

  const resumeFocus = useRef('');
  useLayoutEffect(() => {
    const box = composerRef.current;
    if (!box || !resumeFocus.current || resumeFocus.current !== selectedConv?.thread_id) return;
    resumeFocus.current = '';
    box.focus({ preventScroll: true });
    box.setSelectionRange(box.value.length, box.value.length);
  }, [selectedConv?.thread_id]);

  const restoredUid = useRef('');
  useEffect(() => {
    const uid = bridgeState.uid;
    if (soloThreadId || !uid) return;
    if (restoredUid.current !== uid) {
      restoredUid.current = uid;
      if (!selectedThreadId && !initialThreadId && !focusMessage && !draftRequest) {
        const previous = resumeChat(uid);
        if (previous) {
          resumeFocus.current = previous;
          setSelectedThreadId(previous);
          return;
        }
      }
    }
    rememberChat(uid, selectedThreadId);
  }, [bridgeState.uid, selectedThreadId, initialThreadId, focusMessage, draftRequest, soloThreadId]);

  // Open a chat at one message: select the chat, load older pages until the message is there, then scroll to it.
  const focusRef = useRef<{ threadId: string; messageId: number; createdAt: string; pages: number; accountUid?: string } | null>(null);
  useEffect(() => {
    if (!focusMessage) return;
    focusRef.current = {
      threadId: focusMessage.threadId, messageId: focusMessage.messageId, createdAt: focusMessage.createdAt || '', pages: 0, accountUid: focusMessage.accountUid,
    };
    if (selectedThreadIdRef.current === focusMessage.threadId) {
      void loadMessages(focusMessage.threadId);
    } else {
      setSelectedThreadId(focusMessage.threadId);
    }
    onFocusHandled?.();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [focusMessage]);

  // Conversations that have their own chat window open (main window only): marked in the list, and a click
  // brings that window forward instead of opening the conversation here as well.
  const [windowThreadIds, setWindowThreadIds] = useState<Set<string>>(() => new Set());
  useEffect(() => {
    if (soloThreadId || !electronAPI?.zaloChatWindows) return;
    let alive = true;
    electronAPI
      .zaloChatWindows()
      .then((ids) => alive && setWindowThreadIds(new Set(ids)))
      .catch(() => {});
    const off = electronAPI.onZaloChatWindows?.((ids) => setWindowThreadIds(new Set(ids)));
    return () => {
      alive = false;
      off?.();
    };
  }, [soloThreadId, electronAPI]);

  const openChatWindow = useCallback(
    (c: { thread_id: string; driver_name?: string | null; display_name?: string | null }) => {
      electronAPI
        ?.zaloOpenChatWindow?.({ threadId: c.thread_id, title: c.driver_name || c.display_name || '' })
        .catch((err: unknown) => addToast(`Không mở được cửa sổ: ${err instanceof Error ? err.message : err}`, 'error'));
    },
    [electronAPI, addToast],
  );

  // A pop-out window stays on its one conversation.
  useEffect(() => {
    if (soloThreadId && selectedThreadId !== soloThreadId) setSelectedThreadId(soloThreadId);
  }, [soloThreadId, selectedThreadId]);

  useEffect(() => {
    if (draftRequest && bridgeState.uid && (draftRequest.threadId || selectedThreadId)) {
      setComposerText(draftRequest.text, draftRequest.threadId || selectedThreadId);
      if (draftRequest.threadId) setSelectedThreadId(draftRequest.threadId);
      onDraftHandled?.(draftRequest.id);
    }
  }, [draftRequest, onDraftHandled, bridgeState.uid, selectedThreadId]);

  useEffect(() => {
    if (selectedThreadId) {
      const conv = conversations.find((c) => c.thread_id === selectedThreadId) || null;
      setSelectedConvSnapshot(conv);
      if (!conv) {
        // Opened from outside the current filter (notification, driver lookup): fetch the row itself.
        getZaloConversation(selectedThreadId)
          .then((c) => {
            if (selectedThreadIdRef.current === c.thread_id) setSelectedConvSnapshot(c);
          })
          .catch(() => {});
      }
      loadMessages(selectedThreadId, conv);
    } else {
      setSelectedConvSnapshot(null);
      setMessages([]);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedThreadId]);

  useEffect(() => {
    const row = conversations.find((c) => c.thread_id === selectedThreadIdRef.current);
    if (row) setSelectedConvSnapshot(row);
  }, [conversations]);

  // Pin the chat to its newest message. Instant, not smooth: the warning lines above the composer can
  // appear in the same render and shrink the list, which cut a smooth scroll short.
  const hasPlaceholders = composerPlaceholders.length > 0;
  useEffect(() => {
    const box = messagesBoxRef.current;
    if (!box) return;
    const restore = scrollRestoreRef.current;
    if (restore) {
      scrollRestoreRef.current = null;
      box.scrollTop = box.scrollHeight - restore.height + restore.top;
    } else if (stickToBottomRef.current) {
      box.scrollTop = box.scrollHeight;
    }
  }, [messages, loadingMessages, isConnected, hasPlaceholders]);

  // Bridge state once per mount. Auto-open the QR only when there is no saved session to reconnect with.
  useEffect(() => {
    if (electronAPI?.zaloGetState) {
      electronAPI
        .zaloGetState()
        .then((st) => {
          setBridgeState(st);
          if (st.status === 'disconnected' && !st.hasSavedSession && !autoQrTriggeredRef.current && electronAPI.zaloLoginQR) {
            autoQrTriggeredRef.current = true;
            void runQrLogin();
          }
        })
        .catch(() => {});
    } else {
      getZaloSession()
        .then((s) =>
          setBridgeState({
            status: (s.status as ZaloBridgeState['status']) || 'disconnected',
            uid: s.uid || '',
            displayName: s.display_name || '',
            phone: s.phone || '',
            avatar: s.avatar || '',
            lastError: s.last_error || '',
          })
        )
        .catch(() => {});
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [electronAPI]);

  // Electron events. Subscribed once; reads the open thread and loaders through refs.
  useEffect(() => {
    const unsubStatus = electronAPI?.onZaloStatus?.((st) => {
      setBridgeState(st);
      if (st.status === 'connected') {
        setSetupStep(2);
        setSetupStatusText('Đăng nhập thành công! Đang chuẩn bị đồng bộ danh bạ...');
        setSetupError('');
      }
    });
    const unsubQR = electronAPI?.onZaloQR?.((data) => {
      if (data.stage === 'generated') qrGeneratedRef.current = true;
      setQrState({ stage: data.stage, image: data.image, displayName: data.displayName });
    });
    const unsubMsg = electronAPI?.onZaloMessageReceived?.((payload) => {
      loadConversationsRef.current();
      const openId = selectedThreadIdRef.current;
      if (!openId) return;
      const threadId = payload?.message?.thread_id || payload?.conversation?.thread_id;
      if (payload?.group && threadId === openId) setGroupRefreshKey((k) => k + 1);
      // History/contact syncs carry no thread id: refresh the open chat too.
      if (!threadId || threadId === openId) {
        loadMessagesRef.current(openId, undefined, true);
      }
    });
    const unsubProgress = electronAPI?.onZaloSyncProgress?.((p) => {
      if (p.stage === 'syncing_contacts') {
        setSetupStep(2);
        setSetupStatusText(p.message || 'Đang đồng bộ danh bạ & nhóm...');
      } else if (p.stage === 'contacts_done') {
        setSetupStep(3);
        setSetupStatusText(p.message || 'Đã xong danh bạ, chuyển sang đồng bộ tin nhắn...');
      } else if (p.stage === 'waiting_phone' || p.stage === 'syncing') {
        setSetupStep(3);
        setSyncingMessages(true);
        setSyncProgressText(p.message || '');
        setSetupStatusText(p.message || '');
      } else if (p.stage === 'done') {
        setSyncingMessages(false);
        setSyncProgressText('');
        setSetupStatusText(p.message || 'Hoàn tất đồng bộ!');
        setQrModalOpen(false);
        loadConversationsRef.current();
      } else if (p.stage === 'error') {
        setSyncingMessages(false);
        setSyncProgressText('');
        setSetupError(p.message || 'Đồng bộ gặp lỗi');
      }
    });
    return () => {
      unsubStatus?.();
      unsubQR?.();
      unsubMsg?.();
      unsubProgress?.();
    };
  }, [electronAPI]);

  const runQrLogin = async () => {
    if (!electronAPI?.zaloLoginQR) return;
    qrGeneratedRef.current = false;
    setSetupStep(1);
    setSetupStatusText('Mở Zalo trên điện thoại và quét mã QR bên dưới');
    setSetupError('');
    setQrState({ stage: 'loading' });
    setQrModalOpen(true);
    try {
      const st = await electronAPI.zaloLoginQR();
      // A session restore finished first: no QR was needed, so don't leave the modal spinning.
      if (st?.status === 'connected' && !qrGeneratedRef.current) setQrModalOpen(false);
    } catch (e: any) {
      setSetupError(e?.message || 'Đăng nhập Zalo thất bại');
      addToast(e?.message || 'Đăng nhập Zalo thất bại', 'error');
    }
  };

  const handleReconnect = async () => {
    if (!electronAPI?.zaloReconnect || reconnecting) return;
    setReconnecting(true);
    try {
      const st = await electronAPI.zaloReconnect();
      setBridgeState(st);
      if (st.status === 'connected') addToast('Đã kết nối lại Zalo', 'success');
      else addToast(st.lastError || 'Không kết nối lại được, hãy quét QR', 'error');
    } catch (e: any) {
      addToast(e?.message || 'Không kết nối lại được, hãy quét QR', 'error');
    } finally {
      setReconnecting(false);
    }
  };

  const handleStartQRLogin = async () => {
    if (!electronAPI?.zaloLoginQR) {
      addToast('Đăng nhập QR chỉ khả dụng trên ứng dụng Desktop (Electron)', 'info');
      return;
    }
    await runQrLogin();
  };

  const handleLogout = async () => {
    if (!electronAPI?.zaloLogout) return;
    await electronAPI.zaloLogout();
    discardAccountDrafts(bridgeState.uid);
    setSelectedThreadId('');
    setMessages([]);
    setConversations([]);
    setCounts({ all: 0, drivers: 0, unread: 0, pending: 0, unread_messages: 0, hidden: 0, watching: 0 });
    onUnreadCountChange?.(0);
    autoQrTriggeredRef.current = false;
    await Promise.all([loadConversations(), loadTemplatesAndDrivers()]);
    addToast('Đã đăng xuất. Tin nhắn vẫn được giữ trên máy, đăng nhập lại tài khoản này để xem.', 'info');
  };

  const handleSyncContacts = async () => {
    if (!electronAPI?.zaloSyncContacts || bridgeState.status !== 'connected' || syncingContacts) return;
    setSyncingContacts(true);
    try {
      const res = await electronAPI.zaloSyncContacts();
      await loadConversations();
      addToast(`Đã đồng bộ ${res?.synced || 0} bạn bè & nhóm Zalo`, 'success');
    } catch (e: any) {
      addToast(e?.message || 'Đồng bộ danh bạ thất bại', 'error');
    } finally {
      setSyncingContacts(false);
    }
  };

  const handleSyncMessages = async (days?: number) => {
    if (!electronAPI?.zaloSyncMessages || bridgeState.status !== 'connected' || syncingMessages) return;
    setSyncingMessages(true);
    setSyncProgressText('Đang gửi yêu cầu đồng bộ tới điện thoại... Mở Zalo trên điện thoại và bấm Xác nhận.');
    const openId = selectedThreadIdRef.current;
    const oldestBefore = messagesRef.current[0];
    try {
      const res = await electronAPI.zaloSyncMessages(days ? { days } : undefined);
      await loadConversations();
      if (openId) await loadMessages(openId);
      addToast(`Đã đồng bộ ${res?.inserted || 0} tin nhắn mới từ ${res?.conversations || 0} hội thoại`, 'success');
      // Say plainly when the phone had nothing older for the chat the user is looking at.
      if (days && openId && oldestBefore) {
        const older = await getZaloMessages(openId, 1, oldestBefore.id).catch(() => []);
        if (older.length === 0) addToast('Điện thoại không có tin nào cũ hơn trong hội thoại này', 'info');
      }
    } catch (e: any) {
      const msg = String(e?.message || '');
      addToast(
        /not confirmed/i.test(msg)
          ? 'Chưa bấm Xác nhận đồng bộ trên điện thoại trong 2 phút — hãy thử lại và xác nhận trên điện thoại.'
          : msg || 'Đồng bộ tin nhắn thất bại (kiểm tra xác nhận trên điện thoại)',
        'error'
      );
    } finally {
      setSyncingMessages(false);
      setSyncProgressText('');
    }
  };

  const fillFromChat = (tpl: ZaloTemplate) =>
    fillPlaceholders(tpl.content, {
      driver_name: selectedConv?.driver_name || selectedConv?.display_name || '',
      vehicle_plate: selectedConv?.vehicle_plate || '',
    });

  const applyTemplate = (tpl: ZaloTemplate) => {
    const text = fillFromChat(tpl);
    setComposerText((prev) => (prev ? `${prev}\n${text}` : text));
  };

  // "/cutoff" typed alone in the composer offers the templates with that shortcut.
  const shortcutOptions = useMemo(() => shortcutMatches(templates, composerText), [templates, composerText]);
  useEffect(() => setShortcutPick(0), [shortcutOptions.length]);
  const pickShortcut = (tpl: ZaloTemplate) => setComposerText(fillFromChat(tpl));

  // With a template's booking fields still open, a booking fills them; otherwise it adds a summary line.
  const insertTaskIntoComposer = (task: BookingTask) => {
    const values = taskPlaceholderValues(task);
    setComposerText((prev) => {
      if (findPlaceholders(prev).some((p) => values[p.slice(1, -1)])) return fillPlaceholders(prev, values);
      const line = `Booking ${values.booking_no} (${values.qty_type}) — Lấy rỗng: ${values.empty_pickup_cy || '-'} — Hạ: ${values.full_return_cy || '-'} — Cut-off: ${values.cutoff_time || '-'}`;
      return prev ? `${prev}\n${line}` : line;
    });
  };

  const addAttachments = (files: File[]) => {
    if (files.length === 0) return;
    const tooBig = files.filter((f) => f.size > MAX_ATTACHMENT_MB * 1024 * 1024);
    if (tooBig.length > 0) addToast(`Bỏ qua tệp lớn hơn ${MAX_ATTACHMENT_MB} MB: ${tooBig.map((f) => f.name).join(', ')}`, 'error');
    const ok = files.filter((f) => f.size <= MAX_ATTACHMENT_MB * 1024 * 1024 && f.size > 0);
    setAttachments((prev) => {
      const room = MAX_ATTACHMENTS - prev.length;
      if (ok.length > room) addToast(`Mỗi lần gửi tối đa ${MAX_ATTACHMENTS} tệp`, 'info');
      return [
        ...prev,
        ...ok.slice(0, Math.max(0, room)).map((file) => ({
          id: ++attachmentSequence,
          file,
          previewUrl: isImageFile(file) ? URL.createObjectURL(file) : undefined,
        })),
      ];
    });
  };

  const removeAttachment = (id: number) => {
    setAttachments((prev) => prev.filter((a) => a.id !== id));
  };

  useEffect(() => {
    setLightboxId(null);
    setMentionQuery(null);
    setReceipt(null);
    setPins([]);
    setMsgMenu(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedThreadId]);

  const handleSend = async () => {
    const text = composerText.trim();
    const files = attachments;
    if ((!text && files.length === 0) || !selectedConv || sending || selectedConv.left_at) return;
    if (!isConnected || !electronAPI?.zaloSendMessage) {
      addToast('Zalo chưa kết nối — tin nhắn CHƯA được gửi. Hãy kết nối lại rồi gửi.', 'error');
      return;
    }
    const missing = findPlaceholders(text);
    if (missing.length > 0) {
      addToast(`Tin còn ô chưa điền: ${missing.join(', ')}`, 'error');
      return;
    }
    if (files.length > 0 && !electronAPI.zaloSendFiles) {
      addToast('Bản app này chưa hỗ trợ gửi tệp — hãy khởi động lại ứng dụng', 'error');
      return;
    }
    setSending(true);
    try {
      if (files.length > 0) {
        const payload = await Promise.all(files.map((a) => readAttachment(a.file)));
        await electronAPI.zaloSendFiles!({
          threadId: selectedConv.thread_id,
          threadType: selectedConv.thread_type,
          caption: text,
          files: payload,
          displayName: selectedConv.display_name,
          phone: selectedConv.phone,
        });
      } else {
        await electronAPI.zaloSendMessage({
          threadId: selectedConv.thread_id,
          threadType: selectedConv.thread_type,
          text,
          displayName: selectedConv.display_name,
          phone: selectedConv.phone,
          quoteMessageId: replyTo?.id ?? null,
          mentions: selectedConv.thread_type === 'group' ? pruneMentions(text, mentionPicks) : [],
        });
      }
      clearSentDraft();
      if (selectedThreadIdRef.current === selectedConv.thread_id) {
        setMentionQuery(null);
        stickToBottomRef.current = true;
        await loadMessages(selectedConv.thread_id, selectedConv, true);
      }
    } catch (e: any) {
      addToast(e?.message || 'Gửi tin nhắn thất bại', 'error');
    } finally {
      setSending(false);
    }
  };

  const [expressionOpen, setExpressionOpen] = useState(false);
  const expressionToggleRef = useRef<HTMLButtonElement>(null);
  const closeExpression = useCallback(() => setExpressionOpen(false), []);

  /** Put an emoji where the caret is in the composer, and keep typing after it. */
  const insertEmoji = (emoji: string) => {
    const box = composerRef.current;
    const start = box?.selectionStart ?? composerText.length;
    const end = box?.selectionEnd ?? composerText.length;
    const next = composerText.slice(0, start) + emoji + composerText.slice(end);
    setComposerText(next);
    requestAnimationFrame(() => {
      if (!box) return;
      box.focus();
      const caret = start + emoji.length;
      box.setSelectionRange(caret, caret);
    });
  };

  const handleSendSticker = async (sticker: ZaloSticker) => {
    if (!selectedConv || selectedConv.left_at) return;
    if (!isConnected || !electronAPI?.zaloSendSticker) {
      throw new Error(
        electronAPI?.zaloSendSticker
          ? 'Zalo chưa kết nối — nhãn dán CHƯA được gửi.'
          : 'Bản app này chưa hỗ trợ gửi nhãn dán — hãy khởi động lại ứng dụng'
      );
    }
    await electronAPI.zaloSendSticker({
      threadId: selectedConv.thread_id,
      threadType: selectedConv.thread_type,
      sticker: { id: sticker.id, cateId: sticker.cateId, type: sticker.type },
      displayName: selectedConv.display_name,
      phone: selectedConv.phone,
    });
    stickToBottomRef.current = true;
    await loadMessages(selectedConv.thread_id, selectedConv, true);
  };

  const handleSendGif = async (gif: ZaloGif) => {
    if (!selectedConv || selectedConv.left_at) return;
    if (!isConnected || !electronAPI?.zaloSendGif) {
      throw new Error(
        electronAPI?.zaloSendGif
          ? 'Zalo chưa kết nối — GIF CHƯA được gửi.'
          : 'Bản app này chưa hỗ trợ gửi GIF — hãy khởi động lại ứng dụng'
      );
    }
    await electronAPI.zaloSendGif({
      threadId: selectedConv.thread_id,
      threadType: selectedConv.thread_type,
      gif: { id: gif.id },
      displayName: selectedConv.display_name,
      phone: selectedConv.phone,
    });
    stickToBottomRef.current = true;
    await loadMessages(selectedConv.thread_id, selectedConv, true);
  };

  const [drawingOpen, setDrawingOpen] = useState(false);
  const [contactPickerOpen, setContactPickerOpen] = useState(false);
  const [locationOpen, setLocationOpen] = useState(false);

  /** Whose card can be sent: 1-1 chats from the list (drivers first). Zalo friends are added by the picker. */
  const cardPeople = useMemo<ZaloPerson[]>(
    () =>
      conversations
        .filter((c) => c.thread_type === 'user')
        .map((c) => ({
          uid: c.thread_id,
          name: c.driver_name || c.display_name || c.thread_id,
          avatar: c.avatar || '',
          phone: c.phone || '',
          extra: c.vehicle_plate || '',
        }))
        .sort((a, b) => Number(!!b.extra) - Number(!!a.extra)),
    [conversations]
  );
  const loadFriends = useMemo(
    () => (electronAPI?.zaloListFriends ? () => electronAPI.zaloListFriends!() : undefined),
    [electronAPI]
  );

  const sendGuard = (fn: unknown, what: string) => {
    if (!isConnected || !fn) {
      throw new Error(fn ? `Zalo chưa kết nối — ${what} CHƯA được gửi.` : `Bản app này chưa hỗ trợ gửi ${what} — hãy khởi động lại ứng dụng`);
    }
  };

  const handleSendCard = async (person: ZaloPerson) => {
    if (!selectedConv || selectedConv.left_at) return;
    sendGuard(electronAPI?.zaloSendCard, 'danh thiếp');
    await electronAPI!.zaloSendCard!({
      threadId: selectedConv.thread_id,
      threadType: selectedConv.thread_type,
      contact: { userId: person.uid, name: person.name, phone: person.phone || undefined, avatar: person.avatar || undefined },
      displayName: selectedConv.display_name,
      phone: selectedConv.phone,
    });
    stickToBottomRef.current = true;
    await loadMessages(selectedConv.thread_id, selectedConv, true);
  };

  const handleSendLocation = async (place: SavedPlace) => {
    if (!selectedConv || selectedConv.left_at) return;
    sendGuard(electronAPI?.zaloSendLocation, 'vị trí');
    await electronAPI!.zaloSendLocation!({
      threadId: selectedConv.thread_id,
      threadType: selectedConv.thread_type,
      location: place,
      displayName: selectedConv.display_name,
      phone: selectedConv.phone,
    });
    stickToBottomRef.current = true;
    await loadMessages(selectedConv.thread_id, selectedConv, true);
  };

  const [profileTarget, setProfileTarget] = useState<ProfileTarget | null>(null);
  const zaloUserProfile = electronAPI?.zaloUserProfile;
  const loadProfile = useCallback((uid: string) => zaloUserProfile!({ uid }), [zaloUserProfile]);
  /** Open someone's profile card: what the chats already know at once, Zalo's profile when it arrives. */
  const openProfile = (uid: string, name: string, avatar = '') => {
    if (!uid || uid === '-1') return;
    const conv = conversations.find((c) => c.thread_id === uid && c.thread_type !== 'group');
    const member = openGroupMembers?.find((x) => x.uid === uid);
    const driver = conv?.driver_name ? [conv.driver_name, conv.vehicle_plate].filter(Boolean).join(' • ') : '';
    setProfileTarget({
      uid,
      name: name || conv?.driver_name || conv?.display_name || member?.name || '',
      avatar: avatar || conv?.avatar || member?.avatar || '',
      phone: conv?.driver_phone || conv?.phone || '',
      driver,
    });
  };

  /** "Nhắn tin" on a contact card: their chat if we have one, else find them by the card's phone. */
  const openCardContact = async (card: ContactCard) => {
    const known = conversations.find((c) => c.thread_id === card.userId);
    const open = (threadId: string, title: string) => {
      if (soloThreadId) openChatWindow({ thread_id: threadId, display_name: title });
      else setSelectedThreadId(threadId);
    };
    if (known) {
      open(known.thread_id, known.driver_name || known.display_name || card.name);
      return;
    }
    if (!card.phone || !electronAPI?.zaloFindUser) {
      addToast(`Chưa có hội thoại với ${card.name}. Mở Zalo trên điện thoại để nhắn lần đầu.`, 'info');
      return;
    }
    try {
      const conv = await electronAPI.zaloFindUser({ phone: card.phone, driverName: card.name });
      await loadConversations();
      open(conv.thread_id, conv.display_name || card.name);
    } catch (e: any) {
      addToast(e?.message || `Không tìm được Zalo của ${card.name}`, 'error');
    }
  };


  const handleSendVoice = async (blob: Blob) => {
    if (!selectedConv || selectedConv.left_at) return;
    if (!isConnected || !electronAPI?.zaloSendVoice) {
      throw new Error(
        electronAPI?.zaloSendVoice
          ? 'Zalo chưa kết nối — tin nhắn thoại CHƯA được gửi. Hãy kết nối lại rồi gửi.'
          : 'Bản app này chưa hỗ trợ gửi tin nhắn thoại — hãy khởi động lại ứng dụng'
      );
    }
    await electronAPI.zaloSendVoice({
      threadId: selectedConv.thread_id,
      threadType: selectedConv.thread_type,
      data: new Uint8Array(await blob.arrayBuffer()),
      displayName: selectedConv.display_name,
      phone: selectedConv.phone,
    });
    stickToBottomRef.current = true;
    await loadMessages(selectedConv.thread_id, selectedConv, true);
  };

  const zc = t.zaloChat;
  const fillT = (tpl: string, vars: Record<string, string | number>) =>
    tpl.replace(/\{(\w+)\}/g, (_, k) => String(vars[k] ?? ''));
  const failToast = (e: any) => addToast(fillT(zc.menu.failed, { error: e?.message || String(e) }), 'error');

  const openMessageMenu = (e: React.MouseEvent, m: ZaloMessage) => {
    e.preventDefault();
    setMsgMenu({ x: e.clientX, y: e.clientY, m });
  };

  // While connected a pin goes to Zalo too (the other person or the group sees it). A message Zalo cannot pin from
  // here (synced from the phone, recalled, a sticker...), or any pin while offline, is kept in the app only.
  const togglePin = async (messageId: number, pinned: boolean) => {
    const threadId = selectedThreadIdRef.current;
    const onZalo = pins.find((p) => p.id === messageId)?.on_zalo;
    const canZalo = isConnected && !!electronAPI?.zaloSetPinned;
    if (!pinned && onZalo && !canZalo) {
      addToast(zc.menu.unpinNeedsZalo, 'error');
      return;
    }
    const zaloError = (e: any) => String(e?.message || e).replace(/^Error invoking remote method '[^']+': (Error: )?/, '');
    try {
      let next: ZaloPinnedMessage[];
      let note: [string, 'success' | 'info'] = [pinned ? zc.menu.pinnedOk : zc.menu.unpinnedOk, 'success'];
      if (canZalo && (pinned || onZalo)) {
        try {
          next = await electronAPI!.zaloSetPinned!({ messageId, pinned });
        } catch (e) {
          // Zalo refused or cannot pin this kind: still pin it here, and say why it is not on Zalo.
          if (!pinned) throw new Error(zaloError(e));
          next = await setZaloMessagePinned(messageId, true);
          note = [fillT(zc.menu.pinnedLocal, { reason: zaloError(e) }), 'info'];
        }
      } else {
        next = await setZaloMessagePinned(messageId, pinned);
        if (pinned) note = [zc.menu.pinnedOffline, 'info'];
      }
      if (selectedThreadIdRef.current !== threadId) return;
      setPins(next);
      const pinnedIds = new Set(next.map((p) => p.id));
      setMessages((prev) => prev.map((x) => (x.pinned === pinnedIds.has(x.id) ? x : { ...x, pinned: pinnedIds.has(x.id) })));
      addToast(note[0], note[1]);
    } catch (e) {
      failToast(e);
    }
  };

  /** Show a pinned message: scroll to it when loaded, else load the chat around it (see the focus effect). */
  const jumpToPin = (p: ZaloPinnedMessage) => {
    if (messagesRef.current.some((x) => x.id === p.id)) {
      jumpToMessage(p.id);
      return;
    }
    if (!bridgeState.uid || selectedThreadIdRef.current !== p.thread_id) return;
    focusRef.current = { threadId: p.thread_id, messageId: p.id, createdAt: p.created_at, pages: 0, accountUid: bridgeState.uid };
    void loadMessages(p.thread_id, selectedConv);
  };

  /** Open the chat of a photo that is in no fuel log yet, at that photo (see the focus effect). */
  const openUnscanned = (p: UnscannedFuelPhoto) => {
    if (selectedThreadIdRef.current === p.thread_id && messagesRef.current.some((x) => x.id === p.id)) {
      jumpToMessage(p.id);
      return;
    }
    focusRef.current = { threadId: p.thread_id, messageId: p.id, createdAt: p.created_at, pages: 0, accountUid: bridgeState.uid };
    if (selectedThreadIdRef.current === p.thread_id) void loadMessages(p.thread_id, selectedConv);
    else setSelectedThreadId(p.thread_id);
  };

  const handleMessageAction = async (m: ZaloMessage, action: MessageAction) => {
    if (typeof action === 'object') {
      try {
        await electronAPI?.zaloReact?.({ messageId: m.id, icon: action.react });
        if (selectedConv) await loadMessages(selectedConv.thread_id, selectedConv, true);
      } catch (e) {
        failToast(e);
      }
      return;
    }
    if (action === 'copy') {
      try {
        await navigator.clipboard.writeText(m.content || '');
        addToast(zc.menu.copied, 'success');
      } catch (e) {
        failToast(e);
      }
    } else if (action === 'copyImage') {
      const ok = await copyImageToClipboard(new URL(zaloMessageMediaUrl(m), window.location.href).href);
      addToast(ok ? zc.menu.imageCopied : zc.menu.imageCopyFailed, ok ? 'success' : 'error');
    } else if (action === 'reply') {
      setReplyTo(m);
      composerRef.current?.focus();
    } else if (action === 'scan') {
      await handleScanMessage(m);
    } else if (action === 'fuel') {
      await handleReadFuel(m);
    } else if (action === 'urea') {
      await handleReadFuel(m, 'urea');
    } else if (action === 'attachFuel') {
      setAttachFuelFor(m);
    } else if (action === 'pin' || action === 'unpin') {
      await togglePin(m.id, action === 'pin');
    } else if (action === 'forward') {
      setForwardFor(m);
    } else if (action === 'recall') {
      if (!window.confirm(zc.menu.recallConfirm)) return;
      try {
        await electronAPI?.zaloRecall?.({ messageId: m.id });
        addToast(zc.menu.recalledOk, 'success');
        if (selectedConv) await loadMessages(selectedConv.thread_id, selectedConv, true);
      } catch (e) {
        failToast(e);
      }
    }
  };

  const handleForward = async (targets: ZaloConversation[]) => {
    if (!forwardFor || !electronAPI?.zaloForward) return;
    setForwarding(true);
    try {
      const res = await electronAPI.zaloForward({
        messageId: forwardFor.id,
        targets: targets.map((c) => ({ threadId: c.thread_id, threadType: c.thread_type, displayName: c.display_name })),
      });
      const ok = res.sent;
      addToast(fillT(zc.forward.done, { ok, total: targets.length }), ok === targets.length ? 'success' : 'error');
      setForwardFor(null);
      loadConversations();
    } catch (e) {
      failToast(e);
    } finally {
      setForwarding(false);
    }
  };

  // Members of the open group, fetched from Zalo the first time "@" is typed in it.
  const ensureGroupMembers = useCallback(
    async (groupId: string) => {
      if (!electronAPI?.zaloGroupMembers || groupMembers?.groupId === groupId || membersLoading) return;
      // one try per group per minute, so a failing lookup is not repeated on every refresh
      const last = membersTriedRef.current[groupId] || 0;
      if (Date.now() - last < 60_000) return;
      membersTriedRef.current[groupId] = Date.now();
      setMembersLoading(true);
      try {
        const list = await electronAPI.zaloGroupMembers({ groupId });
        if (selectedThreadIdRef.current === groupId) setGroupMembers({ groupId, list });
        // kept in the database: the faces stay after a restart and while Zalo is offline
        saveZaloPeople(list.map((x) => ({ uid: x.uid, name: x.name || '', avatar: x.avatar || '' }))).catch(() => {});
      } catch {
        // the picker still offers "@Tất cả"
      } finally {
        setMembersLoading(false);
      }
    },
    [electronAPI, groupMembers, membersLoading]
  );

  // Senders / readers without a name or face in the open group: the member list from Zalo gives both.
  useEffect(() => {
    if (selectedConv?.thread_type !== 'group' || bridgeState.status !== 'connected') return;
    const missing =
      messages.some((m) => m.direction === 'in' && m.sender_id && (!m.sender_name || !m.sender_avatar)) ||
      (receipt?.seen_users || []).some((u) => !u.name || !u.avatar);
    if (missing) void ensureGroupMembers(selectedConv.thread_id);
  }, [messages, receipt, selectedConv, bridgeState.status, ensureGroupMembers]);

  const mentionList = useMemo(
    () =>
      mentionQuery && selectedConv?.thread_type === 'group'
        ? mentionOptions(groupMembers?.groupId === selectedConv.thread_id ? groupMembers.list : [], mentionQuery.query, zc.mention.everyone)
        : [],
    [mentionQuery, selectedConv, groupMembers, zc.mention.everyone]
  );

  const updateMentionQuery = (text: string, caret: number) => {
    if (selectedConv?.thread_type !== 'group' || !isConnected) {
      setMentionQuery(null);
      return;
    }
    const q = activeMentionQuery(text, caret);
    setMentionQuery(q);
    setMentionActive(0);
    if (q) void ensureGroupMembers(selectedConv.thread_id);
  };

  const pickMention = (member: ZaloGroupMember) => {
    const el = composerRef.current;
    if (!mentionQuery) return;
    const caret = el?.selectionStart ?? composerText.length;
    const next = insertMention(composerText, caret, mentionQuery.start, member.name);
    setComposerText(next.text);
    setMentionPicks((p) => [...p.filter((x) => x.uid !== member.uid), { uid: member.uid, name: member.name }]);
    setMentionQuery(null);
    requestAnimationFrame(() => {
      el?.focus();
      el?.setSelectionRange(next.caret, next.caret);
    });
  };

  // Images of the open chat in order, for the viewer's previous/next.
  const imageMessages = useMemo(() => messages.filter(messageHasImage), [messages]);
  // The viewer walks the chat's loaded photos, or the list it was opened with (the "Ảnh, file, link" panel).
  const lightboxItems = lightboxList ?? imageMessages;
  useEffect(() => {
    if (lightboxId === null) setLightboxList(null);
  }, [lightboxId]);
  const lightboxIndex = lightboxId === null ? -1 : lightboxItems.findIndex((m) => m.id === lightboxId);
  const lightboxMsg = lightboxIndex >= 0 ? lightboxItems[lightboxIndex] : null;

  useEffect(() => {
    if (!lightboxMsg) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setLightboxId(null);
      else if (e.key === 'ArrowLeft' && lightboxIndex > 0) setLightboxId(lightboxItems[lightboxIndex - 1].id);
      else if (e.key === 'ArrowRight' && lightboxIndex < lightboxItems.length - 1) setLightboxId(lightboxItems[lightboxIndex + 1].id);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [lightboxMsg, lightboxIndex, lightboxItems]);

  // Each action takes the chat it acts on, so the header and the right-click menu share them.
  // The snapshot is refreshed only when that chat is the open one.
  const afterConvPatch = (conv: ZaloConversation) => {
    if (conv.thread_id === selectedThreadIdRef.current) setSelectedConvSnapshot(conv);
  };

  const loadLabels = useCallback(async () => {
    try {
      setLabels(await getZaloLabels());
    } catch {
      // backend busy; the list stays as it was
    }
  }, []);

  useEffect(() => {
    if (loggedIn) void loadLabels();
  }, [loggedIn, loadLabels]);

  // A label filter pointing at a deleted label falls back to every label.
  useEffect(() => {
    if (labelFilter !== null && labels.length && !labels.some((l) => l.id === labelFilter)) setLabelFilter(null);
  }, [labels, labelFilter]);

  const handleToggleLabel = async (target: ZaloConversation, labelId: number) => {
    const current = target.label_ids || [];
    const next = current.includes(labelId) ? current.filter((id) => id !== labelId) : [...current, labelId];
    try {
      const conv = await setZaloConversationLabels(target.thread_id, next);
      afterConvPatch(conv);
      // The open menu keeps showing this chat: give it the new labels so the ticks follow.
      setCtxMenu((m) => (m && m.conv.thread_id === conv.thread_id ? { ...m, conv } : m));
      await loadConversations();
    } catch {
      addToast('Không gắn được nhãn', 'error');
    }
  };

  const handleCreateLabel = async (name: string, color: ZaloLabelColor) => {
    try {
      await createZaloLabel(name, color);
      await loadLabels();
    } catch {
      addToast('Không tạo được nhãn', 'error');
    }
  };

  const handleUpdateLabel = async (id: number, payload: { name?: string; color?: ZaloLabelColor }) => {
    try {
      await updateZaloLabel(id, payload);
      await loadLabels();
    } catch {
      addToast('Không sửa được nhãn', 'error');
    }
  };

  const handleDeleteLabel = async (label: ZaloLabel) => {
    const n = labelCounts[String(label.id)] || 0;
    const msg = n > 0
      ? `Xoá nhãn "${label.name}"? ${n} hội thoại đang gắn nhãn này sẽ bị gỡ nhãn (tin nhắn không bị ảnh hưởng).`
      : `Xoá nhãn "${label.name}"?`;
    if (!window.confirm(msg)) return;
    try {
      await deleteZaloLabel(label.id);
      await loadLabels();
      await loadConversations();
    } catch {
      addToast('Không xoá được nhãn', 'error');
    }
  };

  const openLinkModal = async (conv: ZaloConversation) => {
    setLinkSearch('');
    setLinkTarget(conv);
    try {
      setLinkCandidates(await getZaloLinkCandidates());
    } catch {
      addToast('Không tải được danh sách tài xế', 'error');
    }
  };

  const handleLinkDriver = async (d: ZaloLinkCandidate) => {
    if (!linkTarget || linkingDriverId) return;
    setLinkingDriverId(d.id);
    try {
      const conv = await patchZaloConversation(linkTarget.thread_id, { driver_id: d.id });
      afterConvPatch(conv);
      setLinkTarget(null);
      addToast(`Đã gắn "${linkTarget.display_name}" với tài xế ${d.name}`, 'success');
      await Promise.all([loadConversations(), loadTemplatesAndDrivers()]);
    } catch (e: any) {
      addToast(e?.response?.data?.detail || 'Không gắn được tài xế', 'error');
    } finally {
      setLinkingDriverId(null);
    }
  };

  const handleUnlinkDriver = async (target: ZaloConversation) => {
    if (target.driver_id === null) return;
    const name = target.driver_name || 'tài xế';
    if (!window.confirm(`Bỏ gắn hội thoại này khỏi ${name}?`)) return;
    try {
      afterConvPatch(await patchZaloConversation(target.thread_id, { unlink_driver: true }));
      addToast(`Đã bỏ gắn ${name}`, 'info');
      await Promise.all([loadConversations(), loadTemplatesAndDrivers()]);
    } catch {
      addToast('Không bỏ gắn được', 'error');
    }
  };

  const handleToggleHidden = async (target: ZaloConversation) => {
    const hide = !target.hidden;
    try {
      const conv = await patchZaloConversation(target.thread_id, { hidden: hide });
      afterConvPatch(conv);
      if (hide) {
        // Set aside: close it if open, like archiving a chat.
        if (conv.thread_id === selectedThreadIdRef.current) setSelectedThreadId('');
        addToast(`Đã ẩn "${conv.display_name}". Xem lại trong mục "Đã ẩn".`, 'info');
      } else {
        addToast(`Đã hiện lại "${conv.display_name}"`, 'success');
      }
      await loadConversations();
    } catch {
      addToast('Không cập nhật được hội thoại', 'error');
    }
  };

  const handleToggleAttention = async (target: ZaloConversation) => {
    try {
      afterConvPatch(await patchZaloConversation(target.thread_id, { needs_attention: !target.needs_attention }));
      await loadConversations();
    } catch {
      addToast('Không cập nhật được hội thoại', 'error');
    }
  };

  const handleMarkRead = async (target: ZaloConversation) => {
    try {
      afterConvPatch(await markZaloConversationRead(target.thread_id));
      await loadConversations();
    } catch {
      addToast('Không đánh dấu đã đọc được', 'error');
    }
  };

  const handleMarkUnread = async (target: ZaloConversation) => {
    // Close it first if open: an open chat reads whatever is in it.
    if (target.thread_id === selectedThreadIdRef.current) setSelectedThreadId('');
    try {
      await markZaloConversationUnread(target.thread_id);
      await loadConversations();
    } catch {
      addToast('Không đánh dấu chưa đọc được', 'error');
    }
  };

  // ---- Booking watch ------------------------------------------------------------------------------
  useEffect(() => {
    getZaloBookingSettings().then(setBookingSettings).catch(() => {});
  }, []);

  // Scans finish in the background: poll a cheap summary and redraw the open chat when anything moved.
  useEffect(() => {
    let alive = true;
    let lastVersion: number | null = null;
    const tick = async () => {
      try {
        const sum = await getZaloBookingSummary();
        if (!alive) return;
        setBookingSummary({ pending_review: sum.pending_review, in_progress: sum.in_progress });
        if (lastVersion !== null && sum.version !== lastVersion) {
          const open = selectedThreadIdRef.current;
          if (open) loadMessagesRef.current(open, undefined, true);
        }
        lastVersion = sum.version;
      } catch {
        // backend busy or restarting
      }
    };
    void tick();
    const timer = window.setInterval(tick, 4000);
    return () => {
      alive = false;
      window.clearInterval(timer);
    };
  }, []);

  const handleToggleWatch = async (target: ZaloConversation) => {
    const on = !target.watch_booking;
    try {
      const res = await setZaloWatch(target.thread_id, on);
      afterConvPatch(res.conversation);
      await loadConversations();
      if (!on) {
        addToast(`Đã tắt theo dõi booking "${target.display_name}"`, 'info');
        return;
      }
      addToast(`Đang theo dõi booking trong "${target.display_name}"`, 'success');
      const h = res.history;
      if (h && h.all.pdf + h.all.image > 0) setHistoryPrompt({ conv: res.conversation, counts: h });
    } catch {
      addToast('Không cập nhật được theo dõi', 'error');
    }
  };

  /** Fuel reports (số lít, số phiếu, số xe, ODO) typed in this chat go to the Đổ dầu tab; its older messages are
   *  read at once when it is turned on. */
  const handleToggleFuelWatch = async (target: ZaloConversation, product: FuelProduct = 'diesel') => {
    const on = !(product === 'urea' ? target.watch_urea : target.watch_fuel);
    const say = (text: string) => productText(text, product);
    try {
      const res = await setFuelWatchApi(target.thread_id, on, product === 'urea' ? { product } : undefined);
      if (res.conversation) afterConvPatch(res.conversation);
      await loadConversations();
      addToast(
        on
          ? `${say('Đang theo dõi đổ dầu')} trong "${target.display_name}"${res.added ? say(`: đã đọc ${res.added} lần đổ dầu từ tin cũ`) : ''}`
          : `${say('Đã tắt theo dõi đổ dầu')} "${target.display_name}"`,
        on ? 'success' : 'info',
      );
    } catch {
      addToast(say('Không cập nhật được theo dõi đổ dầu'), 'error');
    }
  };

  const handleScanHistory = async (days: number | null) => {
    const target = historyPrompt?.conv;
    setHistoryPrompt(null);
    if (!target || days === 0) return;
    try {
      const res = await scanZaloHistory(target.thread_id, days);
      addToast(`Đang quét ${res.queued} tệp cũ trong "${target.display_name}"`, 'info');
    } catch {
      addToast('Không quét được tệp cũ', 'error');
    }
  };

  /** Right-click "Đọc vào sổ đổ dầu": this message (a photo: its whole run) into the fuel log, in any chat. */
  // Refresh the original run even when the user scanned photos far back in history.
  // Only patch fuel status, so polling never marks messages as read or resets the scroll.
  const refreshFuelStatus = useCallback(async (message: ZaloMessage) => {
    const uid = bridgeState.uid;
    if (!uid) return;
    const rows = await getZaloMessages(message.thread_id, MESSAGE_PAGE, undefined, { id: message.id, accountUid: uid });
    if (selectedThreadIdRef.current !== message.thread_id) return;
    const fresh = new Map(rows.map((row) => [row.id, row]));
    setMessages((prev) => prev.map((row) => {
      const now = fresh.get(row.id);
      return now && (now.fuel_status !== row.fuel_status || now.fuel_product !== row.fuel_product)
        ? { ...row, fuel_status: now.fuel_status, fuel_product: now.fuel_product } : row;
    }));
  }, [bridgeState.uid]);

  useEffect(() => {
    let cursor = 0;
    const timer = window.setInterval(() => {
      const pending = messagesRef.current.filter((m) => m.fuel_status === 'reading');
      if (pending.length) {
        const message = pending[cursor++ % pending.length];
        void refreshFuelStatus(message).catch(() => {});
      }
    }, 12000);
    return () => window.clearInterval(timer);
  }, [refreshFuelStatus]);

  const openFuelEntry = async (messageId: number) => {
    try {
      const { entry_id: entryId, product } = await getFuelEntryForMessage(messageId);
      const tab = product === 'urea' ? 'urea' : 'fuel';
      if (onNavigateTab) onNavigateTab(tab, String(entryId));
      else if (electronAPI?.zaloOpenFuelEntry) await electronAPI.zaloOpenFuelEntry(entryId, tab);
      else addToast('Không mở được cửa sổ chính', 'error');
    } catch (error: any) {
      addToast(error?.response?.data?.detail || 'Không mở được chi tiết phiếu đổ dầu', 'error');
      if (error?.response?.status === 404) {
        setMessages((rows) => rows.map((row) => row.id === messageId ? { ...row, fuel_status: null } : row));
      }
    }
  };

  const handleReadFuel = async (m: ZaloMessage, product?: FuelProduct) => {
    try {
      const r = await readFuelMessageApi(m.id, product && { product });
      const say = (text: string) => productText(text, r.product ?? product ?? 'diesel');
      if (r.status !== 'nothing') void refreshFuelStatus(m).catch(() => {});
      if (r.status === 'exists') addToast(say('Tin này đã có trong sổ đổ dầu (tab Đổ dầu)'), 'info');
      else if (r.status === 'nothing') addToast('Không thấy số lít, số phiếu, số xe hay ODO trong tin này', 'info');
      else if (r.status === 'added') {
        const p = r.parsed;
        const bits = [p?.plate, p?.liters != null ? `${p.liters} lít` : '', p?.ticket_no ? `phiếu ${p.ticket_no}` : '',
          p?.odo != null ? `ODO ${p.odo}` : ''].filter(Boolean).join(', ');
        addToast(`${say('Đã thêm vào sổ đổ dầu')}${bits ? `: ${bits}` : ''}`, 'success');
      } else {
        addToast(say(`Đang đọc ${r.photos} ảnh gửi liền nhau, vài phút nữa xem ở tab Đổ dầu`), 'success');
      }
    } catch (e: any) {
      addToast(e?.response?.data?.detail || productText('Không đọc được tin này vào sổ đổ dầu', product ?? 'diesel'), 'error');
    }
  };

  const handleScanMessage = async (m: ZaloMessage) => {
    try {
      const scan = await scanZaloMessage(m.id);
      setMessages((prev) => prev.map((x) => (x.id === m.id ? { ...x, booking_scan: scan } : x)));
    } catch (e: any) {
      addToast(e?.response?.data?.detail || 'Không quét được tệp này', 'error');
    }
  };

  const reviewCollection = () => {
    const colId = bookingSettings.collection_id ?? activeCollection?.id ?? null;
    return collections.find((c) => c.id === colId) || null;
  };

  /** Adds a scanned booking to the shared reading queue, already read (not read again). Returns its queue id. */
  const addScanToReview = async (scan: ZaloBookingScan, col: { id: number; name: string }): Promise<string | null> => {
    if (!scan.has_file) return null;
    const file = await getZaloBookingFile(scan);
    const { __warnings, ...fields } = scan.data || {};
    return imageQueue.enqueueReviewed({
      file,
      fields,
      engine: (scan.engine_used || 'none') as ImageExtractEngine,
      warnings: Array.isArray(__warnings) ? __warnings : [],
      collection: { id: col.id, name: col.name },
      zaloMessageId: scan.message_id,
    });
  };

  const needCollection = () => {
    addToast('Chọn bộ sưu tập nhận booking trong cài đặt Zalo (bánh răng) trước', 'error');
    setShowBookingSettings(true);
  };

  /** One booking: open the review window on it. */
  const openBookingReview = async (scan: ZaloBookingScan) => {
    const col = reviewCollection();
    if (!col) return needCollection();
    if (!scan.has_file) {
      addToast('Tệp không còn trên máy — hãy bấm quét lại', 'error');
      return;
    }
    try {
      const id = await addScanToReview(scan, col);
      if (id) {
        setReviewFocusId(id);
        setReviewOpen(true);
      }
    } catch {
      addToast('Không mở được tệp booking', 'error');
    }
  };

  /** "Chờ duyệt": every booking waiting, listed on the left of the review window. */
  const openAllPendingReviews = async () => {
    const col = reviewCollection();
    if (!col) return needCollection();
    setLoadingReview(true);
    try {
      const pending = await getZaloBookingQueue();
      let first: string | null = null;
      for (const scan of pending) {
        try {
          const id = await addScanToReview(scan, col);
          first = first ?? id;
        } catch {
          // a file that cannot be opened stays in the queue for later
        }
      }
      if (!first && imageQueue.items.length === 0) {
        addToast('Chưa có booking nào chờ duyệt. Bật "Theo dõi" cho hội thoại khách gửi booking (chuột phải).', 'info');
        return;
      }
      setReviewFocusId(first);
      setReviewOpen(true);
    } catch {
      addToast('Không tải được danh sách chờ duyệt', 'error');
    } finally {
      setLoadingReview(false);
    }
  };

  const closeReview = () => {
    setReviewOpen(false);
    // Saving there marked the Zalo messages: redraw their labels
    const open = selectedThreadIdRef.current;
    if (open) loadMessagesRef.current(open, undefined, true);
  };

  const handleDismissScan = async (scan: ZaloBookingScan) => {
    try {
      await dismissZaloScan(scan.message_id);
      const open = selectedThreadIdRef.current;
      if (open) loadMessagesRef.current(open, undefined, true);
    } catch {
      addToast('Không bỏ qua được', 'error');
    }
  };

  const handleSaveBookingSettings = async () => {
    try {
      setBookingSettings(await saveZaloBookingSettings(bookingSettings));
      setShowBookingSettings(false);
      addToast('Đã lưu cài đặt quét booking', 'success');
    } catch (e: any) {
      addToast(e?.response?.data?.detail || 'Không lưu được cài đặt', 'error');
    }
  };

  /** Several photos sent together, drawn as one grid like Zalo. Each tile opens the viewer and can be scanned. */
  const isGroupChat = selectedConv?.thread_type === 'group';
  const openGroupMembers = groupMembers && groupMembers.groupId === selectedConv?.thread_id ? groupMembers.list : undefined;
  const convTitle = selectedConv ? selectedConv.driver_name || selectedConv.display_name || selectedConv.thread_id : '';
  // In a 1:1 chat the sender is the person the chat is with.
  const senderNameOf = (m: ZaloMessage) =>
    isGroupChat ? senderDisplayName(m, openGroupMembers, t.zaloChat.groupMember) : convTitle || senderDisplayName(m, undefined, '');
  // In a 1:1 chat every incoming message is from the person the chat is with.
  const senderUidOf = (m: ZaloMessage) => (isGroupChat ? m.sender_id || '' : selectedConv?.thread_id || m.sender_id || '');
  /** Incoming messages get the sender's avatar (first of a run) or an empty slot to keep them aligned. */
  const renderSenderAvatar = (m: ZaloMessage, named: boolean) => {
    if (m.direction !== 'in') return null;
    if (!named) return <div className="w-7 mr-2 shrink-0" />;
    const name = senderNameOf(m);
    const avatar =
      (isGroupChat ? '' : selectedConv?.avatar) || m.sender_avatar || openGroupMembers?.find((x) => x.uid === m.sender_id)?.avatar || '';
    const uid = senderUidOf(m);
    return (
      <button
        type="button"
        onClick={() => openProfile(uid, name, avatar)}
        disabled={!uid}
        className="w-7 h-7 mr-2 mt-4 shrink-0 rounded-full bg-slate-200 dark:bg-slate-700 overflow-hidden flex items-center justify-center text-[10px] font-bold text-slate-600 dark:text-slate-200 cursor-pointer hover:ring-2 hover:ring-blue-400 disabled:cursor-default disabled:hover:ring-0"
        title={`Xem hồ sơ ${name}`}
        aria-label={`Xem hồ sơ ${name}`}
      >
        {avatar ? <img src={avatar} alt="" referrerPolicy="no-referrer" className="w-full h-full object-cover" /> : name.slice(0, 2).toUpperCase()}
      </button>
    );
  };
  // A quoted sender Zalo sent without a name: the group's member list, else a message of theirs we have.
  const quotedNameOf = (uid: string) =>
    openGroupMembers?.find((x) => x.uid === uid)?.name || messages.find((x) => x.sender_id === uid && x.sender_name)?.sender_name || '';
  // Name / avatar of a uid for the "Đã xem" faces: the group's member list, else a message of theirs on screen.
  const knownPerson = (uid: string) => {
    const member = openGroupMembers?.find((x) => x.uid === uid);
    if (member?.name && member.avatar) return member;
    const msg = messages.find((x) => x.sender_id === uid && x.sender_name);
    return msg ? { name: member?.name || msg.sender_name, avatar: member?.avatar || msg.sender_avatar || '' } : member;
  };
  /** Scroll to a message on screen and flash it; say so when it is not loaded. */
  // `instant`: from far away (a fuel fill's proof). A long smooth scroll starts at the bottom, where the chat
  // still counts as pinned to the newest message, and a new message or a photo loading pulls it back down.
  const jumpToMessage = (id: number, instant = false) => {
    const el = document.getElementById(`zmsg-${id}`);
    if (!el) {
      addToast(t.zaloChat.quotedNotLoaded, 'info');
      return;
    }
    if (instant) stickToBottomRef.current = false;
    el.scrollIntoView({ behavior: instant ? 'auto' : 'smooth', block: 'center' });
    el.classList.add('ring-2', 'ring-amber-400', 'ring-offset-2');
    setTimeout(() => el.classList.remove('ring-2', 'ring-amber-400', 'ring-offset-2'), instant ? 4000 : 1600);
  };
  useEffect(() => {
    const want = focusRef.current;
    if (!want || loadingMessages || loadingOlder || selectedThreadId !== want.threadId) return;
    if (!messages.length || messages[0].thread_id !== want.threadId) return;
    if (messages.some((m) => m.id === want.messageId)) {
      focusRef.current = null;
      stickToBottomRef.current = false;
      // after the page has painted the message
      window.setTimeout(() => jumpToMessage(want.messageId, true), 150);
      return;
    }
    if (hasOlder && want.pages < FOCUS_MAX_PAGES && (!want.createdAt || messages[0].created_at >= want.createdAt)) {
      want.pages += 1;
      void loadOlderMessages();
      return;
    }
    focusRef.current = null;
    addToast('Không tìm thấy tin nhắn này trong cuộc trò chuyện (có thể đã bị xoá hoặc chưa đồng bộ)', 'info');
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [messages, loadingMessages, loadingOlder, hasOlder, selectedThreadId]);

  const renderSenderName = (m: ZaloMessage, named: boolean) =>
    named ? (
      <button
        type="button"
        data-testid="sender-name"
        onClick={() => openProfile(senderUidOf(m), senderNameOf(m), m.sender_avatar || '')}
        className="text-[11px] font-semibold text-slate-500 dark:text-slate-400 mb-0.5 px-1 text-left cursor-pointer hover:text-blue-600 hover:underline"
        title="Xem hồ sơ"
      >
        {senderNameOf(m)}
      </button>
    ) : null;

  const renderPhotoGroup = (group: ZaloMessage[], prev: ZaloMessage | null) => {
    const first = group[0];
    const last = group[group.length - 1];
    const isOut = first.direction === 'out';
    const named = startsSenderRun(prev, first);
    const n = group.length;
    const cols = n === 2 || n === 4 ? 2 : 3;
    const tile = n === 2 ? 160 : n === 4 ? 140 : 116;
    return (
      <div key={`g${first.id}`} className={`group flex ${isOut ? 'justify-end' : 'justify-start'}`}>
        {renderSenderAvatar(first, named)}
        <div className={`flex flex-col ${isOut ? 'items-end' : 'items-start'}`}>
          {renderSenderName(first, named)}
          {group.some((x) => x.pinned) && <PinnedTag />}
          <div
            className="grid gap-0.5 rounded-xl overflow-hidden"
            style={{ gridTemplateColumns: `repeat(${cols}, ${tile}px)` }}
          >
            {group.map((m) => (
              <div
                key={m.id}
                id={`zmsg-${m.id}`}
                onContextMenu={(e) => openMessageMenu(e, m)}
                title={m.recalled_at ? zc.recalledHint : undefined}
                className={`relative bg-slate-200 dark:bg-slate-800 ${m.recalled_at ? 'opacity-40' : ''}`}
                style={{ height: tile }}
              >
                <button
                  type="button"
                  onClick={() => setLightboxId(m.id)}
                  className="block w-full h-full cursor-zoom-in"
                  title="Bấm để xem ảnh lớn"
                >
                  <img
                    src={zaloMessageMediaUrl(m)}
                    referrerPolicy="no-referrer"
                    alt="Zalo media"
                    loading="lazy"
                    onLoad={keepPinnedToBottom}
                    onError={(e) => onArchivedImageError(e.currentTarget, m, 'opacity')}
                    className="w-full h-full object-cover"
                  />
                </button>
                <MessageScanStatus message={m} onOpenFuel={openFuelEntry} overlay />
              </div>
            ))}
          </div>
          <ReactionBar reactions={mergeReactions(group)} isOut={isOut} />
          {group.map((m) =>
            m.booking_scan && m.booking_scan.status !== 'manual' ? (
              <React.Fragment key={m.id}>{renderBookingScan(m, isOut)}</React.Fragment>
            ) : null
          )}
          <span className="text-[10px] text-slate-400 mt-0.5">
            {n} ảnh • {formatZaloDateTime(last.created_at)}
          </span>
          {group.some((m) => m.recalled_at) && <RecalledTag isOut={false} />}
          {isOut && receipt && group.some((m) => m.id === receipt.last_out_id) && (
            <ReceiptLine receipt={receipt} isGroup={selectedConv?.thread_type === 'group'} resolve={knownPerson} />
          )}
        </div>
      </div>
    );
  };

  const renderBookingScan = (m: ZaloMessage, isOut: boolean) => {
    const scan = m.booking_scan;
    const align = isOut ? 'justify-end' : 'justify-start';
    const chip = 'inline-flex items-center gap-1 px-2 py-0.5 rounded-md text-[10px] font-medium';
    if (!scan || scan.status === 'manual' || scan.status === 'saved') return null;
    const no = scan.booking_no ? ` · ${scan.booking_no}` : '';
    // Read the file again even after it was set aside (dismissed, duplicate, not a booking)
    const rescan = (
      <button
        onClick={() => handleScanMessage(m)}
        className="ml-1 underline text-blue-600 dark:text-blue-400 hover:text-blue-700 cursor-pointer"
        title="Đọc lại tệp này"
      >
        Quét lại
      </button>
    );
    let body: React.ReactNode;
    switch (scan.status) {
      case 'downloading':
      case 'scanning':
        body = (
          <span className={`${chip} bg-slate-100 dark:bg-slate-800 text-slate-500`}>
            <RefreshCw className="w-3 h-3 animate-spin" /> Đang quét booking…
          </span>
        );
        break;
      case 'pending_review':
        body = (
          <button
            onClick={() => openBookingReview(scan)}
            className={`${chip} bg-amber-100 hover:bg-amber-200 text-amber-800 dark:bg-amber-950/60 dark:text-amber-300 cursor-pointer`}
            title="Bấm để duyệt và lưu booking"
          >
            <ClipboardList className="w-3 h-3" /> Chờ duyệt{no}
            {scan.db_duplicate ? ' · ⚠️ đã có trong bộ sưu tập' : ''}
          </button>
        );
        body = (
          <span className="inline-flex items-center gap-1.5">
            {body}
            <button
              onClick={() => handleDismissScan(scan)}
              className="text-[10px] text-slate-400 hover:text-rose-500 underline cursor-pointer"
              title="Không lưu booking này"
            >
              Bỏ qua
            </button>
          </span>
        );
        break;
      case 'duplicate':
        body = (
          <span className={`${chip} bg-slate-100 dark:bg-slate-800 text-slate-500`} title={scan.message}>
            ⚠️ Trùng{no} — {scan.message}
            {rescan}
          </span>
        );
        break;
      case 'no_data':
        body = (
          <span className={`${chip} bg-rose-50 dark:bg-rose-950/40 text-rose-600 dark:text-rose-300`} title={scan.message}>
            Không đọc được booking
            <button onClick={() => openBookingReview(scan)} className="underline cursor-pointer">Nhập tay</button>
          </span>
        );
        break;
      case 'expired':
        body = <span className={`${chip} bg-slate-100 dark:bg-slate-800 text-slate-500`}>⌛ {scan.message}</span>;
        break;
      case 'error':
        body = (
          <span className={`${chip} bg-rose-50 dark:bg-rose-950/40 text-rose-600 dark:text-rose-300`} title={scan.message}>
            Lỗi quét
            <button onClick={() => handleScanMessage(m)} className="underline cursor-pointer">Quét lại</button>
          </span>
        );
        break;
      case 'not_booking':
        body = (
          <span className={`${chip} text-slate-400`}>
            Không phải booking
            {rescan}
          </span>
        );
        break;
      case 'dismissed':
        body = (
          <span className={`${chip} text-slate-400`}>
            Đã bỏ qua{no}
            {rescan}
          </span>
        );
        break;
      default:
        return null;
    }
    return <div className={`flex ${align} mt-1`}>{body}</div>;
  };

  const filteredLinkCandidates = useMemo(() => {
    const q = linkSearch.trim().toLowerCase();
    if (!q) return linkCandidates;
    return linkCandidates.filter(
      (d) =>
        d.name.toLowerCase().includes(q) ||
        (d.phone || '').includes(q) ||
        (d.vehicle_plate || '').toLowerCase().includes(q)
    );
  }, [linkCandidates, linkSearch]);

  useEffect(() => {
    if (!linkTarget) return;
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && setLinkTarget(null);
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [linkTarget]);

  // Right-click menu on a conversation row.
  useEffect(() => {
    if (!ctxMenu) return;
    const close = () => setCtxMenu(null);
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && close();
    // Scrolling the label list inside the menu keeps it open; scrolling anything else closes it.
    const onScroll = (e: Event) => {
      if (!ctxMenuRef.current?.contains(e.target as Node)) close();
    };
    window.addEventListener('click', close);
    window.addEventListener('blur', close);
    window.addEventListener('resize', close);
    window.addEventListener('keydown', onKey);
    document.addEventListener('scroll', onScroll, true);
    return () => {
      window.removeEventListener('click', close);
      window.removeEventListener('blur', close);
      window.removeEventListener('resize', close);
      window.removeEventListener('keydown', onKey);
      document.removeEventListener('scroll', onScroll, true);
    };
  }, [ctxMenu]);

  // A new right-click: close the label flyout and measure the menu so it never runs off the window.
  const ctxKey = ctxMenu ? `${ctxMenu.x},${ctxMenu.y},${ctxMenu.conv.thread_id}` : '';
  useEffect(() => {
    setCtxLabelsOpen(false);
    setCtxPos(null);
  }, [ctxKey]);
  useLayoutEffect(() => {
    if (!ctxMenu || ctxPos || !ctxMenuRef.current) return;
    const { offsetWidth: w, offsetHeight: h } = ctxMenuRef.current;
    setCtxPos({
      left: Math.max(4, Math.min(ctxMenu.x, window.innerWidth - w - 8)),
      top: Math.max(4, Math.min(ctxMenu.y, window.innerHeight - h - 8)),
    });
  }, [ctxMenu, ctxPos]);

  const handleFindDriverZalo = async (d: ZaloUnlinkedDriver) => {
    if (!electronAPI?.zaloFindUser || bridgeState.status !== 'connected') {
      addToast('Vui lòng kết nối Zalo trước khi tìm theo SĐT', 'info');
      return;
    }
    setFindingDriverId(d.id);
    try {
      const conv = await electronAPI.zaloFindUser({
        phone: d.phone,
        driverId: d.id,
        driverName: d.name,
      });
      addToast(`Đã liên kết Zalo tài xế ${d.name}`, 'success');
      setShowFindDriverModal(false);
      await Promise.all([loadConversations(), loadTemplatesAndDrivers()]);
      if (conv?.thread_id) setSelectedThreadId(conv.thread_id);
    } catch (e: any) {
      addToast(e?.message || `Không tìm thấy Zalo cho SĐT ${d.phone}`, 'error');
    } finally {
      setFindingDriverId(null);
    }
  };

  const handleBatchSend = async () => {
    const text = batchText.trim();
    if (!text || batchSelectedIds.length === 0 || batchSending) return;
    if (!electronAPI?.zaloSendBatch || bridgeState.status !== 'connected') {
      addToast('Vui lòng kết nối Zalo trước khi gửi hàng loạt', 'info');
      return;
    }
    const missing = findPlaceholders(text);
    if (missing.length > 0) {
      addToast(`Tin còn ô chưa điền: ${missing.join(', ')}`, 'error');
      return;
    }
    setBatchSending(true);
    try {
      const recipients = conversations
        .filter((c) => batchSelectedIds.includes(c.thread_id))
        .map((c) => ({
          threadId: c.thread_id,
          threadType: c.thread_type,
          displayName: c.display_name,
          phone: c.phone,
        }));
      const results = await electronAPI.zaloSendBatch({ recipients, text });
      const okCount = results.filter((r) => r.ok).length;
      addToast(`Đã gửi thành công ${okCount}/${recipients.length} tài xế`, okCount === recipients.length ? 'success' : 'info');
      setShowBatchModal(false);
      setBatchText('');
      setBatchSelectedIds([]);
      await loadConversations();
    } catch (e: any) {
      addToast(e?.message || 'Gửi nhóm thất bại', 'error');
    } finally {
      setBatchSending(false);
    }
  };


  return (
    <div className="flex-1 flex flex-col overflow-hidden bg-slate-50 dark:bg-slate-950">
      {/* Pop-out window: no page toolbar (that lives in the main window), only a slim line when Zalo is not connected */}
      {soloThreadId && (bridgeState.status !== 'connected' || bridgeState.lastError) && (
        <div className="px-3 py-1.5 bg-amber-50 dark:bg-amber-950/40 border-b border-amber-200 dark:border-amber-900 text-[11px] text-amber-800 dark:text-amber-300 flex items-center gap-2 shrink-0 min-w-0">
          <span className="w-2 h-2 rounded-full bg-amber-500 shrink-0" />
          <span className="truncate" title={bridgeState.lastError || ''}>
            {bridgeState.status === 'connected' ? bridgeState.lastError : 'Zalo chưa kết nối — kết nối lại ở cửa sổ chính.'}
          </span>
        </div>
      )}
      {/* Top connection bar */}
      <div className={`${soloThreadId ? 'hidden' : 'flex'} px-4 py-2.5 bg-white dark:bg-slate-900 border-b border-slate-200 dark:border-slate-800 items-center justify-between gap-3 shrink-0`}>
        <div className="flex items-center gap-3">
          <div className="flex items-center gap-2">
            <MessageCircle className="w-5 h-5 text-blue-600 dark:text-blue-400" />
            <h2 className="text-sm font-bold text-slate-800 dark:text-slate-100">Quản lý Tin nhắn Zalo</h2>
          </div>
          {bridgeState.status === 'connected' ? (
            <span
              className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-full text-xs font-medium text-emerald-700 dark:text-emerald-300 max-w-[14rem]"
              title={`Đã kết nối Zalo: ${bridgeState.displayName || bridgeState.uid}`}
            >
              <span className="w-2 h-2 rounded-full bg-emerald-500 animate-pulse shrink-0" />
              <span className="truncate">{bridgeState.displayName || bridgeState.uid}</span>
            </span>
          ) : (
            <span className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full text-xs font-medium bg-amber-50 text-amber-700 dark:bg-amber-950/60 dark:text-amber-300 border border-amber-200 dark:border-amber-800">
              {bridgeState.reconnecting ? 'Đang kết nối lại Zalo...' : 'Chưa kết nối Zalo'}
            </span>
          )}
          {bridgeState.lastError && (
            <span className="text-xs text-rose-600 dark:text-rose-400 truncate max-w-md">{bridgeState.lastError}</span>
          )}
          {archivePaused && (
            <span className="text-xs font-semibold text-rose-600 dark:text-rose-400 truncate max-w-md" title={archivePaused}>
              ⚠ {archivePaused}
            </span>
          )}
        </div>

        <div className="flex items-center gap-2">
          {loggedIn && (
          <button
            onClick={openAllPendingReviews}
            disabled={loadingReview}
            className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold whitespace-nowrap cursor-pointer ${
              bookingSummary.pending_review > 0
                ? 'bg-amber-100 hover:bg-amber-200 text-amber-800 dark:bg-amber-950/60 dark:text-amber-300'
                : 'bg-slate-100 hover:bg-slate-200 dark:bg-slate-800 dark:hover:bg-slate-700 text-slate-700 dark:text-slate-200'
            }`}
            title="Booking đọc được từ hội thoại theo dõi, chờ anh duyệt trước khi lưu"
          >
            <ClipboardList className="w-3.5 h-3.5" />
            Chờ duyệt
            {bookingSummary.pending_review > 0 && (
              <span className="px-1.5 rounded-full bg-amber-500 text-white text-[10px] leading-4">{bookingSummary.pending_review}</span>
            )}
            {(bookingSummary.in_progress > 0 || loadingReview) && <RefreshCw className="w-3 h-3 animate-spin" />}
          </button>
          )}

          {loggedIn && !soloThreadId && <UnscannedFuelButton onOpen={openUnscanned} />}

          {bridgeState.status === 'connected' ? (
            <>
              <button
                onClick={() => handleSyncMessages()}
                disabled={syncingMessages}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold bg-blue-50 hover:bg-blue-100 dark:bg-blue-950/50 dark:hover:bg-blue-900/50 text-blue-700 dark:text-blue-300 cursor-pointer"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${syncingMessages ? 'animate-spin' : ''}`} />
                {syncingMessages ? 'Đang đồng bộ tin...' : 'Đồng bộ tin nhắn'}
              </button>
              <button
                onClick={() => {
                  const next = !soundOn;
                  setZaloSoundOn(next);
                  if (next) playZaloDing(true);
                }}
                aria-pressed={soundOn}
                aria-label={soundOn ? 'Tắt âm báo tin nhắn mới' : 'Bật âm báo tin nhắn mới'}
                title={soundOn ? 'Âm báo tin nhắn mới: đang BẬT (bấm để tắt)' : 'Âm báo tin nhắn mới: đang TẮT (bấm để bật)'}
                className={`inline-flex items-center justify-center w-8 h-8 rounded-lg cursor-pointer ${
                  soundOn
                    ? 'bg-blue-50 text-blue-700 hover:bg-blue-100 dark:bg-blue-900/30 dark:text-blue-300'
                    : 'bg-slate-100 text-slate-400 hover:bg-slate-200 dark:bg-slate-800 dark:text-slate-500'
                }`}
              >
                {soundOn ? <Volume2 className="w-4 h-4" /> : <VolumeX className="w-4 h-4" />}
              </button>
            </>
          ) : (
            <>
            {bridgeState.hasSavedSession && electronAPI?.zaloReconnect && (
              <button
                onClick={handleReconnect}
                disabled={reconnecting}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold bg-emerald-600 hover:bg-emerald-700 disabled:opacity-50 text-white cursor-pointer"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${reconnecting ? 'animate-spin' : ''}`} />
                {reconnecting ? 'Đang kết nối...' : 'Kết nối lại'}
              </button>
            )}
            <button
              onClick={handleStartQRLogin}
              disabled={!hasZaloBridge}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold bg-blue-600 hover:bg-blue-700 disabled:opacity-50 text-white cursor-pointer"
            >
              <QrCode className="w-3.5 h-3.5" />
              Đăng nhập QR Zalo
            </button>
            </>
          )}
          <ZaloHeaderMenu
            items={[
              ...(loggedIn
                ? [
                    {
                      key: 'batch',
                      label: 'Gửi nhiều tài xế',
                      icon: <Users className="w-3.5 h-3.5" />,
                      onPick: () => {
                        setBatchSelectedIds(conversations.filter((c) => c.driver_id !== null).slice(0, 3).map((c) => c.thread_id));
                        setShowBatchModal(true);
                      },
                    },
                    ...(bridgeState.status === 'connected' && electronAPI?.zaloCreateGroup
                      ? [{ key: 'group', label: t.zaloGroup.create, icon: <Users className="w-3.5 h-3.5" />, onPick: () => setCreateGroupOpen(true) }]
                      : []),
                    {
                      key: 'find',
                      label: `Tìm tài xế (${unlinkedDrivers.length})`,
                      icon: <UserPlus className="w-3.5 h-3.5" />,
                      onPick: () => setShowFindDriverModal(true),
                    },
                  ]
                : []),
              ...(bridgeState.status === 'connected' ? [{
                key: 'contacts',
                label: syncingContacts ? 'Đang đồng bộ danh bạ...' : 'Đồng bộ danh bạ',
                icon: <RefreshCw className={`w-3.5 h-3.5 ${syncingContacts ? 'animate-spin' : ''}`} />,
                onPick: handleSyncContacts,
                disabled: syncingContacts,
                dividerBefore: loggedIn,
              }] : []),
              ...(loggedIn
                ? [{ key: 'scan', label: 'Cài đặt quét booking', icon: <Settings2 className="w-3.5 h-3.5" />, onPick: () => setShowBookingSettings(true), dividerBefore: bridgeState.status !== 'connected' }]
                : []),
              ...(bridgeState.status === 'connected'
                ? [{ key: 'logout', label: 'Đăng xuất', icon: <LogOut className="w-3.5 h-3.5" />, onPick: handleLogout, danger: true, dividerBefore: true }]
                : []),
            ]}
          />
        </div>
      </div>

      {/* Sync progress banner */}
      {syncingMessages && syncProgressText && (
        <div className="px-4 py-2 bg-blue-50 dark:bg-blue-950/60 border-b border-blue-200 dark:border-blue-800 text-xs font-medium text-blue-700 dark:text-blue-200 flex items-center gap-2 shrink-0">
          <RefreshCw className="w-3.5 h-3.5 animate-spin shrink-0" />
          <span>{syncProgressText}</span>
        </div>
      )}

      {/* 3-Column Body (only for a logged-in account) */}
      {!loggedIn ? (
        <div className="flex-1 flex items-center justify-center p-6">
          <div className="max-w-sm text-center space-y-3">
            <div className="mx-auto w-14 h-14 rounded-2xl bg-blue-50 dark:bg-blue-950/50 flex items-center justify-center">
              <QrCode className="w-7 h-7 text-blue-600 dark:text-blue-400" />
            </div>
            <h3 className="text-sm font-bold text-slate-800 dark:text-slate-100">Chưa đăng nhập Zalo</h3>
            <p className="text-xs text-slate-500 dark:text-slate-400 leading-relaxed">
              Đăng nhập để xem tin nhắn, ảnh và file. Dữ liệu của mỗi tài khoản vẫn được giữ trên máy và hiện lại khi
              đăng nhập đúng tài khoản đó.
            </p>
            <div className="flex items-center justify-center gap-2">
              {bridgeState.hasSavedSession && electronAPI?.zaloReconnect && (
                <button
                  onClick={handleReconnect}
                  disabled={reconnecting}
                  className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg text-xs font-semibold bg-emerald-600 hover:bg-emerald-700 disabled:opacity-50 text-white cursor-pointer"
                >
                  <RefreshCw className={`w-3.5 h-3.5 ${reconnecting ? 'animate-spin' : ''}`} />
                  {reconnecting ? 'Đang kết nối...' : 'Kết nối lại'}
                </button>
              )}
              <button
                onClick={handleStartQRLogin}
                disabled={!hasZaloBridge}
                className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg text-xs font-semibold bg-blue-600 hover:bg-blue-700 disabled:opacity-50 text-white cursor-pointer"
              >
                <QrCode className="w-3.5 h-3.5" />
                Đăng nhập QR Zalo
              </button>
            </div>
          </div>
        </div>
      ) : (
      <div className="flex-1 flex overflow-hidden relative">
        {/* Left: Conversation list & filters */}
        <div className={`${soloThreadId ? 'hidden' : ''} w-80 border-r border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 flex flex-col shrink-0`}>
          <div className="p-2.5 border-b border-slate-200 dark:border-slate-800 space-y-2">
            <div className="relative">
              <Search className="w-3.5 h-3.5 text-slate-400 absolute left-2.5 top-2.5" />
              <input
                type="text"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="Tìm tài xế, biển số, SĐT..."
                className="w-full pl-8 pr-3 py-1.5 text-xs rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 text-slate-800 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-blue-500"
              />
            </div>
            <button
              onClick={() => setMessageSearchOpen(true)}
              title="Tìm trong mọi tin nhắn đã lưu: văn bản, ảnh, tệp, link, tin thoại, nhãn dán — kể cả tin đã thu hồi"
              className="w-full inline-flex items-center justify-center gap-1.5 px-2 py-1.5 text-[11px] font-semibold rounded-lg border border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
            >
              <Search className="w-3.5 h-3.5" />
              Tra cứu tin nhắn đã lưu
            </button>
            <ZaloMessageSearch
              open={messageSearchOpen}
              onClose={() => setMessageSearchOpen(false)}
              onOpenChat={(tid) => setSelectedThreadId(tid)}
              currentThreadId={selectedThreadId}
            />
            <div className="flex flex-wrap gap-1">
              {FILTER_OPTIONS.map((opt) => {
                const active = filter === opt.id;
                const count = counts[opt.id];
                return (
                  <button
                    key={opt.id}
                    onClick={() => setFilter(opt.id)}
                    title={`${opt.label}${count > 0 ? `: ${count}` : ''}`}
                    className={`inline-flex items-center gap-1 px-2 py-1 rounded-md text-[11px] font-semibold whitespace-nowrap cursor-pointer transition-colors ${
                      active
                        ? 'bg-blue-600 text-white'
                        : 'bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300 hover:bg-slate-200 dark:hover:bg-slate-700'
                    }`}
                  >
                    {opt.label}
                    {count > 0 && (
                      <span
                        className={`px-1 min-w-[16px] text-center rounded text-[10px] leading-4 ${
                          active ? 'bg-white/25' : 'bg-slate-200 dark:bg-slate-700 text-slate-500 dark:text-slate-300'
                        }`}
                      >
                        {count > 999 ? '999+' : count}
                      </span>
                    )}
                  </button>
                );
              })}
              <LabelFilter
                labels={labels}
                counts={labelCounts}
                value={labelFilter}
                onChange={setLabelFilter}
                onManage={() => setShowLabelManager(true)}
              />
            </div>
            {filter === 'hidden' ? (
              <button
                onClick={() => setFilter('all')}
                className="w-full text-left text-[11px] font-semibold text-blue-600 dark:text-blue-400 hover:underline cursor-pointer"
              >
                ← Đang xem hội thoại đã ẩn ({counts.hidden}) — quay lại danh sách
              </button>
            ) : (
              counts.hidden > 0 && (
                <button
                  onClick={() => setFilter('hidden')}
                  className="inline-flex items-center gap-1 text-[11px] text-slate-500 dark:text-slate-400 hover:text-blue-600 cursor-pointer"
                >
                  <EyeOff className="w-3 h-3" />
                  Đã ẩn ({counts.hidden})
                </button>
              )
            )}
          </div>

          <div className="flex-1 overflow-y-auto divide-y divide-slate-100 dark:divide-slate-800/70">
            {conversations.length === 0 ? (
              <div className="p-6 text-center text-xs text-slate-400">
                Chưa có hội thoại nào. Hãy đăng nhập QR hoặc bấm <b>Tìm tài xế</b> để bắt đầu nhắn tin.
              </div>
            ) : (
              conversations.map((conv) => {
                const isSelected = conv.thread_id === selectedThreadId;
                const draft = isSelected ? undefined : getDraft(conv.thread_id);
                const images = draft?.attachments.filter((a) => a.previewUrl);
                const otherFiles = (draft?.attachments.length ?? 0) - (images?.length ?? 0);
                const title = conv.driver_name || conv.display_name || conv.thread_id;
                // Unread rows read like Zalo's: bold name + preview, blue time, count pill, tinted row.
                const isUnread = conv.unread_count > 0;
                const inWindow = windowThreadIds.has(conv.thread_id);
                const isFresh = freshThreadIds.has(conv.thread_id) && !isSelected;
                return (
                  <button
                    key={conv.thread_id}
                    onClick={() => (inWindow ? openChatWindow(conv) : setSelectedThreadId(conv.thread_id))}
                    onContextMenu={(e) => {
                      // Our own menu instead of the app's native one (Copy/Inspect).
                      e.preventDefault();
                      setCtxMenu({ x: e.clientX, y: e.clientY, conv });
                    }}
                    title={
                      inWindow
                        ? `${title} — đang mở ở cửa sổ chat riêng, bấm để hiện cửa sổ đó`
                        : `${title}${conv.vehicle_plate ? ` • ${conv.vehicle_plate}` : ''} — chuột phải để gắn tài xế, ẩn...`
                    }
                    className={`w-full text-left px-3 py-2.5 flex items-start gap-2.5 transition-colors cursor-pointer ${
                      isSelected
                        ? 'bg-blue-50/80 dark:bg-blue-950/40 border-l-2 border-blue-600'
                        : isUnread
                        ? 'bg-sky-50/70 dark:bg-sky-950/20 hover:bg-sky-100/70 dark:hover:bg-sky-950/40 border-l-2 border-sky-500'
                        : 'hover:bg-slate-50 dark:hover:bg-slate-800/40 border-l-2 border-transparent'
                    } ${isFresh ? 'animate-conv-flash' : ''}`}
                  >
                    <ZaloConvAvatar conv={conv} title={title} />
                    <div className="flex-1 min-w-0">
                      <div className="flex items-center justify-between gap-1">
                        <span
                          className={`text-xs truncate ${
                            isUnread ? 'font-bold text-slate-900 dark:text-white' : 'font-medium text-slate-700 dark:text-slate-300'
                          }`}
                        >
                          {title}
                        </span>
                        <div className="flex items-center gap-1 shrink-0">
                          {conv.last_message_at && (
                            <span className={`text-[10px] ${isUnread ? 'font-semibold text-sky-600 dark:text-sky-400' : 'text-slate-400'}`}>
                              {formatZaloDateTime(conv.last_message_at, true)}
                            </span>
                          )}
                          {isUnread && (
                            <span
                              className={`min-w-[18px] h-[18px] px-1 inline-flex items-center justify-center rounded-full text-[10px] font-bold bg-rose-500 text-white ${
                                isFresh ? 'animate-badge-pop' : ''
                              }`}
                            >
                              {conv.unread_count > 99 ? '99+' : conv.unread_count}
                            </span>
                          )}
                        </div>
                      </div>
                      <div className="flex items-center gap-1.5 mt-0.5">
                        {inWindow && (
                          <span className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded text-[10px] font-medium bg-violet-100 text-violet-700 dark:bg-violet-950 dark:text-violet-300">
                            <ExternalLink className="w-2.5 h-2.5" />
                            Cửa sổ riêng
                          </span>
                        )}
                        {conv.driver_id !== null && (
                          <span className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded text-[10px] font-medium bg-emerald-100 text-emerald-700 dark:bg-emerald-950 dark:text-emerald-300">
                            <Truck className="w-2.5 h-2.5" />
                            {conv.vehicle_plate || 'Tài xế'}
                          </span>
                        )}
                        {conv.watch_booking ? (
                          <IconTip
                            tip="Đang theo dõi booking: tệp PDF / ảnh booking gửi vào hội thoại này được tự đọc"
                            className="inline-flex items-center justify-center w-5 h-5 rounded bg-sky-100 text-sky-700 dark:bg-sky-950 dark:text-sky-300"
                          >
                            <ClipboardList className="w-3 h-3" />
                          </IconTip>
                        ) : null}
                        {conv.watch_fuel ? (
                          <IconTip
                            tip="Đang theo dõi đổ dầu: tin báo số lít, số phiếu, số xe, ODO trong hội thoại này tự vào tab Đổ dầu"
                            className="inline-flex items-center justify-center w-5 h-5 rounded bg-amber-100 text-amber-700 dark:bg-amber-950 dark:text-amber-300"
                          >
                            <Fuel className="w-3 h-3" />
                          </IconTip>
                        ) : null}
                        {conv.watch_urea ? (
                          <IconTip
                            tip="Đang theo dõi đổ urê: tin báo số lít, số phiếu, số xe, ODO trong hội thoại này tự vào tab Đổ urê"
                            className="inline-flex items-center justify-center w-5 h-5 rounded bg-cyan-100 text-cyan-700 dark:bg-cyan-950 dark:text-cyan-300"
                          >
                            <Droplets className="w-3 h-3" />
                          </IconTip>
                        ) : null}
                        {conv.needs_attention ? (
                          <span className="inline-flex items-center gap-0.5 text-[10px] text-amber-600 dark:text-amber-400 font-medium">
                            <Clock className="w-2.5 h-2.5" />
                            Chờ xử lý
                          </span>
                        ) : null}
                        <LabelPills ids={conv.label_ids} labels={labels} />
                      </div>
                      <p
                        className={`text-[11px] truncate mt-1 ${
                          isUnread ? 'font-semibold text-slate-800 dark:text-slate-100' : 'text-slate-500 dark:text-slate-400'
                        }`}
                      >
                        {draft ? (
                          <>
                            <span className="font-semibold text-amber-600 dark:text-amber-400">Nháp · </span>
                            {images?.length ? (
                              <>
                                <img src={images[0].previewUrl} alt="" className="inline-block w-5 h-5 rounded object-cover mr-1" />
                                {images.length} ảnh
                              </>
                            ) : null}
                            {otherFiles > 0 && `${images?.length ? ', ' : ''}${otherFiles} tệp`}
                            {draft.attachments.length && draft.text.trim() ? ' · ' : ''}
                            {draft.text.trim() || (!draft.attachments.length && 'Đang trả lời')}
                          </>
                        ) : (
                          <>
                            {conv.last_direction === 'out' ? 'Bạn: ' : ''}
                            {previewText(conv.last_message_preview) || 'Chưa có tin nhắn'}
                          </>
                        )}
                      </p>
                    </div>
                  </button>
                );
              })
            )}
          </div>
        </div>

        {/* Center: Chat stream & composer */}
        <div
          className="relative flex-1 flex flex-col bg-slate-50 dark:bg-slate-950 min-w-0"
          onDragOver={(e) => {
            if (!selectedConv || !e.dataTransfer.types.includes('Files')) return;
            e.preventDefault();
            setDragOver(true);
          }}
          onDragLeave={(e) => {
            if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDragOver(false);
          }}
          onDrop={(e) => {
            if (!selectedConv) return;
            e.preventDefault();
            e.stopPropagation();
            setDragOver(false);
            addAttachments(Array.from(e.dataTransfer.files || []));
          }}
        >
          {dragOver && (
            <div className="absolute inset-2 z-20 rounded-xl border-2 border-dashed border-blue-500 bg-blue-50/80 dark:bg-blue-950/70 flex items-center justify-center pointer-events-none">
              <span className="text-sm font-semibold text-blue-700 dark:text-blue-200">Thả tệp vào đây để gửi</span>
            </div>
          )}
          {!selectedConv ? (
            <div className="flex-1 flex flex-col items-center justify-center text-slate-400 p-6 text-center">
              <MessageCircle className="w-12 h-12 mb-3 opacity-30" />
              <p className="text-sm font-medium text-slate-600 dark:text-slate-300">
                Chọn một tài xế hoặc hội thoại ở cột bên trái để xem tin nhắn
              </p>
              <p className="text-xs mt-1 max-w-md">
                Tin nhắn tài xế gửi tới sẽ tự động hiển thị ở đây, gắn với hồ sơ Tài xế & Biển số xe.
              </p>
            </div>
          ) : (
            <>
              {/* Chat Header */}
              <div className="px-3 py-1.5 bg-white dark:bg-slate-900 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between gap-2 shrink-0">
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-2 min-w-0">
                    <h3
                      className="text-sm leading-5 font-semibold text-slate-800 dark:text-slate-100 truncate"
                      title={selectedConv.driver_name || selectedConv.display_name}
                    >
                      {selectedConv.thread_type === 'group' ? (
                        selectedConv.driver_name || selectedConv.display_name
                      ) : (
                        <button
                          type="button"
                          onClick={() => openProfile(selectedConv.thread_id, selectedConv.display_name, selectedConv.avatar)}
                          className="block max-w-full truncate cursor-pointer hover:text-blue-600 hover:underline"
                          title="Xem hồ sơ Zalo"
                        >
                          {selectedConv.driver_name || selectedConv.display_name}
                        </button>
                      )}
                    </h3>
                    {selectedConv.vehicle_plate && (
                      <span className="max-w-[50%] truncate shrink-0 px-1.5 py-0.5 rounded bg-blue-50 dark:bg-blue-950 text-blue-700 dark:text-blue-300 text-[11px] font-semibold">
                        {selectedConv.vehicle_plate}
                      </span>
                    )}
                  </div>
                  <p className="text-[11px] text-slate-500 dark:text-slate-400 truncate" title={`Thread: ${selectedConv.thread_id}`}>
                    SĐT: {selectedConv.driver_phone || selectedConv.phone || 'Chưa có'}
                    {selectedConv.driver_id !== null && selectedConv.driver_name !== selectedConv.display_name
                      ? ` • Zalo: ${selectedConv.display_name}`
                      : ''}
                  </p>
                </div>

                <div role="group" aria-label="Thao tác hội thoại" className="flex items-center gap-1 shrink-0">
                  {selectedConv.thread_type === 'group' && (
                    <ChatAction label={t.zaloGroup.manage} pressed={groupPanelOpen} onClick={() => {
                      setGroupPanelOpen((v) => !v);
                      setMediaPanelOpen(false);
                    }}>
                      <Users />
                    </ChatAction>
                  )}
                  <ChatAction label="Ảnh, file, link của cuộc trò chuyện này" pressed={mediaPanelOpen} onClick={() => {
                    setMediaPanelOpen((v) => !v);
                    setGroupPanelOpen(false);
                  }}>
                    <Images />
                  </ChatAction>
                  {selectedConv.thread_type === 'user' && (selectedConv.driver_id !== null ? (
                    <ChatAction label="Bỏ gắn tài xế" tone="green" onClick={() => handleUnlinkDriver(selectedConv)}>
                      <Unlink />
                    </ChatAction>
                  ) : (
                    <ChatAction label="Gắn hội thoại với tài xế" onClick={() => openLinkModal(selectedConv)}>
                      <Link2 />
                    </ChatAction>
                  ))}
                  <ChatAction
                    label={selectedConv.watch_booking ? 'Tắt theo dõi booking' : 'Theo dõi booking'}
                    pressed={!!selectedConv.watch_booking}
                    onClick={() => handleToggleWatch(selectedConv)}
                  >
                    <ClipboardList />
                  </ChatAction>
                  <ChatAction
                    label={selectedConv.watch_fuel ? 'Tắt theo dõi đổ dầu' : 'Theo dõi đổ dầu'}
                    pressed={!!selectedConv.watch_fuel}
                    tone={selectedConv.watch_fuel ? 'amber' : 'neutral'}
                    onClick={() => handleToggleFuelWatch(selectedConv)}
                  >
                    <Fuel />
                  </ChatAction>
                  <ChatAction
                    label={selectedConv.watch_urea ? 'Tắt theo dõi đổ urê' : 'Theo dõi đổ urê'}
                    pressed={!!selectedConv.watch_urea}
                    onClick={() => handleToggleFuelWatch(selectedConv, 'urea')}
                  >
                    <Droplets />
                  </ChatAction>
                  <ChatAction
                    label={selectedConv.hidden ? 'Đưa hội thoại trở lại danh sách' : 'Ẩn hội thoại'}
                    onClick={() => handleToggleHidden(selectedConv)}
                  >
                    {selectedConv.hidden ? <Eye /> : <EyeOff />}
                  </ChatAction>
                  <ChatAction
                    label={selectedConv.needs_attention ? 'Đánh dấu đã xử lý' : 'Đánh dấu chờ xử lý'}
                    tone={selectedConv.needs_attention ? 'green' : 'amber'}
                    onClick={() => handleToggleAttention(selectedConv)}
                  >
                    {selectedConv.needs_attention ? <CheckCircle2 /> : <Clock />}
                  </ChatAction>
                </div>
              </div>

              <PinnedBar pins={pins} onJump={jumpToPin} onUnpin={(p) => void togglePin(p.id, false)} />

              {/* Messages */}
              <div
                ref={messagesBoxRef}
                onScroll={(e) => {
                  setSelLookup(null);
                  handleMessagesScroll(e);
                }}
                onMouseDown={() => setSelLookup(null)}
                onMouseUp={() => {
                  // after the browser has updated the selection
                  setTimeout(() => {
                    const sel = window.getSelection();
                    const text = sel?.toString().trim() || '';
                    const box = messagesBoxRef.current;
                    if (!sel || !text || sel.rangeCount === 0 || !box || !box.contains(sel.anchorNode)) return;
                    const rect = sel.getRangeAt(0).getBoundingClientRect();
                    setSelLookup({ x: rect.left + rect.width / 2, y: rect.top, text });
                  }, 0);
                }}
                className="flex-1 overflow-y-auto p-4 space-y-2.5"
              >
                {!loadingMessages && messages.length > 0 && (
                  <div className="flex items-center justify-center gap-2 text-[11px] text-slate-400 min-h-[24px]">
                    {loadingOlder ? (
                      <span className="inline-flex items-center gap-1.5">
                        <RefreshCw className="w-3 h-3 animate-spin" />
                        Đang tải tin cũ hơn...
                      </span>
                    ) : hasOlder ? (
                      <button
                        onClick={() => void loadOlderMessages()}
                        className="px-2.5 py-1 rounded-full bg-slate-200/70 dark:bg-slate-800 text-slate-600 dark:text-slate-300 hover:bg-slate-300/70 dark:hover:bg-slate-700 font-medium cursor-pointer"
                      >
                        Xem tin cũ hơn
                      </button>
                    ) : (
                      <div className="w-full max-w-md rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-3 py-2.5 text-center space-y-1.5">
                        <p className="text-xs font-semibold text-slate-700 dark:text-slate-200">
                          Đây là tin cũ nhất đang có trong app ({formatZaloDateTime(messages[0].created_at, true)})
                        </p>
                        <p className="text-[11px] text-slate-500 dark:text-slate-400">
                          Zalo trên máy tính không giữ lịch sử cũ. Muốn xem tin trước đó, lấy từ điện thoại rồi bấm{' '}
                          <b>Xác nhận đồng bộ</b> trong Zalo trên điện thoại (trong 2 phút).
                        </p>
                        {isConnected ? (
                          <div className="flex items-center justify-center gap-2 pt-0.5">
                            {OLDER_SYNC_OPTIONS.map((opt) => (
                              <button
                                key={opt.days}
                                onClick={() => handleSyncMessages(opt.days)}
                                disabled={syncingMessages}
                                className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md bg-blue-600 hover:bg-blue-700 disabled:opacity-50 text-white text-[11px] font-semibold cursor-pointer"
                              >
                                <RefreshCw className={`w-3 h-3 ${syncingMessages ? 'animate-spin' : ''}`} />
                                Lấy tin {opt.label}
                              </button>
                            ))}
                          </div>
                        ) : (
                          <p className="text-[11px] text-rose-600 dark:text-rose-400">Kết nối Zalo trước để lấy tin cũ.</p>
                        )}
                      </div>
                    )}
                  </div>
                )}
                {loadingMessages ? (
                  <div className="text-center text-xs text-slate-400 py-4">Đang tải tin nhắn...</div>
                ) : messages.length === 0 ? (
                  <div className="text-center text-xs text-slate-400 py-8">Chưa có tin nhắn nào trong hội thoại này.</div>
                ) : (
                  groupPhotos(messages).map((group, gi, all) => {
                    const prevMsg = gi > 0 ? all[gi - 1][all[gi - 1].length - 1] : null;
                    if (group.length > 1) return renderPhotoGroup(group, prevMsg);
                    const m = group[0];
                    const isOut = m.direction === 'out';
                    const named = startsSenderRun(prevMsg, m);
                    const recalled = !!m.recalled_at;
                    if (isActionNotice(m)) {
                      return (
                        <div key={m.id} id={`zmsg-${m.id}`}>
                          <NoticeLine text={m.content} time={formatZaloDateTime(m.created_at)} />
                        </div>
                      );
                    }
                    const receiptLine =
                      isOut && receipt?.last_out_id === m.id ? (
                        <ReceiptLine receipt={receipt} isGroup={selectedConv?.thread_type === 'group'} resolve={knownPerson} />
                      ) : null;
                    if (m.msg_type === 'call') {
                      return (
                        <div key={m.id} id={`zmsg-${m.id}`} className="flex flex-col items-center" onContextMenu={(e) => openMessageMenu(e, m)}>
                          <CallBubble m={m} time={formatZaloDateTime(m.created_at)} />
                          {receiptLine}
                        </div>
                      );
                    }
                    const sticker = stickerImageUrl(m.content);
                    if (sticker) {
                      // Stickers stand on their own like in Zalo: no bubble, time underneath.
                      return (
                        <div key={m.id} className={`group flex ${isOut ? 'justify-end' : 'justify-start'}`}>
                          {renderSenderAvatar(m, named)}
                          <div
                            id={`zmsg-${m.id}`}
                            className={`flex flex-col ${isOut ? 'items-end' : 'items-start'} ${recalled ? 'opacity-50' : ''}`}
                            onContextMenu={(e) => openMessageMenu(e, m)}
                          >
                            {renderSenderName(m, named)}
                            {m.pinned && <PinnedTag />}
                            <img
                              src={sticker}
                              alt="Sticker"
                              referrerPolicy="no-referrer"
                              loading="lazy"
                              onLoad={keepPinnedToBottom}
                              className="w-28 h-28 object-contain"
                              onError={(e) => {
                                const span = document.createElement('span');
                                span.textContent = '[Sticker]';
                                span.className = 'text-xs text-slate-400';
                                e.currentTarget.replaceWith(span);
                              }}
                            />
                            {!recalled && <ReactionBar reactions={m.reactions} isOut={isOut} />}
                            {renderBookingScan(m, isOut)}
                            <MessageScanStatus message={m} onOpenFuel={openFuelEntry} />
                            <span className="text-[10px] text-slate-400 mt-0.5">{formatZaloDateTime(m.created_at)}</span>
                            {recalled && <RecalledTag isOut={false} />}
                            {receiptLine}
                          </div>
                        </div>
                      );
                    }
                    const msgCard = m.msg_type === 'contact' || m.msg_type === 'location' ? parseCard(m.card_json) : null;
                    // A photo makes the bubble a card like Zalo's: picture edge to edge on top, caption wrapped to its width below.
                    const hasImg = messageHasImage(m);
                    const showText =
                      !!m.content &&
                      !msgCard &&
                      !(m.msg_type === 'file' && m.media_url) &&
                      !isVoiceMessage(m) &&
                      !(m.msg_type === 'image' && m.media_url && isPhotoPlaceholder(m.content));
                    const timeOnPhoto = hasImg && !showText && !recalled && !m.booking_no && !m.quote_json && !m.quote;
                    return (
                      <div key={m.id} className={`group flex ${isOut ? 'justify-end' : 'justify-start'}`}>
                        {renderSenderAvatar(m, named)}
                        <div className={`flex flex-col max-w-[72%] ${isOut ? 'items-end' : 'items-start'}`}>
                        {renderSenderName(m, named)}
                        {m.pinned && <PinnedTag />}
                        <div
                          id={`zmsg-${m.id}`}
                          onContextMenu={(e) => openMessageMenu(e, m)}
                          title={recalled ? zc.recalledHint : undefined}
                          // the app turns text selection off; message text stays selectable (copy, container lookup)
                          className={`select-text rounded-xl text-xs shadow-sm ${
                            hasImg ? 'inline-flex flex-col min-w-[12rem] max-w-[min(22rem,100%)] overflow-hidden' : 'px-3.5 py-2'
                          } ${
                            isOut
                              ? 'bg-blue-600 text-white rounded-br-none'
                              : 'bg-white dark:bg-slate-800 text-slate-800 dark:text-slate-100 border border-slate-200 dark:border-slate-700 rounded-bl-none'
                          } ${recalled ? 'opacity-60 border-dashed' : ''}`}
                        >
                          {hasImg && (
                            <button
                              type="button"
                              onClick={() => setLightboxId(m.id)}
                              className="relative block cursor-zoom-in bg-slate-100 dark:bg-slate-900"
                              title="Bấm để xem ảnh lớn"
                            >
                              <img
                                src={zaloMessageMediaUrl(m)}
                                referrerPolicy="no-referrer"
                                alt="Zalo media"
                                onLoad={keepPinnedToBottom}
                                onError={(e) => onArchivedImageError(e.currentTarget, m)}
                                className="block w-full max-h-80 object-contain"
                              />
                              {timeOnPhoto && (
                                <span className="absolute bottom-1.5 right-1.5 rounded-full bg-black/50 px-1.5 py-0.5 text-[10px] text-white">
                                  {formatZaloDateTime(m.created_at)}
                                </span>
                              )}
                            </button>
                          )}
                          {!timeOnPhoto && (
                          <div className={hasImg ? 'w-0 min-w-full px-3 py-2' : ''}>
                          <QuoteBlock raw={m.quote_json} quote={m.quote} isOut={isOut} nameOf={quotedNameOf} onJump={jumpToMessage} />
                          {m.msg_type === 'image' && !hasImg && <ChatImagePending m={m} isOut={isOut} />}
                          {isVoiceMessage(m) && <ZaloVoiceNote src={zaloMessageMediaUrl(m)} isOut={isOut} />}
                          {msgCard?.kind === 'contact' && (
                            <ContactCardBlock card={msgCard} isOut={isOut} onMessage={openCardContact} onNotice={(t) => addToast(t, 'info')} />
                          )}
                          {msgCard?.kind === 'location' && (
                            <LocationCardBlock card={msgCard} isOut={isOut} onNotice={(t) => addToast(t, 'info')} />
                          )}
                          {m.msg_type === 'file' && m.media_url && !isVoiceMessage(m) && (
                            <a
                              href={zaloMessageMediaUrl(m)}
                              target="_blank"
                              rel="noreferrer"
                              className={`flex items-center gap-2 px-2.5 py-2 rounded-lg mb-1 text-xs font-medium underline ${
                                isOut
                                  ? 'bg-blue-700/60 text-white'
                                  : 'bg-slate-100 dark:bg-slate-700 text-blue-600 dark:text-blue-300'
                              }`}
                            >
                              <FileText className="w-4 h-4 shrink-0" />
                              <span className="truncate max-w-[220px]">{m.content || 'Tải tệp đính kèm'}</span>
                            </a>
                          )}
                          {m.msg_type === 'file' && m.media_url && m.archive_status === 'saved' && (
                            <a
                              href={m.media_url}
                              target="_blank"
                              rel="noreferrer"
                              className="block mb-1 text-[10px] underline opacity-70"
                            >
                              Link Zalo
                            </a>
                          )}
                          {recalled && !m.content && !m.media_url && (
                            <div className={`italic ${isOut ? 'text-blue-100' : 'text-slate-400'}`}>{zc.recalledNoText}</div>
                          )}
                          {showText && (
                            <div className={`whitespace-pre-wrap break-words leading-relaxed ${recalled ? 'line-through decoration-1' : ''}`}>
                              <MentionText
                                content={m.content}
                                mentionsJson={m.mentions_json}
                                isOut={isOut}
                                renderText={(text) => <LinkifiedText text={text} isOut={isOut} />}
                                onMention={(uid, text) => openProfile(uid, text.replace(/^@/, ''))}
                              />
                            </div>
                          )}
                          <div
                            className={`text-[10px] mt-1 flex items-center gap-2 ${
                              isOut ? 'text-blue-100 justify-end' : 'text-slate-400'
                            }`}
                          >
                            {recalled && <RecalledTag isOut={isOut} />}
                            <span>{formatZaloDateTime(m.created_at)}</span>
                            {m.booking_no && <span className="font-semibold">#{m.booking_no}</span>}
                          </div>
                          </div>
                          )}
                        </div>
                        {!recalled && <ReactionBar reactions={m.reactions} isOut={isOut} />}
                        {renderBookingScan(m, isOut)}
                        <MessageScanStatus message={m} onOpenFuel={openFuelEntry} />
                        {receiptLine}
                        </div>
                      </div>
                    );
                  })
                )}
              </div>

              {/* Templates bar & Composer */}
              <div className="bg-white dark:bg-slate-900 border-t border-slate-200 dark:border-slate-800 p-3 space-y-2">
                <div className="flex items-center gap-1.5 overflow-x-auto pb-1">
                  <span className="text-[11px] font-semibold text-slate-400 shrink-0">Mẫu nhanh:</span>
                  {templates.map((tpl) => (
                    <button
                      key={tpl.id}
                      onClick={() => applyTemplate(tpl)}
                      onContextMenu={(e) => {
                        e.preventDefault();
                        setTemplateManager(tpl.id);
                      }}
                      className="inline-flex items-center gap-1.5 shrink-0 rounded-md bg-slate-100 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 px-2 py-1 text-[11px] font-medium text-slate-700 dark:text-slate-200 hover:text-blue-600 hover:border-blue-400 cursor-pointer"
                      title={`${tpl.shortcut ? tpl.shortcut + ' — ' : ''}${tpl.content}\n\n(Chuột phải để sửa)`}
                    >
                      <span className={`w-1.5 h-1.5 rounded-full ${categoryOf(tpl.category).dot}`} />
                      {tpl.name}
                    </button>
                  ))}
                  <button
                    onClick={() => setTemplateManager('new')}
                    className="inline-flex items-center gap-1 px-2 py-1 rounded-md text-[11px] font-semibold text-blue-600 hover:bg-blue-50 dark:text-blue-400 dark:hover:bg-blue-950/40 shrink-0 cursor-pointer"
                    title="Thêm mẫu mới"
                  >
                    <Plus className="w-3 h-3" />
                    Thêm
                  </button>
                  <button
                    onClick={() => setTemplateManager(templates[0]?.id ?? 'new')}
                    className="inline-flex items-center gap-1 px-2 py-1 rounded-md text-[11px] font-semibold text-slate-500 hover:text-blue-600 hover:bg-slate-100 dark:text-slate-400 dark:hover:bg-slate-800 shrink-0 cursor-pointer"
                    title="Sửa, xóa, sắp xếp các mẫu tin nhắn nhanh"
                  >
                    <Settings2 className="w-3 h-3" />
                    Quản lý mẫu
                  </button>
                </div>

                {selectedConv.left_at && (
                  <p className="text-[11px] font-medium text-slate-600 dark:text-slate-300 rounded-md bg-slate-100 dark:bg-slate-800 px-2.5 py-1.5">
                    {t.zaloGroup.leftNotice}
                  </p>
                )}
                {!isConnected && (
                  <p className="text-[11px] font-medium text-rose-600 dark:text-rose-400">
                    {soloThreadId
                      ? 'Zalo chưa kết nối — không gửi được tin. Kết nối lại ở cửa sổ chính.'
                      : 'Zalo chưa kết nối — không gửi được tin. Bấm "Kết nối lại" hoặc đăng nhập QR ở trên.'}
                  </p>
                )}
                {composerPlaceholders.length > 0 && (
                  <div className="space-y-1.5">
                    <p className="text-[11px] font-medium text-amber-600 dark:text-amber-400">
                      Còn ô chưa điền: {composerPlaceholders.join(', ')} —{' '}
                      {composerNeedsBooking
                        ? 'tìm booking ở ô dưới, bấm "+ Chèn vào tin" ở booking bên phải, hoặc sửa tay.'
                        : 'sửa tay trong ô soạn tin.'}
                    </p>
                    {composerNeedsBooking && <BookingFillSearch onPick={insertTaskIntoComposer} />}
                  </div>
                )}
                {replyTo && <ReplyBar m={replyTo} onCancel={() => setReplyTo(null)} />}
                {attachments.length > 0 && (
                  <div className="flex flex-wrap gap-2">
                    {attachments.map((a) => (
                      <div
                        key={a.id}
                        className="relative flex items-center gap-2 pl-1 pr-6 py-1 rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 max-w-[220px]"
                      >
                        {a.previewUrl ? (
                          <img src={a.previewUrl} alt="" className="w-10 h-10 rounded object-cover shrink-0" />
                        ) : (
                          <div className="w-10 h-10 rounded bg-slate-200 dark:bg-slate-700 flex items-center justify-center shrink-0">
                            <FileText className="w-5 h-5 text-slate-500" />
                          </div>
                        )}
                        <div className="min-w-0">
                          <div className="text-[11px] font-medium text-slate-700 dark:text-slate-200 truncate">{a.file.name}</div>
                          <div className="text-[10px] text-slate-400">{formatBytes(a.file.size)}</div>
                        </div>
                        <button
                          type="button"
                          onClick={() => removeAttachment(a.id)}
                          className="absolute top-1 right-1 text-slate-400 hover:text-rose-500 cursor-pointer"
                          title="Bỏ tệp này"
                        >
                          <X className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    ))}
                  </div>
                )}
                <div className="relative flex items-end gap-2">
                  <input
                    ref={fileInputRef}
                    type="file"
                    multiple
                    className="hidden"
                    onChange={(e) => {
                      addAttachments(Array.from(e.target.files || []));
                      e.target.value = '';
                    }}
                  />
                  <button
                    type="button"
                    onClick={() => fileInputRef.current?.click()}
                    disabled={sending}
                    className="p-2.5 rounded-lg border border-slate-200 dark:border-slate-700 text-slate-500 hover:text-blue-600 hover:bg-slate-100 dark:hover:bg-slate-800 disabled:opacity-50 cursor-pointer shrink-0"
                    title="Đính kèm ảnh / tệp (hoặc kéo thả, dán ảnh vào ô nhập)"
                  >
                    <Paperclip className="w-4 h-4" />
                  </button>
                  <button
                    ref={expressionToggleRef}
                    type="button"
                    onClick={() => setExpressionOpen((v) => !v)}
                    disabled={!!selectedConv.left_at}
                    aria-pressed={expressionOpen}
                    className={`p-2.5 rounded-lg border border-slate-200 dark:border-slate-700 disabled:opacity-50 cursor-pointer shrink-0 ${
                      expressionOpen
                        ? 'text-blue-600 bg-blue-50 dark:bg-blue-950/40'
                        : 'text-slate-500 hover:text-blue-600 hover:bg-slate-100 dark:hover:bg-slate-800'
                    }`}
                    title="Biểu tượng cảm xúc và nhãn dán"
                    aria-label="Biểu tượng cảm xúc và nhãn dán"
                  >
                    <SmileIcon className="w-4 h-4" />
                  </button>
                  {expressionOpen && (
                    <ZaloExpressionPanel
                      key={`expression-${selectedConv.thread_id}`}
                      onClose={closeExpression}
                      onPickEmoji={insertEmoji}
                      onSendSticker={handleSendSticker}
                      connected={isConnected}
                      keywords={electronAPI?.zaloStickerKeywords}
                      search={electronAPI?.zaloSearchStickers}
                      searchGifs={electronAPI?.zaloSearchGifs}
                      onSendGif={handleSendGif}
                      toggleRef={expressionToggleRef}
                    />
                  )}
                  <ZaloFeatureMenu
                    disabled={sending || !!selectedConv.left_at}
                    items={[
                      {
                        key: 'drawing',
                        label: 'Vẽ hình',
                        color: '#e91e8c',
                        icon: <Spline className="w-4 h-4" />,
                        onPick: () => setDrawingOpen(true),
                      },
                      {
                        key: 'contact',
                        label: 'Danh thiếp',
                        color: '#0ea5b7',
                        icon: <ContactIcon className="w-4 h-4" />,
                        onPick: () => setContactPickerOpen(true),
                      },
                      {
                        key: 'location',
                        label: 'Vị trí',
                        color: '#f26b5e',
                        icon: <MapPin className="w-4 h-4" />,
                        onPick: () => setLocationOpen(true),
                      },
                    ]}
                  />
                  {contactPickerOpen && (
                    <ContactPickerModal
                      people={cardPeople}
                      loadFriends={loadFriends}
                      excludeUid={selectedConv.thread_type === 'user' ? selectedConv.thread_id : undefined}
                      onSend={handleSendCard}
                      onClose={() => setContactPickerOpen(false)}
                    />
                  )}
                  {locationOpen && (
                    <LocationModal
                      onSend={handleSendLocation}
                      onClose={() => setLocationOpen(false)}
                      canLocate={electronAPI?.platform === 'win32'}
                    />
                  )}
                  {profileTarget && (
                    <ZaloProfileCard
                      target={profileTarget}
                      load={isConnected && zaloUserProfile ? loadProfile : undefined}
                      onMessage={
                        profileTarget.uid === bridgeState.uid || (!isGroupChat && profileTarget.uid === selectedConv.thread_id)
                          ? undefined
                          : (p) => {
                              setProfileTarget(null);
                              openCardContact({ kind: 'contact', userId: p.uid, name: p.name, phone: p.phone, avatar: p.avatar });
                            }
                      }
                      onNotice={(msg) => addToast(msg, 'info')}
                      onClose={() => setProfileTarget(null)}
                    />
                  )}
                  {drawingOpen && (
                    <ZaloDrawingModal
                      onClose={() => setDrawingOpen(false)}
                      onDone={(file) => {
                        setDrawingOpen(false);
                        addAttachments([file]);
                        requestAnimationFrame(() => composerRef.current?.focus());
                      }}
                    />
                  )}
                  <ZaloVoiceRecorder
                    key={`voice-${selectedConv.thread_id}`}
                    disabled={sending || !isConnected || !!selectedConv.left_at}
                    onSend={handleSendVoice}
                    onError={(msg) => addToast(msg, 'error')}
                    askMicrophone={electronAPI?.askMicrophoneAccess}
                  />
                  <div className="relative flex-1 min-w-0 flex">
                  {mentionQuery && shortcutOptions.length === 0 && (
                    <MentionPicker
                      options={mentionList}
                      active={mentionActive}
                      loading={membersLoading}
                      onPick={pickMention}
                      onHover={setMentionActive}
                    />
                  )}
                  {shortcutOptions.length > 0 && (
                    <ul className="absolute bottom-full left-0 mb-1 w-80 max-w-[calc(100vw-24px)] max-h-56 overflow-y-auto rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 shadow-lg p-1 z-20">
                      {shortcutOptions.map((tpl, i) => (
                        <li key={tpl.id}>
                          <button
                            type="button"
                            onMouseDown={(e) => {
                              e.preventDefault();
                              pickShortcut(tpl);
                            }}
                            onMouseEnter={() => setShortcutPick(i)}
                            className={`w-full text-left rounded-md px-2 py-1.5 cursor-pointer ${
                              i === shortcutPick ? 'bg-blue-50 dark:bg-blue-950/40' : ''
                            }`}
                          >
                            <div className="flex items-center gap-2 text-[11px]">
                              <code className="text-blue-600 dark:text-blue-400">{tpl.shortcut}</code>
                              <span className="font-semibold text-slate-700 dark:text-slate-200 truncate">{tpl.name}</span>
                            </div>
                            <div className="text-[10px] text-slate-400 truncate">{tpl.content}</div>
                          </button>
                        </li>
                      ))}
                      <li className="px-2 pt-1 text-[10px] text-slate-400">↑↓ chọn · Tab / Enter chèn</li>
                    </ul>
                  )}
                  <textarea
                    ref={composerRef}
                    disabled={!!selectedConv.left_at}
                    rows={3}
                    value={composerText}
                    onPaste={(e) => {
                      const files = e.clipboardData.files.length ? Array.from(e.clipboardData.files) : extractClipboardFiles(e.clipboardData);
                      if (files.length === 0) return;
                      // Keep the paste here: stop the app-wide handler from sending images to the Booking tab.
                      e.preventDefault();
                      addAttachments(files);
                    }}
                    onChange={(e) => {
                      setComposerText(e.target.value);
                      updateMentionQuery(e.target.value, e.target.selectionStart ?? e.target.value.length);
                    }}
                    onKeyDown={(e) => {
                      if (mentionQuery && shortcutOptions.length === 0 && mentionList.length > 0) {
                        if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
                          e.preventDefault();
                          const step = e.key === 'ArrowDown' ? 1 : -1;
                          setMentionActive((i) => (i + step + mentionList.length) % mentionList.length);
                          return;
                        }
                        if (e.key === 'Tab' || (e.key === 'Enter' && !e.shiftKey)) {
                          e.preventDefault();
                          pickMention(mentionList[Math.min(mentionActive, mentionList.length - 1)]);
                          return;
                        }
                      }
                      if (mentionQuery && e.key === 'Escape') {
                        e.preventDefault();
                        setMentionQuery(null);
                        return;
                      }
                      if (e.key === 'Escape' && replyTo) {
                        setReplyTo(null);
                        return;
                      }
                      if (shortcutOptions.length > 0) {
                        if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
                          e.preventDefault();
                          const step = e.key === 'ArrowDown' ? 1 : -1;
                          setShortcutPick((i) => (i + step + shortcutOptions.length) % shortcutOptions.length);
                          return;
                        }
                        if (e.key === 'Tab' || (e.key === 'Enter' && !e.shiftKey)) {
                          e.preventDefault();
                          pickShortcut(shortcutOptions[Math.min(shortcutPick, shortcutOptions.length - 1)]);
                          return;
                        }
                      }
                      if (e.key === 'Enter' && !e.shiftKey) {
                        e.preventDefault();
                        handleSend();
                      }
                    }}
                    placeholder={
                      attachments.length > 0
                        ? 'Thêm lời nhắn kèm tệp (không bắt buộc)... Enter để gửi'
                        : 'Nhập tin nhắn gửi tài xế... (Enter để gửi, Shift+Enter xuống dòng)'
                    }
                    className="flex-1 min-w-0 resize-none rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 px-3 py-2 text-xs text-slate-800 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-blue-500"
                  />
                  </div>
                  <button
                    onClick={handleSend}
                    disabled={
                      (!composerText.trim() && attachments.length === 0) ||
                      sending ||
                      !isConnected ||
                      composerPlaceholders.length > 0 ||
                      !!selectedConv.left_at
                    }
                    aria-label={sending ? 'Đang gửi' : 'Gửi'}
                    className="px-3 sm:px-4 py-2.5 rounded-lg bg-blue-600 hover:bg-blue-700 disabled:opacity-50 text-white text-xs font-semibold inline-flex items-center gap-1.5 cursor-pointer shrink-0"
                  >
                    {sending ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Send className="w-3.5 h-3.5" />}
                    {/* a narrow chat window keeps the room for typing: icon only there */}
                    <span className="hidden sm:inline">{sending ? 'Đang gửi...' : 'Gửi'}</span>
                  </button>
                </div>
              </div>
            </>
          )}
        </div>

        {/* Right: Context Panel (Today's tasks & safe tips) */}
        <div className={`${
          soloThreadId
            ? groupPanelOpen || mediaPanelOpen
              ? 'absolute inset-y-0 right-0 z-30 w-full max-w-sm shadow-xl'
              : 'hidden'
            : groupPanelOpen || mediaPanelOpen || tasksPanelOpen
              ? 'w-72'
              : 'w-9'
        } border-l border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 flex flex-col shrink-0 overflow-hidden`}>
          {groupPanelOpen && selectedConv?.thread_type === 'group' ? (
            <ZaloGroupPanel
              conv={selectedConv}
              ownId={bridgeState.uid || ''}
              connected={isConnected}
              conversations={conversations}
              refreshKey={groupRefreshKey}
              onClose={() => setGroupPanelOpen(false)}
              onChanged={() => {
                loadConversations();
                getZaloConversation(selectedConv.thread_id)
                  .then((c) => c && setSelectedConvSnapshot(c))
                  .catch(() => {});
              }}
            />
          ) : mediaPanelOpen && selectedConv ? (
            <ZaloMediaPanel
              conv={selectedConv}
              onClose={() => setMediaPanelOpen(false)}
              onOpenPhoto={(photos, id) => {
                setLightboxList(photos);
                setLightboxId(id);
              }}
            />
          ) : !tasksPanelOpen ? (
            <button
              onClick={toggleTasksPanel}
              title="Mở Việc hôm nay (Chèn nhanh)"
              aria-label="Mở Việc hôm nay"
              className="flex-1 flex flex-col items-center gap-2 py-2.5 text-slate-500 hover:text-blue-600 hover:bg-slate-50 dark:hover:bg-slate-800 cursor-pointer"
            >
              <ChevronLeft className="w-4 h-4" />
              <span className="text-[11px] font-bold [writing-mode:vertical-rl]">
                Việc hôm nay{todayTasks.length > 0 ? ` (${todayTasks.length})` : ''}
              </span>
            </button>
          ) : (
          <>
          <div className="px-3 py-2.5 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between">
            <span className="text-xs font-bold text-slate-700 dark:text-slate-200">Việc hôm nay (Chèn nhanh)</span>
            <div className="flex items-center gap-1.5">
              <span title={t.tabs.zalo}>
                <ShieldCheck className="w-4 h-4 text-emerald-500" />
              </span>
              {!soloThreadId && (
                <button
                  onClick={toggleTasksPanel}
                  title="Thu gọn Việc hôm nay"
                  aria-label="Thu gọn Việc hôm nay"
                  className="p-0.5 rounded text-slate-400 hover:text-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
                >
                  <ChevronRight className="w-4 h-4" />
                </button>
              )}
            </div>
          </div>
          <QuickBookingList
            today={todayTasks}
            onDetail={setTaskDetail}
            onInsert={selectedConv && !selectedConv.left_at ? (task) => {
              insertTaskIntoComposer(task);
              composerRef.current?.focus();
            } : undefined}
          />
          <div className="p-2.5 border-t border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-900/80 text-[11px] text-slate-500 dark:text-slate-400">
            Gửi nhóm tự động giãn cách <b>1.5–3s/người</b> để bảo vệ tài khoản Zalo.
          </div>
          </>
          )}
        </div>
      </div>
      )}

      <BookingDetailModal
        isOpen={!!taskDetail}
        onClose={() => setTaskDetail(null)}
        booking={taskDetail}
        onNavigateTab={onNavigateTab}
      />

      {/* Scan older files when a chat starts being watched */}
      {historyPrompt && (
        <div className="fixed inset-0 z-50 bg-black/50 flex items-center justify-center p-4">
          <div className="bg-white dark:bg-slate-900 rounded-xl border border-slate-200 dark:border-slate-800 w-full max-w-md p-5 space-y-3">
            <h3 className="text-sm font-bold text-slate-800 dark:text-slate-100">Quét các tệp đã gửi trước đó?</h3>
            <p className="text-xs text-slate-500 dark:text-slate-400">
              "{historyPrompt.conv.display_name}" đã có tệp PDF / ảnh gửi từ trước khi theo dõi. Booking đọc được sẽ vào hàng chờ duyệt, không tự lưu.
              {bookingSettings.image_mode === 'manual' && ' Nhấp chuột phải vào ảnh rồi chọn "Quét booking" để đọc thủ công.'}
              {' '}Link tệp Zalo cũ có thể đã hết hạn.
            </p>
            <div className="space-y-1.5">
              {([
                ['7', 7, '7 ngày gần đây'],
                ['30', 30, '30 ngày gần đây'],
                ['all', null, 'Tất cả tệp đã lưu'],
              ] as const).map(([key, days, label]) => {
                const c = historyPrompt.counts[key];
                const total = c.pdf + c.image;
                return (
                  <button
                    key={key}
                    onClick={() => handleScanHistory(days)}
                    disabled={total === 0}
                    className="w-full flex items-center justify-between px-3 py-2 rounded-lg border border-slate-200 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-800 disabled:opacity-40 text-xs cursor-pointer"
                  >
                    <span className="font-semibold text-slate-700 dark:text-slate-200">{label}</span>
                    <span className="text-slate-500">
                      {c.pdf} PDF · {c.image} ảnh
                    </span>
                  </button>
                );
              })}
            </div>
            <div className="flex justify-end">
              <button
                onClick={() => handleScanHistory(0)}
                className="px-3 py-1.5 rounded-lg bg-slate-200 dark:bg-slate-700 text-slate-700 dark:text-slate-200 text-xs font-semibold cursor-pointer"
              >
                Không quét, chỉ theo dõi tệp mới
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Bookings read from watched chats: the same review window as the Booking tab */}
      <ImageBookingModal isOpen={reviewOpen} onClose={closeReview} focusItemId={reviewFocusId} />

      {/* Booking scan settings */}
      {showLabelManager && (
        <LabelManager
          labels={labels}
          counts={labelCounts}
          onCreate={handleCreateLabel}
          onUpdate={handleUpdateLabel}
          onDelete={handleDeleteLabel}
          onClose={() => setShowLabelManager(false)}
        />
      )}
      {showBookingSettings && (
        <div className="fixed inset-0 z-50 bg-black/50 flex items-center justify-center p-4" onClick={() => setShowBookingSettings(false)}>
          <div
            className="bg-white dark:bg-slate-900 rounded-xl border border-slate-200 dark:border-slate-800 w-full max-w-md p-5 space-y-4"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between">
              <h3 className="text-sm font-bold text-slate-800 dark:text-slate-100">Cài đặt quét booking từ Zalo</h3>
              <button onClick={() => setShowBookingSettings(false)} className="text-slate-400 hover:text-slate-600 cursor-pointer">
                <X className="w-4 h-4" />
              </button>
            </div>
            <label className="block space-y-1">
              <span className="text-xs font-semibold text-slate-700 dark:text-slate-200">Bộ sưu tập nhận booking khi duyệt</span>
              <select
                value={bookingSettings.collection_id ?? ''}
                onChange={(e) =>
                  setBookingSettings((p) => ({ ...p, collection_id: e.target.value ? Number(e.target.value) : null }))
                }
                className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 px-2.5 py-1.5 text-xs text-slate-800 dark:text-slate-100"
              >
                <option value="">— Bộ sưu tập đang mở —</option>
                {collections.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.name}
                  </option>
                ))}
              </select>
            </label>
            <div className="space-y-1.5">
              <span className="text-xs font-semibold text-slate-700 dark:text-slate-200">Ảnh booking trong hội thoại theo dõi</span>
              {IMAGE_MODE_OPTIONS.map((opt) => (
                <label
                  key={opt.id}
                  className={`flex items-start gap-2 p-2 rounded-lg border cursor-pointer ${
                    bookingSettings.image_mode === opt.id
                      ? 'border-blue-500 bg-blue-50/60 dark:bg-blue-950/30'
                      : 'border-slate-200 dark:border-slate-700'
                  }`}
                >
                  <input
                    type="radio"
                    name="zalo-image-mode"
                    checked={bookingSettings.image_mode === opt.id}
                    onChange={() => setBookingSettings((p) => ({ ...p, image_mode: opt.id }))}
                    className="mt-0.5"
                  />
                  <span>
                    <span className="block text-xs font-semibold text-slate-700 dark:text-slate-200">{opt.label}</span>
                    <span className="block text-[11px] text-slate-500">{opt.desc}</span>
                  </span>
                </label>
              ))}
              {bookingSettings.image_mode !== 'manual' && (
                <p className="text-[11px] text-amber-600 dark:text-amber-400">
                  Ảnh sẽ được gửi lên Gemini từ nền để đọc, không cần anh bấm. PDF có chữ luôn đọc trên máy, không dùng AI.
                </p>
              )}
            </div>
            <div className="flex justify-end">
              <button
                onClick={handleSaveBookingSettings}
                className="px-4 py-1.5 rounded-lg bg-blue-600 hover:bg-blue-700 text-white text-xs font-semibold cursor-pointer"
              >
                Lưu
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Right-click menu on a conversation */}
      {msgMenu && (
        <MessageMenu
          m={msgMenu.m}
          x={msgMenu.x}
          y={msgMenu.y}
          connected={isConnected}
          canScan={isBookingCandidate(msgMenu.m)}
          canCopyImage={messageHasImage(msgMenu.m)}
          canFuel={(msgMenu.m.msg_type === 'text' && !!msgMenu.m.content?.trim()) || messageHasImage(msgMenu.m)}
          canAttachFuel={(msgMenu.m.msg_type === 'text' && !!msgMenu.m.content?.trim()) || messageHasImage(msgMenu.m)}
          onAction={(action) => void handleMessageAction(msgMenu.m, action)}
          onClose={() => setMsgMenu(null)}
        />
      )}
      {attachFuelFor && (
        <FuelEntryPicker
          message={attachFuelFor}
          onClose={() => setAttachFuelFor(null)}
          onAttached={() => void refreshFuelStatus(attachFuelFor).catch(() => {})}
        />
      )}
      {selLookup && !contCard && (
        <button
          type="button"
          data-testid="cont-lookup-button"
          // keep the selection while clicking
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => {
            const query = lookupQuery(selLookup.text) || selLookup.text.slice(0, 40);
            setContCard({ x: selLookup.x - 190, y: selLookup.y + 24, query });
            setSelLookup(null);
          }}
          style={{ left: Math.max(8, selLookup.x - 60), top: Math.max(8, selLookup.y - 34) }}
          className="fixed z-50 inline-flex items-center gap-1 px-2.5 py-1 rounded-full bg-slate-900 text-white text-[11px] font-semibold shadow-lg hover:bg-blue-600 cursor-pointer"
        >
          <Search className="w-3 h-3" />
          {t.zaloCont.lookup}
        </button>
      )}
      {contCard && (
        <ContainerLookupCard
          initialQuery={contCard.query}
          x={contCard.x}
          y={contCard.y}
          onInsert={
            selectedConv && !selectedConv.left_at
              ? (text) => {
                  // added after what is already typed, on its own line
                  setComposerText((prev) => (prev.trim() ? `${prev.replace(/\s+$/, '')}\n${text}` : text));
                  addToast(t.zaloCont.inserted, 'success');
                  requestAnimationFrame(() => composerRef.current?.focus());
                }
              : undefined
          }
          onClose={() => setContCard(null)}
        />
      )}
      {createGroupOpen && (
        <CreateGroupDialog
          conversations={conversations}
          onClose={() => setCreateGroupOpen(false)}
          onCreated={(groupId) => {
            setCreateGroupOpen(false);
            loadConversations();
            setSelectedThreadId(groupId);
          }}
        />
      )}
      {forwardFor && (
        <ForwardDialog
          m={forwardFor}
          conversations={conversations}
          busy={forwarding}
          onSend={(targets) => void handleForward(targets)}
          onClose={() => setForwardFor(null)}
        />
      )}
      {ctxMenu && (
        <div
          ref={ctxMenuRef}
          className="fixed z-[70] w-56 py-1 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 shadow-xl text-xs"
          style={ctxPos ?? { left: ctxMenu.x, top: ctxMenu.y, visibility: 'hidden' }}
          onClick={(e) => e.stopPropagation()}
          onContextMenu={(e) => e.preventDefault()}
          role="menu"
        >
          {(() => {
            const c = ctxMenu.conv;
            const run = (fn: () => void) => () => {
              setCtxMenu(null);
              fn();
            };
            const item = 'w-full flex items-center gap-2 px-3 py-1.5 text-left text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer';
            return (
              <>
                <div className="px-3 py-1.5 text-[11px] font-semibold text-slate-400 truncate" title={c.driver_name || c.display_name}>
                  {c.driver_name || c.display_name}
                </div>
                <button className={item} onClick={run(() => setSelectedThreadId(c.thread_id))}>
                  <MessageCircle className="w-3.5 h-3.5" /> Mở hội thoại
                </button>
                {electronAPI?.zaloOpenChatWindow && (
                  <button
                    className={item}
                    onClick={run(() => openChatWindow(c))}
                  >
                    <ExternalLink className="w-3.5 h-3.5" /> {windowThreadIds.has(c.thread_id) ? 'Hiện cửa sổ chat' : 'Mở trong cửa sổ mới'}
                  </button>
                )}
                {c.thread_type === 'user' &&
                  (c.driver_id !== null ? (
                    <>
                      <button className={item} onClick={run(() => openLinkModal(c))}>
                        <Link2 className="w-3.5 h-3.5" /> Đổi tài xế
                      </button>
                      <button className={item} onClick={run(() => handleUnlinkDriver(c))}>
                        <Unlink className="w-3.5 h-3.5" /> Bỏ gắn {c.driver_name}
                      </button>
                    </>
                  ) : (
                    <button className={item} onClick={run(() => openLinkModal(c))}>
                      <Link2 className="w-3.5 h-3.5" /> Gắn với tài xế
                    </button>
                  ))}
                {c.unread_count > 0 ? (
                  <button className={item} onClick={run(() => handleMarkRead(c))}>
                    <CheckCircle2 className="w-3.5 h-3.5" /> Đánh dấu đã đọc
                  </button>
                ) : (
                  <button className={item} onClick={run(() => handleMarkUnread(c))}>
                    <MessageCircle className="w-3.5 h-3.5" /> Đánh dấu chưa đọc
                  </button>
                )}
                <button className={item} onClick={run(() => handleToggleAttention(c))}>
                  <Clock className="w-3.5 h-3.5" /> {c.needs_attention ? 'Đánh dấu đã xử lý' : 'Đánh dấu chờ xử lý'}
                </button>
                <button className={item} onClick={run(() => handleToggleWatch(c))}>
                  <ClipboardList className="w-3.5 h-3.5" /> {c.watch_booking ? 'Tắt theo dõi booking' : 'Theo dõi booking'}
                </button>
                <button className={item} onClick={run(() => handleToggleFuelWatch(c))}>
                  <Fuel className="w-3.5 h-3.5" /> {c.watch_fuel ? 'Tắt theo dõi đổ dầu' : 'Theo dõi đổ dầu'}
                </button>
                <button className={item} onClick={run(() => handleToggleFuelWatch(c, 'urea'))}>
                  <Droplets className="w-3.5 h-3.5" /> {c.watch_urea ? 'Tắt theo dõi đổ urê' : 'Theo dõi đổ urê'}
                </button>
                <div className="my-1 border-t border-slate-100 dark:border-slate-800" />
                <div
                  className="relative"
                  onMouseEnter={() => setCtxLabelsOpen(true)}
                  onMouseLeave={() => setCtxLabelsOpen(false)}
                >
                  <button
                    className={`${item} ${ctxLabelsOpen ? 'bg-slate-100 dark:bg-slate-800' : ''}`}
                    onClick={() => setCtxLabelsOpen((v) => !v)}
                    aria-haspopup="menu"
                    aria-expanded={ctxLabelsOpen}
                  >
                    <Tag className="w-3.5 h-3.5" />
                    <span className="flex-1">Gắn nhãn</span>
                    {(c.label_ids?.length || 0) > 0 && <span className="text-[10px] text-slate-400">{c.label_ids!.length}</span>}
                    <ChevronRight className="w-3.5 h-3.5 text-slate-400" />
                  </button>
                  {ctxLabelsOpen && (
                    <div
                      role="menu"
                      className={`absolute top-0 w-52 py-1 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 shadow-xl ${
                        (ctxPos?.left ?? ctxMenu.x) + 224 + 208 > window.innerWidth ? 'right-full' : 'left-full'
                      }`}
                    >
                      <div className="max-h-64 overflow-y-auto">
                        {labels.map((l) => {
                          const on = (c.label_ids || []).includes(l.id);
                          return (
                            <button
                              key={l.id}
                              role="menuitemcheckbox"
                              aria-checked={on}
                              className={item}
                              onClick={() => void handleToggleLabel(c, l.id)}
                            >
                              <span className="w-3.5 shrink-0">{on && <Check className="w-3.5 h-3.5 text-blue-600" />}</span>
                              <LabelDot color={l.color} />
                              <span className="flex-1 truncate">{l.name}</span>
                            </button>
                          );
                        })}
                        {labels.length === 0 && <p className="px-3 py-1.5 text-[11px] text-slate-400">Chưa có nhãn nào.</p>}
                      </div>
                      <div className="my-1 border-t border-slate-100 dark:border-slate-800" />
                      <button className={item} onClick={run(() => setShowLabelManager(true))}>
                        <Pencil className="w-3.5 h-3.5" /> Quản lý nhãn...
                      </button>
                    </div>
                  )}
                </div>
                <div className="my-1 border-t border-slate-100 dark:border-slate-800" />
                <button className={item} onClick={run(() => handleToggleHidden(c))}>
                  {c.hidden ? <Eye className="w-3.5 h-3.5" /> : <EyeOff className="w-3.5 h-3.5" />}
                  {c.hidden ? 'Hiện lại hội thoại' : 'Ẩn hội thoại'}
                </button>
              </>
            );
          })()}
        </div>
      )}

      {/* Link a chat to a driver */}
      {linkTarget && (
        <div className="fixed inset-0 z-50 bg-black/50 flex items-center justify-center p-4" onClick={() => setLinkTarget(null)}>
          <div
            className="bg-white dark:bg-slate-900 rounded-xl border border-slate-200 dark:border-slate-800 w-full max-w-md p-5 space-y-3"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between">
              <div>
                <h3 className="text-sm font-bold text-slate-800 dark:text-slate-100">Gắn hội thoại với tài xế</h3>
                <p className="text-[11px] text-slate-500">
                  Hội thoại: <b>{linkTarget.display_name}</b>
                </p>
              </div>
              <button onClick={() => setLinkTarget(null)} className="text-slate-400 hover:text-slate-600 cursor-pointer">
                <X className="w-4 h-4" />
              </button>
            </div>
            <div className="relative">
              <Search className="w-3.5 h-3.5 text-slate-400 absolute left-2.5 top-2.5" />
              <input
                autoFocus
                value={linkSearch}
                onChange={(e) => setLinkSearch(e.target.value)}
                placeholder="Tìm tên, SĐT, biển số..."
                className="w-full pl-8 pr-3 py-1.5 text-xs rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 text-slate-800 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-blue-500"
              />
            </div>
            <div className="max-h-80 overflow-y-auto divide-y divide-slate-100 dark:divide-slate-800">
              {filteredLinkCandidates.length === 0 ? (
                <p className="text-xs text-slate-400 py-6 text-center">Không có tài xế phù hợp.</p>
              ) : (
                filteredLinkCandidates.map((d) => {
                  const elsewhere = d.linked_thread_id && d.linked_thread_id !== linkTarget.thread_id;
                  return (
                    <button
                      key={d.id}
                      onClick={() => handleLinkDriver(d)}
                      disabled={linkingDriverId !== null}
                      className="w-full text-left py-2.5 px-1 flex items-center justify-between gap-2 hover:bg-slate-50 dark:hover:bg-slate-800/60 disabled:opacity-50 cursor-pointer"
                    >
                      <div className="min-w-0">
                        <div className="text-xs font-semibold text-slate-800 dark:text-slate-100 truncate">{d.name}</div>
                        <div className="text-[11px] text-slate-500 truncate">
                          {d.phone || 'Chưa có SĐT'}
                          {d.vehicle_plate ? ` • ${d.vehicle_plate}` : ''}
                        </div>
                        {elsewhere && (
                          <div className="text-[10px] text-amber-600 dark:text-amber-400 truncate">
                            Đang gắn với: {d.linked_name || d.linked_thread_id}
                          </div>
                        )}
                      </div>
                      <span className="text-[11px] font-semibold text-blue-600 dark:text-blue-400 shrink-0">
                        {linkingDriverId === d.id ? 'Đang gắn...' : 'Gắn'}
                      </span>
                    </button>
                  );
                })
              )}
            </div>
          </div>
        </div>
      )}

      {/* Image viewer */}
      {lightboxMsg && (
        <div
          className="fixed inset-0 z-[60] bg-black/85 flex flex-col"
          onClick={() => setLightboxId(null)}
          role="dialog"
          aria-label="Xem ảnh"
        >
          <div className="flex items-center justify-between px-4 py-3 text-white/90 text-xs" onClick={(e) => e.stopPropagation()}>
            <span>
              {lightboxIndex + 1}/{lightboxItems.length} • {lightboxMsg.direction === 'out' ? 'Bạn gửi' : lightboxMsg.sender_name || selectedConv?.driver_name || selectedConv?.display_name || ''} •{' '}
              {formatZaloDateTime(lightboxMsg.created_at)}
            </span>
            <div className="flex items-center gap-2">
              <a
                href={zaloMessageMediaUrl(lightboxMsg)}
                target="_blank"
                rel="noreferrer"
                className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-white/10 hover:bg-white/20"
              >
                <ExternalLink className="w-3.5 h-3.5" />
                Mở bằng trình duyệt
              </a>
              {lightboxMsg.archive_status === 'saved' && lightboxMsg.media_url && (
                <a
                  href={getZaloMediaUrl(lightboxMsg.media_url)}
                  target="_blank"
                  rel="noreferrer"
                  className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-white/10 hover:bg-white/20"
                >
                  Link Zalo
                </a>
              )}
              <button onClick={() => setLightboxId(null)} className="p-1.5 rounded-lg bg-white/10 hover:bg-white/20 cursor-pointer" title="Đóng (Esc)">
                <X className="w-4 h-4" />
              </button>
            </div>
          </div>
          <div className="flex-1 flex items-center justify-center gap-3 px-4 pb-6 min-h-0">
            <button
              onClick={(e) => {
                e.stopPropagation();
                if (lightboxIndex > 0) setLightboxId(lightboxItems[lightboxIndex - 1].id);
              }}
              disabled={lightboxIndex <= 0}
              className="p-2 rounded-full bg-white/10 hover:bg-white/20 text-white disabled:opacity-20 cursor-pointer shrink-0"
              title="Ảnh trước (←)"
            >
              <ChevronLeft className="w-6 h-6" />
            </button>
            <img
              key={lightboxMsg.id}
              src={zaloMessageMediaUrl(lightboxMsg)}
              referrerPolicy="no-referrer"
              alt="Ảnh Zalo"
              onError={(e) => onArchivedImageError(e.currentTarget, lightboxMsg)}
              onClick={(e) => e.stopPropagation()}
              className="max-w-full max-h-full object-contain rounded-lg shadow-2xl"
            />
            <button
              onClick={(e) => {
                e.stopPropagation();
                if (lightboxIndex < lightboxItems.length - 1) setLightboxId(lightboxItems[lightboxIndex + 1].id);
              }}
              disabled={lightboxIndex >= lightboxItems.length - 1}
              className="p-2 rounded-full bg-white/10 hover:bg-white/20 text-white disabled:opacity-20 cursor-pointer shrink-0"
              title="Ảnh sau (→)"
            >
              <ChevronRight className="w-6 h-6" />
            </button>
          </div>
        </div>
      )}

      {/* 3-Step Setup & Guide Modal */}
      {qrModalOpen && (
        <div className="fixed inset-0 z-50 bg-black/60 backdrop-blur-xs flex items-center justify-center p-4">
          <div className="bg-white dark:bg-slate-900 rounded-xl border border-slate-200 dark:border-slate-800 w-full max-w-md p-5 space-y-4 shadow-xl">
            <div className="flex items-center justify-between">
              <h3 className="text-sm font-bold text-slate-800 dark:text-slate-100">
                Thiết lập & Kết nối Zalo (3 bước)
              </h3>
              <button
                onClick={() => setQrModalOpen(false)}
                className="text-slate-400 hover:text-slate-600 cursor-pointer"
                title="Đóng"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            {/* Stepper Guide */}
            <div className="space-y-2 bg-slate-50 dark:bg-slate-800/60 rounded-lg p-3 border border-slate-200 dark:border-slate-700/70">
              {[
                { num: 1, title: 'Quét mã QR Zalo để đăng nhập', desc: 'Mở Zalo trên điện thoại → Quét mã QR' },
                { num: 2, title: 'Đồng bộ danh bạ & nhóm', desc: 'Tự động tải danh sách bạn bè, nhóm & ghép SĐT tài xế' },
                { num: 3, title: 'Đồng bộ tin nhắn (14 ngày)', desc: 'Bấm Xác nhận đồng bộ trên điện thoại Zalo khi có thông báo' },
              ].map((s) => {
                const isDone = setupStep > s.num;
                const isCurrent = setupStep === s.num;
                return (
                  <div key={s.num} className="flex items-start gap-2.5">
                    <div
                      className={`w-5 h-5 rounded-full flex items-center justify-center text-[11px] font-bold shrink-0 mt-0.5 ${
                        isDone
                          ? 'bg-emerald-500 text-white'
                          : isCurrent
                          ? 'bg-blue-600 text-white'
                          : 'bg-slate-200 dark:bg-slate-700 text-slate-500'
                      }`}
                    >
                      {isDone ? '✓' : s.num}
                    </div>
                    <div className="min-w-0">
                      <div
                        className={`text-xs font-semibold ${
                          isCurrent
                            ? 'text-blue-600 dark:text-blue-400'
                            : isDone
                            ? 'text-emerald-600 dark:text-emerald-400'
                            : 'text-slate-500'
                        }`}
                      >
                        {s.title}
                      </div>
                      <div className="text-[11px] text-slate-400">{s.desc}</div>
                    </div>
                  </div>
                );
              })}
            </div>

            {/* Step Content */}
            <div className="flex flex-col items-center justify-center py-2 space-y-3">
              {setupStep === 1 && (
                <>
                  {qrState.stage === 'loading' && (
                    <div className="flex items-center gap-2 text-xs text-slate-500 py-8">
                      <RefreshCw className="w-4 h-4 animate-spin" />
                      Đang tạo mã QR...
                    </div>
                  )}
                  {qrState.stage === 'generated' && qrState.image && (
                    <>
                      <img src={qrState.image} alt="Zalo QR" className="w-52 h-52 rounded-lg border border-slate-200" />
                      <p className="text-xs text-slate-500 text-center">
                        Mở Zalo trên điện thoại → Quét mã QR này để đăng nhập
                      </p>
                    </>
                  )}
                  {qrState.stage === 'scanned' && (
                    <p className="text-xs font-semibold text-emerald-600 py-6">
                      Đã quét mã ({qrState.displayName || 'Zalo'}) — Vui lòng bấm Xác nhận trên điện thoại...
                    </p>
                  )}
                  {(qrState.stage === 'expired' || qrState.stage === 'declined') && (
                    <button
                      onClick={handleStartQRLogin}
                      className="px-3 py-1.5 rounded-lg bg-blue-600 text-white text-xs font-semibold cursor-pointer"
                    >
                      Mã hết hạn — Tạo lại mã QR
                    </button>
                  )}
                </>
              )}

              {setupStep >= 2 && (
                <div className="w-full text-center py-4 space-y-3">
                  {!setupError ? (
                    <div className="inline-flex items-center gap-2 px-3 py-2 rounded-lg bg-blue-50 dark:bg-blue-950/50 text-blue-700 dark:text-blue-200 text-xs font-medium">
                      <RefreshCw className="w-4 h-4 animate-spin shrink-0" />
                      <span>{setupStatusText || 'Đang đồng bộ dữ liệu...'}</span>
                    </div>
                  ) : (
                    <div className="space-y-2">
                      <p className="text-xs text-rose-600 dark:text-rose-400">{setupError}</p>
                      <div className="flex items-center justify-center gap-2">
                        <button
                          onClick={() => handleSyncMessages()}
                          className="px-3 py-1.5 rounded-lg bg-blue-600 text-white text-xs font-semibold cursor-pointer"
                        >
                          Thử đồng bộ lại
                        </button>
                        <button
                          onClick={() => setQrModalOpen(false)}
                          className="px-3 py-1.5 rounded-lg bg-slate-200 dark:bg-slate-700 text-slate-700 dark:text-slate-200 text-xs font-semibold cursor-pointer"
                        >
                          Vào màn hình chat
                        </button>
                      </div>
                    </div>
                  )}
                </div>
              )}
            </div>
          </div>
        </div>
      )}

      {/* Find Unlinked Drivers Modal */}
      {showFindDriverModal && (
        <div className="fixed inset-0 z-50 bg-black/50 flex items-center justify-center p-4">
          <div className="bg-white dark:bg-slate-900 rounded-xl border border-slate-200 dark:border-slate-800 w-full max-w-md p-5 space-y-3">
            <div className="flex items-center justify-between">
              <h3 className="text-sm font-bold text-slate-800 dark:text-slate-100">Tìm Zalo tài xế theo SĐT</h3>
              <button onClick={() => setShowFindDriverModal(false)} className="text-slate-400 hover:text-slate-600 cursor-pointer">
                <X className="w-4 h-4" />
              </button>
            </div>
            <div className="max-h-80 overflow-y-auto divide-y divide-slate-100 dark:divide-slate-800">
              {unlinkedDrivers.length === 0 ? (
                <p className="text-xs text-slate-400 py-6 text-center">Tất cả tài xế đang làm đều đã liên kết Zalo.</p>
              ) : (
                unlinkedDrivers.map((d) => (
                  <div key={d.id} className="py-2.5 flex items-center justify-between gap-2">
                    <div>
                      <div className="text-xs font-semibold text-slate-800 dark:text-slate-100">{d.name}</div>
                      <div className="text-[11px] text-slate-500">
                        {d.phone || 'Chưa có SĐT'} {d.vehicle_plate ? `• ${d.vehicle_plate}` : ''}
                      </div>
                    </div>
                    <button
                      onClick={() => handleFindDriverZalo(d)}
                      disabled={!d.phone || findingDriverId === d.id}
                      className="px-2.5 py-1 rounded-lg bg-blue-600 hover:bg-blue-700 disabled:opacity-40 text-white text-xs font-semibold cursor-pointer"
                    >
                      {findingDriverId === d.id ? 'Đang tìm...' : 'Tìm Zalo'}
                    </button>
                  </div>
                ))
              )}
            </div>
          </div>
        </div>
      )}

      {/* Batch Send Modal (one message to several drivers) */}
      {showBatchModal && (
        <div className="fixed inset-0 z-50 bg-black/50 flex items-center justify-center p-4">
          <div className="bg-white dark:bg-slate-900 rounded-xl border border-slate-200 dark:border-slate-800 w-full max-w-lg p-5 space-y-3">
            <div className="flex items-center justify-between">
              <h3 className="text-sm font-bold text-slate-800 dark:text-slate-100">Gửi tin nhắn cho nhiều tài xế</h3>
              <button onClick={() => setShowBatchModal(false)} className="text-slate-400 hover:text-slate-600 cursor-pointer">
                <X className="w-4 h-4" />
              </button>
            </div>
            <div className="max-h-40 overflow-y-auto border border-slate-200 dark:border-slate-700 rounded-lg p-2 space-y-1">
              {conversations.map((c) => {
                const checked = batchSelectedIds.includes(c.thread_id);
                return (
                  <label key={c.thread_id} className="flex items-center gap-2 text-xs py-1 px-1.5 rounded hover:bg-slate-50 dark:hover:bg-slate-800 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={checked}
                      onChange={() =>
                        setBatchSelectedIds((prev) =>
                          checked ? prev.filter((id) => id !== c.thread_id) : [...prev, c.thread_id]
                        )
                      }
                    />
                    <span className="font-medium text-slate-800 dark:text-slate-100">{c.driver_name || c.display_name}</span>
                    {c.vehicle_plate && <span className="text-[11px] text-slate-400">({c.vehicle_plate})</span>}
                  </label>
                );
              })}
            </div>
            <textarea
              rows={4}
              value={batchText}
              onChange={(e) => setBatchText(e.target.value)}
              placeholder="Nội dung tin nhắn gửi cho các tài xế đã chọn..."
              className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 p-2.5 text-xs text-slate-800 dark:text-slate-100"
            />
            <div className="flex items-center justify-between">
              <span className="text-[11px] text-slate-500">Đã chọn: {batchSelectedIds.length} người (giãn cách 1.5–3s/người)</span>
              <button
                onClick={handleBatchSend}
                disabled={batchSelectedIds.length === 0 || !batchText.trim() || batchSending}
                className="px-4 py-1.5 rounded-lg bg-blue-600 hover:bg-blue-700 disabled:opacity-50 text-white text-xs font-semibold cursor-pointer"
              >
                {batchSending ? 'Đang gửi lần lượt...' : 'Gửi ngay'}
              </button>
            </div>
          </div>
        </div>
      )}

      <ZaloTemplateManager
        isOpen={templateManager !== null}
        initial={templateManager ?? 'new'}
        onClose={() => setTemplateManager(null)}
        templates={templates}
        chatValues={{
          driver_name: selectedConv?.driver_name || selectedConv?.display_name || undefined,
          vehicle_plate: selectedConv?.vehicle_plate || undefined,
        }}
        onChanged={loadTemplatesAndDrivers}
        addToast={addToast}
      />
    </div>
  );
};
