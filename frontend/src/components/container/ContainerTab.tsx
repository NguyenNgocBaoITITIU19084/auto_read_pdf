import React, { useState, useEffect, useMemo, useRef, useCallback } from 'react';
import {
  Box, Search, RefreshCw, Trash2, FileSpreadsheet, Eye, Copy, BookmarkCheck,
  SlidersHorizontal, BookmarkPlus, BookmarkMinus, Filter, ClipboardCopy, FolderInput, RotateCw, ArchiveRestore, ScanLine,
  Loader2,
} from 'lucide-react';
import { TableRefreshBar } from '../common/TableRefreshBar';
import { useApp } from '../../context/AppContext';
import { useToastActions } from '../../context/ToastContext';
import { useConfirm } from '../../hooks/useConfirm';
import { useRowSelection } from '../../hooks/useRowSelection';
import { ContainerInfo, ContainerWatchlist, ContainerWatchlistBatchItem, PageResult, ContainerPageResult, TableQuery } from '../../types';
import {
  getContainers, getContainersPage, getContainerIds, getContainersByIds, getContainerLineOpers, searchContainersApi, deleteContainer, deleteContainersBatch, clearContainers,
  addContainerWatchlist, getContainerWatchlist, deleteContainerWatchlist,
  addContainerWatchlistBatch, removeContainerWatchlistBatch, resyncContainersApi,
  containerTrashApi, getSpItcCaptchaApi, SpItcCaptchaResponse, saveContainerResultsApi,
} from '../../services/api';
import { LookupResultsModal, LookupResultItem, NO_LOOKUP_ITEMS } from '../common/LookupResultsModal';
import { formatEportDate } from '../../utils/vessel';
import { tf } from '../../services/i18nFormat';
import { ImportButton, ImportModal } from '../common/ImportModal';
import { ExportModal } from '../common/ExportModal';
import { CaptchaCountdown } from './CaptchaCountdown';
import { recallSpItcCaptcha, rememberSpItcCaptcha } from './spItcCaptchaMemory';
import { ColumnConfigModal, ColumnDef } from '../common/ColumnConfigModal';
import { BulkActionBar, BulkAction } from '../common/BulkActionBar';
import { RowContextMenu, MenuGroup, bulkMenuItems, useRowContextMenu } from '../common/RowContextMenu';
import { MoveToCollectionModal } from '../common/MoveToCollectionModal';
import { TRASH_KEEP_DAYS } from '../common/TrashModal';
import { ContainerTrashModal } from './ContainerTrashModal';
import { ContainerDetailModal } from './ContainerDetailModal';
import { ContainerImageModal, ContainerLookupResult } from './ContainerImageModal';
import { useContainerImageQueue } from '../../context/ContainerImageQueueContext';
import { extractClipboardFiles, isEditableTarget, isImageFile } from '../booking/clipboard';
import { ContainerWatchlistModal } from './ContainerWatchlistModal';
import { ContainerRow } from './ContainerRow';
import { ResizableTh } from '../common/ResizableTh';
import { ColumnValueFilter } from '../common/ColumnValueFilter';
import { useTableSort } from '../../hooks/useTableSort';
import { ColumnMigration, useColumnSettings } from '../../hooks/useColumnSettings';
import { Tooltip } from '../common/Tooltip';
import { formatRowForCopy, copyTextToClipboard } from '../../utils/formatters';
import { Pagination } from '../common/Pagination';
import { TableSkeleton } from '../common/TableSkeleton';
import { useServerTable, LoadMode } from '../../hooks/useServerTable';
import { useDebouncedValue } from '../../hooks/useDebouncedValue';
import { useVirtualRows } from '../../hooks/useVirtualRows';
import {
  useStableCallback, useAutoRefresh, watchlistSignature, rowsToTSV, errorMessage,
} from '../vessel/tableHelpers';
import { getCustomsStatus, getImdgInfo, sanitizeDisplayValue } from './customs';

interface ContainerTabProps {
  initialSearchQuery?: string;
}

/** v2: merge "Trạng thái thông quan" + "Giám sát HQ" into "Tình trạng thông quan". */
const COLUMN_MIGRATION: ColumnMigration = {
  version: 2,
  replace: { custom_clearance_status: 'customs_status' },
  hide: ['cust'],
};

const getRowId = (r: ContainerInfo) => r.id;
const norm = (s?: string | null) => (s || '').trim().toUpperCase();

const previewList = (items: string[], max = 5) =>
  items.length > max ? `${items.slice(0, max).join(', ')}, … (+${items.length - max})` : items.join(', ');

/** Value used for export / TSV copy (merged customs, IMDG link, no raw HTML). */
const getContainerExportValue = (row: ContainerInfo, key: string): unknown => {
  if (key === 'customs_status') return getCustomsStatus(row);
  if (key === 'haz') {
    const { text, url } = getImdgInfo(row);
    return text || url;
  }
  const v = row[key];
  return v === undefined || v === null ? v : sanitizeDisplayValue(v);
};

const toExportRow = (row: ContainerInfo): ContainerInfo => ({
  ...row,
  customs_status: getCustomsStatus(row),
  haz: String(getContainerExportValue(row, 'haz') || ''),
});

const pickRaw = (row: Record<string, any>, ...keys: string[]): string => {
  for (const k of keys) {
    const v = row?.[k];
    if (v !== undefined && v !== null && String(v).trim() !== '' && String(v) !== 'null') return String(v).trim();
  }
  return '';
};

