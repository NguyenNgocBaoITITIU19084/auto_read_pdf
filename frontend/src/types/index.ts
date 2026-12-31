export interface Collection {
  id: number;
  name: string;
  created_at: string;
  settings?: string | null;
  booking_count?: number;
  vessel_count?: number;
  container_count?: number;
  watchlist_count?: number;
}

/** Booking workflow status, in workflow order (stored as these codes; labels come from translations) */
export const BOOKING_STATUSES = ['new', 'dispatched', 'stuffed', 'gated_in', 'done', 'cancelled'] as const;
export type BookingStatus = typeof BOOKING_STATUSES[number];

export interface Booking {
  id: number;
  "Tên file PDF"?: string;
  "Booking No"?: string;
  "Carrier"?: string;
  "Port of Discharging"?: string;
  "Place of Delivery"?: string;
  "Block"?: string;
  "T/S Port"?: string;
  "Equipment Type"?: string;
  "Q'ty"?: string;
  "Empty Pick Up CY"?: string;
  "Full return CY"?: string;
  "Port Cargo Cut-off"?: string;
  /** Cắt máng from ePort for this booking's vessel + voyage (derived; "" when unknown) */
  "Cut-off ePort"?: string;
  "Cut-off ePort cập nhật"?: string;
  "Vessel"?: string;
  "ETD"?: string;
  "Ghi chú"?: string;
  "Pre Carrier"?: string;
  "ETD_Pre"?: string;
  "Trunk Vessel"?: string;
  "ETD_Trunk"?: string;
  "Trạng thái"?: BookingStatus;
  /** Open booking whose cut-off (ePort's when known) has passed (computed by the server) */
  "Trễ cut-off"?: boolean;
  [key: string]: any;
}

export interface VesselSchedule {
  id: number;
  collection_id?: number;
  site_id: string;
  agent: string;
  vessel_name: string;
  in_out_voyage: string;
  actual_berth_time: string;
  actual_departure_time: string;
  closing_time: string;
  closing_time_icd: string;
  in_gate: string;
  open_ts: string;
  reefer_open_ts: string;
  oog_open_ts: string;
  haz_open_ts: string;
  remarks: string;
  queried_at: string;
  [key: string]: any;
}

export type WatchlistSyncStatus = 'ok' | 'not_found' | 'error';

export interface WatchlistSyncFields {
  /** Local time "%Y-%m-%d %H:%M:%S" of the last sync attempt for this item */
  last_sync_at?: string | null;
  last_sync_status?: WatchlistSyncStatus | string | null;
  last_sync_message?: string | null;
}

export interface VesselWatchlist extends WatchlistSyncFields {
  id: number;
  collection_id: number;
  site_id: string;
  vessel_name: string;
  voyage: string;
}

export interface ContainerInfo {
  id: number;
  collection_id?: number;
  site_id: string;
  containerno: string;
  event_time: string;
  event_type: string;
  in_yard?: string;
  fel: string;
  iso: string;
  gross: number;
  container_gross?: number;
  tare_wt?: number;
  manifest_wt?: number;
  gate_wt?: number;
  gate_gross_wt?: number;
  certified_weight?: number;
  vgm: string;
  category: string;
  cust: string;
  location: string;
  stack?: string;
  temp?: string;
  haz?: string;
  load_to_vessel?: string;
  /** SP-ITC export: the loading vessel's cut-off ("YYYY-MM-DD HH:MM:SS") */
  vessel_cutoff?: string;
  /** SP-ITC export: cut-off minus the gate-open hours of its cargo type (computed by the backend) */
  gate_open_ts?: string;
  pod_destination?: string;
  truck_vessel: string;
  trans_in: string;
  trans_out: string;
  cont_in_ts?: string;
  cont_out_ts?: string;
  line_oper: string;
  im_exp: string;
  bill_book: string;
  cust_approval_date: string;
  note: string;
  item_seal_no: string;
  custom_clearance_status: string;
  infras_fee_status: string;
  /** Computed by backend: "Đã thông quan" | "Chưa thông quan" | "" */
  customs_status?: string;
  /** Computed by backend: IMDG link extracted from raw `haz` HTML, else "" */
  imdg_url?: string;
  item_key?: number;
  queried_at: string;
  [key: string]: any;
}

/** A booking's ePort vessel schedules and containers (GET /bookings/{id}/links). */
export interface BookingLinks {
  /** Schedules naming the booking's vessel + voyage, one per port site */
  vessels: (VesselSchedule & { closing_estimated: boolean })[];
  /** One row per container with this booking number, its latest event */
  containers: (ContainerInfo & { gated_in: boolean })[];
  /** Containers gated in for export, out of the booking's Q'ty (null when Q'ty has no number) */
  gated_in: number;
  qty: number | null;
}

export interface ContainerWatchlist extends WatchlistSyncFields {
  id: number;
  collection_id: number;
  site_id: string;
  container_no: string;
  event_type?: string;
}

export interface ColumnSetting {
  key: string;
  visible: boolean;
  order: number;
  customName?: string;
}

export type TabId = 'dashboard' | 'booking' | 'vessel' | 'container' | 'tasks';
export type MatchType = 'exact' | 'contains' | 'starts_with' | 'ends_with' | 'any';
export type TargetTable = 'all' | 'booking' | 'container' | 'vessel';

export interface ColorPreset {
  id: string;
  name: string;
  nameVi: string;
  bgClass: string;
  darkBgClass: string;
  borderClass: string;
  darkBorderClass: string;
  textClass: string;
  darkTextClass: string;
  hexPreview: string;
  badgeClass: string;
}

export interface ColorRule {
  id?: number;
  target_table: TargetTable;
  column_key: string;
  match_value: string;
  match_type: MatchType;
  preset_id?: string;
  custom_bg?: string;
  custom_border?: string;
  custom_text?: string;
  is_enabled: boolean;
  created_at?: string;
}

export interface DashboardKPIs {
  total_bookings: number;
  total_estimated_teus: number;
  customs_uncleared: number;
  customs_cleared: number;
  infras_unpaid: number;
  infras_paid: number;
  containers_in_yard: number;
  containers_out_yard: number;
  total_vessels: number;
  watchlist_vessels: number;
  total_containers: number;
  watchlist_containers: number;
}

export interface DistributionItem {
  name: string;
  count: number;
  percentage: number;
}

export interface CriticalCutoffAlert {
  id: number;
  booking_no?: string;
  carrier?: string;
  cutoff_time?: string;
  vessel?: string;
  port_of_discharging?: string;
  /** Parsed cut-off, VN wall-clock "YYYY-MM-DDTHH:mm" (newer backends only) */
  alert_at?: string;
  /** "eport" when cutoff_time is ePort's closing time rather than the booking's own */
  cutoff_source?: 'eport' | 'booking';
  /** The booking's own cut-off, when ePort's differs */
  original_cutoff?: string | null;
}

export interface UnclearedContainerAlert {
  id: number;
  site_id?: string;
  containerno: string;
  event_time?: string;
  event_type?: string;
  in_yard?: string;
  custom_clearance_status?: string;
  cust?: string;
  customs_status?: string;
  infras_fee_status?: string;
  fel?: string;
  iso?: string;
  location?: string;
}

export interface UpcomingVesselAlert {
  id: number;
  site_id?: string;
  vessel_name: string;
  in_out_voyage?: string;
  actual_berth_time?: string;
  actual_departure_time?: string;
  closing_time?: string;
  /** Parsed berth time, VN wall-clock "YYYY-MM-DDTHH:mm" (newer backends only) */
  alert_at?: string;
}

export interface DashboardAlerts {
  critical_cutoffs: CriticalCutoffAlert[];
  uncleared_containers: UnclearedContainerAlert[];
  upcoming_vessels: UpcomingVesselAlert[];
  /** Full counts (lists are capped at 10); missing on older backends */
  totals?: { critical_cutoffs: number; uncleared_containers: number; upcoming_vessels: number };
  window_days?: number;
}

