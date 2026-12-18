import { apiClient } from './api';
import type {
  ZaloBookingScan,
  ZaloConversation,
  ZaloLabel,
  ZaloLabelColor,
  ZaloMediaKind,
  ZaloMediaPage,
  ZaloMediaSender,
  ZaloMessage,
  ZaloPinnedMessage,
  ZaloReceiptSummary,
  ZaloTemplate,
  ZaloUnlinkedDriver,
} from '../types';

export type ZaloFilter = 'all' | 'drivers' | 'unread' | 'pending' | 'watching' | 'hidden';

export interface ZaloConversationsResponse {
  items: ZaloConversation[];
  counts: {
    all: number;
    drivers: number;
    unread: number;
    pending: number;
    unread_messages: number;
    hidden?: number;
    watching?: number;
    /** Visible chats per label id. */
    labels?: Record<string, number>;
  };
}

export const getZaloSession = async () => {
  const res = await apiClient.get('/zalo/session');
  return res.data;
};

export const getZaloConversations = async (
  filter: ZaloFilter = 'all',
  q = '',
  label: number | null = null
): Promise<ZaloConversationsResponse> => {
  const res = await apiClient.get<ZaloConversationsResponse>('/zalo/conversations', {
    params: { filter, q, ...(label !== null ? { label } : {}) },
  });
  return res.data;
};

export const getZaloLabels = async (): Promise<ZaloLabel[]> => {
  const res = await apiClient.get<ZaloLabel[]>('/zalo/labels');
  return res.data;
};

export const createZaloLabel = async (name: string, color: ZaloLabelColor): Promise<ZaloLabel> => {
  const res = await apiClient.post<ZaloLabel>('/zalo/labels', { name, color });
  return res.data;
};

export const updateZaloLabel = async (
  id: number,
  payload: { name?: string; color?: ZaloLabelColor; sort?: number }
): Promise<ZaloLabel> => {
  const res = await apiClient.put<ZaloLabel>(`/zalo/labels/${id}`, payload);
  return res.data;
};

export const deleteZaloLabel = async (id: number): Promise<void> => {
  await apiClient.delete(`/zalo/labels/${id}`);
};

export const setZaloConversationLabels = async (threadId: string, labelIds: number[]): Promise<ZaloConversation> => {
  const res = await apiClient.put<ZaloConversation>(`/zalo/conversations/${encodeURIComponent(threadId)}/labels`, {
    label_ids: labelIds,
  });
  return res.data;
};

export const getZaloConversation = async (threadId: string): Promise<ZaloConversation> => {
  const res = await apiClient.get<ZaloConversation>(`/zalo/conversations/${encodeURIComponent(threadId)}`);
  return res.data;
};

export const markZaloConversationRead = async (threadId: string): Promise<ZaloConversation> => {
  const res = await apiClient.post<ZaloConversation>(`/zalo/conversations/${encodeURIComponent(threadId)}/read`);
  return res.data;
};

/** Remember group members' names / avatars so group chats show faces offline too. */
export const saveZaloPeople = async (people: { uid: string; name: string; avatar: string }[]): Promise<void> => {
  if (people.length) await apiClient.post('/zalo/people', people);
};

export const markZaloConversationUnread = async (threadId: string): Promise<ZaloConversation> => {
  const res = await apiClient.post<ZaloConversation>(`/zalo/conversations/${encodeURIComponent(threadId)}/unread`);
  return res.data;
};

export const patchZaloConversation = async (
  threadId: string,
  payload: {
    needs_attention?: boolean;
    driver_id?: number | null;
    unlink_driver?: boolean;
    display_name?: string;
    phone?: string;
    hidden?: boolean;
  }
): Promise<ZaloConversation> => {
  const res = await apiClient.patch<ZaloConversation>(`/zalo/conversations/${encodeURIComponent(threadId)}`, payload);
  return res.data;
};

export const getZaloMessages = async (threadId: string, limit = 80, beforeId?: number, around?: { id: number; accountUid: string }): Promise<ZaloMessage[]> => {
  const res = await apiClient.get<ZaloMessage[]>(`/zalo/conversations/${encodeURIComponent(threadId)}/messages`, {
    params: { limit, ...(beforeId ? { before_id: beforeId } : {}), ...(around ? { around_id: around.id, account_uid: around.accountUid } : {}) },
  });
  return res.data;
};

export const getZaloPins = async (threadId: string): Promise<ZaloPinnedMessage[]> => {
  const res = await apiClient.get<ZaloPinnedMessage[]>(`/zalo/conversations/${encodeURIComponent(threadId)}/pins`);
  return res.data;
};