export const ContainerTab: React.FC<ContainerTabProps> = ({ initialSearchQuery }) => {
  const { t, activeCollection, autoSyncEnabled, autoSyncStatus } = useApp();
  const { addToast } = useToastActions();
  const confirm = useConfirm();
  const [querying, setQuerying] = useState(false);
  // ePort results waiting in the popup: nothing is saved until the user adds them
  const [lookupItems, setLookupItems] = useState<LookupResultItem[] | null>(null);
  const [bulkBusy, setBulkBusy] = useState<string | null>(null);

  // Filter by event type
  const [eventTypeFilter, setEventTypeFilter] = useState<string>('ALL');

  // Search in database
  const [searchQuery, setSearchQuery] = useState(initialSearchQuery || '');
  const [searchField, setSearchField] = useState('all');

  useEffect(() => {
    if (initialSearchQuery !== undefined) {
      setSearchQuery(initialSearchQuery);
    }
  }, [initialSearchQuery]);

  const [siteId, setSiteId] = useState<string>(() => localStorage.getItem('last_container_site_id') || 'CTL');
  // Manual SP-ITC searches one container per code: the ones left are kept across tab switches
  const [containerNosInput, setContainerNosInput] = useState(() => recallSpItcCaptcha().pendingContainers);
  const [isSearchByInYard, setIsSearchByInYard] = useState<boolean>(() => localStorage.getItem('last_container_is_in_yard') === 'true');
  const [isSearchByBatch, setIsSearchByBatch] = useState<boolean>(() => localStorage.getItem('last_container_is_batch') === 'true');

  // SP-ITC captcha state: auto (OCR) vs manual
  const [captchaMode, setCaptchaMode] = useState<'auto' | 'manual'>(() => {
    return (localStorage.getItem('itc_captcha_mode') as 'auto' | 'manual') || 'auto';
  });
  // Starts from the captcha shown before the tab was left, while it is still valid (no new SP-ITC request)
  const [manualCaptcha, setManualCaptcha] = useState<SpItcCaptchaResponse | null>(() => recallSpItcCaptcha().captcha);
  // Date.now() ms when the shown captcha expires (from its expires_in), null when unknown
  const [captchaExpiresAt, setCaptchaExpiresAt] = useState<number | null>(() => recallSpItcCaptcha().expiresAt);
  const [captchaInput, setCaptchaInput] = useState(() => recallSpItcCaptcha().code);
  useEffect(() => {
    rememberSpItcCaptcha({ captcha: manualCaptcha, expiresAt: captchaExpiresAt, code: captchaInput });
  }, [manualCaptcha, captchaExpiresAt, captchaInput]);
  useEffect(() => {
    // while a manual multi-container search is under way, edits to the list are what comes back after a tab switch
    if (recallSpItcCaptcha().pendingContainers) rememberSpItcCaptcha({ pendingContainers: containerNosInput });
  }, [containerNosInput]);
  const [loadingCaptcha, setLoadingCaptcha] = useState(false);
  // A failed captcha fetch is not retried on its own (that looped thousands of times a minute): the user presses ⟳
  const [captchaFailed, setCaptchaFailed] = useState(false);

  const [selectedContainer, setSelectedContainer] = useState<ContainerInfo | null>(null);
  const [isWatchlistOpen, setIsWatchlistOpen] = useState(false);
  const [isImageOcrOpen, setIsImageOcrOpen] = useState(false);
  const imageQueue = useContainerImageQueue();
  const enqueueContainerImages = imageQueue.enqueue;
  const [watchlist, setWatchlist] = useState<ContainerWatchlist[]>([]);
  const [isExportOpen, setIsExportOpen] = useState(false);
  const [isImportOpen, setIsImportOpen] = useState(false);
  const [exportScope, setExportScope] = useState<'all' | 'selected'>('all');
  const [exportRows, setExportRows] = useState<ContainerInfo[]>([]);
  const [isMoveOpen, setIsMoveOpen] = useState(false);
  const [isTrashOpen, setIsTrashOpen] = useState(false);
  const [trashCount, setTrashCount] = useState(0);
  const [isColumnConfigOpen, setIsColumnConfigOpen] = useState(false);

  const defaultColumns: ColumnDef[] = useMemo(() => [
    { key: "site_id", label: t.container.columns["site_id"], visible: true },
    { key: "containerno", label: t.container.columns["containerno"], visible: true },
    { key: "event_type", label: t.container.columns["event_type"], visible: true },
    { key: "event_time", label: t.container.columns["event_time"], visible: true },
    { key: "in_yard", label: t.container.columns["in_yard"], visible: false },
    { key: "fel", label: t.container.columns["fel"], visible: true },
    { key: "iso", label: t.container.columns["iso"], visible: true },
    { key: "gross", label: t.container.columns["gross"], visible: true },
    { key: "container_gross", label: t.container.columns["container_gross"], visible: false },
    { key: "tare_wt", label: t.container.columns["tare_wt"], visible: false },
    { key: "manifest_wt", label: t.container.columns["manifest_wt"], visible: false },
    { key: "gate_wt", label: t.container.columns["gate_wt"], visible: false },
    { key: "gate_gross_wt", label: t.container.columns["gate_gross_wt"], visible: false },
    { key: "certified_weight", label: t.container.columns["certified_weight"], visible: false },
    { key: "vgm", label: t.container.columns["vgm"], visible: true },
    { key: "category", label: t.container.columns["category"], visible: false },
    { key: "cust", label: t.container.columns["cust"], visible: false },
    { key: "location", label: t.container.columns["location"], visible: true },
    { key: "stack", label: t.container.columns["stack"], visible: false },
    { key: "temp", label: t.container.columns["temp"], visible: false },
    { key: "haz", label: t.container.columns["haz"], visible: false },
    { key: "load_to_vessel", label: t.container.columns["load_to_vessel"], visible: false },
    { key: "vessel_cutoff", label: t.container.columns["vessel_cutoff"], visible: false },
    { key: "gate_open_ts", label: t.container.columns["gate_open_ts"], visible: true },
    { key: "pod_destination", label: t.container.columns["pod_destination"], visible: false },
    { key: "truck_vessel", label: t.container.columns["truck_vessel"], visible: true },
    { key: "trans_in", label: t.container.columns["trans_in"], visible: false },
    { key: "trans_out", label: t.container.columns["trans_out"], visible: false },
    { key: "cont_in_ts", label: t.container.columns["cont_in_ts"], visible: false },
    { key: "cont_out_ts", label: t.container.columns["cont_out_ts"], visible: false },
    { key: "line_oper", label: t.container.columns["line_oper"], visible: true },
    { key: "im_exp", label: t.container.columns["im_exp"], visible: true },
    { key: "bill_book", label: t.container.columns["bill_book"], visible: true },
    { key: "cust_approval_date", label: t.container.columns["cust_approval_date"], visible: false },
    { key: "customs_status", label: t.container.columns["customs_status"], visible: true },
    { key: "custom_clearance_status", label: t.container.columns["custom_clearance_status"], visible: false },
    { key: "infras_fee_status", label: t.container.columns["infras_fee_status"], visible: true },
    { key: "item_seal_no", label: t.container.columns["item_seal_no"], visible: true },
    { key: "note", label: t.container.columns["note"], visible: true },
    { key: "item_key", label: t.container.columns["item_key"], visible: false },
    { key: "queried_at", label: t.container.columns["queried_at"], visible: true },
  ], [t]);

  const defaultWidths = useMemo(() => ({
    "site_id": 95,
    "containerno": 130,
    "event_type": 130,
    "event_time": 140,
    "in_yard": 95,
    "fel": 85,
    "iso": 95,
    "gross": 105,
    "container_gross": 115,
    "tare_wt": 100,
    "manifest_wt": 105,
    "gate_wt": 100,
    "gate_gross_wt": 115,
    "certified_weight": 110,
    "vgm": 95,
    "category": 105,
    "cust": 95,
    "location": 115,
    "stack": 95,
    "temp": 95,
    "haz": 110,
    "load_to_vessel": 110,
    "vessel_cutoff": 140,
    "gate_open_ts": 140,
    "pod_destination": 115,
    "truck_vessel": 140,
    "trans_in": 140,
    "trans_out": 140,
    "cont_in_ts": 140,
    "cont_out_ts": 140,
    "line_oper": 115,
    "im_exp": 100,
    "bill_book": 125,
    "cust_approval_date": 140,
    "customs_status": 165,
    "custom_clearance_status": 120,
    "infras_fee_status": 115,
    "item_seal_no": 105,
    "note": 180,
    "item_key": 115,
    "queried_at": 140,
  }), []);

  const { columns, setColumns, resetColumns, columnWidths, startResize } = useColumnSettings({
    storageKey: 'container_table',
    defaultColumns,
    defaultWidths,
    migration: COLUMN_MIGRATION,
  });

  useEffect(() => {
    setColumns((prev) =>
      prev.map((c) => {
        const def = defaultColumns.find((d) => d.key === c.key);
        const defLabel = def ? def.label : c.key;
        return {
          ...c,
          defaultLabel: defLabel,
          label: c.customLabel !== undefined && c.customLabel !== '' ? c.customLabel : defLabel,
        };
      })
    );
  }, [t, defaultColumns, setColumns]);

  const visibleColumns = useMemo(() => columns.filter((c) => c.visible), [columns]);

  const getColLabel = (key: string, fallback: string) => {
    const col = columns.find((c) => c.key === key);
    return col?.label || fallback;
  };

  // ---------------------------------------------------------------------------
  // Data loading (server-paged table + separate watchlist load)
  // ---------------------------------------------------------------------------
  const debouncedQuery = useDebouncedValue(searchQuery, 300);
  // Column sort (server side; default newest lookup first) and the line operator column filter
  const { sort, toggleSort, sortDirOf } = useTableSort('container_sort');
  const [valueFilter, setValueFilter] = useState<string[]>([]);
  const tableQuery = useMemo<TableQuery>(
    () => ({
      search_query: debouncedQuery,
      search_field: searchField,
      event_type: eventTypeFilter === 'ALL' ? undefined : eventTypeFilter,
      sort_by: sort?.key,
      sort_dir: sort?.dir,
      carriers: valueFilter,
    }),
    [debouncedQuery, searchField, eventTypeFilter, sort, valueFilter]
  );

  const table = useServerTable<ContainerInfo, ContainerPageResult>({
    enabled: !!activeCollection,
    queryKey: JSON.stringify([activeCollection?.id, tableQuery]),
    // Searching / filtering keeps the rows on screen until the new ones arrive; only a new collection shows the skeleton
    resetKey: String(activeCollection?.id ?? ''),
    pageSizeStorageKey: 'container_page_size',
    fetchPage: (limit, offset) => getContainersPage(activeCollection!.id, limit, offset, tableQuery),
    onError: (e) => addToast(errorMessage(e, t.common.error), 'error'),
  });
  const { rows: pageRows, total, loading, refreshing, currentPage, setCurrentPage, pageSize, setPageSize } = table;

  const watchSigRef = useRef('');
  const loadWatchlist = useStableCallback(async () => {
    if (!activeCollection) return;
    try {
      const data = await getContainerWatchlist(activeCollection.id);
      const wsig = watchlistSignature(data);
      if (wsig !== watchSigRef.current) {
        watchSigRef.current = wsig;
        setWatchlist(data);
      }
    } catch (e) {
      console.error(e);
    }
  });

  /** 'loading' | 'refresh' | 'silent' — reloads the current page and the watchlist together. */
  const refreshTrashCount = useStableCallback(async () => {
    if (!activeCollection) return setTrashCount(0);
    try {
      setTrashCount(await containerTrashApi.count(activeCollection.id));
    } catch {
      /* the badge is only a hint */
    }
  });

  const loadData = useStableCallback(async (mode: LoadMode = 'refresh') => {
    await Promise.all([table.reload(mode), loadWatchlist(), refreshTrashCount()]);
  });

  useEffect(() => {
    void refreshTrashCount();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeCollection?.id]);

  // Another collection has other line operators
  useEffect(() => setValueFilter([]), [activeCollection?.id]);

  useEffect(() => {
    loadWatchlist();
  }, [activeCollection?.id, loadWatchlist]);

  const silentRefresh = useCallback(() => {
    loadData('silent');
  }, [loadData]);

  // Refetch when the scheduler finishes a run; 60s safety poll while auto-sync is on; paused when hidden.
  useAutoRefresh({
    enabled: autoSyncEnabled && !!activeCollection,
    lastRunAt: autoSyncStatus?.last_run_at,
    running: autoSyncStatus?.running,
    refresh: silentRefresh,
  });

  // Event counts from server result or fallback
  const eventCounts = useMemo(() => {
    return table.result?.event_type_counts || { ALL: total };
  }, [table.result?.event_type_counts, total]);

  // List of distinct event types found in data
  const availableEventTypes = useMemo(() => {
    const list = Object.keys(eventCounts).filter((k) => k !== 'ALL');
    const preferred = ['UNLOAD', 'INGATE', 'OUTGATE', 'STACKING', 'LOAD'];
    const sorted = [
      ...preferred.filter((p) => list.includes(p)),
      ...list.filter((l) => !preferred.includes(l))
    ];
    return sorted;
  }, [eventCounts]);

  const selection = useRowSelection(
    pageRows,
    getRowId,
    [activeCollection?.id, debouncedQuery, searchField, eventTypeFilter, valueFilter.join('\n')],
    { pruneMissing: false }
  );
  const selectedIdList = useMemo(() => Array.from(selection.selectedIds), [selection.selectedIds]);

  /** Selected rows even when they live on other pages. */
  const resolveSelectedRows = useCallback(async (): Promise<ContainerInfo[]> => {
    if (selection.selectedRows.length === selection.count) return selection.selectedRows;
    return getContainersByIds(selectedIdList);
  }, [selection.selectedRows, selection.count, selectedIdList]);

  const handleSelectAllResults = useCallback(async () => {
    if (!activeCollection) return;
    try {
      const ids = await getContainerIds(activeCollection.id, tableQuery);
      selection.selectIds(ids, true);
    } catch (e) {
      addToast(errorMessage(e, t.common.error), 'error');
    }
  }, [activeCollection, tableQuery, selection, addToast, t]);

  // Watchlist index: container_no -> entries (site/event checked on the few candidates)
  const watchlistIndex = useMemo(() => {
    const map = new Map<string, ContainerWatchlist[]>();
    watchlist.forEach((w) => {
      const no = norm(w.container_no);
      if (!no) return;
      const list = map.get(no);
      if (list) list.push(w);
      else map.set(no, [w]);
    });
    return map;
  }, [watchlist]);

  // Match a container item with watchlist strictly (by container_no, site_id, and event_type)
  const findWatchlistItem = useCallback((item: ContainerInfo): ContainerWatchlist | undefined => {
    const itemNo = norm(item?.containerno);
    if (!itemNo) return undefined;
    const candidates = watchlistIndex.get(itemNo);
    if (!candidates) return undefined;
    const itemSite = norm(item.site_id);
    const itemEvent = norm(item.event_type);
    return candidates.find((w) => {
      const wSite = norm(w.site_id);
      if (wSite && itemSite && wSite !== itemSite) return false;
      const wEvent = norm(w.event_type);
      if (wEvent && itemEvent && wEvent !== itemEvent) return false;
      return true;
    });
  }, [watchlistIndex]);

  // Toggle add/remove container from watchlist
  const handleToggleWatchlist = useStableCallback(async (item: ContainerInfo) => {
    if (!activeCollection) return;
    const cleanItemNo = norm(item.containerno);
    if (!cleanItemNo) {
      addToast('Không tìm thấy số Container hợp lệ', 'error');
      return;
    }
    const cleanSite = norm(item.site_id || siteId || localStorage.getItem('last_container_site_id') || 'CTL');
    const cleanEvent = norm(item.event_type);

    const matched = findWatchlistItem(item);
    try {
      if (matched) {
        await deleteContainerWatchlist(matched.id);
        setWatchlist((prev) => prev.filter((w) => w.id !== matched.id));
        addToast(`Đã xóa container ${cleanItemNo}${cleanEvent ? ` (${cleanEvent})` : ''} khỏi Watchlist!`, 'success');
      } else {
        await addContainerWatchlist(activeCollection.id, cleanSite, cleanItemNo, cleanEvent);
        addToast(`Đã thêm container ${cleanItemNo}${cleanEvent ? ` (${cleanEvent})` : ''} vào Watchlist!`, 'success');
        await loadWatchlist();
      }
    } catch (e: any) {
      addToast(errorMessage(e, t.common.error), 'error');
    }
  });

  // A reviewed container photo: look the number up on ePort (current terminal and options) and add it to the table
  const lookupFromImage = async (containerNo: string): Promise<ContainerLookupResult> => {
    if (!activeCollection) return { count: 0 };
    localStorage.setItem('last_container_site_id', siteId);
    const res = await searchContainersApi(activeCollection.id, siteId, containerNo, isSearchByInYard, isSearchByBatch);
    const count = Number(res?.count) || 0;
    if (count > 0) {
      selection.clear(); // re-queried rows get new ids (ON CONFLICT REPLACE)
      await loadData('refresh');
    }
    return { count, message: res?.message };
  };

  // Pasting a photo on this tab reads it as a container photo (App's global paste handler leaves it to us here)
  useEffect(() => {
    const onPaste = (e: ClipboardEvent) => {
      if (e.defaultPrevented) return;
      const images = extractClipboardFiles(e.clipboardData).filter(isImageFile);
      if (images.length === 0) return;
      if (isEditableTarget(e.target) && (e.clipboardData?.getData('text/plain') || '').trim() !== '') return;
      e.preventDefault();
      if (enqueueContainerImages(images) > 0) setIsImageOcrOpen(true);
    };
    window.addEventListener('paste', onPaste);
    return () => window.removeEventListener('paste', onPaste);
  }, [enqueueContainerImages]);

  const showCaptcha = useCallback((data: SpItcCaptchaResponse | null) => {
    setManualCaptcha(data);
    setCaptchaExpiresAt(data && data.expires_in ? Date.now() + data.expires_in * 1000 : null);
    setCaptchaInput('');
  }, []);

  // One captcha request at a time: each opens a new SP-ITC session, and the auto-load effect plus a click (or
  // React's dev double effects) used to fire two at once, the first one wasted
  const captchaInFlightRef = useRef(false);
  const loadManualCaptcha = useCallback(async () => {
    if (siteId !== 'ITC' || captchaMode !== 'manual' || captchaInFlightRef.current) return;
    captchaInFlightRef.current = true;
    setLoadingCaptcha(true);
    try {
      const data = await getSpItcCaptchaApi();
      showCaptcha(data);
      setCaptchaFailed(false);
    } catch (err: any) {
      showCaptcha(null);
      setCaptchaFailed(true);
      addToast(errorMessage(err, 'Không lấy được mã xác nhận SP-ITC'), 'error');
    } finally {
      captchaInFlightRef.current = false;
      setLoadingCaptcha(false);
    }
  }, [siteId, captchaMode, addToast, showCaptcha]);

  useEffect(() => {
    if (siteId === 'ITC' && captchaMode === 'manual' && !manualCaptcha && !loadingCaptcha && !captchaFailed) {
      loadManualCaptcha();
    }
  }, [siteId, captchaMode, manualCaptcha, loadingCaptcha, captchaFailed, loadManualCaptcha]);

  const handleQueryEport = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!activeCollection) return;
    if (!containerNosInput.trim()) {
      addToast('Vui lòng nhập danh sách số Container', 'error');
      return;
    }

    if (siteId === 'ITC' && captchaMode === 'manual' && !captchaInput.trim()) {
      addToast(t.container.captchaRequired, 'error');
      return;
    }
    if (siteId === 'ITC' && captchaMode === 'manual' && captchaExpiresAt !== null && Date.now() >= captchaExpiresAt) {
      // SP-ITC would refuse it anyway: show a new one instead of sending the old code
      addToast(t.container.captchaExpired, 'error');
      loadManualCaptcha();
      return;
    }

    const isManual = siteId === 'ITC' && captchaMode === 'manual';
    let nextCaptcha: SpItcCaptchaResponse | null = null;
    try {
      setQuerying(true);
      localStorage.setItem('last_container_site_id', siteId);
      const cleaned = containerNosInput
        .split(/[\s,\n]+/)
        .map((s) => s.trim().toUpperCase())
        .filter(Boolean)
        .join(',');

      const res = await searchContainersApi(
        activeCollection.id,
        siteId,
        cleaned,
        isSearchByInYard,
        isSearchByBatch,
        isManual ? captchaInput.trim() : undefined,
        isManual ? manualCaptcha?.session_id : undefined,
        { save: false },
      );
      const rows: Record<string, any>[] = Array.isArray(res?.items) ? res.items : [];
      if (rows.length > 0) {
        setLookupItems(rows.map(toContainerLookupItem));
      } else {
        addToast(res.message || 'Không tìm thấy thông tin container trên ePort', 'info');
      }
      // Manual SP-ITC: one container per typed code. The rest stay in the box with the next code to type.
      const remaining: string[] = isManual && Array.isArray(res.remaining) ? res.remaining : [];
      if (remaining.length === 0) rememberSpItcCaptcha({ pendingContainers: '' });
      if (remaining.length > 0) {
        setContainerNosInput(remaining.join(', ')); // one-line input: a newline would glue the numbers together
        rememberSpItcCaptcha({ pendingContainers: remaining.join(', ') });
        nextCaptcha = res.next_captcha || null;
        addToast(tf(t.container.captchaNext, { done: res.searched || '', count: remaining.length }), 'info');
      }
    } catch (e: any) {
      addToast(errorMessage(e, t.common.error), 'error');
    } finally {
      setQuerying(false);
      if (isManual) {
        // Every answer uses up the code, so show a new one (the next one SP-ITC handed out, else a fresh one)
        if (nextCaptcha) {
          showCaptcha(nextCaptcha);
        } else {
          loadManualCaptcha();
        }
      }
    }
  };

  const toContainerLookupItem = (row: Record<string, any>, idx: number): LookupResultItem => {
    const col = t.container.columns as Record<string, string>;
    const no = pickRaw(row, 'CONTAINERNO', 'containerno');
    const event = pickRaw(row, 'EVENT_TYPE', 'event_type');
    const time = pickRaw(row, 'EVENT_TIME', 'event_time');
    return {
      key: `${no}|${event}|${time}|${idx}`,
      title: no,
      tags: [event, pickRaw(row, 'SITE', 'SITE_ID', 'site_id') || siteId],
      raw: row,
      fields: [
        [col.event_time, formatEportDate(time)],
        [col.fel, pickRaw(row, 'FEL', 'fel')],
        [col.iso, pickRaw(row, 'ISO', 'iso')],
        [col.location, pickRaw(row, 'LOCATION', 'location')],
        [col.line_oper, pickRaw(row, 'LINE_OPER', 'line_oper')],
        [col.im_exp, pickRaw(row, 'IM_EXP', 'im_exp')],
        [col.bill_book, pickRaw(row, 'BILL_BOOK', 'bill_book')],
        [col.truck_vessel, pickRaw(row, 'TRUCK_VESSEL', 'truck_vessel')],
        [col.load_to_vessel, pickRaw(row, 'LOAD_TO_VESSEL', 'load_to_vessel')],
        [col.custom_clearance_status, pickRaw(row, 'CUSTOM_CLEARANCE_STATUS', 'custom_clearance_status')],
        [col.item_seal_no, pickRaw(row, 'ITEM_SEAL_NO', 'item_seal_no')],
        [col.note, pickRaw(row, 'NOTE', 'note')],
      ],
    };
  };

  const addLookupRows = async (rows: Record<string, any>[]) => {
    if (!activeCollection) return;
    await saveContainerResultsApi(activeCollection.id, rows);
    selection.clear(); // re-saved rows get new ids (ON CONFLICT REPLACE)
    await loadData('refresh');
  };

  const handleCopyRow = useStableCallback(async (item: ContainerInfo) => {
    const text = formatRowForCopy(
      { ...item, customs_status: getCustomsStatus(item), haz: getContainerExportValue(item, 'haz') },
      columns
    );
    const success = await copyTextToClipboard(text);
    addToast(success ? t.common.copySuccess : t.common.error, success ? 'success' : 'error');
  });

  const handleDelete = useStableCallback(async (id: number) => {
    const ok = await confirm({ title: t.container.deleteOneTitle, message: tf(t.container.trash.deleteConfirm, { days: TRASH_KEEP_DAYS }), danger: true });
    if (!ok) return;
    try {
      await deleteContainer(id);
      addToast(tf(t.container.trash.deleteSuccess, { count: 1 }), 'success');
      selection.selectIds([id], false);
      await loadData('refresh');
    } catch (e: any) {
      addToast(errorMessage(e, t.common.error), 'error');
    }
  });

  const handleClearAll = async () => {
    if (!activeCollection) return;
    const ok = await confirm({ title: t.container.clearAllTitle, message: tf(t.container.trash.clearConfirm, { days: TRASH_KEEP_DAYS }), danger: true });
    if (!ok) return;
    try {
      const cleared = await clearContainers(activeCollection.id);
      addToast(tf(t.container.trash.deleteSuccess, { count: cleared }), 'success');
      selection.clear();
      await loadData('refresh');
    } catch (e: any) {
      addToast(errorMessage(e, t.common.error), 'error');
    }
  };

  // ---------------------------------------------------------------------------
  // Bulk actions
  // ---------------------------------------------------------------------------
  const runBulk = async (key: string, fn: () => Promise<void>) => {
    if (bulkBusy) return;
    setBulkBusy(key);
    try {
      await fn();
    } catch (e: any) {
      addToast(errorMessage(e, t.common.error), 'error');
    } finally {
      setBulkBusy(null);
    }
  };

  const handleBatchDelete = async () => {
    const ids = selectedIdList;
    if (ids.length === 0) return;
    const ok = await confirm({
      title: t.container.deleteSelectedTitle,
      message: tf(t.container.trash.deleteSelectedConfirm, { count: ids.length, days: TRASH_KEEP_DAYS }),
      danger: true,
    });
    if (!ok) return;
    await runBulk('delete', async () => {
      const deleted = await deleteContainersBatch(ids);
      addToast(tf(t.container.trash.deleteSuccess, { count: deleted }), 'success');
      selection.selectIds(ids, false);
      await loadData('refresh');
    });
  };

  const handleBatchAddWatchlist = () =>
    runBulk('watch-add', async () => {
      if (!activeCollection) return;
      const rows = await resolveSelectedRows();
      const seen = new Set<string>();
      const items: ContainerWatchlistBatchItem[] = [];
      rows.forEach((r) => {
        const containerNo = norm(r.containerno);
        if (!containerNo || findWatchlistItem(r)) return;
        const item = {
          site_id: norm(r.site_id || siteId || 'CTL'),
          container_no: containerNo,
          event_type: norm(r.event_type),
        };
        const key = `${item.site_id}|${item.container_no}|${item.event_type}`;
        if (seen.has(key)) return;
        seen.add(key);
        items.push(item);
      });
      if (items.length === 0) {
        addToast(t.container.watchlistBatchAllTracked, 'info');
        return;
      }
      const res = await addContainerWatchlistBatch(activeCollection.id, items);
      addToast(tf(t.container.watchlistBatchAdded, { count: res?.added ?? items.length }), 'success');
      await loadWatchlist();
    });

  const handleBatchRemoveWatchlist = () =>
    runBulk('watch-remove', async () => {
      const rows = await resolveSelectedRows();
      const ids = new Set<number>();
      rows.forEach((r) => {
        const w = findWatchlistItem(r);
        if (w) ids.add(w.id);
      });
      const idList = Array.from(ids);
      if (idList.length === 0) {
        addToast(t.container.watchlistBatchNoneTracked, 'info');
        return;
      }
      const res = await removeContainerWatchlistBatch(idList);
      const idSet = new Set(idList);
      setWatchlist((prev) => prev.filter((w) => !idSet.has(w.id)));
      addToast(tf(t.container.watchlistBatchRemoved, { count: res?.removed ?? idList.length }), 'success');
    });

  const handleBatchResync = (allEvents = false) =>
    runBulk(allEvents ? 'resync-all' : 'resync', async () => {
      const ids = selectedIdList;
      if (ids.length === 0) return;
      const res = await resyncContainersApi(ids, { allEvents });
      const notFound = Array.isArray(res?.not_found) ? res.not_found : [];
      const errors = Array.isArray(res?.errors) ? res.errors : [];
      addToast(
        tf(t.container.resyncSummary, { updated: res?.updated ?? 0, notFound: notFound.length, errors: errors.length }),
        errors.length > 0 ? 'error' : notFound.length > 0 ? 'info' : 'success'
      );
      if (notFound.length > 0) addToast(tf(t.container.resyncNotFoundDetail, { items: previewList(notFound) }), 'info');
      if (errors.length > 0) addToast(tf(t.container.resyncErrorDetail, { items: previewList(errors, 3) }), 'error');
      // Re-queried rows are re-inserted under new ids (ON CONFLICT REPLACE): the old selection would be stale
      selection.clear();
      await loadData('refresh');
    });

  const handleCopySelected = async () => {
    const rows = await resolveSelectedRows();
    if (rows.length === 0) return;
    const cols = visibleColumns.map((c) => ({ key: c.key, label: c.label }));
    const text = rowsToTSV(rows, cols, getContainerExportValue);
    const success = await copyTextToClipboard(text);
    addToast(
      success ? tf(t.container.copyRowsSuccess, { count: rows.length }) : t.common.error,
      success ? 'success' : 'error'
    );
  };

  const handleOpenExport = async (scope: 'all' | 'selected') => {
    if (!activeCollection) return;
    setExportScope(scope);
    try {
      const rows = scope === 'all'
        ? await getContainers(activeCollection.id, debouncedQuery, searchField)
        : await resolveSelectedRows();
      const filtered = eventTypeFilter === 'ALL' || scope === 'selected'
        ? rows
        : rows.filter((c) => (c.event_type || '').trim().toUpperCase() === eventTypeFilter.toUpperCase());
      setExportRows(filtered.map(toExportRow));
      setIsExportOpen(true);
    } catch (e) {
      addToast(errorMessage(e, t.common.error), 'error');
    }
  };

  // Order matters: BulkActionBar shows the first 3 non-danger actions as labelled
  // buttons and collapses the rest into a "Thêm" menu (E Task 5). Kept in the
  // tab's pre-existing order (export, copy, watch-add first) rather than
  // re-guessing priority.
  const bulkActions: BulkAction[] = [
    { key: 'export', label: t.bulk.exportSelected, icon: FileSpreadsheet, onClick: () => handleOpenExport('selected') },
    { key: 'copy', label: t.bulk.copySelected, icon: ClipboardCopy, onClick: handleCopySelected },
    { key: 'watch-add', label: t.bulk.addToWatchlist, icon: BookmarkPlus, onClick: handleBatchAddWatchlist, loading: bulkBusy === 'watch-add', disabled: !!bulkBusy },
    {
      key: 'watch-remove',
      label: t.bulk.removeFromWatchlist,
      icon: BookmarkMinus,
      onClick: handleBatchRemoveWatchlist,
      loading: bulkBusy === 'watch-remove',
      disabled: !!bulkBusy,
    },
    { key: 'resync', label: t.bulk.resync, title: t.bulk.resyncSameEventTooltip, icon: RotateCw, onClick: () => handleBatchResync(false), loading: bulkBusy === 'resync', disabled: !!bulkBusy },
    { key: 'resync-all', label: t.bulk.resyncAllEvents, title: t.bulk.resyncAllEventsTooltip, icon: RotateCw, onClick: () => handleBatchResync(true), loading: bulkBusy === 'resync-all', disabled: !!bulkBusy },
    { key: 'move', label: t.container.moveToCollection, icon: FolderInput, onClick: () => setIsMoveOpen(true), disabled: !!bulkBusy },
    { key: 'delete', label: t.bulk.deleteSelected, icon: Trash2, onClick: handleBatchDelete, danger: true, loading: bulkBusy === 'delete', disabled: !!bulkBusy },
  ];

  // Right-click menu: the clicked row's own actions, then the tab's bulk actions for the selection
  const rowMenu = useRowContextMenu<ContainerInfo>();
  const handleRowContextMenu = useStableCallback((item: ContainerInfo, e: React.MouseEvent) => {
    e.preventDefault();
    if (!selection.selectedIds.has(item.id)) {
      selection.clear();
      selection.selectIds([item.id], true);
    }
    rowMenu.open(item, e.clientX, e.clientY);
  });

  const buildRowMenu = (item: ContainerInfo): MenuGroup[] => {
    const m = t.common.rowMenu;
    const watched = !!findWatchlistItem(item);
    const rowItems: MenuGroup['items'] = [
      { key: 'view', label: m.view, icon: Eye, onClick: () => setSelectedContainer(item) },
      {
        key: 'watch-row',
        label: watched ? m.removeWatch : m.addWatch,
        icon: watched ? BookmarkCheck : BookmarkPlus,
        onClick: () => handleToggleWatchlist(item),
      },
    ];
    if (selection.count <= 1) rowItems.push({ key: 'copy-row', label: m.copyRow, icon: Copy, onClick: () => handleCopyRow(item) });
    const bulk = bulkMenuItems(bulkActions, selection.count);
    const dangerRow: MenuGroup['items'] =
      selection.count <= 1 ? [{ key: 'delete-row', label: m.deleteRow, icon: Trash2, onClick: () => handleDelete(item.id), danger: true }] : [];
    return [
      { items: rowItems },
      { label: tf(m.selectedCount, { count: selection.count }), items: bulk.filter((a) => !a.danger) },
      { items: [...dangerRow, ...bulk.filter((a) => a.danger)] },
    ];
  };

  const exportData = exportRows;

  const exportColumns = useMemo(() => [
    { key: "STT", label: t.container.columns["STT"] },
    ...columns.map((c) => ({ key: c.key, label: c.label })),
  ], [columns, t]);

  const scrollRef = useRef<HTMLDivElement>(null);
  const virtual = useVirtualRows(pageRows.length, scrollRef);
  const colSpan = visibleColumns.length + 3;

  // Back to the top when the page or filters change
  useEffect(() => {
    scrollRef.current?.scrollTo({ top: 0 });
  }, [currentPage, pageSize, tableQuery]);

  // Header checkbox (page) with indeterminate state
  const headerCheckboxRef = useRef<HTMLInputElement>(null);
  const pageAllSelected = selection.isPageAllSelected(pageRows);
  const pagePartiallySelected = selection.isPagePartiallySelected(pageRows);
  useEffect(() => {
    if (headerCheckboxRef.current) headerCheckboxRef.current.indeterminate = pagePartiallySelected;
  }, [pagePartiallySelected]);

  const rowOffset = (currentPage - 1) * pageSize;

  return (
    <div className="flex-1 flex flex-col h-full overflow-hidden p-3.5 gap-2.5 bg-slate-50/50 dark:bg-slate-950/50">
      {/* Top Searcher Form */}
      <div className="bg-white dark:bg-slate-900 p-3 rounded-xl border border-slate-200 dark:border-slate-800 shadow-sm shrink-0">
        <form onSubmit={handleQueryEport} className="flex flex-col gap-2.5">
          <div className="flex flex-wrap items-center gap-2.5">
            <div className="w-52 shrink-0">
              <select
                value={siteId}
                onChange={(e) => {
                  const val = e.target.value;
                  setSiteId(val);
                  localStorage.setItem('last_container_site_id', val);
                }}
                className="w-full text-xs font-semibold bg-slate-50 dark:bg-slate-800 text-slate-800 dark:text-slate-100 border border-slate-200 dark:border-slate-700 rounded-lg px-2.5 py-1.5 focus:ring-2 focus:ring-primary-500"
              >
                <option value="CTL">{t.vessel.siteCTL}</option>
                <option value="GNL">{t.vessel.siteGNL}</option>
                <option value="THP">{t.vessel.siteTHP}</option>
                <option value="CMS">{t.vessel.siteCMS}</option>
                <option value="IST">{t.vessel.siteIST}</option>
                <option value="TNT">{t.vessel.siteTNT}</option>
                <option value="ITC">{t.vessel.siteITC}</option>
              </select>
            </div>

            <div className="flex-1 min-w-[240px]">
              <input
                type="text"
                required
                value={containerNosInput}
                onChange={(e) => setContainerNosInput(e.target.value.toUpperCase())}
                placeholder="Nhập danh sách số container (VD: TEMU1234567, TCLU7654321)..."
                className="w-full text-xs font-medium uppercase bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-lg px-3 py-1.5 focus:ring-2 focus:ring-primary-500"
              />
            </div>

            <button
              type="submit"
              disabled={querying}
              className="flex items-center gap-1.5 px-4 py-1.5 bg-primary-600 hover:bg-primary-700 disabled:opacity-50 text-white text-xs font-bold rounded-lg shadow-sm transition-all shrink-0"
            >
              <Search className={`w-3.5 h-3.5 ${querying ? 'animate-spin' : ''}`} />
              <span>{querying ? t.common.loading : t.container.queryBtn}</span>
            </button>

            <button
              type="button"
              onClick={() => setIsImageOcrOpen(true)}
              className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold bg-white dark:bg-slate-800 text-slate-700 dark:text-slate-200 border border-slate-200 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-700 transition-colors shrink-0"
            >
              <ScanLine className="w-3.5 h-3.5" />
              <span>{t.container.imageOcr.button}</span>
              {imageQueue.items.length > 0 && (
                <span className="px-1.5 py-0.5 rounded-full bg-primary-100 dark:bg-primary-950 text-primary-700 dark:text-primary-300 text-[10px] font-bold tabular-nums">
                  {tf(t.container.imageOcr.badge, { done: imageQueue.stats.done, total: imageQueue.stats.total })}
                </span>
              )}
            </button>

            <div className="ml-auto shrink-0">
              <button
                type="button"
                onClick={() => setIsWatchlistOpen(true)}
                className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold bg-primary-50 dark:bg-primary-950/50 text-primary-600 dark:text-primary-400 border border-primary-200 dark:border-primary-800 hover:bg-primary-100 transition-colors shrink-0"
              >
                <BookmarkPlus className="w-3.5 h-3.5" />
                <span>{t.container.watchlistTitle}</span>
              </button>
            </div>
          </div>

          {/* Options: IsSearchByInYard & IsSearchByBatch */}
          <div className="flex flex-wrap items-center gap-4 pt-1.5 border-t border-slate-100 dark:border-slate-800 text-xs">
            <label className="inline-flex items-center gap-2 cursor-pointer select-none text-slate-700 dark:text-slate-300 font-medium">
              <input
                type="checkbox"
                checked={isSearchByInYard}
                onChange={(e) => {
                  setIsSearchByInYard(e.target.checked);
                  localStorage.setItem('last_container_is_in_yard', String(e.target.checked));
                }}
                className="rounded border-slate-300 dark:border-slate-700 text-primary-600 focus:ring-primary-500 w-3.5 h-3.5 cursor-pointer"
              />
              <span title={t.container.searchByInYardTooltip}>{t.container.searchByInYard}</span>
            </label>

            <label className="inline-flex items-center gap-2 cursor-pointer select-none text-slate-700 dark:text-slate-300 font-medium">
              <input
                type="checkbox"
                checked={isSearchByBatch}
                onChange={(e) => {
                  setIsSearchByBatch(e.target.checked);
                  localStorage.setItem('last_container_is_batch', String(e.target.checked));
                }}
                className="rounded border-slate-300 dark:border-slate-700 text-primary-600 focus:ring-primary-500 w-3.5 h-3.5 cursor-pointer"
              />
              <span title={t.container.searchByBatchTooltip}>{t.container.searchByBatch}</span>
            </label>

            {siteId === 'ITC' && (
              <div className="flex flex-wrap items-center gap-2 sm:gap-2.5 sm:pl-3 sm:border-l border-slate-200 dark:border-slate-700">
                <span className="text-slate-500 dark:text-slate-400 font-medium">
                  {t.container.captchaMode}
                </span>
                <div className="inline-flex rounded-lg p-0.5 bg-slate-100 dark:bg-slate-800 border border-slate-200 dark:border-slate-700">
                  <button
                    type="button"
                    onClick={() => {
                      setCaptchaMode('auto');
                      localStorage.setItem('itc_captcha_mode', 'auto');
                    }}
                    className={`px-2 py-0.5 text-[11px] font-semibold rounded-md transition-all ${
                      captchaMode === 'auto'
                        ? 'bg-white dark:bg-slate-700 text-primary-600 dark:text-primary-400 shadow-sm'
                        : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200'
                    }`}
                  >
                    {t.container.captchaAuto}
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setCaptchaMode('manual');
                      localStorage.setItem('itc_captcha_mode', 'manual');
                      if (!manualCaptcha) loadManualCaptcha();
                    }}
                    className={`px-2 py-0.5 text-[11px] font-semibold rounded-md transition-all ${
                      captchaMode === 'manual'
                        ? 'bg-white dark:bg-slate-700 text-primary-600 dark:text-primary-400 shadow-sm'
                        : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200'
                    }`}
                  >
                    {t.container.captchaManual}
                  </button>
                </div>

                {captchaMode === 'manual' && (
                  <div className="flex items-center gap-1.5">
                    {manualCaptcha?.image_data ? (
                      <div className="relative border border-slate-300 dark:border-slate-600 rounded bg-white overflow-hidden h-7 flex items-center">
                        <img
                          src={manualCaptcha.image_data}
                          alt="Captcha"
                          className="h-7 w-auto select-none"
                        />
                      </div>
                    ) : (
                      <div className="h-7 w-20 border border-dashed border-slate-300 dark:border-slate-700 rounded flex items-center justify-center text-[10px] text-slate-400">
                        {loadingCaptcha ? <Loader2 className="w-3 h-3 animate-spin" /> : 'Chưa có ảnh'}
                      </div>
                    )}

                    <button
                      type="button"
                      onClick={loadManualCaptcha}
                      disabled={loadingCaptcha}
                      title={t.container.captchaRefresh}
                      className="p-1 rounded text-slate-500 hover:text-slate-700 dark:hover:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 disabled:opacity-50"
                    >
                      <RotateCw className={`w-3.5 h-3.5 ${loadingCaptcha ? 'animate-spin' : ''}`} />
                    </button>

                    {manualCaptcha && captchaExpiresAt !== null && (
                      <CaptchaCountdown
                        expiresAt={captchaExpiresAt}
                        tooltip={t.container.captchaExpiresIn}
                        expiredText={t.container.captchaExpiredShort}
                        expiredTooltip={t.container.captchaExpiredHint}
                      />
                    )}

                    <input
                      type="text"
                      value={captchaInput}
                      onChange={(e) => setCaptchaInput(e.target.value.trim())}
                      placeholder={t.container.captchaPlaceholder}
                      maxLength={6}
                      className="w-24 text-center font-mono font-bold text-xs uppercase bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded px-2 py-1 focus:ring-2 focus:ring-primary-500"
                    />
                  </div>
                )}
              </div>
            )}
          </div>
        </form>
      </div>

      {/* Controls: Filter & Table actions */}
      <div className="flex flex-wrap items-center justify-between gap-2.5 bg-white dark:bg-slate-900 p-2.5 rounded-xl border border-slate-200 dark:border-slate-800 shadow-sm shrink-0">
        <div className="flex flex-wrap items-center gap-2 flex-1 min-w-[280px]">
          <select
            value={searchField}
            onChange={(e) => setSearchField(e.target.value)}
            className="text-xs font-semibold bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-200 border border-slate-200 dark:border-slate-700 rounded-lg px-2.5 py-1.5 focus:ring-2 focus:ring-primary-500 shrink-0"
          >
            <option value="all">{t.common.all}</option>
            <option value="containerno">{getColLabel("containerno", t.container.columns["containerno"])}</option>
            <option value="event_type">{getColLabel("event_type", t.container.columns["event_type"])}</option>
            <option value="location">{getColLabel("location", t.container.columns["location"])}</option>
            <option value="truck_vessel">{getColLabel("truck_vessel", t.container.columns["truck_vessel"])}</option>
            <option value="line_oper">{getColLabel("line_oper", t.container.columns["line_oper"])}</option>
            <option value="bill_book">{getColLabel("bill_book", t.container.columns["bill_book"])}</option>
            <option value="item_seal_no">{getColLabel("item_seal_no", t.container.columns["item_seal_no"])}</option>
            <option value="customs_status">{getColLabel("customs_status", t.container.columns["customs_status"])}</option>
            <option value="infras_fee_status">{getColLabel("infras_fee_status", t.container.columns["infras_fee_status"])}</option>
            <option value="pod_destination">{getColLabel("pod_destination", t.container.columns["pod_destination"])}</option>
            <option value="note">{getColLabel("note", t.container.columns["note"])}</option>
          </select>

          <div className="relative flex-1 min-w-[180px]">
            {refreshing
              ? <Loader2 className="w-3.5 h-3.5 absolute left-2.5 top-1/2 -translate-y-1/2 text-primary-500 animate-spin" />
              : <Search className="w-3.5 h-3.5 absolute left-2.5 top-1/2 -translate-y-1/2 text-slate-400" />}
            <input
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder={t.common.search}
              className="w-full pl-8 pr-3 py-1.5 text-xs font-medium bg-slate-50 dark:bg-slate-800/80 border border-slate-200 dark:border-slate-700 rounded-lg focus:ring-2 focus:ring-primary-500"
            />
          </div>

          {/* Event Type Filter Dropdown */}
          <div className="flex items-center gap-1.5 bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-lg px-2.5 py-1 shrink-0">
            <Filter className="w-3.5 h-3.5 text-primary-600 dark:text-primary-400 shrink-0" />
            <span className="text-[11px] font-bold text-slate-500 dark:text-slate-400">
              {t.container.filterByEvent || 'Tác nghiệp'}:
            </span>
            <select
              value={eventTypeFilter}
              onChange={(e) => {
                setEventTypeFilter(e.target.value);
              }}
              className="text-xs font-bold bg-transparent text-slate-800 dark:text-slate-100 border-none outline-none cursor-pointer pr-1"
            >
              <option value="ALL" className="bg-white dark:bg-slate-800">
                {t.container.allEvents || 'Tất cả'} ({eventCounts['ALL'] ?? total})
              </option>
              {availableEventTypes.map((type) => (
                <option key={type} value={type} className="bg-white dark:bg-slate-800">
                  {type} ({eventCounts[type] || 0})
                </option>
              ))}
            </select>
          </div>
        </div>

        <div className="flex items-center gap-1.5 shrink-0">
          <Tooltip content="Cấu hình hiển thị và sắp xếp thứ tự các cột">
            <button
              onClick={() => setIsColumnConfigOpen(true)}
              className="flex items-center gap-1 px-2.5 py-1.5 rounded-lg text-xs font-semibold bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 border border-slate-200 dark:border-slate-700 transition-colors"
            >
              <SlidersHorizontal className="w-3.5 h-3.5" />
              <span>{t.common.columnsConfig}</span>
            </button>
          </Tooltip>

          <ImportButton onClick={() => setIsImportOpen(true)} disabled={!activeCollection}
            label={t.excelImport.button} tooltip={t.excelImport.tooltip} />

          <Tooltip content="Xuất danh sách Container ra file Excel">
            <button
              data-tour="export"
              onClick={() => handleOpenExport('all')}
              disabled={total === 0}
              className="flex items-center gap-1 px-3 py-1.5 rounded-lg text-xs font-semibold bg-emerald-600 hover:bg-emerald-700 disabled:opacity-40 text-white shadow-sm transition-all"
            >
              <FileSpreadsheet className="w-3.5 h-3.5" />
              <span>{t.common.exportExcel}</span>
            </button>
          </Tooltip>

          <Tooltip content="Tải lại dữ liệu Container">
            <button
              onClick={() => loadData('loading')}
              className="p-1.5 rounded-lg text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 border border-slate-200 dark:border-slate-700 transition-colors"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
            </button>
          </Tooltip>

          {total > 0 && (
            <Tooltip content={t.container.trash.clearTooltip}>
              <button
                onClick={handleClearAll}
                className="p-1.5 rounded-lg text-slate-500 hover:text-rose-600 hover:bg-rose-50 dark:hover:bg-rose-950/40 border border-slate-200 dark:border-slate-700 transition-colors"
              >
                <Trash2 className="w-3.5 h-3.5" />
              </button>
            </Tooltip>
          )}

          <Tooltip content={tf(t.container.trash.tooltip, { days: TRASH_KEEP_DAYS })}>
            <button
              onClick={() => setIsTrashOpen(true)}
              className="relative flex items-center gap-1 px-2.5 py-1.5 rounded-lg text-xs font-semibold text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 border border-slate-200 dark:border-slate-700 transition-colors"
            >
              <ArchiveRestore className="w-3.5 h-3.5" />
              <span>{t.container.trash.button}</span>
              {trashCount > 0 && (
                <span className="min-w-[1.1rem] px-1 rounded-full bg-rose-500 text-white text-[10px] leading-4 text-center">
                  {trashCount > 999 ? '999+' : trashCount}
                </span>
              )}
            </button>
          </Tooltip>
        </div>
      </div>

      {/* Quick Event Filter Pills */}
      {availableEventTypes.length > 0 && (
        <div className="flex flex-wrap items-center gap-1.5 px-3 py-2 bg-slate-50 dark:bg-slate-900 rounded-xl border border-slate-200/80 dark:border-slate-800 text-xs shrink-0 shadow-2xs">
          <span className="text-[11px] font-bold text-slate-500 dark:text-slate-400 mr-1 flex items-center gap-1">
            <Filter className="w-3 h-3 text-primary-500" />
            <span>Lọc nhanh sự kiện:</span>
          </span>
          <button
            type="button"
            onClick={() => { setEventTypeFilter('ALL'); }}
            className={`px-2.5 py-1 rounded-lg text-xs font-bold transition-all flex items-center gap-1.5 ${
              eventTypeFilter === 'ALL'
                ? 'bg-primary-600 text-white shadow-xs'
                : 'bg-white dark:bg-slate-800 text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-700 border border-slate-200 dark:border-slate-700'
            }`}
          >
            <span>Tất cả</span>
            <span className={`px-1.5 py-0.2 rounded-full text-[10px] ${
              eventTypeFilter === 'ALL'
                ? 'bg-white/20 text-white'
                : 'bg-slate-100 dark:bg-slate-700 text-slate-600 dark:text-slate-400 font-semibold'
            }`}>
              {eventCounts['ALL'] ?? total}
            </span>
          </button>
          {availableEventTypes.map((type) => {
            const count = eventCounts[type] || 0;
            const isActive = eventTypeFilter === type;
            let pillColor = 'hover:bg-slate-100 dark:hover:bg-slate-700';
            if (type.includes('UNLOAD')) pillColor = isActive ? 'bg-sky-600 text-white' : 'hover:bg-sky-50 dark:hover:bg-sky-950/40 text-sky-700 dark:text-sky-300';
            else if (type.includes('INGATE')) pillColor = isActive ? 'bg-emerald-600 text-white' : 'hover:bg-emerald-50 dark:hover:bg-emerald-950/40 text-emerald-700 dark:text-emerald-300';
            else if (type.includes('OUTGATE')) pillColor = isActive ? 'bg-amber-600 text-white' : 'hover:bg-amber-50 dark:hover:bg-amber-950/40 text-amber-700 dark:text-amber-300';
            else if (type.includes('STACK')) pillColor = isActive ? 'bg-purple-600 text-white' : 'hover:bg-purple-50 dark:hover:bg-purple-950/40 text-purple-700 dark:text-purple-300';
            else if (type.includes('LOAD')) pillColor = isActive ? 'bg-teal-600 text-white' : 'hover:bg-teal-50 dark:hover:bg-teal-950/40 text-teal-700 dark:text-teal-300';

            return (
              <button
                key={type}
                type="button"
                onClick={() => { setEventTypeFilter(type); }}
                className={`px-2.5 py-1 rounded-lg text-xs font-bold transition-all flex items-center gap-1.5 border ${
                  isActive
                    ? `${pillColor} shadow-xs border-transparent`
                    : `bg-white dark:bg-slate-800 ${pillColor} border-slate-200 dark:border-slate-700`
                }`}
              >
                <span>{type}</span>
                <span className={`px-1.5 py-0.2 rounded-full text-[10px] ${
                  isActive
                    ? 'bg-white/20 text-white'
                    : 'bg-slate-100 dark:bg-slate-700 text-slate-600 dark:text-slate-400 font-semibold'
                }`}>
                  {count}
                </span>
              </button>
            );
          })}
        </div>
      )}

      {/* Container Table */}
      <div className="flex-1 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl relative overflow-hidden flex flex-col shadow-sm min-h-0">
        <TableRefreshBar active={refreshing} />
        <div ref={scrollRef} className="flex-1 overflow-x-auto overflow-y-auto w-full">
          <table className="min-w-full text-left text-xs border-collapse">
            <thead className="sticky top-0 z-10 bg-slate-50 dark:bg-slate-800 border-b border-slate-200 dark:border-slate-700 shadow-sm">
              <tr>
                <th className="py-2 px-2 text-center w-8 shrink-0">
                  <input
                    ref={headerCheckboxRef}
                    type="checkbox"
                    checked={pageAllSelected}
                    onChange={() => selection.selectPage(pageRows, !pageAllSelected)}
                    className="rounded border-slate-300 dark:border-slate-700 text-primary-600 focus:ring-primary-500 cursor-pointer"
                    title={t.bulk.selectPage}
                  />
                </th>
                <th className="py-2 px-2.5 font-bold text-slate-600 dark:text-slate-300 text-center w-10 shrink-0 text-[11px]">
                  {t.common.stt}
                </th>
                {visibleColumns.map((col) => (
                  <ResizableTh
                    key={col.key}
                    colKey={col.key}
                    label={col.label}
                    width={columnWidths[col.key]}
                    onResize={startResize}
                    sortDir={sortDirOf(col.key)}
                    onSort={toggleSort}
                    sortLabels={t.common.sort}
                    extra={col.key === 'line_oper' && activeCollection ? (
                      <ColumnValueFilter
                        column={col.label}
                        loadOptions={() => getContainerLineOpers(activeCollection.id)}
                        value={valueFilter}
                        onChange={setValueFilter}
                        labels={t.common.columnFilter}
                      />
                    ) : undefined}
                  />
                ))}
                <th className="py-2 px-2.5 font-bold text-slate-600 dark:text-slate-300 text-center w-24 text-[11px]">
                  {t.common.actions}
                </th>
              </tr>
            </thead>
            <tbody
              aria-busy={refreshing}
              className={`divide-y divide-slate-100 dark:divide-slate-800/80 transition-opacity duration-150 ${refreshing ? 'opacity-60' : ''}`}
            >
              {loading ? (
                <TableSkeleton
                  columns={columns}
                  columnWidths={columnWidths}
                  rowCount={Math.min(pageSize, 8)}
                  hasCheckbox={true}
                  hasActions={true}
                  actionColClass="w-24"
                />
              ) : pageRows.length === 0 ? (
                <tr>
                  <td
                    colSpan={colSpan}
                    className="py-12 text-center text-slate-400 dark:text-slate-500"
                  >
                    <Box className="w-8 h-8 mx-auto mb-1.5 opacity-30" />
                    <p className="text-xs font-medium">{t.common.noData}</p>
                  </td>
                </tr>
              ) : (
                <>
                  {virtual.paddingTop > 0 && (
                    <tr aria-hidden="true" style={{ height: virtual.paddingTop }}>
                      <td colSpan={colSpan} />
                    </tr>
                  )}
                  {virtual.indexes.map((i) => {
                    const item = pageRows[i];
                    return (
                      <ContainerRow
                        key={item.id ?? i}
                        item={item}
                        rowNumber={rowOffset + i + 1}
                        visibleColumns={visibleColumns}
                        columnWidths={columnWidths}
                        isSelected={selection.selectedIds.has(item.id)}
                        isBookmarked={!!findWatchlistItem(item)}
                        t={t}
                        onToggleSelect={selection.toggle}
                        onOpen={setSelectedContainer}
                        onCopy={handleCopyRow}
                        onToggleWatchlist={handleToggleWatchlist}
                        onDelete={handleDelete}
                        onContextMenu={handleRowContextMenu}
                      />
                    );
                  })}
                  {virtual.paddingBottom > 0 && (
                    <tr aria-hidden="true" style={{ height: virtual.paddingBottom }}>
                      <td colSpan={colSpan} />
                    </tr>
                  )}
                </>
              )}
            </tbody>
          </table>
        </div>

        {/* Pagination Footer */}
        <Pagination
          currentPage={currentPage}
          totalItems={total}
          pageSize={pageSize}
          onPageChange={setCurrentPage}
          onPageSizeChange={setPageSize}
        />
      </div>

      <RowContextMenu
        position={rowMenu.state}
        groups={rowMenu.state ? buildRowMenu(rowMenu.state.row) : []}
        onClose={rowMenu.close}
      />

      <BulkActionBar
        count={selection.count}
        onClear={selection.clear}
        actions={bulkActions}
        extra={
          !selection.isAllSelected && total > selection.count ? (
            <button
              type="button"
              onClick={handleSelectAllResults}
              className="text-[11px] font-semibold text-primary-600 dark:text-primary-400 hover:underline whitespace-nowrap"
            >
              {tf(t.bulk.selectAllResults, { count: total })}
            </button>
          ) : undefined
        }
      />

      {/* Modals */}
      <LookupResultsModal
        isOpen={lookupItems !== null}
        onClose={() => setLookupItems(null)}
        title={t.lookupResult.containerTitle}
        icon={<Box className="w-4 h-4 text-primary-500 shrink-0" />}
        items={lookupItems ?? NO_LOOKUP_ITEMS}
        onAdd={addLookupRows}
      />
      <ContainerDetailModal
        isOpen={!!selectedContainer}
        onClose={() => setSelectedContainer(null)}
        container={selectedContainer}
      />

      <ContainerImageModal
        isOpen={isImageOcrOpen}
        onClose={() => setIsImageOcrOpen(false)}
        siteId={siteId}
        onSiteChange={(val) => { setSiteId(val); localStorage.setItem('last_container_site_id', val); }}
        collectionName={activeCollection?.name}
        onLookup={lookupFromImage}
      />
      <ContainerWatchlistModal
        isOpen={isWatchlistOpen}
        onClose={() => setIsWatchlistOpen(false)}
        onDataUpdated={() => loadData('refresh')}
      />

      <ImportModal
        isOpen={isImportOpen}
        onClose={() => setIsImportOpen(false)}
        tab="container"
        collectionId={activeCollection?.id}
        collectionName={activeCollection?.name}
        onImported={() => void loadData('refresh')}
      />

      <ExportModal
        isOpen={isExportOpen}
        onClose={() => setIsExportOpen(false)}
        data={exportData}
        allColumns={exportColumns}
        filenamePrefix={exportScope === 'selected' ? 'containers_selected' : 'containers'}
        tab="container"
        collectionName={activeCollection?.name}
      />

      <MoveToCollectionModal
        isOpen={isMoveOpen}
        onClose={() => setIsMoveOpen(false)}
        entity="containers"
        ids={selectedIdList}
        onDone={(result) => {
          selection.clear();
          if (!result.copy) loadData('refresh');
        }}
      />

      <ContainerTrashModal
        isOpen={isTrashOpen}
        onClose={() => setIsTrashOpen(false)}
        collectionId={activeCollection?.id ?? null}
        onChanged={() => loadData('refresh')}
      />

      <ColumnConfigModal
        isOpen={isColumnConfigOpen}
        onClose={() => setIsColumnConfigOpen(false)}
        columns={columns}
        onChange={setColumns}
        onReset={resetColumns}
      />
    </div>
  );
};