export interface DashboardDistributions {
  carriers: DistributionItem[];
  sites: DistributionItem[];
  equipment_types: DistributionItem[];
  container_events: DistributionItem[];
}

export interface DashboardFleetKPIs {
  vehicles_total: number;
  vehicles_active: number;
  vehicles_ready: number;
  /** not_ready + broken + maintenance */
  vehicles_down: number;
  drivers_total: number;
  drivers_on_vehicle: number;
  drivers_free: number;
  /** on leave + not ready */
  drivers_off: number;
}

/** A truck / trailer paper or driving licence expiring within the window (or already expired) */
export interface ExpiringDocument {
  kind: string;
  label: string;
  entity: 'vehicle' | 'driver' | 'trailer';
  entity_id: number;
  subject: string;
  /** YYYY-MM-DD */
  expiry: string;
  days_left: number;
  /** App tab listing it: fleet | trucks | drivers | trailers */
  tab: string;
}

export interface DashboardFleet {
  kpis: DashboardFleetKPIs;
  expiring: ExpiringDocument[];
  expiring_total: number;
  expired_total: number;
  window_days: number;
}

export interface DashboardZalo {
  connected: boolean;
  account_name: string;
  unread_messages: number;
  unread_conversations: number;
  /** Chats flagged as waiting for an answer */
  pending_conversations: number;
  /** Bookings read from Zalo photos / PDFs, waiting to be checked and saved */
  bookings_to_review: number;
}

export interface DashboardGmail {
  accounts: { id: number; email: string; status: string; unread_count: number }[];
  unread_total: number;
  accounts_with_error: number;
}

/** Each side is null when it could not be read */
export interface DashboardMessaging {
  zalo: DashboardZalo | null;
  gmail: DashboardGmail | null;
}

export type StorageItemId = 'database' | 'zalo_files' | 'zalo_media_cache' | 'fleet_photos' | 'backups';

export interface StorageItem {
  id: StorageItemId;
  bytes: number;
  /** Files in the folder (null for the database) */
  files: number | null;
  /** Bytes a clean-up would free (0 = nothing to clean, or never cleaned) */
  cleanable: number;
  /** database only: bytes of the Zalo / Gmail / Outlook tables (empty when SQLite cannot tell) */
  groups?: Partial<Record<'zalo' | 'gmail' | 'outlook', number>>;
}

export interface StorageUsage {
  data_dir: string;
  disk: { total: number; used: number; free: number };
  total_bytes: number;
  backups_kept: number;
  items: StorageItem[];
}

export type FuelFocus = { id: number } | FuelDashboardFocus | { view: 'review'; days?: undefined };
export type FuelDashboardFocus = { days: 7 | 30; view: 'stats' | 'waiting' | 'pending' | 'review'; truck?: string };

export interface DashboardFuelPeriod {
  total: FuelStatRow;
  daily: { date: string; liters: number; fills: number }[];
  top_trucks: FuelStatRow[];
  counts: Record<'waiting' | 'pending' | 'review', number>;
}

export interface DashboardSummary {
  updated_at: string;
  scope: {
    collection_id?: number | null;
    collection_name: string;
  };
  kpis: DashboardKPIs;
  alerts: DashboardAlerts;
  distributions: DashboardDistributions;
  /** Company-wide (not per collection); missing on older backends, null when it could not be read */
  fleet?: DashboardFleet | null;
  fuel?: { week: DashboardFuelPeriod; month: DashboardFuelPeriod } | null;
  /** The same figures from the urea log */
  urea?: DashboardSummary['fuel'];
  /** Zalo / Gmail, account-wide; missing on older backends */
  messaging?: DashboardMessaging | null;
}

export interface AISettings {
  has_key: boolean;
  masked_key: string;
  raw_key?: string;
  gemini_model: string;
  ocr_engine: string;
}

/** 'pdf' = read from a PDF's text layer (no AI / OCR) */
export type ImageExtractEngine = 'gemini' | 'ocr' | 'pdf' | 'none';

export interface ImageExtractResult {
  data: Partial<Booking>;
  engine_used: ImageExtractEngine;
  warnings: string[];
  /** Gemini model that produced the result (null when read by OCR) */
  model_used?: string | null;
  /** Why Gemini did not produce the result: no_key | quota | invalid_key | network | model_not_found | bad_response | unknown */
  gemini_error_kind?: string | null;
}

/** What the container photo reader returns (kg values; null when not printed / not readable) */
export interface ContainerImageData {
  container_no: string;
  tare_kg: number | null;
  max_gross_kg: number | null;
  /** ISO 6346 check digit matches; null when the number is not in the 4 letters + 7 digits shape */
  check_digit_ok: boolean | null;
  /** Number printed on a seal in the photo (empty when none) */
  seal_no: string;
  seal_brand: string;
}

export interface ContainerImageResult {
  data: ContainerImageData;
  engine_used: ImageExtractEngine;
  warnings: string[];
  model_used?: string | null;
  gemini_error_kind?: string | null;
}

export interface ExtractImageResponse extends Partial<ImageExtractResult> {
  status: string;
  data: Partial<Booking>;
}

// ---------------------------------------------------------------------------
// Auto sync (scheduler)
// ---------------------------------------------------------------------------
export type AutoSyncMode = 'interval' | 'times';

export interface AutoSyncRunResult {
  vessels_ok: number;
  vessels_not_found: number;
  containers_ok: number;
  errors: number;
}

export interface AutoSyncStatus {
  enabled: boolean;
  mode: AutoSyncMode;
  interval_minutes: number;
  /** "HH:MM" list, Asia/Ho_Chi_Minh */
  times: string[];
  running: boolean;
  last_run_at: string | null;
  last_run_result: AutoSyncRunResult | null;
  next_run_at: string | null;
}

export interface AutoSyncSchedule {
  mode: AutoSyncMode;
  interval_minutes: number;
  times: string[];
}

// ---------------------------------------------------------------------------
// Bulk / batch API shapes
// ---------------------------------------------------------------------------
export type BulkEntity = 'bookings' | 'vessels' | 'containers';

export interface VesselWatchlistBatchItem {
  site_id: string;
  vessel_name: string;
  voyage: string;
}

export interface ContainerWatchlistBatchItem {
  site_id: string;
  container_no: string;
  event_type: string;
}

export interface ResyncResult {
  status: string;
  updated: number;
  not_found: string[];
  errors: string[];
}

export type RunSyncNowStatus = 'started' | 'already_running';

// ---------------------------------------------------------------------------
// Electron preload bridge
// ---------------------------------------------------------------------------
export type UpdateState =
  | 'idle'
  | 'checking'
  | 'up-to-date'
  | 'downloading'
  | 'downloaded'
  | 'error'
  | 'unsupported';

export interface UpdateStatus {
  state: UpdateState;
  /** Version of the update being downloaded / ready to install. */
  version?: string | null;
  /** Download progress 0-100 while state === 'downloading'. */
  percent?: number;
  error?: string | null;
  currentVersion?: string;
  releasesUrl?: string;
  /** Builds without auto-update (macOS): a newer release found on GitHub, offered as a download. */
  latestVersion?: string | null;
  /** Plain-text notes of the update being offered. */
  releaseNotes?: string;
}