/** Pin or unpin a message in its chat (kept in the app only); returns the chat's pins after the change. */
export const setZaloMessagePinned = async (messageId: number, pinned: boolean): Promise<ZaloPinnedMessage[]> => {
  const url = `/zalo/messages/${messageId}/pin`;
  const res = pinned ? await apiClient.post<ZaloPinnedMessage[]>(url) : await apiClient.delete<ZaloPinnedMessage[]>(url);
  return res.data;
};

export const getZaloReceipts = async (threadId: string): Promise<ZaloReceiptSummary> => {
  const res = await apiClient.get<ZaloReceiptSummary>(`/zalo/conversations/${encodeURIComponent(threadId)}/receipts`);
  return res.data;
};

export const recordOutgoingZaloMessage = async (payload: {
  thread_id: string;
  thread_type?: 'user' | 'group';
  display_name?: string;
  phone?: string;
  content: string;
  booking_no?: string;
}) => {
  const res = await apiClient.post('/zalo/messages/outgoing', payload);
  return res.data;
};

export interface ZaloLinkCandidate {
  id: number;
  name: string;
  phone: string;
  status: string;
  vehicle_plate?: string | null;
  linked_thread_id?: string | null;
  linked_name?: string | null;
}

export const getZaloLinkCandidates = async (): Promise<ZaloLinkCandidate[]> => {
  const res = await apiClient.get<ZaloLinkCandidate[]>('/zalo/drivers/link-candidates');
  return res.data;
};

export const getZaloUnlinkedDrivers = async (): Promise<ZaloUnlinkedDriver[]> => {
  const res = await apiClient.get<ZaloUnlinkedDriver[]>('/zalo/drivers/unlinked');
  return res.data;
};

export const getZaloTemplates = async (): Promise<ZaloTemplate[]> => {
  const res = await apiClient.get<ZaloTemplate[]>('/zalo/templates');
  return res.data;
};

export const createZaloTemplate = async (payload: {
  name: string;
  shortcut?: string;
  category?: string;
  content: string;
}): Promise<ZaloTemplate> => {
  const res = await apiClient.post<ZaloTemplate>('/zalo/templates', payload);
  return res.data;
};

export const updateZaloTemplate = async (
  id: number,
  payload: { name?: string; shortcut?: string; category?: string; content?: string },
): Promise<ZaloTemplate> => {
  const res = await apiClient.put<ZaloTemplate>(`/zalo/templates/${id}`, payload);
  return res.data;
};

export const deleteZaloTemplate = async (id: number): Promise<void> => {
  await apiClient.delete(`/zalo/templates/${id}`);
};

export const getZaloMediaUrl = (url: string): string => {
  if (!url) return '';
  const clean = url.toLowerCase().split('?')[0];
  if (clean.endsWith('.jxl')) {
    const base = apiClient.defaults.baseURL || '';
    return `${base}/zalo/media?url=${encodeURIComponent(url)}`;
  }
  return url;
};

/** The message's photo/file: the archived copy once saved (works after Zalo deletes it), else Zalo's link. */
export const zaloMessageMediaUrl = (m: Pick<ZaloMessage, 'id' | 'media_url' | 'archive_status'>): string => {
  if (m.archive_status === 'saved') return `${apiClient.defaults.baseURL || ''}/zalo/messages/${m.id}/file`;
  return getZaloMediaUrl(m.media_url);
};

/** A photo message with something to show: Zalo's link, or a copy in the archive (Zalo PC imports have no link). */
export const messageHasImage = (m: Pick<ZaloMessage, 'msg_type' | 'media_url' | 'archive_status'>): boolean =>
  m.msg_type === 'image' && (!!m.media_url || m.archive_status === 'saved');

/**
 * <img onError> for message photos: the archived copy can 404 (other account, missing file), so retry once with
 * Zalo's own link; hide the image only when that fails too.
 */
export const onArchivedImageError = (
  img: HTMLImageElement,
  m: Pick<ZaloMessage, 'id' | 'media_url' | 'archive_status'>,
  hide: 'opacity' | 'display' = 'display',
): void => {
  const fallback = m.media_url ? getZaloMediaUrl(m.media_url) : '';
  if (
    m.archive_status === 'saved' && fallback && img.dataset.fallback !== String(m.id) &&
    img.getAttribute('src') === zaloMessageMediaUrl(m)
  ) {
    img.dataset.fallback = String(m.id);
    img.setAttribute('src', fallback);
    return;
  }
  if (hide === 'opacity') img.style.opacity = '0';
  else img.style.display = 'none';
};

// ---- Watched chats and booking scans ----------------------------------------------------------
export type ZaloImageScanMode = 'manual' | 'caption' | 'auto';

export interface ZaloHistoryCounts {
  '7': { pdf: number; image: number };
  '30': { pdf: number; image: number };
  all: { pdf: number; image: number };
}

export const setZaloWatch = async (
  threadId: string,
  watch: boolean
): Promise<{ conversation: ZaloConversation; history: ZaloHistoryCounts | null }> => {
  const res = await apiClient.post(`/zalo/conversations/${encodeURIComponent(threadId)}/watch`, { watch });
  return res.data;
};