export interface ElectronAPI {
  platform?: string;
  version?: string;
  openExternal?: (url: string) => Promise<void>;
  /** PNG data URL or null */
  readClipboardImage?: () => Promise<string | null>;
  /** Copies the image at an http(s) URL to the clipboard; false when it could not. */
  copyImageToClipboard?: (url: string) => Promise<boolean>;
  /** Tells main process whether to hide-to-tray on close */
  setAutoSyncActive?: (active: boolean) => void;
  /** Open the app when the user logs in to the computer */
  getOpenAtLogin?: () => Promise<{ supported: boolean; enabled: boolean }>;
  setOpenAtLogin?: (enabled: boolean) => Promise<{ supported: boolean; enabled: boolean }>;
  /** Open the folder containing app.log / errors.log. */
  openLogFolder?: () => void;
  /** Subscribe to auto-update events. Returns an unsubscribe fn. */
  onUpdateStatus?: (cb: (status: UpdateStatus) => void) => () => void;
  getUpdateStatus?: () => Promise<UpdateStatus>;
  checkForUpdates?: () => Promise<UpdateStatus>;
  /** Desktop only: fires when the main process changed notification state (popup shown / clicked). Returns unsubscribe. */
  onNotificationsChanged?: (callback: () => void) => () => void;
  /** Desktop only: claim pending notifications now and pop them up even while the app is focused. */
  pollNotificationsNow?: () => Promise<void>;
  /** Desktop only: fires once per batch of new notifications (plays the "Có thông báo mới" voice). Returns unsubscribe. */
  onNotificationVoice?: (callback: (ids: number[]) => void) => () => void;
  /** Desktop only: a system popup was clicked — open that notification's detail (or the matching tab). Returns unsubscribe. */
  onNotificationNavigate?: (callback: (target: { tab: 'fuel' | 'urea' | 'vessel' | 'container' | null; query: string | null; notificationId?: number | null }) => void) => () => void;
  /** Quit and install a downloaded update; false when nothing is ready. */
  installUpdate?: () => Promise<boolean>;
  /** CPU/RAM of all Electron processes (dashboard resource monitor). */
  getAppMetrics?: () => Promise<AppMetrics>;
  /** Clear the UI session caches → working-set bytes before/after. */
  clearRendererCache?: () => Promise<{ before: number; after: number }>;
  getRendererCacheSize?: () => Promise<{ httpCache: number; codeCache: number; total: number }>;
  /** Desktop only: native folder picker → the chosen path, or null when cancelled. */
  selectFolder?: (defaultPath?: string) => Promise<string | null>;
  /** Restart the backend owned by Electron. */
  restartBackend?: () => Promise<{ ok: boolean; reason?: 'not_owned' | 'busy' | 'failed' }>;
  /** Zalo bridge (Electron only). */
  zaloGetState?: () => Promise<ZaloBridgeState>;
  zaloLoginQR?: () => Promise<ZaloBridgeState>;
  zaloReconnect?: () => Promise<ZaloBridgeState>;
  zaloLogout?: () => Promise<ZaloBridgeState>;
  zaloSendMessage?: (payload: {
    threadId: string;
    threadType?: 'user' | 'group';
    text: string;
    bookingNo?: string;
    displayName?: string;
    phone?: string;
    quoteMessageId?: number | null;
    mentions?: { uid: string; name: string }[];
  }) => Promise<any>;
  zaloReact?: (payload: { messageId: number; icon: string }) => Promise<{ ok: boolean }>;
  zaloRecall?: (payload: { messageId: number }) => Promise<{ ok: boolean }>;
  /** Pin or unpin on Zalo too; returns the chat's pins. Fails with `appOnly` for a message Zalo cannot pin from here. */
  zaloSetPinned?: (payload: { messageId: number; pinned: boolean }) => Promise<ZaloPinnedMessage[]>;
  /** Match the chat's pins to Zalo's (pins made or removed on the phone); returns the chat's pins. */
  zaloSyncPins?: (payload: { threadId: string; threadType: 'user' | 'group' }) => Promise<ZaloPinnedMessage[]>;
  zaloForward?: (payload: {
    messageId: number;
    targets: { threadId: string; threadType: 'user' | 'group'; displayName?: string }[];
  }) => Promise<{ sent: number; failed: number }>;
  zaloSendSeen?: (payload: { threadId: string }) => Promise<{ sent: boolean; msgId?: string }>;
  zaloGroupMembers?: (payload: { groupId: string; refresh?: boolean }) => Promise<ZaloGroupMember[]>;
  zaloGroupInfo?: (payload: { groupId: string; refresh?: boolean }) => Promise<ZaloGroupInfo>;
  zaloCreateGroup?: (payload: { name: string; memberIds: string[] }) => Promise<{ groupId: string; errorMembers: string[] }>;
  zaloRenameGroup?: (payload: { groupId: string; name: string }) => Promise<{ ok: boolean }>;
  zaloAddGroupMembers?: (payload: { groupId: string; memberIds: string[] }) => Promise<{ errorMembers: string[] }>;
  zaloRemoveGroupMembers?: (payload: { groupId: string; memberIds: string[] }) => Promise<{ errorMembers: string[] }>;
  zaloSetGroupDeputy?: (payload: { groupId: string; memberId: string; on: boolean }) => Promise<{ ok: boolean }>;
  zaloLeaveGroup?: (payload: { groupId: string }) => Promise<{ ok: boolean }>;
  zaloOpenFuelEntry?: (id: number, tab?: 'fuel' | 'urea') => Promise<void>;
  zaloOpenChatWindow?: (payload: { threadId: string; title?: string }) => Promise<void>;
  zaloChatWindows?: () => Promise<string[]>;
  onZaloChatWindows?: (cb: (threadIds: string[]) => void) => () => void;
  zaloListFriends?: (payload?: { refresh?: boolean }) => Promise<ZaloPerson[]>;
  zaloSendFiles?: (payload: {
    threadId: string;
    threadType?: 'user' | 'group';
    caption?: string;
    files: { name: string; data: Uint8Array; size: number; width?: number; height?: number }[];
    displayName?: string;
    phone?: string;
  }) => Promise<{ sent: number }>;
  /** Send a recorded AAC (.m4a) clip as a native Zalo voice message. */
  zaloSendVoice?: (payload: {
    threadId: string;
    threadType?: 'user' | 'group';
    data: Uint8Array;
    displayName?: string;
    phone?: string;
  }) => Promise<{ sent: number }>;
  /** Zalo's suggested sticker keywords (cached for an hour). */
  zaloStickerKeywords?: () => Promise<string[]>;
  zaloSearchStickers?: (payload: { keyword: string }) => Promise<ZaloSticker[]>;
  zaloSendSticker?: (payload: {
    threadId: string;
    threadType?: 'user' | 'group';
    sticker: Pick<ZaloSticker, 'id' | 'cateId' | 'type'>;
    displayName?: string;
    phone?: string;
  }) => Promise<{ sent: number }>;
  /** Zalo's Giphy search; trending GIFs when the keyword is empty. */
  zaloSearchGifs?: (payload: { keyword: string }) => Promise<ZaloGif[]>;
  zaloSendGif?: (payload: {
    threadId: string;
    threadType?: 'user' | 'group';
    gif: Pick<ZaloGif, 'id'>;
    displayName?: string;
    phone?: string;
  }) => Promise<{ sent: number }>;
  zaloSendCard?: (payload: {
    threadId: string;
    threadType?: 'user' | 'group';
    contact: { userId: string; name: string; phone?: string; avatar?: string };
    displayName?: string;
    phone?: string;
  }) => Promise<{ sent: number }>;
  zaloSendLocation?: (payload: {
    threadId: string;
    threadType?: 'user' | 'group';
    location: { lat: number; lon: number; title: string; desc?: string };
    displayName?: string;
    phone?: string;
  }) => Promise<{ sent: number }>;
  /** macOS: ask for microphone access once (true when allowed). Elsewhere always true. */
  askMicrophoneAccess?: () => Promise<boolean>;
  zaloSendBatch?: (payload: { recipients: { threadId: string; threadType?: 'user' | 'group'; displayName?: string; phone?: string }[]; text: string; bookingNo?: string }) => Promise<{ threadId: string; ok: boolean; error?: string }[]>;
  /** Someone's Zalo profile, for the profile card. */
  zaloUserProfile?: (payload: { uid: string; refresh?: boolean }) => Promise<ZaloProfile>;
  zaloFindUser?: (payload: { phone: string; driverId?: number | null; driverName?: string }) => Promise<ZaloConversation>;
  zaloSyncContacts?: () => Promise<{ synced: number }>;
  zaloSyncMessages?: (opts?: { days?: number }) => Promise<{ conversations: number; inserted: number }>;
  zaloFetchGroupHistory?: (groupId: string) => Promise<{ inserted: number }>;
  onZaloSyncProgress?: (cb: (data: { stage: string; message: string }) => void) => () => void;
  onZaloStatus?: (cb: (status: ZaloBridgeState) => void) => () => void;
  onZaloQR?: (cb: (data: { stage: 'generated' | 'scanned' | 'expired' | 'declined'; image?: string; displayName?: string; avatar?: string }) => void) => () => void;
  onZaloMessageReceived?: (cb: (data: any) => void) => () => void;
  onZaloOpenThread?: (cb: (data: { threadId: string }) => void) => () => void;
}

export interface ZaloBridgeState {
  status: 'disconnected' | 'qr_pending' | 'connected' | 'error';
  uid: string;
  displayName: string;
  phone: string;
  avatar: string;
  lastError: string;
  /** The connection was lost and the app is about to try again by itself. */
  reconnecting?: boolean;
  /** Saved credentials exist, so "Kết nối lại" can restore without a new QR scan. */
  hasSavedSession?: boolean;
}

export interface ZaloConversation {
  thread_id: string;
  thread_type: 'user' | 'group';
  display_name: string;
  avatar: string;
  phone: string;
  driver_id: number | null;
  driver_name?: string | null;
  driver_phone?: string | null;
  driver_status?: string | null;
  vehicle_plate?: string | null;
  unread_count: number;
  needs_attention: number;
  /** 1 = set aside (personal chat, ads): not listed or counted outside "Đã ẩn". */
  hidden?: number;
  /** 1 = booking files sent here are read into the review queue. */
  watch_booking?: number;
  /** 1 = fuel reports typed here go to the Đổ dầu tab */
  watch_fuel?: number;
  /** 1 = the same for the Đổ urê tab */
  watch_urea?: number;
  /** When we left / were removed from this group ('' = still in it). */
  left_at?: string;
  /** The user's labels on this chat (ids from GET /zalo/labels), in the labels' order. */
  label_ids?: number[];
  last_message_preview: string;
  last_message_at: string;
  last_direction: string;
  updated_at: string;
  /** Groups: how many members Zalo reported (0 = unknown) */
  member_count?: number;
  /** Groups without their own picture: a few members' avatar URLs for the stacked picture */
  member_avatars?: string[];
}

export type ZaloLabelColor = 'blue' | 'emerald' | 'amber' | 'rose' | 'violet' | 'sky' | 'orange' | 'teal' | 'pink' | 'slate';

/** A conversation label the user made ("Khách hàng", "Hãng tàu"...). */
export interface ZaloLabel {
  id: number;
  name: string;
  color: ZaloLabelColor;
  sort: number;
}

export type ZaloArchiveStatus = 'pending' | 'saved' | 'failed' | 'expired' | 'skipped';

export interface ZaloPcChat {
  folder: string; thread_id: string; is_group: boolean; name: string; known: boolean;
  photos: number; bytes: number; saved: number;
}
export interface ZaloPcScan {
  downloads: string; account_uid: string; decoder_ok: boolean; other_accounts: string[];
  chats: ZaloPcChat[]; documents: { count: number; bytes: number };
}
export interface ZaloPcDryRun {
  photos: number; matched: number; already_saved: number; placeholders: number;
  documents: number; documents_matched: number; documents_unmatched: number;
  need_bytes: number; free_bytes: number | null;
}
export interface ZaloPcImportStats {
  state: 'idle' | 'running' | 'paused' | 'done' | 'cancelled' | 'failed';
  job_id: number | null; total: number; done: number; counts: Record<string, number>; current: string; error: string;
  /** The Zalo PC folder of the last successful scan ('' before the first one) */
  saved_root?: string;
}

export interface ZaloArchiveStats {
  root: string;
  default_root: string;
  counts: Record<ZaloArchiveStatus, number>;
  /** Includes loose files */
  saved_bytes: number;
  /** Files that belong to no message (unmatched Zalo PC documents); missing on older backends */
  loose_files?: number;
  free_bytes: number | null;
  /** Why saving is paused (disk full, folder unavailable); '' while it runs */
  paused: string;
  /** Non-blocking notice (many saved files missing, not re-downloaded); '' when there is none */
  warning: string;
  move: { state: 'running' | 'done' | 'failed'; done: number; total: number; error: string; target: string } | null;
}

/** One photo, file or link in a chat's "Ảnh, file, link" panel (GET /zalo/conversations/{id}/media). */
export type ZaloMediaKind = 'image' | 'file' | 'link';

export interface ZaloMediaItem {
  /** Unique per item: a text message with two links gives "<id>-0" and "<id>-1" */
  key: string;
  /** The message id (opens the archived file, finds the photo in the viewer) */
  id: number;
  kind: ZaloMediaKind;
  msg_type: ZaloMessage['msg_type'];
  created_at: string;
  direction: 'in' | 'out';
  sender_id: string;
  sender_name: string;
  /** File name, or the link card's / message's text */
  name: string;
  /** Where it points: Zalo's link for photos and files, the web address for links */
  url: string;
  media_url: string;
  archive_status: ZaloArchiveStatus | null;
  /** Bytes saved in the archive (0 when not saved yet) */
  size: number;
}

export interface ZaloMediaPage {
  items: ZaloMediaItem[];
  /** Pass back as before_id for the next page; null at the end */
  next_before_id: number | null;
}

export interface ZaloMediaSender {
  sender_id: string;
  sender_name: string;
  is_me: boolean;
  count: number;
}

/** A Zalo sticker as search returns it; `url` is its picture. */
export interface ZaloSticker {
  id: number;
  cateId: number;
  type: number;
  url: string;
  text?: string;
}

/** A GIF from Zalo's Giphy search: `previewUrl` for the picker, `url` is what gets sent. */
export interface ZaloGif {
  id: string;
  url: string;
  previewUrl: string;
  width: number;
  height: number;
}

export interface ZaloReaction {
  icon: string;
  count: number;
  mine: boolean;
  names: string[];
  /** Who tapped this icon and how many times each. */
  people?: { uid: string; name: string; avatar: string; count: number; mine: boolean }[];
}

export interface ZaloMessage {
  id: number;
  msg_id: string | null;
  thread_id: string;
  direction: 'in' | 'out';
  sender_id: string;
  sender_name: string;
  msg_type: 'text' | 'image' | 'file' | 'sticker' | 'call' | 'voice' | 'contact' | 'location' | 'other';
  content: string;
  media_url: string;
  booking_no: string;
  status: string;
  created_at: string;
  /** Reactions grouped by icon, most used first (Zalo codes like "/-strong"); count = taps, not people. */
  reactions?: ZaloReaction[];
  /** The booking read from this message's file, when it was scanned. */
  booking_scan?: ZaloBookingScan | null;
  fuel_status?: 'reading' | 'added' | null;
  fuel_product?: FuelProduct | null;
  /** Where this message's photo/file stands in the permanent archive (null: no file) */
  archive_status?: ZaloArchiveStatus | null;
  /** Zalo's client id; without it the message cannot be replied to, reacted on or recalled in Zalo. */
  cli_msg_id?: string;
  /** JSON {msg_id, cli_msg_id, sender_id, sender_name, text} of the message this one replies to. */
  quote_json?: string;
  /** JSON [{uid, pos, len}] (UTF-16 positions in `content`). */
  mentions_json?: string;
  /** JSON {video, missed, group, duration} for msg_type 'call'. */
  call_json?: string;
  /** A contact card or a shared location (see ZaloCards.parseCard). */
  card_json?: string;
  /** When the message was recalled on Zalo ('' when not); its content is kept. */
  recalled_at?: string;
  /** JSON of Zalo's own fields (uidFrom, cmd, content...), as the bridge stored it. */
  raw_meta?: string;
  /** Avatar of the sender (incoming), when their 1:1 chat has one. */
  sender_avatar?: string;
  /** The message this one replies to, resolved by the backend (ref_id: its row here, null when not stored). */
  quote?: { ref_id: number | null; mine: boolean; sender_id: string; sender_name: string; text: string } | null;
  /** Pinned to the top of its chat (kept in the app only). */
  pinned?: boolean;
}