export const scanZaloHistory = async (threadId: string, days: number | null): Promise<{ queued: number }> => {
  const res = await apiClient.post(`/zalo/conversations/${encodeURIComponent(threadId)}/scan-history`, { days });
  return res.data;
};

export const scanZaloMessage = async (messageId: number): Promise<ZaloBookingScan> => {
  const res = await apiClient.post<ZaloBookingScan>(`/zalo/messages/${messageId}/scan`);
  return res.data;
};

export const getZaloBookingQueue = async (status = 'pending_review'): Promise<ZaloBookingScan[]> => {
  const res = await apiClient.get<ZaloBookingScan[]>('/zalo/booking-scans', { params: { status } });
  return res.data;
};

export const getZaloBookingSummary = async (): Promise<{ pending_review: number; in_progress: number; version: number }> => {
  const res = await apiClient.get('/zalo/booking-scans/summary');
  return res.data;
};

/** The booking file kept on this machine (Zalo's own link may have expired). */
export const getZaloBookingFile = async (scan: Pick<ZaloBookingScan, 'message_id' | 'file_name' | 'kind'>): Promise<File> => {
  const res = await apiClient.get(`/zalo/booking-scans/${scan.message_id}/file`, { responseType: 'blob' });
  const isPdf = scan.kind === 'pdf';
  const name = isPdf ? scan.file_name || 'booking.pdf' : (scan.file_name || 'zalo_booking').replace(/\.[^.]+$/, '') + '.jpg';
  return new File([res.data], name, { type: isPdf ? 'application/pdf' : 'image/jpeg' });
};

export const getZaloBookingFileUrl = (messageId: number): string =>
  `${apiClient.defaults.baseURL || ''}/zalo/booking-scans/${messageId}/file`;

export const markZaloScanSaved = async (messageId: number, bookingId: number, collectionId?: number | null) => {
  const res = await apiClient.post(`/zalo/booking-scans/${messageId}/saved`, {
    booking_id: bookingId,
    collection_id: collectionId ?? null,
  });
  return res.data as ZaloBookingScan;
};

export const dismissZaloScan = async (messageId: number): Promise<ZaloBookingScan> => {
  const res = await apiClient.post<ZaloBookingScan>(`/zalo/booking-scans/${messageId}/dismiss`);
  return res.data;
};

export const getZaloBookingSettings = async (): Promise<{ collection_id: number | null; image_mode: ZaloImageScanMode }> => {
  const res = await apiClient.get('/zalo/booking-settings');
  return res.data;
};

export const saveZaloBookingSettings = async (payload: { collection_id: number | null; image_mode: ZaloImageScanMode }) => {
  const res = await apiClient.put('/zalo/booking-settings', payload);
  return res.data as { collection_id: number | null; image_mode: ZaloImageScanMode };
};

// ---- One chat's photos, files and links (the "Ảnh, file, link" panel) -----------------------------
export const getZaloConversationMedia = async (
  threadId: string,
  params: { kind: ZaloMediaKind; sender_id?: string; q?: string; before_id?: number; limit?: number },
): Promise<ZaloMediaPage> => {
  const res = await apiClient.get<ZaloMediaPage>(`/zalo/conversations/${encodeURIComponent(threadId)}/media`, { params });
  return res.data;
};

export const getZaloMediaSenders = async (threadId: string): Promise<ZaloMediaSender[]> => {
  const res = await apiClient.get<ZaloMediaSender[]>(`/zalo/conversations/${encodeURIComponent(threadId)}/media/senders`);
  return res.data;
};

export const openZaloChatArchiveFolder = async (threadId: string): Promise<void> => {
  await apiClient.post(`/zalo/conversations/${encodeURIComponent(threadId)}/archive-folder/open`);
};

// ---- Message lookup (every saved message, recalled ones included) -----------------------------
export type ZaloSearchType = '' | 'text' | 'image' | 'file' | 'voice' | 'sticker' | 'link' | 'contact' | 'location' | 'call';

export interface ZaloSearchParams {
  q?: string;
  thread_id?: string;
  msg_type?: ZaloSearchType;
  recalled_only?: boolean;
  date_from?: string;
  date_to?: string;
  limit?: number;
  offset?: number;
}

export type ZaloSearchHit = ZaloMessage & { conversation_name: string; thread_type: string; conversation_avatar?: string };

export const searchZaloMessages = async (params: ZaloSearchParams): Promise<{ items: ZaloSearchHit[]; total: number }> => {
  const clean = Object.fromEntries(Object.entries(params).filter(([, v]) => v !== '' && v !== undefined && v !== false));
  const res = await apiClient.get('/zalo/messages/search', { params: clean });
  return res.data;
};