/** A message pinned to the top of its chat, as the pinned bar shows it. */
export interface ZaloPinnedMessage {
  id: number;
  thread_id: string;
  direction: 'in' | 'out';
  sender_id: string;
  sender_name: string;
  msg_type: string;
  content: string;
  created_at: string;
  recalled_at: string;
  pinned_at: string;
  /** Also pinned on Zalo (the other person / the group sees it); false = kept in the app only. */
  on_zalo: boolean;
  msg_id?: string | null;
  cli_msg_id?: string;
  /** One line of text: the message, or "[Hình ảnh]" and the like. */
  preview: string;
}

export interface ZaloReceiptSummary {
  last_out_id: number | null;
  status: '' | 'sent' | 'delivered' | 'seen';
  seen_by: string[];
  /** Who saw it, with the name / avatar the app knows ('' when it knows none). */
  seen_users?: { uid: string; name: string; avatar: string }[];
}

export interface ZaloGroupMember {
  uid: string;
  name: string;
  avatar: string;
}

export type ZaloGroupRole = 'owner' | 'deputy' | 'member';

export interface ZaloGroupInfo {
  groupId: string;
  name: string;
  avatar: string;
  ownerId: string;
  deputyIds: string[];
  myRole: ZaloGroupRole;
  members: (ZaloGroupMember & { role: ZaloGroupRole })[];
}

/** Someone to add to a group: a Zalo friend or a 1:1 chat in the app. */
/** A Zalo user's public profile (phone only when they share it). */
export interface ZaloProfile {
  uid: string;
  name: string;
  zaloName: string;
  avatar: string;
  cover: string;
  status: string;
  phone: string;
  gender: 'male' | 'female' | '';
  birthday: string;
  isFriend: boolean;
  isBlocked: boolean;
}

export interface ZaloPerson {
  uid: string;
  name: string;
  avatar: string;
  phone: string;
  /** Linked driver / plate, for search. */
  extra?: string;
}

export type ZaloBookingScanStatus =
  | 'downloading' | 'scanning' | 'manual' | 'pending_review' | 'saved' | 'duplicate'
  | 'no_data' | 'not_booking' | 'expired' | 'error' | 'dismissed';

export interface ZaloBookingScan {
  message_id: number;
  thread_id: string;
  file_name: string;
  kind: 'pdf' | 'image' | '';
  status: ZaloBookingScanStatus;
  data: Partial<Booking> & { __warnings?: string[] };
  engine_used: string;
  booking_no: string;
  db_duplicate: number;
  booking_id: number | null;
  collection_id: number | null;
  message: string;
  has_file: boolean;
  created_at: string;
  updated_at: string;
  /** Queue listing only */
  sent_at?: string;
  sender_name?: string;
  direction?: 'in' | 'out';
  conversation_name?: string;
  thread_type?: 'user' | 'group';
}

export interface ZaloTemplate {
  id: number;
  name: string;
  shortcut: string;
  category: string;
  content: string;
  created_at: string;
  updated_at: string;
}

export interface ZaloUnlinkedDriver {
  id: number;
  name: string;
  phone: string;
  status: string;
  vehicle_plate?: string | null;
}

export interface AppMetricsProcess {
  type: string;
  pid: number;
  /** % of the whole machine (0-100) */
  cpuPercent: number;
  workingSetBytes: number;
}

export interface AppMetrics {
  processes: AppMetricsProcess[];
  totalCpuPercent: number;
  totalWorkingSetBytes: number;
  cpuCount: number;
}

export interface SystemResources {
  sampled_at: string;
  system: { cpu_percent: number; cpu_count: number; ram_total: number; ram_used: number; ram_percent: number };
  backend: { pid: number; rss: number; cpu_percent: number; child_count: number };
}

declare global {
  interface Window {
    electronAPI?: ElectronAPI;
  }
}

export interface PageResult<T> {
  items: T[];
  total: number;
}

/** `hidden_closed`: bookings the search also matches but the "hide done / cancelled" toggle leaves out */
/** An open booking in the work list, with its cut-off (ePort's when known) */
export type BookingTask = Booking & {
  'Hạn cut-off': string;
  /** No time given: due by the end of the day ("Hạn cut-off" then reads 23:59) */
  'Cut-off cả ngày': boolean;
  'Bộ sưu tập': string;
  collection_id: number;
};

/** Open bookings (not gated in yet) by cut-off: passed, later today, tomorrow (VN days, 'dd/mm/YYYY') */
export interface BookingTasks {
  date: string;
  tomorrow_date: string;
  generated_at: string;
  late: BookingTask[];
  today: BookingTask[];
  tomorrow: BookingTask[];
}

export interface BookingPageResult extends PageResult<Booking> {
  hidden_closed?: number;
}

export interface ContainerPageResult extends PageResult<ContainerInfo> {
  event_type_counts: Record<string, number>;
}

/** GET /bookings/edit-stats (backend core/booking_edits.py) */
export interface BookingEditStats {
  since: string;
  read: number;
  edited: number;
  fields: { field: string; bookings: number }[];
  carriers: { carrier: string; read: number; edited: number; fields: Record<string, number> }[];
}

export interface TableQuery {
  search_query?: string;
  search_field?: string;
  event_type?: string;
  sort_by?: string;
  sort_dir?: 'asc' | 'desc';
  /** Filter column values to keep ('' = blank): booking carrier, container line operator */
  carriers?: string[];
  /** Booking statuses to keep */
  statuses?: string[];
  /** Booking full-return CYs to keep ('' = none) */
  return_cys?: string[];
  /** Leave out done / cancelled bookings */
  hide_closed?: boolean;
}

// ---------------------------------------------------------------------------
// Mobile phone session (QR pairing)
// ---------------------------------------------------------------------------
export interface MobileDeviceInfo {
  id: string;
  label: string;
  last_seen: number;
}

export interface MobilePendingPhoto {
  id: string;
  filename: string;
  size: number;
  received_at: number;
}

export interface MobileSession {
  active: boolean;
  session_id?: string;
  pair_url?: string;
  ips?: string[];
  selected_ip?: string;
  port?: number;
  pairing_expires_at?: number;
  devices: MobileDeviceInfo[];
  pending: MobilePendingPhoto[];
}




// ---------------------------------------------------------------------------
// Change notifications (vessel schedule / container events)
// ---------------------------------------------------------------------------
export type NotificationKind =
  | 'container_customs' | 'container_ingate' | 'container_outgate'
  | 'vessel_closing' | 'vessel_closing_icd' | 'vessel_open_gate' | 'vessel_eta' | 'vessel_etd'
  /** every time of one vessel/voyage that changed in a lookup, listed in detail.changes */
  | 'vessel_schedule'
  /** a booking's cut-off is 24h / 6h / 2h away (detail.hours, detail.bookings) */
  | 'booking_cutoff'
  /** the daily summary of today's cut-offs (detail.today / late / tomorrow / items) */
  | 'morning_brief'
  | 'fuel_manual' | 'fuel_review'
  /** PDFs read from the watched folder (detail.imported / detail.skipped) */
  | 'booking_auto_import'
  /** truck registration / insurance or driving licences about to expire (detail.documents) */
  | 'fleet_expiry'
  /** the sample sent by the "send a test" button */
  | 'test';

/** One booking due today, as listed in a morning brief */
export interface BriefItem {
  booking_no: string;
  time: string;
  vessel: string;
  collection: string;
}

/** One file of an auto-import notification */
export interface AutoImportNoticeItem {
  file: string;
  booking_no: string;
  status?: AutoImportStatus;
  message?: string;
}

/** One changed time inside a 'vessel_schedule' notification (old/new as dd/mm/yyyy HH:MM) */
export interface VesselTimeChange {
  kind: NotificationKind;
  label: string;
  old: string;
  new: string;
}

export interface AppNotification {
  id: number;
  collection_id: number | null;
  kind: NotificationKind;
  /** Vietnamese fallback text; the UI builds a localized one from kind + detail */
  title: string;
  old_value: string;
  new_value: string;
  detail: {
    site_id?: string; vessel?: string; voyage?: string; container?: string; event_type?: string; bookings?: string[];
    changes?: VesselTimeChange[];
    // booking_cutoff
    hours?: number; cutoff?: string; booking_no?: string; vessel_name?: string; count?: number;
    // morning_brief
    date?: string; today?: number; late?: number; tomorrow?: number; vessels_today?: number; items?: BriefItem[];
    collections?: { name: string; today: number; late: number; tomorrow: number }[];
    photo_id?: number;
    subject?: string; warnings?: FuelWarning[];
    // booking_auto_import (count = bookings added)
    skipped_count?: number; imported?: AutoImportNoticeItem[]; skipped?: AutoImportNoticeItem[];
    // fleet_expiry (count = documents; expired = how many of them already expired)
    expired?: number; documents?: FleetDocument[];
    /** morning brief: open tickets per log, and Zalo chats waiting (null: Zalo not connected) */
    fuel?: Partial<Record<FuelProduct, { waiting: number; pending: number; review: number }>>;
    zalo?: { pending: number; unread: number } | null;
  };
  nav_tab: 'fuel' | 'urea' | 'vessel' | 'container' | 'booking' | 'fleet' | 'trucks' | 'drivers' | 'trailers' | null;
  nav_query: string | null;
  source: 'auto_sync' | 'manual';
  created_at: string;
  read: boolean;
}

// ---------------------------------------------------------------------------
// Auto import (booking PDFs saved into a watched folder)
// ---------------------------------------------------------------------------
export type AutoImportStatus = 'imported' | 'duplicate' | 'no_data' | 'error';

export interface AutoImportSettings {
  enabled: boolean;
  folder: string;
  /** the folder exists and can be read */
  folder_ok: boolean;
  collection_id: number | null;
  collection_ok: boolean;
  last_scan_at: string | null;
  last_result: { status: 'ok' | 'error'; imported: number; skipped: number; waiting: number; message: string } | null;
  /** When the folder is scanned: every `interval_minutes`, or at the fixed `times` (HH:MM, Vietnam time) */
  mode: AutoSyncMode;
  interval_minutes: number;
  times: string[];
  /** dd/mm/yyyy HH:MM:SS, null while switched off */
  next_scan_at: string | null;
}

export interface AutoImportSchedule {
  mode: AutoSyncMode;
  interval_minutes: number;
  times: string[];
}

export interface AutoImportFile {
  sha256: string;
  file_name: string;
  status: AutoImportStatus;
  collection_id: number | null;
  booking_id: number | null;
  booking_no: string;
  message: string;
  processed_at: string;
}

export interface AutoImportRunResult {
  status: 'ok' | 'error' | 'busy' | 'disabled';
  imported: AutoImportNoticeItem[];
  skipped: AutoImportNoticeItem[];
  waiting: number;
  message: string;
  settings: AutoImportSettings;
}

// ---------------------------------------------------------------------------
// Excel export templates
// ---------------------------------------------------------------------------
/** Whose saved export templates: a tab, or one of the fleet tab's three tables */
export type ExportTab = 'booking' | 'vessel' | 'container' | 'fleet_vehicle' | 'fleet_truck' | 'fleet_driver' | 'fleet_history' | 'fleet_trailer'
  | 'fleet_hitch' | 'fuel_log' | 'fuel_stats' | 'urea_log' | 'urea_stats';
export type ExportFill = 'header' | 'column';

// ---- Excel import (backend/app/services/excel_import.py) ----
export type ImportTab = 'booking' | 'vessel' | 'container' | 'fleet_vehicle' | 'fleet_truck' | 'fleet_driver' | 'fleet_trailer';
export type ImportMode = 'skip' | 'update' | 'overwrite';
export type ImportRowStatus = 'new' | 'update' | 'skip' | 'error';
export interface ImportPreviewRow {
  row_no: number;
  status: ImportRowStatus;
  data: Record<string, string | number>;
  errors: string[];
  warnings: string[];
  existing_id: number | null;
}
export interface ImportPreview {
  tab: ImportTab;
  sheets: string[];
  sheet: string;
  header_row: number;
  columns: { header: string; key: string | null; status: 'matched' | 'ignored' | 'unknown' | 'duplicate' }[];
  warnings: string[];
  mode: ImportMode;
  counts: Record<ImportRowStatus, number>;
  rows: ImportPreviewRow[];
}
export interface ImportCommitResult {
  created: number;
  updated: number;
  skipped: number;
  errors: { row_no: number; message: string }[];
}
export type PaletteColor = 'red' | 'orange' | 'yellow' | 'green' | 'teal' | 'blue' | 'purple' | 'pink' | 'gray';
/** A palette colour, or a custom one as '#RRGGBB' */
export type ExportColor = PaletteColor | `#${string}`;

/** One exported column: its key in the row, the header written (blank = the table's label), colour and fill */
export interface ExportColumn {
  key: string;
  header: string;
  color: ExportColor | null;
  fill: ExportFill;
}

export interface ExportTemplate {
  id: number;
  tab: ExportTab;
  name: string;
  /** File name pattern; {date} and {collection} are filled in */
  filename: string;
  columns: ExportColumn[];
  created_at: string;
  updated_at: string;
}

export interface NotificationSettings {
  kinds: NotificationKind[];
  os_enabled: boolean;
  all_kinds: NotificationKind[];
  /** 'HH:MM' of the morning brief */
  brief_time: string;
}

// ---------------------------------------------------------------------------
// Fleet (trucks, drivers, who drives which truck)
// ---------------------------------------------------------------------------
/** ready / active run (a driver can be on it, a trailer hitched); the rest stop it. not_ready is also what expired
 *  papers (đăng ký, đăng kiểm, bảo hiểm) force: see `status_forced`. */
export const VEHICLE_STATUSES = ['ready', 'active', 'not_ready', 'broken', 'maintenance', 'inactive'] as const;
export type VehicleStatus = typeof VEHICLE_STATUSES[number];
/** not_ready is also what an expired licence forces (see `status_forced`) */
export const DRIVER_STATUSES = ['active', 'not_ready', 'leave', 'left'] as const;
export type DriverStatus = typeof DRIVER_STATUSES[number];
/** primary: the driver on their home truck; temporary: on another truck while theirs cannot run */
/** tractor: đầu kéo (pulls a trailer); truck: xe tải (carries its own load, never a trailer). Set when made. */
export const VEHICLE_CATEGORIES = ['tractor', 'truck'] as const;
export type VehicleCategory = typeof VEHICLE_CATEGORIES[number];

export interface FleetVehicle {
  id: number;
  plate: string;
  category: VehicleCategory;
  /** tractors only ('' on a truck) */
  trailer_plate: string;
  vehicle_type: string;
  /** trucks: loại thùng (e.g. "Thùng kín") and tải trọng (free text, e.g. "8 tấn") */
  body_type: string;
  payload: string;
  /** trucks: khối lượng toàn bộ in kg from the đăng kiểm (0 = not entered); decides which licence classes may drive it */
  gross_weight: number;
  /** 'YYYY-MM-DD' or '' (đăng ký, đăng kiểm, bảo hiểm) */
  ownership_expiry: string;
  registration_expiry: string;
  insurance_expiry: string;
  status: VehicleStatus;
  /** 1: the paper lock put it in not_ready (it goes back to ready once renewed) */
  status_forced: number;
  note: string;
  /** stored photo name ('' = none); see fleetPhotoUrl */
  photo: string;
  /** scans of its papers (stored image names, '' = none) */
  registration_front: string;
  registration_back: string;
  insurance_front: string;
  insurance_back: string;
  ownership_front: string;
  ownership_back: string;
  created_at: string;
  updated_at: string;
  /** tractors: the trailer it pulls now (null = none) */
  trailer: { id: number; plate: string; status: TrailerStatus; since: string } | null;
  /** its own status while a hitched trailer that cannot run holds it in not_ready ('' = not held); it gets it back
   *  when the trailer comes off or runs again */
  trailer_hold_status: VehicleStatus | '';
  /** who drives it now (a driver drives at most one truck, a truck has at most one driver) */
  current_driver: { id: number; name: string; phone: string; photo: string; since: string; reason: string;
    /** their bằng lái (hạng, số, hạn 'YYYY-MM-DD'), to flag a driver whose licence may not drive this truck */
    license_class: string; license_no?: string; license_expiry?: string } | null;
}

export interface FleetDriver {
  id: number;
  name: string;
  phone: string;
  id_number: string;
  license_no: string;
  license_class: string;
  license_expiry: string;
  status: DriverStatus;
  /** 1: an expired licence put them in not_ready (back to active once renewed) */
  status_forced: number;
  note: string;
  /** stored photo name ('' = none); see fleetPhotoUrl */
  photo: string;
  created_at: string;
  updated_at: string;
  /** scans of the driver's papers (stored image names, '' = none); see fleetPhotoUrl */
  license_front: string;
  license_back: string;
  id_front: string;
  id_back: string;
  current_vehicle: {
    id: number; plate: string; trailer_plate: string; photo: string; category: VehicleCategory; since: string; reason: string;
    /** trucks: what the licence rules look at */
    payload?: string; gross_weight?: number;
  } | null;
}

export interface FleetAssignment {
  id: number;
  driver_id: number | null;
  vehicle_id: number | null;
  driver_name: string;
  vehicle_plate: string;
  reason: string;
  started_at: string;
  ended_at: string | null;
  end_reason: string;
}

export const DRIVER_DOCUMENTS = ['license_front', 'license_back', 'id_front', 'id_back'] as const;
export type DriverDocument = typeof DRIVER_DOCUMENTS[number];
/** A truck's papers: đăng kiểm (registration), bảo hiểm (insurance), giấy đăng ký xe (ownership, if any) */
export const VEHICLE_DOCUMENTS = ['registration_front', 'registration_back', 'insurance_front', 'insurance_back',
  'ownership_front', 'ownership_back'] as const;
export type VehicleDocument = typeof VEHICLE_DOCUMENTS[number];
export type FleetDocumentImage = DriverDocument | VehicleDocument;
export type FleetDocumentKind = 'ownership' | 'registration' | 'insurance' | 'license' | 'trailer_ownership' | 'trailer_registration'
  | 'trailer_insurance';
export interface FleetDocument {
  kind: FleetDocumentKind;
  label: string;
  entity: 'vehicle' | 'driver' | 'trailer';
  entity_id: number;
  subject: string;
  /** 'YYYY-MM-DD' from /fleet/expiring, 'dd/mm/YYYY' inside a notification */
  expiry: string;
  days_left: number;
  /** the app tab listing it (a truck's papers: 'trucks') */
  tab?: 'fleet' | 'trucks' | 'drivers' | 'trailers';
}

export interface VehicleStatusResult {
  vehicle_id: number;
  status: VehicleStatus;
  moved_driver: { id: number; name: string; to_vehicle_id: number | null; to_plate: string } | null;
}

export interface FleetHistoryPage {
  items: FleetAssignment[];
  total: number;
}

/** A truck / driver in the trash: its stored row plus when it goes for good. */
export interface FleetTrashFields { id: number; deleted_at: string; purge_at: string; days_left: number }
export interface FleetTrashedVehicle extends FleetTrashFields {
  plate: string; category: VehicleCategory; trailer_plate: string; vehicle_type: string; body_type: string; payload: string;
  status: VehicleStatus; photo: string; note: string;
}
export interface FleetTrashedDriver extends FleetTrashFields {
  name: string; phone: string; license_no: string; license_class: string; status: DriverStatus; photo: string; note: string;
}
export interface FleetTrashedTrailer extends FleetTrashFields {
  plate: string; trailer_type: string; chassis_no: string; status: TrailerStatus; photo: string; note: string;
}

// Trailers (rơ moóc) and which tractor pulls which
export type TrailerStatus = VehicleStatus;
export interface FleetTrailer {
  id: number;
  plate: string;
  /** e.g. "Sàn 40'", "Xương 20'" */
  trailer_type: string;
  chassis_no: string;
  /** free text, e.g. "32 tấn" */
  payload: string;
  /** 'YYYY' or '' */
  year: string;
  /** 'YYYY-MM-DD' or '' (đăng ký, đăng kiểm, bảo hiểm) */
  ownership_expiry: string;
  registration_expiry: string;
  insurance_expiry: string;
  status: TrailerStatus;
  /** 1: the paper lock put it in not_ready */
  status_forced: number;
  note: string;
  /** stored photo name ('' = none); see fleetPhotoUrl */
  photo: string;
  /** scans of its papers, like a truck's: đăng kiểm, bảo hiểm, giấy đăng ký (stored image names, '' = none) */
  registration_front: string;
  registration_back: string;
  insurance_front: string;
  insurance_back: string;
  ownership_front: string;
  ownership_back: string;
  created_at: string;
  updated_at: string;
  /** the tractor pulling it now, with that tractor's current driver */
  vehicle: { id: number; plate: string; status: VehicleStatus; photo: string; driver_name: string; since: string; reason: string } | null;
}
export interface FleetHitch {
  id: number;
  trailer_id: number | null;
  vehicle_id: number | null;
  trailer_plate: string;
  vehicle_plate: string;
  reason: string;
  started_at: string;
  ended_at: string | null;
  end_reason: string;
}
export interface FleetHitchPage { items: FleetHitch[]; total: number }
/** A tractor after "Ghép rơ moóc" / "Tháo rơ moóc". */
export interface VehicleTrailerResult extends FleetVehicle {
  /** the trailer taken off the tractor ('' = none) */
  replaced: string;
  /** the tractor the trailer came off ('' = none) */
  from_plate: string;
}

export interface HitchResult extends FleetTrailer {
  /** the trailer taken off the tractor ('' = none) */
  replaced: string;
  /** the tractor the trailer came off ('' = none) */
  from_plate: string;
}

// ---------------------------------------------------------------------------
// Fuel log (sổ đổ dầu): reports read from watched Zalo chats or typed by hand
// ---------------------------------------------------------------------------
export type FuelWarning = 'missing_liters' | 'missing_ticket' | 'missing_plate' | 'missing_odo' | 'unknown_plate'
  | 'odo_backwards' | 'duplicate_ticket' | 'recalled' | 'unusual_consumption' | 'liters_mismatch' | 'odo_mismatch'
  | 'guard_late';
/** which log a row is in: the "Đổ dầu" tab or the "Đổ urê" tab */
export type FuelProduct = 'diesel' | 'urea';
export type FuelStatus = 'new' | 'confirmed' | 'dismissed';
/** waiting = the dispatcher's ticket is in, the guard has not reported the fill yet */
export type FuelStage = 'waiting' | 'filled';
export type FuelProofSlot = 'ticket' | 'plate' | 'pump' | 'odo';
/** The photo standing for one slot of a fill's proof, with what was read from it */
export interface FuelProofPhoto {
  message_id: number;
  media_url: string;
  archive_status: ZaloArchiveStatus | '';
  /** ticket | form | plate | pump | odometer */
  kind: string;
  plate: string;
  liters: number | null;
  ticket_no: string;
  odo: number | null;
}
export type FuelProof = Partial<Record<FuelProofSlot, FuelProofPhoto>> & {
  /** a typed message that is part of the row */
  text?: number;
};
export type FuelRole = 'manager' | 'dispatcher' | 'guard';
export interface FuelReconciliation {
  app_kind?: 'new' | 'old' | 'unknown' | '';
  issuer?: string;
  issuer_role?: FuelRole | '';
  guard_name?: string;
  state: 'waiting' | 'review' | 'matched';
  counts: Record<FuelRole, number>;
  missing: string[];
  issues: string[];
  guard_sent_at: string;
  issued_at: string;
  issued_liters: number | null;
  ticket_liters?: number | null;
  full_tank?: boolean;
  actual_at: string;
  actual_liters: number | null;
  actual_odo: number | null;
}
export interface FuelPhotoLabel {
  role: FuelRole;
  slot: FuelProofSlot;
  remember: boolean;
  attach_ticket: string;
  fields: Partial<Pick<FuelPhotoRead, 'app_kind' | 'plate' | 'liters' | 'odo' | 'ticket_no' | 'at'>>;
}
export interface FuelEntry {
  product?: FuelProduct;
  manual_created_at?: string;
  id: number;
  message_id: number | null;
  thread_id: string;
  thread_name: string;
  sender_name: string;
  /** Vietnam wall clock, 'YYYY-MM-DD HH:MM:SS' */
  fuel_at: string;
  /** litres actually pumped: totals and L/100km use this */
  liters: number | null;
  /** litres the ticket allowed, when known ("phiếu 300 l, đổ 190 đầy") */
  ticket_liters?: number | null;
  /** the guard (or the reviewer) said the tank was full before the ticket's litres ran out */
  full_tank?: boolean;
  /** pumped − ticket litres (negative: less than the ticket) */
  liters_diff?: number | null;
  ticket_no: string;
  /** as typed */
  plate: string;
  odo: number | null;
  raw_text: string;
  note: string;
  /** zalo = typed in a chat, zalo_photo = read from a run of photos */
  source: 'zalo' | 'zalo_photo' | 'manual';
  status: FuelStatus;
  deleted_at?: string;
  expires_at?: string | null;
  has_photos?: boolean;
  /** the Zalo messages it was read from (zalo_messages ids), oldest first */
  evidence: number[];
  vehicle_id: number | null;
  /** the fleet truck it matched ('' = none) */
  vehicle_plate: string;
  /** the matched plate, or the typed one */
  truck: string;
  prev_odo: number | null;
  interval_km: number | null;
  l_per_100km: number | null;
  warnings: FuelWarning[];
  needs_review: boolean;
  proof: FuelProof;
  stage: FuelStage;
  reconciliation?: FuelReconciliation;
  /** 'tractor' (đầu kéo) | 'truck' (xe tải) | '' (not in the fleet) */
  vehicle_category: string;
  /** VND, approved fills with a price in effect only (else null): price per litre before VAT, VAT %, cost before
   * VAT, the VAT, cost with VAT, each fill rounded to whole đồng (backend core/fuel_prices.py) */
  unit_price?: number | null;
  vat_rate?: number | null;
  cost_net?: number | null;
  cost_vat?: number | null;
  cost_total?: number | null;
}
export type FuelView = 'all' | 'waiting' | 'pending' | 'review' | 'confirmed' | 'dismissed';
export interface FuelFilters {
  product?: FuelProduct;
  manual?: string;
  role?: string;
  date_from?: string;
  date_to?: string;
  truck?: string;
  sender?: string;
  q?: string;
}
export interface FuelEntriesResponse {
  items: FuelEntry[];
  confirmed_items?: FuelEntry[];
  counts: Record<FuelView, number>;
  filter_options?: { trucks: string[]; senders: string[] };
  /** the period's fills (tickets still waiting and dismissed rows left out) */
  totals?: { fills: number; liters: number; trucks: number } & Partial<FuelCostTotals>;
  /** photos of watched chats: being read, read and waiting for their run to end, unreadable */
  photos?: { reading: number; waiting: number; unread: number };
}
export interface FuelPhotoRead {
  app_kind?: 'new' | 'old' | 'unknown';
  kind?: string;
  plate?: string;
  liters?: number | null;
  ticket_no?: string;
  odo?: number | null;
  at?: string;
}
/** One message a fuel row was read from */
export interface FuelEvidence {
  id: number;
  account_uid: string;
  thread_id: string;
  sender_name: string;
  msg_type: string;
  content: string;
  media_url: string;
  created_at: string;
  recalled_at: string;
  /** '' when the photo is not in the Zalo archive */
  archive_status: ZaloArchiveStatus | '';
  photo_status: string;
  /** 'ocr' | 'gemini' | '' */
  engine: string;
  error: string;
  read: FuelPhotoRead;
  kind_label: string;
  role?: FuelRole | '';
  slot?: FuelProofSlot | '';
  saved?: boolean;
  thread_name?: string;
  source_available?: boolean;
}
/** A chat message "Thêm ảnh từ chat" can add to a fuel ticket. */
export interface FuelAttachCandidate {
  id: number;
  account_uid: string;
  thread_id: string;
  sender_name: string;
  direction: string;
  msg_type: 'image' | 'text';
  content: string;
  media_url: string;
  created_at: string;
  archive_status: ZaloArchiveStatus | '';
}
export interface FuelStatRow extends Partial<FuelCostTotals> {
  truck: string;
  /** 'YYYY-MM'; '' on a whole-range line */
  month: string;
  fills: number;
  liters: number;
  km: number;
  l_per_100km: number | null;
  odo_min?: number | null;
  odo_max?: number | null;
}
/** VND sums of the fills' rounded costs (null: no fill has a price); `unpriced`: fills with litres but no price */
export interface FuelCostTotals {
  cost_net: number | null;
  cost_vat: number | null;
  cost_total: number | null;
  unpriced: number;
  /** VND with VAT per km, over the fills that have both an interval and a price (null: none) */
  cost_per_km?: number | null;
}
/** a price per litre before VAT, from `effective_from` until the next one */
export interface FuelPrice {
  id: number;
  product: FuelProduct;
  effective_from: string;
  price: number;
  vat_rate: number;
  price_with_vat: number;
  note: string;
  updated_at: string;
}
export interface FuelPriceInput {
  effective_from: string;
  price: string | number;
  vat_rate?: string | number;
  note?: string;
}
export interface FuelStats {
  by_month: FuelStatRow[];
  by_truck: FuelStatRow[];
  total: FuelStatRow;
}
export interface FuelWatchedThread {
  thread_id: string;
  display_name: string;
  thread_type: string;
  avatar: string;
}
export interface FuelEntryInput {
  /** changing it moves the row to the other log */
  product?: FuelProduct;
  fuel_at?: string;
  liters?: number | string | null;
  ticket_no?: string;
  plate?: string;
  odo?: number | string | null;
  note?: string;
  ticket_liters?: number | string | null;
  full_tank?: boolean;
}
