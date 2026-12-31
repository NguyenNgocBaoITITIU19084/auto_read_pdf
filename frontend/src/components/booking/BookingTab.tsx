import React, { useState, useEffect, useRef, useMemo, useCallback } from 'react';
import {
  UploadCloud, Search, RefreshCw, Trash2, FileSpreadsheet, PencilRuler,
  SlidersHorizontal, Eye, Copy, FileText, Sparkles, Ship, Layers, Pencil, Plus, Smartphone, StickyNote, Loader2,
  ArchiveRestore, ListChecks, EyeOff, CalendarClock
} from 'lucide-react';
import { TableRefreshBar } from '../common/TableRefreshBar';
import { useApp } from '../../context/AppContext';
import { useToastActions } from '../../context/ToastContext';
import { useMobileBridge } from '../../context/MobileBridgeContext';
import { useImageQueue } from '../../context/ImageQueueContext';
import { useNotifications } from '../../context/NotificationsContext';
import { Booking, BookingPageResult, BookingStatus, BOOKING_STATUSES, TableQuery } from '../../types';
import {
  getBookingsPage, getBookingIds, getBookingsByIds, getBookingCarriers, getBookingReturnCys,
  deleteBooking, clearBookings, deleteBookingsBatch, searchVesselsApi, updateBookingApi, getBookingTrashCount,
  getBookingStatuses, setBookingStatusApi
} from '../../services/api';
import { ImportButton, ImportModal } from '../common/ImportModal';
import { ExportModal } from '../common/ExportModal';
import { ColumnConfigModal, ColumnDef } from '../common/ColumnConfigModal';
import { BookingDetailModal } from './BookingDetailModal';
import { BookingFormModal } from './BookingFormModal';
import { ImageBookingModal } from './ImageBookingModal';
import { PhoneCaptureModal } from './PhoneCaptureModal';
import { QuickVesselSearch } from './QuickVesselSearch';
import { BulkVesselLookupModal, BulkVesselLookupMode } from './BulkVesselLookupModal';
import { ResizableTh } from '../common/ResizableTh';
import { ColumnValueFilter } from '../common/ColumnValueFilter';
import { useTableSort } from '../../hooks/useTableSort';
import { useColumnSettings } from '../../hooks/useColumnSettings';
import { useConfirm } from '../../hooks/useConfirm';
import { useRowSelection } from '../../hooks/useRowSelection';
import { Tooltip } from '../common/Tooltip';
import { NoteHover, NOTE_KEY, getBookingNote, NoteQuickAddLabels } from './NoteHover';
import { CUTOFF_KEY, EPORT_CUTOFF_KEY, EportCutoffCell, EportCutoffLabels, effectiveCutoff, eportTooltip } from './EportCutoff';
import { AddedAt, CREATED_KEY, RelativeTimeLabels } from './AddedAt';
import { BookingCalendar, BookingCalendarLabels } from './BookingCalendar';
import { ViewToggle, useTableView, useTourView } from '../common/ViewToggle';
import { BookingStatusCell, BookingStatusLabels, BookingStatusPicker, OverdueMark, OVERDUE_KEY, STATUS_KEY, statusOf } from './BookingStatus';
import { formatRowForCopy, formatRowsAsTsv, copyTextToClipboard } from '../../utils/formatters';
import { getBookingVesselCandidates, guessSiteFromDepot, splitVesselVoyage, vesselLookupKey } from '../../utils/vessel';
import { Pagination } from '../common/Pagination';
import { TableSkeleton } from '../common/TableSkeleton';
import { ValueBadge } from '../common/ValueBadge';
import { BulkActionBar, BulkAction } from '../common/BulkActionBar';
import { RowContextMenu, MenuGroup, bulkMenuItems, useRowContextMenu } from '../common/RowContextMenu';
import { MoveToCollectionModal } from '../common/MoveToCollectionModal';
import { BookingTrashModal, BOOKING_TRASH_KEEP_DAYS } from './BookingTrashModal';
import { subscribeTourActions } from '../../services/tourEvents';
import { useServerTable, LoadMode } from '../../hooks/useServerTable';
import { useDebouncedValue } from '../../hooks/useDebouncedValue';
import { useVirtualRows } from '../../hooks/useVirtualRows';
import { tf } from '../../services/i18nFormat';
import type { TabId } from '../common/Tabs';
import { identifyBookingFile, isEditableTarget } from './clipboard';
import { SavedFilters } from '../common/SavedFilters';
import { BookingEditStatsModal } from './BookingEditStats';

type BookingSavedFilter = {
  q?: string; field?: string; carriers?: string[]; statuses?: string[]; return_cys?: string[]; hide_closed?: boolean;
};

/** Files pasted anywhere in the app (routed here by App's global paste handler). */
export interface BookingPasteRequest {
  id: number;
  images: File[];
  pdfs: File[];
}

interface BookingTabProps {
  initialSearchQuery?: string;
  onNavigateTab?: (tab: TabId, query?: string) => void;
  pasteRequest?: BookingPasteRequest | null;
  onPasteRequestHandled?: (id: number) => void;
}

const VESSEL_LOOKUP_DELAY_MS = 800;

/** Stable function identity that always calls the latest implementation (keeps memoized rows from re-rendering). */
function useStableCallback<A extends unknown[], R>(fn: (...args: A) => R): (...args: A) => R {
  const ref = useRef(fn);
  ref.current = fn;
  return useCallback((...args: A) => ref.current(...args), []);
}

const getBookingId = (b: Booking) => b.id;
const HIDE_CLOSED_STORAGE_KEY = 'booking_hide_closed';
const VIEW_STORAGE_KEY = 'booking_view';
const BOOKING_TOUR_VIEWS = { table: 'showBookingTable', calendar: 'showBookingCalendar' } as const;
const BOOKING_COLUMNS_MIGRATION = { version: 1, moveAfter: { [STATUS_KEY]: 'Booking No' } };

interface BookingRowProps {
  booking: Booking;
  rowNumber: number;
  visibleColumns: ColumnDef[];
  columnWidths: Record<string, number>;
  selected: boolean;
  onToggle: (id: number, shiftKey: boolean) => void;
  onOpen: (booking: Booking) => void;
  onCopy: (booking: Booking) => void;
  onDelete: (id: number) => void;
  onQuickVessel: (booking: Booking) => void;
  onEdit: (booking: Booking) => void;
  onContextMenu: (booking: Booking, e: React.MouseEvent) => void;
  vesselTooltip: string;
  editLabel: string;
  noteLabel: string;
  noteAddLabels: NoteQuickAddLabels;
  onSaveNote: (booking: Booking, note: string) => Promise<void>;
  timeLabels: RelativeTimeLabels;
  eportLabels: EportCutoffLabels;
  statusLabels: BookingStatusLabels;
  onChangeStatus: (booking: Booking, status: BookingStatus) => void;
}

const BookingRow = React.memo(function BookingRow({
  booking,
  rowNumber,
  visibleColumns,
  columnWidths,
  selected,
  onToggle,
  onOpen,
  onCopy,
  onDelete,
  onQuickVessel,
  onEdit,
  onContextMenu,
  vesselTooltip,
  editLabel,
  noteLabel,
  noteAddLabels,
  onSaveNote,
  timeLabels,
  eportLabels,
  statusLabels,
  onChangeStatus,
}: BookingRowProps) {
  const note = getBookingNote(booking);
  const saveNote = (text: string) => onSaveNote(booking, text);
  // an existing note is edited from its card too ("Sửa"; saved empty, it is removed)
  const noteHoverProps = { note, onSave: saveNote, addLabels: noteAddLabels, allowEdit: true };
  const eport = String(booking[EPORT_CUTOFF_KEY] || '').trim();
  const overdue = !!booking[OVERDUE_KEY];
  return (
    <tr
      onDoubleClick={() => onOpen(booking)}
      onContextMenu={(e) => {
        // keep the native menu inside text fields (e.g. the quick note box)
        if (!isEditableTarget(e.target)) onContextMenu(booking, e);
      }}
      className={`hover:bg-sky-100/80 dark:hover:bg-sky-950/70 hover:shadow-xs transition-colors group cursor-pointer ${
        selected ? 'bg-primary-50/70 dark:bg-primary-950/30' : ''
      }`}
    >
      <td className="py-1.5 px-2 text-center w-8" onDoubleClick={(e) => e.stopPropagation()}>
        <input
          type="checkbox"
          checked={selected}
          onChange={() => undefined}
          onClick={(e) => {
            e.stopPropagation();
            onToggle(booking.id, e.shiftKey);
          }}
          className="w-3.5 h-3.5 rounded border-slate-300 dark:border-slate-600 text-primary-600 focus:ring-primary-500 cursor-pointer align-middle"
        />
      </td>
      <td className="py-1.5 px-2.5 text-center font-medium text-slate-400 w-10">
        <NoteHover {...noteHoverProps} title={note ? noteLabel : noteAddLabels.title} className="inline-flex items-center gap-0.5">
          <span>{rowNumber}</span>
          {note ? (
            <StickyNote aria-label={noteLabel} className="w-3 h-3 text-amber-500 dark:text-amber-400 shrink-0" />
          ) : (
            <StickyNote aria-hidden="true" className="w-3 h-3 text-slate-300 dark:text-slate-500 shrink-0 group-hover:text-amber-400 dark:group-hover:text-amber-500 transition-colors" />
          )}
        </NoteHover>
      </td>
      {visibleColumns.map((col) => {
        const val = booking[col.key];
        const w = columnWidths[col.key];
        return (
          <td
            key={col.key}
            style={{
              width: w ? `${w}px` : undefined,
              maxWidth: w ? `${w}px` : undefined,
            }}
            className="py-1.5 px-2.5 truncate"
            title={
              col.key === 'Booking No' || col.key === NOTE_KEY || col.key === CREATED_KEY || col.key === STATUS_KEY
                ? undefined
                : col.key === CUTOFF_KEY && eport
                ? eportTooltip(eportLabels, eport, val)
                : String(val || '')
            }
          >
            {col.key === STATUS_KEY ? (
              <BookingStatusCell
                status={val}
                labels={statusLabels}
                onChange={(status) => onChangeStatus(booking, status)}
              />
            ) : col.key === CREATED_KEY ? (
              <AddedAt value={val} labels={timeLabels} />
            ) : col.key === 'Booking No' || col.key === NOTE_KEY ? (
              <NoteHover {...noteHoverProps} title={note ? noteLabel : noteAddLabels.title} className="block truncate">
                {col.key !== NOTE_KEY ? (
                  <ValueBadge table="booking" columnKey={col.key} value={val} fallbackText="null" />
                ) : note ? (
                  <span className="text-slate-600 dark:text-slate-300">{note.replace(/\s*\n\s*/g, ' · ')}</span>
                ) : (
                  <span className="text-slate-300 dark:text-slate-600">—</span>
                )}
              </NoteHover>
            ) : col.key === CUTOFF_KEY && (eport || overdue) ? (
              <span className="inline-flex items-center gap-1.5 max-w-full">
                {eport ? (
                  <EportCutoffCell eport={eport} badge={eportLabels.badge} />
                ) : (
                  <span className="font-semibold text-rose-600 dark:text-rose-400 truncate">{String(val)}</span>
                )}
                {overdue && <OverdueMark labels={statusLabels} />}
              </span>
            ) : (
              <ValueBadge
                table="booking"
                columnKey={col.key}
                value={val}
                fallbackText="null"
              />
            )}
          </td>
        );
      })}
      <td className="py-1.5 px-2.5 text-center w-28" onDoubleClick={(e) => e.stopPropagation()}>
        <div className="flex items-center justify-center gap-1 opacity-80 group-hover:opacity-100 transition-opacity">
          <Tooltip content={editLabel}>
            <button
              onClick={(e) => { e.stopPropagation(); onEdit(booking); }}
              aria-label={editLabel}
              className="p-1 rounded-md text-slate-500 hover:text-primary-600 hover:bg-primary-50 dark:hover:bg-primary-950/50 transition-colors"
            >
              <Pencil className="w-3.5 h-3.5" />
            </button>
          </Tooltip>
          <Tooltip content={vesselTooltip}>
            <button
              onClick={(e) => { e.stopPropagation(); onQuickVessel(booking); }}
              className="p-1 rounded-md text-slate-500 hover:text-primary-600 hover:bg-primary-50 dark:hover:bg-primary-950/50 transition-colors"
            >
              <Ship className="w-3.5 h-3.5" />
            </button>
          </Tooltip>
          <Tooltip content="Xem chi tiết đầy đủ">
            <button
              onClick={(e) => { e.stopPropagation(); onOpen(booking); }}
              className="p-1 rounded-md text-slate-500 hover:text-primary-600 hover:bg-primary-50 dark:hover:bg-primary-950/50 transition-colors"
            >
              <Eye className="w-3.5 h-3.5" />
            </button>
          </Tooltip>
          <Tooltip content="Sao chép toàn bộ dòng">
            <button
              onClick={(e) => { e.stopPropagation(); onCopy(booking); }}
              className="p-1 rounded-md text-slate-500 hover:text-primary-600 hover:bg-primary-50 dark:hover:bg-primary-950/50 transition-colors"
            >
              <Copy className="w-3.5 h-3.5" />
            </button>
          </Tooltip>
          <Tooltip content="Xóa dòng này">
            <button
              onClick={(e) => { e.stopPropagation(); onDelete(booking.id); }}
              className="p-1 rounded-md text-slate-500 hover:text-rose-600 hover:bg-rose-50 dark:hover:bg-rose-950/50 transition-colors"
            >
              <Trash2 className="w-3.5 h-3.5" />
            </button>
          </Tooltip>
        </div>
      </td>
    </tr>
  );
});

export const BookingTab: React.FC<BookingTabProps> = ({
  initialSearchQuery,
  onNavigateTab,
  pasteRequest,
  onPasteRequestHandled,
}) => {
  const { t, activeCollection } = useApp();
  /** Copies and exports show the status by name, not by its stored code. */
  const withStatusLabel = useCallback(
    (b: Booking): Booking => ({ ...b, [STATUS_KEY]: t.booking.status.labels[statusOf(b[STATUS_KEY])] } as Record<string, unknown> as Booking),
    [t],
  );
  /** Copies and exports take the cut-off the cell shows (ePort's newer time when known). */
  const forCopy = useCallback(
    (b: Booking): Booking => ({ ...withStatusLabel(b), [CUTOFF_KEY]: effectiveCutoff(b) } as Record<string, unknown> as Booking),
    [withStatusLabel],
  );
  const { addToast } = useToastActions();
  const confirm = useConfirm();
  const [searchQuery, setSearchQuery] = useState(initialSearchQuery || '');
  const [searchField, setSearchField] = useState('all');
  const [editStatsOpen, setEditStatsOpen] = useState(false);
  // Column sort (server side; default newest first) and the carrier column filter
  const { sort, toggleSort, sortDirOf } = useTableSort('booking_sort');
  const [carrierFilter, setCarrierFilter] = useState<string[]>([]);
  const [statusFilter, setStatusFilter] = useState<string[]>([]);
  const [returnCyFilter, setReturnCyFilter] = useState<string[]>([]);
  // Done / cancelled bookings are hidden by default; the toolbar toggle says so and brings them back
  const [hideClosed, setHideClosed] = useState<boolean>(() => {
    try {
      return localStorage.getItem(HIDE_CLOSED_STORAGE_KEY) !== '0';
    } catch {
      return true;
    }
  });
  // Table or week calendar, remembered like the toggle above
  const [view, setView] = useTableView(VIEW_STORAGE_KEY);
  // Bumped on every reload so the calendar refetches too
  const [calendarReloadKey, setCalendarReloadKey] = useState(0);
  useEffect(() => {
    try {
      localStorage.setItem(HIDE_CLOSED_STORAGE_KEY, hideClosed ? '1' : '0');
    } catch {
      /* only a convenience */
    }
  }, [hideClosed]);

  useEffect(() => {
    if (initialSearchQuery !== undefined) {
      setSearchQuery(initialSearchQuery);
    }
  }, [initialSearchQuery]);

  const [isDragging, setIsDragging] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);

  // Modal states
  const [selectedBooking, setSelectedBooking] = useState<Booking | null>(null);
  const [isExportOpen, setIsExportOpen] = useState(false);
  const [isImportOpen, setIsImportOpen] = useState(false);
  const [exportScope, setExportScope] = useState<'all' | 'selected'>('all');
  const [exportRows, setExportRows] = useState<Booking[]>([]);
  const [isColumnConfigOpen, setIsColumnConfigOpen] = useState(false);
  const [isImageModalOpen, setIsImageModalOpen] = useState(false);
  const [focusImageId, setFocusImageId] = useState<string | null>(null);
  const [isPhoneCaptureOpen, setIsPhoneCaptureOpen] = useState(false);
  const mobile = useMobileBridge();
  const imageQueue = useImageQueue();
  const [quickVesselBooking, setQuickVesselBooking] = useState<Booking | null>(null);
  const [isMoveOpen, setIsMoveOpen] = useState(false);
  const [isTrashOpen, setIsTrashOpen] = useState(false);
  const [trashCount, setTrashCount] = useState(0);
  const [isBulkVesselLookupOpen, setIsBulkVesselLookupOpen] = useState(false);
  const [isStatusPickerOpen, setIsStatusPickerOpen] = useState(false);
  const [bookingForm, setBookingForm] = useState<{ mode: 'create' | 'edit'; booking: Booking | null } | null>(null);

  // Bulk action state
  const [bulkDeleting, setBulkDeleting] = useState(false);
  const [vesselLookupProgress, setVesselLookupProgress] = useState<{ current: number; total: number } | null>(null);

  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const defaultColumns: ColumnDef[] = useMemo(() => [
    { key: "Tên file PDF", label: t.booking.columns["Tên file PDF"], visible: true },
    { key: "Booking No", label: t.booking.columns["Booking No"], visible: true },
    { key: STATUS_KEY, label: t.booking.columns[STATUS_KEY], visible: true },
    { key: "Carrier", label: t.booking.columns["Carrier"], visible: true },
    { key: "Vessel", label: t.booking.columns["Vessel"], visible: true },
    { key: "ETD", label: t.booking.columns["ETD"], visible: true },
    { key: "Port of Discharging", label: t.booking.columns["Port of Discharging"], visible: true },
    { key: "Place of Delivery", label: t.booking.columns["Place of Delivery"], visible: true },
    { key: "T/S Port", label: t.booking.columns["T/S Port"], visible: true },
    { key: "Block", label: t.booking.columns["Block"], visible: false },
    { key: "Equipment Type", label: t.booking.columns["Equipment Type"], visible: true },
    { key: "Q'ty", label: t.booking.columns["Q'ty"], visible: true },
    { key: "Empty Pick Up CY", label: t.booking.columns["Empty Pick Up CY"], visible: true },
    { key: "Full return CY", label: t.booking.columns["Full return CY"], visible: true },
    { key: "Port Cargo Cut-off", label: t.booking.columns["Port Cargo Cut-off"], visible: true },
    { key: NOTE_KEY, label: t.booking.columns[NOTE_KEY], visible: false },
    { key: CREATED_KEY, label: t.booking.columns[CREATED_KEY], visible: true },
  ], [t]);

  const defaultWidths = useMemo(() => ({
    "Tên file PDF": 160,
    "Booking No": 130,
    [STATUS_KEY]: 175,
    "Carrier": 145,
    "Vessel": 170,
    "ETD": 110,
    "Port of Discharging": 140,
    "Place of Delivery": 140,
    "T/S Port": 120,
    "Block": 100,
    "Equipment Type": 110,
    "Q'ty": 90,
    "Empty Pick Up CY": 180,
    "Full return CY": 150,
    "Port Cargo Cut-off": 190,
    [NOTE_KEY]: 220,
    [CREATED_KEY]: 120,
  }), []);

  const { columns, setColumns, resetColumns, columnWidths, startResize } = useColumnSettings({
    storageKey: 'booking_table',
    defaultColumns,
    defaultWidths,
    // the status column first landed at the far end of saved layouts: bring it next to the booking number
    migration: BOOKING_COLUMNS_MIGRATION,
  });

  // Keep labels updated if language changes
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

  const exportColumns = useMemo(() => [
    { key: "STT", label: t.booking.columns["STT"] },
    ...columns.map((c) => ({ key: c.key, label: c.label })),
  ], [columns, t]);

  const getColLabel = (key: string, fallback: string) => {
    const col = columns.find((c) => c.key === key);
    return col?.label || fallback;
  };

  // ---------------------------------------------------------------------------
  // Data loading (server-paged table)
  // ---------------------------------------------------------------------------
  const debouncedQuery = useDebouncedValue(searchQuery, 300);
  const tableQuery = useMemo<TableQuery>(
    () => ({
      search_query: debouncedQuery, search_field: searchField, sort_by: sort?.key, sort_dir: sort?.dir,
      carriers: carrierFilter, statuses: statusFilter, return_cys: returnCyFilter, hide_closed: hideClosed,
    }),
    [debouncedQuery, searchField, sort, carrierFilter, statusFilter, returnCyFilter, hideClosed]
  );

  const table = useServerTable<Booking, BookingPageResult>({
    enabled: !!activeCollection,
    queryKey: JSON.stringify([activeCollection?.id, tableQuery]),
    // Searching / filtering keeps the rows on screen until the new ones arrive; only a new collection shows the skeleton
    resetKey: String(activeCollection?.id ?? ''),
    pageSizeStorageKey: 'booking_page_size',
    fetchPage: (limit, offset) => getBookingsPage(activeCollection!.id, limit, offset, tableQuery),
    onError: (e: any) => {
      const detail = e?.response?.data?.detail;
      addToast((typeof detail === 'string' && detail) || e?.message || t.common.error, 'error');
    },
  });
  const { rows: pageRows, total, loading, refreshing, currentPage, setCurrentPage, pageSize, setPageSize } = table;
  // Done / cancelled bookings the toolbar toggle leaves out (shown on the toggle; a search that matches them says so)
  const closedHidden = hideClosed ? table.result?.hidden_closed ?? 0 : 0;
  const hiddenClosed = debouncedQuery.trim() ? closedHidden : 0;

  const refreshTrashCount = useStableCallback(async () => {
    if (!activeCollection) return setTrashCount(0);
    try {
      setTrashCount(await getBookingTrashCount(activeCollection.id));
    } catch {
      /* the badge is only a hint */
    }
  });

  const loadData = useStableCallback(async (mode: LoadMode = 'refresh') => {
    setCalendarReloadKey((k) => k + 1);
    await Promise.all([table.reload(mode), refreshTrashCount()]);
  });

  // Another collection has other carriers
  useEffect(() => {
    setCarrierFilter([]);
    setStatusFilter([]);
    setReturnCyFilter([]);
  }, [activeCollection?.id]);

  useEffect(() => {
    void refreshTrashCount();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeCollection?.id]);

  const selection = useRowSelection<Booking>(
    pageRows,
    getBookingId,
    [activeCollection?.id, debouncedQuery, searchField, carrierFilter.join('\n'), statusFilter.join('\n'), returnCyFilter.join('\n'), hideClosed],
    { pruneMissing: false }
  );
  const selectedIdList = useMemo(() => Array.from(selection.selectedIds), [selection.selectedIds]);

  /** Selected rows even when they live on other pages. */
  const resolveSelectedRows = useCallback(async (): Promise<Booking[]> => {
    if (selection.selectedRows.length === selection.count) return selection.selectedRows;
    return getBookingsByIds(selectedIdList);
  }, [selection.selectedRows, selection.count, selectedIdList]);

  /** Every row the table shows across its pages (search, column filters, the done / cancelled toggle, the sort). */
  const resolveTableRows = useCallback(async (): Promise<Booking[]> => {
    if (!activeCollection) return [];
    const ids = await getBookingIds(activeCollection.id, tableQuery);
    if (ids.length === 0) return [];
    const byId = new Map((await getBookingsByIds(ids)).map((b) => [b.id, b]));
    return ids.map((id) => byId.get(id)).filter((b): b is Booking => !!b);
  }, [activeCollection, tableQuery]);

  const handleSelectAllResults = useCallback(async () => {
    if (!activeCollection) return;
    try {
      const ids = await getBookingIds(activeCollection.id, tableQuery);
      selection.selectIds(ids, true);
    } catch (e: any) {
      addToast(e?.message || t.common.error, 'error');
    }
  }, [activeCollection, tableQuery, selection, addToast, t]);

  const scrollRef = useRef<HTMLDivElement>(null);
  const virtual = useVirtualRows(pageRows.length, scrollRef);

  // Guided tour: table / calendar, and the first booking's detail (its vessel + containers)
  useTourView(view, setView, BOOKING_TOUR_VIEWS);
  const firstRowRef = useRef<Booking | undefined>(undefined);
  firstRowRef.current = pageRows[0];
  useEffect(() => subscribeTourActions((action) => {
    if (action === 'openFirstBooking' && firstRowRef.current) setSelectedBooking(firstRowRef.current);
    else if (action === 'closeBookingDetail' || action === 'restoreViews') setSelectedBooking(null);
  }), []);
  const colSpan = visibleColumns.length + 3;

  // Back to the top when the page or filters change
  useEffect(() => {
    scrollRef.current?.scrollTo({ top: 0 });
  }, [currentPage, pageSize, tableQuery]);

  const headerCheckboxRef = useRef<HTMLInputElement>(null);
  const pageAllSelected = selection.isPageAllSelected(pageRows);
  const pagePartiallySelected = selection.isPagePartiallySelected(pageRows);
  useEffect(() => {
    if (headerCheckboxRef.current) headerCheckboxRef.current.indeterminate = pagePartiallySelected;
  }, [pagePartiallySelected]);

  /**
   * Adds booking PDFs / images to the app-wide reading queue and opens the review window on the first new one:
   * nothing is saved until the user has checked the extracted fields against the document.
   */
  const queueFiles = useStableCallback((files: File[], source: 'upload' | 'paste' | 'drop') => {
    const res = imageQueue.enqueue(files, source);
    if (res.ids.length === 0) return;
    if (res.added > 1) addToast(tf(t.booking.imageQueue.added, { count: res.added }), 'info');
    setFocusImageId(res.ids[0]);
    setIsImageModalOpen(true);
  });

  const handleFilesUpload = async (files: FileList | File[]) => {
    if (!activeCollection || files.length === 0) return;

    // by content, not by name: a photo saved as .pdf or without an extension is still read with OCR
    const identified = await Promise.all(Array.from(files).map(identifyBookingFile));
    const fileArray = identified.filter((f): f is File => f !== null);

    if (fileArray.length === 0) {
      addToast('Vui lòng chọn file định dạng PDF hoặc hình ảnh (.png, .jpg, .jpeg, .webp, .bmp, .gif, .tif)', 'error');
      return;
    }

    // PDFs and images both go to the reading queue and are reviewed before saving
    queueFiles(fileArray, 'drop');
  };

  // Files pasted anywhere in the app (App-level paste handler)
  const handledPasteIdRef = useRef<number | null>(null);
  useEffect(() => {
    if (!pasteRequest || handledPasteIdRef.current === pasteRequest.id) return;
    handledPasteIdRef.current = pasteRequest.id;
    const { images, pdfs, id } = pasteRequest;
    const files = [...pdfs, ...images];
    if (files.length > 0) queueFiles(files, 'paste');
    onPasteRequestHandled?.(id);
  }, [pasteRequest, queueFiles, onPasteRequestHandled]);

  // Bookings added by the folder auto-import (seen by the notification poll): refresh this table
  const { autoImportSeq, bookingLinksSeq, refresh: pollNotifications } = useNotifications();
  const seenAutoImport = useRef(autoImportSeq);
  useEffect(() => {
    const before = seenAutoImport.current;  // null: the first poll only tells where the count stands
    if (autoImportSeq === before) return;
    seenAutoImport.current = autoImportSeq;
    if (before !== null && autoImportSeq !== null) void loadData('refresh');
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [autoImportSeq]);

  // Vessel schedules saved anywhere (a lookup here or in the Vessels tab, a watchlist sync, auto-sync): the bookings
  // matching them carry the ePort cut-off now, so the table and an open booking detail show it without changing tabs
  const seenLinks = useRef(bookingLinksSeq);
  useEffect(() => {
    const before = seenLinks.current;  // null: the first poll only tells where the count stands
    if (bookingLinksSeq === before) return;
    seenLinks.current = bookingLinksSeq;
    if (before !== null && bookingLinksSeq !== null) void loadData('refresh');
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [bookingLinksSeq]);
  // An open booking detail follows its row when the table reloads (e.g. the ePort cut-off just arrived)
  useEffect(() => {
    if (!selectedBooking) return;
    const fresh = pageRows.find((r) => r.id === selectedBooking.id);
    if (fresh && fresh !== selectedBooking) setSelectedBooking(fresh);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pageRows]);

  // Bookings saved from the reading queue (any tab, phone photos included): refresh this table
  const seenSavedVersion = useRef(imageQueue.savedVersion);
  useEffect(() => {
    if (imageQueue.savedVersion === seenSavedVersion.current) return;
    seenSavedVersion.current = imageQueue.savedVersion;
    if (imageQueue.lastSaved?.collectionId === activeCollection?.id) void loadData('refresh');
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [imageQueue.savedVersion]);

  const handleDrop = (e: React.DragEvent) => {
    e.preventDefault();
    setIsDragging(false);
    if (e.dataTransfer.files) {
      handleFilesUpload(e.dataTransfer.files);
    }
  };

  const handleDelete = useStableCallback(async (id: number) => {
    const ok = await confirm({ message: tf(t.booking.trash.deleteConfirm, { days: BOOKING_TRASH_KEEP_DAYS }), danger: true });
    if (!ok) return;
    try {
      await deleteBooking(id);
      addToast(tf(t.booking.bulkActions.deleteSuccess, { count: 1 }), 'success');
      selection.selectIds([id], false);
      await loadData('refresh');
    } catch (e: any) {
      addToast(e.message || t.common.error, 'error');
    }
  });

  const handleClearAll = async () => {
    if (!activeCollection) return;
    const ok = await confirm({ message: tf(t.booking.trash.clearConfirm, { days: BOOKING_TRASH_KEEP_DAYS }), danger: true });
    if (!ok) return;
    try {
      const cleared = await clearBookings(activeCollection.id);
      addToast(tf(t.booking.bulkActions.deleteSuccess, { count: cleared }), 'success');
      selection.clear();
      await loadData('refresh');
    } catch (e: any) {
      addToast(e.message || t.common.error, 'error');
    }
  };

  const copyRow = useStableCallback(async (booking: Booking) => {
    const text = formatRowForCopy(forCopy(booking), columns);
    const success = await copyTextToClipboard(text);
    if (success) {
      addToast(t.common.copySuccess, 'success');
    } else {
      addToast(t.common.error, 'error');
    }
  });

  const openBooking = useCallback((b: Booking) => setSelectedBooking(b), []);
  const openQuickVessel = useCallback((b: Booking) => setQuickVesselBooking(b), []);
  const closeQuickVessel = useCallback(() => setQuickVesselBooking(null), []);
  const closeDetail = useCallback(() => setSelectedBooking(null), []);

  const openCreateBooking = useCallback(() => setBookingForm({ mode: 'create', booking: null }), []);
  const openEditBooking = useStableCallback((booking: Booking) => setBookingForm({ mode: 'edit', booking }));

  const handleBookingSaved = useStableCallback(async (item: Booking, mode: 'create' | 'edit') => {
    if (mode === 'create') {
      // newest bookings are listed first -> go to the first page so the user sees it
      setCurrentPage(1);
    }
    if (selectedBooking?.id === item.id) setSelectedBooking(item);
    await loadData('refresh');
  });

  const eportLabels = useMemo<EportCutoffLabels>(() => ({
    badge: t.booking.eportCutoff.badge,
    tooltip: t.booking.eportCutoff.tooltip,
    tooltipNoOriginal: t.booking.eportCutoff.tooltipNoOriginal,
  }), [t]);

  const noteAddLabels = useMemo<NoteQuickAddLabels>(() => ({
    title: t.booking.noteQuick.title,
    placeholder: t.booking.noteQuick.placeholder,
    hint: t.booking.noteQuick.hint,
    save: t.booking.form.save,
    saving: t.booking.form.saving,
    edit: t.booking.noteQuick.edit,
    editTitle: t.booking.noteQuick.editTitle,
  }), [t]);

  const saveBookingNote = useStableCallback(async (booking: Booking, note: string) => {
    try {
      const { item } = await updateBookingApi(booking.id, { [NOTE_KEY]: note } as Partial<Booking>);
      addToast(note.trim() ? t.booking.noteQuick.saved : t.booking.noteQuick.cleared, 'success');
      await handleBookingSaved(item, 'edit');
    } catch (e: any) {
      const detail = e?.response?.data?.detail;
      throw new Error((typeof detail === 'string' && detail) || e?.message || t.common.error);
    }
  });

  const statusLabels = useMemo<BookingStatusLabels>(() => ({
    labels: t.booking.status.labels,
    overdue: t.booking.status.overdue,
    overdueTooltip: t.booking.status.overdueTooltip,
  }), [t]);

  const calendarLabels = useMemo<BookingCalendarLabels>(() => ({
    prevWeek: t.booking.calendar.prevWeek,
    nextWeek: t.booking.calendar.nextWeek,
    weekNumber: t.booking.calendar.weekNumber,
    pickDate: t.booking.calendar.pickDate,
    thisWeek: t.booking.calendar.thisWeek,
    lastWeek: t.booking.calendar.lastWeek,
    followingWeek: t.booking.calendar.followingWeek,
    weeksAgo: t.booking.calendar.weeksAgo,
    weeksAhead: t.booking.calendar.weeksAhead,
    backToThisWeek: t.booking.calendar.backToThisWeek,
    weekdays: t.booking.calendar.weekdays,
    summary: t.booking.calendar.summary,
    lateSummary: t.booking.calendar.lateSummary,
    exportIcs: t.booking.calendar.exportIcs,
    exportIcsHint: t.booking.calendar.exportIcsHint,
    icsName: t.booking.calendar.icsName,
    undated: t.booking.calendar.undated,
    empty: t.booking.calendar.empty,
    allDay: t.booking.calendar.allDay,
    error: t.booking.calendar.error,
    filterCarrier: t.booking.calendar.filterCarrier,
    filterStatus: t.booking.calendar.filterStatus,
    filterReturnCy: t.booking.calendar.filterReturnCy,
    onlyLate: t.booking.calendar.onlyLate,
    filtersActive: t.booking.calendar.filtersActive,
    clearFilters: t.booking.calendar.clearFilters,
  }), [t]);
  const showCalendarError = useStableCallback((message: string) => addToast(message, 'error'));

  const changeStatus = useStableCallback(async (ids: number[], status: BookingStatus) => {
    if (ids.length === 0) return;
    try {
      const updated = await setBookingStatusApi(ids, status);
      addToast(tf(t.booking.status.changeSuccess, { count: updated, status: t.booking.status.labels[status] }), 'success');
      await loadData('refresh');
    } catch (e: any) {
      const detail = e?.response?.data?.detail;
      addToast((typeof detail === 'string' && detail) || e?.message || t.common.error, 'error');
    }
  });
  const changeRowStatus = useStableCallback((booking: Booking, status: BookingStatus) => changeStatus([booking.id], status));

  // ---------------------------------------------------------------------------
  // Bulk actions
  // ---------------------------------------------------------------------------
  const handleBulkDelete = async () => {
    const ids = selectedIdList;
    if (ids.length === 0) return;
    const ok = await confirm({
      message: tf(t.booking.trash.deleteSelectedConfirm, { count: ids.length, days: BOOKING_TRASH_KEEP_DAYS }),
      danger: true,
    });
    if (!ok) return;
    try {
      setBulkDeleting(true);
      const res = await deleteBookingsBatch(ids);
      const deleted = typeof res?.deleted === 'number' ? res.deleted : ids.length;
      selection.selectIds(ids, false);
      await loadData('refresh');
      addToast(tf(t.booking.bulkActions.deleteSuccess, { count: deleted }), 'success');
    } catch (e: any) {
      const detail = e?.response?.data?.detail;
      addToast((typeof detail === 'string' && detail) || e.message || t.common.error, 'error');
    } finally {
      setBulkDeleting(false);
    }
  };

  const handleBulkCopy = async () => {
    const rows = await resolveSelectedRows();
    if (rows.length === 0) return;
    const ok = await copyTextToClipboard(formatRowsAsTsv(rows.map(forCopy), columns, true));
    addToast(
      ok ? tf(t.booking.bulkActions.copySuccess, { count: rows.length }) : t.common.error,
      ok ? 'success' : 'error'
    );
  };

  const handleBulkVesselLookup = async (mode: BulkVesselLookupMode = 'auto') => {
    if (!activeCollection || vesselLookupProgress) return;
    const collectionId = activeCollection.id;
    let fallbackSite = 'CTL';
    try {
      fallbackSite = localStorage.getItem('last_vessel_site_id') || 'CTL';
    } catch {
      /* ignore */
    }

    if (mode !== 'auto' && mode.site) {
      try {
        localStorage.setItem('last_vessel_site_id', mode.site);
      } catch {
        /* ignore */
      }
    }

    const rows = await resolveSelectedRows();
    const targets = new Map<string, { site: string; name: string; voyage: string }>();
    let skipped = 0;
    rows.forEach((b) => {
      const candidate = getBookingVesselCandidates(b)[0];
      const { name, voyage } = splitVesselVoyage(candidate?.value);
      if (!name) {
        skipped += 1;
        return;
      }
      const site = mode === 'auto' ? (guessSiteFromDepot(b["Full return CY"]) || fallbackSite) : mode.site;
      const key = vesselLookupKey(site, name, voyage);
      if (!targets.has(key)) targets.set(key, { site, name, voyage });
    });

    if (targets.size === 0) {
      addToast(t.booking.bulkActions.lookupNoVessel, 'error');
      return;
    }

    const list = Array.from(targets.values());
    let found = 0;
    let notFound = 0;
    let errors = 0;
    setVesselLookupProgress({ current: 0, total: list.length });
    for (let i = 0; i < list.length; i++) {
      if (!mountedRef.current) return;
      if (i > 0) await new Promise((r) => setTimeout(r, VESSEL_LOOKUP_DELAY_MS));
      if (!mountedRef.current) return;
      setVesselLookupProgress({ current: i + 1, total: list.length });
      const item = list[i];
      try {
        const res = await searchVesselsApi(collectionId, item.site, item.name, item.voyage);
        if (Number(res?.count) > 0) found += 1;
        else notFound += 1;
      } catch (e) {
        console.error('Vessel lookup failed', item, e);
        errors += 1;
      }
    }
    if (mountedRef.current) {
      setVesselLookupProgress(null);
      selection.clear();
      // lookups refresh each booking's ePort cut-off on the server: show it without a manual reload
      await loadData('refresh');
    }
    const summary = tf(t.booking.bulkActions.lookupSummary, { total: list.length, found, notFound, errors });
    const skippedText = skipped > 0 ? ` · ${tf(t.booking.bulkActions.lookupSkipped, { count: skipped })}` : '';
    addToast(summary + skippedText, errors > 0 ? 'error' : found > 0 ? 'success' : 'info');
  };

  const handleOpenExport = async (scope: 'all' | 'selected') => {
    if (!activeCollection) return;
    setExportScope(scope);
    try {
      const rows = scope === 'all' ? await resolveTableRows() : await resolveSelectedRows();
      setExportRows(rows.map(forCopy));
      setIsExportOpen(true);
    } catch (e: any) {
      addToast(e?.message || t.common.error, 'error');
    }
  };

  // Right-click menu: the clicked row's own actions, then the tab's bulk actions for the selection
  const rowMenu = useRowContextMenu<Booking>();
  const handleRowContextMenu = useStableCallback((booking: Booking, e: React.MouseEvent) => {
    e.preventDefault();
    if (!selection.selectedIds.has(booking.id)) {
      selection.clear();
      selection.selectIds([booking.id], true);
    }
    rowMenu.open(booking, e.clientX, e.clientY);
  });

  const bulkActions: BulkAction[] = [
    {
      key: 'status',
      label: t.booking.status.change,
      icon: ListChecks,
      onClick: () => setIsStatusPickerOpen(true),
    },
    {
      key: 'lookup-vessels',
      label: vesselLookupProgress
        ? tf(t.booking.bulkActions.lookupProgress, vesselLookupProgress)
        : t.booking.bulkActions.lookupVessels,
      icon: Ship,
      onClick: () => setIsBulkVesselLookupOpen(true),
      loading: !!vesselLookupProgress,
    },
    {
      key: 'export',
      label: t.bulk.exportSelected,
      icon: FileSpreadsheet,
      onClick: () => handleOpenExport('selected'),
    },
    {
      key: 'copy',
      label: t.bulk.copySelected,
      icon: Copy,
      onClick: handleBulkCopy,
    },
    {
      key: 'move',
      label: t.booking.bulkActions.moveToCollection,
      icon: Layers,
      onClick: () => setIsMoveOpen(true),
    },
    {
      key: 'delete',
      label: t.bulk.deleteSelected,
      icon: Trash2,
      onClick: handleBulkDelete,
      danger: true,
      loading: bulkDeleting,
    },
  ];

  const buildRowMenu = (booking: Booking): MenuGroup[] => {
    const m = t.common.rowMenu;
    const rowItems: MenuGroup['items'] = [
      { key: 'view', label: m.view, icon: Eye, onClick: () => openBooking(booking) },
      { key: 'edit', label: m.edit, icon: Pencil, onClick: () => openEditBooking(booking) },
      { key: 'quick-vessel', label: m.quickVessel, icon: Ship, onClick: () => openQuickVessel(booking) },
    ];
    if (selection.count <= 1) {
      rowItems.push(
        { key: 'copy-row', label: m.copyRow, icon: Copy, onClick: () => copyRow(booking) },
        { key: 'delete-row', label: m.deleteRow, icon: Trash2, onClick: () => handleDelete(booking.id), danger: true },
      );
    }
    const current = booking[STATUS_KEY];
    const statusItems: MenuGroup['items'] = BOOKING_STATUSES.map((s) => ({
      key: `status-${s}`,
      label: t.booking.status.labels[s],
      icon: ListChecks,
      disabled: selection.count <= 1 && current === s,
      onClick: () => changeStatus(selection.count > 1 ? selectedIdList : [booking.id], s),
    }));
    return [
      { items: rowItems.filter((i) => !i.danger) },
      { label: t.booking.status.change, items: statusItems },
      {
        label: tf(m.selectedCount, { count: selection.count }),
        items: bulkMenuItems(bulkActions, selection.count).filter((a) => !a.danger && a.key !== 'status'),
      },
      { items: [...rowItems.filter((i) => i.danger), ...bulkMenuItems(bulkActions, selection.count).filter((a) => a.danger)] },
    ];
  };

  return (
    <div className="flex-1 flex flex-col h-full overflow-hidden p-3.5 gap-2.5 bg-slate-50/50 dark:bg-slate-950/50">
      {/* Top Dropzone */}
      <div
        onDragOver={(e) => { e.preventDefault(); setIsDragging(true); }}
        onDragLeave={() => setIsDragging(false)}
        onDrop={handleDrop}
        onClick={() => fileInputRef.current?.click()}
        className={`relative cursor-pointer p-3 rounded-xl border-2 border-dashed transition-all flex items-center justify-center gap-3 bg-white dark:bg-slate-900/60 shadow-sm shrink-0 ${
          isDragging
            ? 'border-primary-500 bg-primary-50/50 dark:bg-primary-950/20 scale-[1.005]'
            : 'border-slate-200 dark:border-slate-800 hover:border-primary-400 dark:hover:border-primary-600 hover:bg-slate-50/50 dark:hover:bg-slate-900'
        }`}
      >
        <input
          ref={fileInputRef}
          type="file"
          multiple
          accept=".pdf,.png,.jpg,.jpeg,.jfif,.webp,.bmp,.gif,.tif,.tiff,image/*"
          className="hidden"
          onChange={(e) => {
            const files = e.target.files ? Array.from(e.target.files) : [];
            e.target.value = '';
            if (files.length) handleFilesUpload(files);
          }}
        />
        <div className="p-2 bg-primary-100 dark:bg-primary-900/40 text-primary-600 dark:text-primary-400 rounded-lg shrink-0">
          <UploadCloud className="w-5 h-5" />
        </div>
        <div className="flex items-center gap-2 text-xs min-w-0">
          <span className="font-bold text-slate-800 dark:text-slate-100 truncate">
            {t.booking.dropzoneTitle}
          </span>
          <span className="text-slate-400 hidden sm:inline">•</span>
          <span className="text-[11px] text-slate-500 dark:text-slate-400 hidden sm:inline truncate">
            (PDF, PNG, JPG, Screenshot Ctrl+V)
          </span>
        </div>
        {/* Images still waiting in the reading queue: the way back to it once its window was closed */}
        {imageQueue.stats.total > imageQueue.stats.saved && (
          <Tooltip content={t.booking.scanImageTooltip}>
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                setFocusImageId(null);
                setIsImageModalOpen(true);
              }}
              className="shrink-0 whitespace-nowrap flex items-center gap-1.5 px-2.5 py-1 rounded-full text-[11px] font-semibold bg-violet-50 text-violet-700 border border-violet-200 hover:bg-violet-100 dark:bg-violet-950/60 dark:text-violet-300 dark:border-violet-800 dark:hover:bg-violet-900/60 transition-colors"
            >
              {imageQueue.stats.queued + imageQueue.stats.reading > 0
                ? <Loader2 className="w-3 h-3 animate-spin" />
                : <Sparkles className="w-3 h-3" />}
              <span>{t.booking.scanImage}</span>
              <span className="tabular-nums">
                {imageQueue.stats.finished - imageQueue.stats.saved}/{imageQueue.stats.total - imageQueue.stats.saved}
              </span>
            </button>
          </Tooltip>
        )}
      </div>

      {/* Control Bar: Search & Action buttons */}
      <div className="flex flex-wrap items-center justify-between gap-2.5 bg-white dark:bg-slate-900 p-2.5 rounded-xl border border-slate-200 dark:border-slate-800 shadow-sm shrink-0">
        {/* Search */}
        <div className="flex flex-wrap items-center gap-2 flex-1 min-w-0">
        <div className="flex items-center gap-2 flex-1 min-w-[280px] max-w-md">
          <select
            value={searchField}
            onChange={(e) => setSearchField(e.target.value)}
            className="text-xs font-semibold bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-200 border border-slate-200 dark:border-slate-700 rounded-lg px-2.5 py-1.5 focus:ring-2 focus:ring-primary-500 shrink-0"
          >
            <option value="all">{t.common.all}</option>
            <option value="booking_no">{getColLabel("Booking No", t.booking.columns["Booking No"])}</option>
            <option value="carrier">{getColLabel("Carrier", t.booking.columns["Carrier"])}</option>
            <option value="vessel">{getColLabel("Vessel", t.booking.columns["Vessel"])}</option>
            <option value="port_of_discharging">{getColLabel("Port of Discharging", t.booking.columns["Port of Discharging"])}</option>
            <option value="place_of_delivery">{getColLabel("Place of Delivery", t.booking.columns["Place of Delivery"])}</option>
            <option value="ts_port">{getColLabel("T/S Port", t.booking.columns["T/S Port"])}</option>
            <option value="equipment_type">{getColLabel("Equipment Type", t.booking.columns["Equipment Type"])}</option>
            <option value="empty_pickup_cy">{getColLabel("Empty Pick Up CY", t.booking.columns["Empty Pick Up CY"])}</option>
            <option value="full_return_cy">{getColLabel("Full return CY", t.booking.columns["Full return CY"])}</option>
            <option value="pdf_name">{getColLabel("Tên file PDF", t.booking.columns["Tên file PDF"])}</option>
            <option value="note">{getColLabel(NOTE_KEY, t.booking.columns[NOTE_KEY])}</option>
          </select>

          <div className="relative flex-1 min-w-[150px]">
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
        </div>

        {/* Table / calendar and the done-cancelled toggle, right after the search */}
        <div className="flex items-center gap-2 shrink-0">
          <ViewToggle view={view} onChange={setView} labels={t.booking.calendar} />
          <SavedFilters<BookingSavedFilter>
            storageKey="booking_saved_filters"
            labels={t.common.savedFilters}
            canSave={!!(searchQuery.trim() || carrierFilter.length || statusFilter.length || returnCyFilter.length)}
            current={{ q: searchQuery, field: searchField, carriers: carrierFilter, statuses: statusFilter, return_cys: returnCyFilter, hide_closed: hideClosed }}
            describe={(f) => [f.q && `"${f.q}"`, ...(f.carriers ?? []), ...(f.statuses ?? []).map((s) => t.booking.status.labels?.[s as BookingStatus] ?? s), ...(f.return_cys ?? [])].filter(Boolean).join(' · ')}
            onApply={(f) => {
              setSearchQuery(f.q ?? '');
              setSearchField(f.field || 'all');
              setCarrierFilter(f.carriers ?? []);
              setStatusFilter(f.statuses ?? []);
              setReturnCyFilter(f.return_cys ?? []);
              if (typeof f.hide_closed === 'boolean') setHideClosed(f.hide_closed);
            }}
          />
          <Tooltip content={hideClosed ? t.booking.status.hideClosedTooltip : t.booking.status.showClosedTooltip}>
            <button
              type="button"
              role="switch"
              aria-checked={hideClosed}
              data-tour="booking-hide-closed"
              onClick={() => setHideClosed((v) => !v)}
              className={`shrink-0 inline-flex items-center gap-2 rounded-lg border px-2.5 py-1.5 text-[11px] font-semibold transition-colors ${
                hideClosed
                  ? 'bg-amber-50 text-amber-700 border-amber-200 dark:bg-amber-950/50 dark:text-amber-300 dark:border-amber-800'
                  : 'bg-slate-50 text-slate-500 border-slate-200 dark:bg-slate-800/80 dark:text-slate-400 dark:border-slate-700'
              }`}
            >
              {/* A small on/off track: the label says what it does, the knob whether it is doing it */}
              <span aria-hidden className={`relative inline-flex h-4 w-7 shrink-0 rounded-full transition-colors ${
                hideClosed ? 'bg-amber-500' : 'bg-slate-300 dark:bg-slate-600'
              }`}>
                <span className={`absolute top-0.5 h-3 w-3 rounded-full bg-white shadow transition-transform ${
                  hideClosed ? 'translate-x-3.5' : 'translate-x-0.5'
                }`} />
              </span>
              {t.booking.status.hideClosed}
              {closedHidden > 0 && (
                <span
                  className="rounded-full bg-amber-200/80 dark:bg-amber-900/80 px-1.5 text-[10px] font-bold tabular-nums"
                  aria-label={tf(t.booking.status.hiddenCount, { count: closedHidden })}
                >
                  {closedHidden}
                </span>
              )}
            </button>
          </Tooltip>
        </div>
        </div>

        {/* Action Buttons */}
        <div className="flex items-center gap-1.5 shrink-0">
          <Tooltip content={t.booking.form.addTooltip}>
            <button
              type="button"
              onClick={openCreateBooking}
              disabled={!activeCollection}
              className="flex items-center gap-1 px-3 py-1.5 rounded-lg text-xs font-semibold bg-primary-600 hover:bg-primary-700 disabled:opacity-40 text-white shadow-sm transition-all"
            >
              <Plus className="w-3.5 h-3.5" />
              <span>{t.booking.form.addButton}</span>
            </button>
          </Tooltip>

          <div>
            <Tooltip content={t.booking.phone.scanHint}>
              <button
                onClick={() => setIsPhoneCaptureOpen(true)}
                className="relative flex items-center gap-1 px-3 py-1.5 rounded-lg text-xs font-semibold bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 text-slate-700 dark:text-slate-200 border border-slate-200 dark:border-slate-700 transition-colors"
              >
                <Smartphone className="w-3.5 h-3.5" />
                <span>{mobile.session?.active ? t.booking.phone.connected : t.booking.phone.button}</span>
                {mobile.session?.active && (
                  <span className="w-1.5 h-1.5 rounded-full bg-emerald-500 shrink-0" />
                )}
              </button>
            </Tooltip>
          </div>

          <div>
            <Tooltip content="Cấu hình hiển thị và sắp xếp thứ tự các cột">
              <button
                onClick={() => setIsColumnConfigOpen(true)}
                className="flex items-center gap-1 px-2.5 py-1.5 rounded-lg text-xs font-semibold bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 text-slate-700 dark:text-slate-200 border border-slate-200 dark:border-slate-700 transition-colors"
              >
                <SlidersHorizontal className="w-3.5 h-3.5" />
                <span>{t.common.columnsConfig}</span>
              </button>
            </Tooltip>
          </div>

          <ImportButton onClick={() => setIsImportOpen(true)} disabled={!activeCollection}
            label={t.excelImport.button} tooltip={t.excelImport.tooltip} />

          <div data-tour="export">
            <Tooltip content="Xuất danh sách Booking ra file Excel">
              <button
                onClick={() => handleOpenExport('all')}
                disabled={total === 0}
                className="flex items-center gap-1 px-3 py-1.5 rounded-lg text-xs font-semibold bg-emerald-600 hover:bg-emerald-700 disabled:opacity-40 text-white shadow-sm transition-all"
              >
                <FileSpreadsheet className="w-3.5 h-3.5" />
                <span>{t.common.exportExcel}</span>
              </button>
            </Tooltip>
          </div>

          <Tooltip content="Tải lại dữ liệu">
            <button
              onClick={() => loadData('loading')}
              className="p-1.5 rounded-lg text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 border border-slate-200 dark:border-slate-700 transition-colors"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
            </button>
          </Tooltip>

          {total > 0 && (
            <Tooltip content={t.booking.trash.clearTooltip}>
              <button
                onClick={handleClearAll}
                className="p-1.5 rounded-lg text-slate-500 hover:text-rose-600 hover:bg-rose-50 dark:hover:bg-rose-950/40 border border-slate-200 dark:border-slate-700 transition-colors"
              >
                <Trash2 className="w-3.5 h-3.5" />
              </button>
            </Tooltip>
          )}

          <Tooltip content={t.booking.editStats.tooltip}>
            <button
              onClick={() => setEditStatsOpen(true)}
              className="flex items-center gap-1 px-2.5 py-1.5 rounded-lg text-xs font-semibold text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 border border-slate-200 dark:border-slate-700 transition-colors"
            >
              <PencilRuler className="w-3.5 h-3.5" />
              <span>{t.booking.editStats.button}</span>
            </button>
          </Tooltip>
          {editStatsOpen && <BookingEditStatsModal collectionId={activeCollection?.id} onClose={() => setEditStatsOpen(false)} />}

          {onNavigateTab && (
            <Tooltip content={t.booking.tasks.buttonTooltip}>
              <button
                onClick={() => onNavigateTab('tasks')}
                className="flex items-center gap-1 px-2.5 py-1.5 rounded-lg text-xs font-semibold text-amber-700 dark:text-amber-300 hover:bg-amber-50 dark:hover:bg-amber-950/40 border border-amber-200 dark:border-amber-800/60 transition-colors"
              >
                <CalendarClock className="w-3.5 h-3.5" />
                <span>{t.booking.tasks.button}</span>
              </button>
            </Tooltip>
          )}

          <Tooltip content={tf(t.booking.trash.tooltip, { days: BOOKING_TRASH_KEEP_DAYS })}>
            <button
              onClick={() => setIsTrashOpen(true)}
              className="relative flex items-center gap-1 px-2.5 py-1.5 rounded-lg text-xs font-semibold text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 border border-slate-200 dark:border-slate-700 transition-colors"
            >
              <ArchiveRestore className="w-3.5 h-3.5" />
              <span>{t.booking.trash.button}</span>
              {trashCount > 0 && (
                <span className="min-w-[1.1rem] px-1 rounded-full bg-rose-500 text-white text-[10px] leading-4 text-center">
                  {trashCount > 999 ? '999+' : trashCount}
                </span>
              )}
            </button>
          </Tooltip>
        </div>
      </div>

      {hiddenClosed > 0 && (
        <div
          role="status"
          data-testid="booking-hidden-closed"
          className="shrink-0 flex items-center justify-between gap-2 flex-wrap rounded-lg border border-amber-200 dark:border-amber-800/60 bg-amber-50 dark:bg-amber-950/30 px-3 py-1.5 text-[11px] text-amber-800 dark:text-amber-200"
        >
          <span className="flex items-center gap-1.5">
            <EyeOff className="w-3.5 h-3.5 shrink-0" />
            {tf(t.booking.status.hiddenMatches, { count: hiddenClosed, query: debouncedQuery.trim() })}
          </span>
          <button
            type="button"
            onClick={() => setHideClosed(false)}
            className="font-semibold text-amber-900 dark:text-amber-100 underline-offset-2 hover:underline"
          >
            {t.booking.status.showHidden}
          </button>
        </div>
      )}

      {/* Main Table */}
      {view === 'calendar' && activeCollection ? (
        <BookingCalendar
          collectionId={activeCollection.id}
          query={tableQuery}
          reloadKey={calendarReloadKey}
          labels={calendarLabels}
          statusLabels={statusLabels}
          onOpen={openBooking}
          onContextMenu={handleRowContextMenu}
          onChangeStatus={changeRowStatus}
          onError={showCalendarError}
          carriers={carrierFilter}
          onCarriersChange={setCarrierFilter}
          loadCarriers={() => getBookingCarriers(activeCollection.id)}
          statuses={statusFilter}
          onStatusesChange={setStatusFilter}
          loadStatuses={() => getBookingStatuses(activeCollection.id)}
          returnCys={returnCyFilter}
          onReturnCysChange={setReturnCyFilter}
          loadReturnCys={() => getBookingReturnCys(activeCollection.id)}
          filterLabels={t.common.columnFilter}
        />
      ) : (
      <div data-tour="booking-table" className="flex-1 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl relative overflow-hidden flex flex-col shadow-sm min-h-0">
        <TableRefreshBar active={refreshing} />
        <div ref={scrollRef} className="flex-1 overflow-x-auto overflow-y-auto w-full">
          <table className="min-w-full text-left text-xs border-collapse">
            <thead className="sticky top-0 z-10 bg-slate-50 dark:bg-slate-800 border-b border-slate-200 dark:border-slate-700 shadow-sm">
              <tr>
                <th className="py-2 px-2 text-center w-8">
                  <input
                    ref={headerCheckboxRef}
                    type="checkbox"
                    aria-label={t.bulk.selectPage}
                    title={t.bulk.selectPage}
                    checked={pageAllSelected}
                    disabled={loading || pageRows.length === 0}
                    onChange={() => selection.selectPage(pageRows, !pageAllSelected)}
                    className="w-3.5 h-3.5 rounded border-slate-300 dark:border-slate-600 text-primary-600 focus:ring-primary-500 cursor-pointer align-middle"
                  />
                </th>
                <th className="py-2 px-2.5 font-bold text-slate-600 dark:text-slate-300 text-center w-10 shrink-0 text-[11px]">
                  {t.common.stt}
                </th>
                {visibleColumns.map((col) => (
                  <ResizableTh
                    key={col.key}
                    colKey={col.key}
                    tourId={col.key === STATUS_KEY ? 'booking-status-col' : col.key === CUTOFF_KEY ? 'booking-cutoff-col' : undefined}
                    label={col.label}
                    width={columnWidths[col.key]}
                    onResize={startResize}
                    sortDir={sortDirOf(col.key)}
                    onSort={toggleSort}
                    sortLabels={t.common.sort}
                    extra={col.key === 'Carrier' && activeCollection ? (
                      <ColumnValueFilter
                        column={col.label}
                        loadOptions={() => getBookingCarriers(activeCollection.id)}
                        value={carrierFilter}
                        onChange={setCarrierFilter}
                        labels={t.common.columnFilter}
                      />
                    ) : col.key === 'Full return CY' && activeCollection ? (
                      <ColumnValueFilter
                        column={col.label}
                        loadOptions={() => getBookingReturnCys(activeCollection.id)}
                        value={returnCyFilter}
                        onChange={setReturnCyFilter}
                        labels={t.common.columnFilter}
                      />
                    ) : col.key === STATUS_KEY && activeCollection ? (
                      <ColumnValueFilter
                        column={col.label}
                        loadOptions={() => getBookingStatuses(activeCollection.id)}
                        value={statusFilter}
                        onChange={setStatusFilter}
                        labels={t.common.columnFilter}
                        formatOption={(v) => t.booking.status.labels[v as BookingStatus] ?? v}
                      />
                    ) : undefined}
                  />
                ))}
                <th className="py-2 px-2.5 font-bold text-slate-600 dark:text-slate-300 text-center w-28 text-[11px]">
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
                  actionColClass="w-28"
                />
              ) : pageRows.length === 0 ? (
                <tr>
                  <td
                    colSpan={colSpan}
                    className="py-12 text-center text-slate-400 dark:text-slate-500"
                  >
                    <FileText className="w-8 h-8 mx-auto mb-1.5 opacity-30" />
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
                    const booking = pageRows[i];
                    return (
                      <BookingRow
                        key={booking.id ?? i}
                        booking={booking}
                        rowNumber={(currentPage - 1) * pageSize + i + 1}
                        visibleColumns={visibleColumns}
                        columnWidths={columnWidths}
                        selected={selection.selectedIds.has(booking.id)}
                        onToggle={selection.toggle}
                        onOpen={openBooking}
                        onCopy={copyRow}
                        onDelete={handleDelete}
                        onQuickVessel={openQuickVessel}
                        onEdit={openEditBooking}
                        onContextMenu={handleRowContextMenu}
                        vesselTooltip={t.booking.quickVessel.rowTooltip}
                        editLabel={t.booking.form.editTooltip}
                        noteLabel={t.booking.columns["Ghi chú"]}
                        noteAddLabels={noteAddLabels}
                        onSaveNote={saveBookingNote}
                        timeLabels={t.common.relativeTime}
                        eportLabels={eportLabels}
                        statusLabels={statusLabels}
                        onChangeStatus={changeRowStatus}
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
      )}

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
      <BookingStatusPicker
        isOpen={isStatusPickerOpen}
        title={tf(t.booking.status.changeTitle, { count: selection.count })}
        hint={t.booking.status.autoHint}
        labels={statusLabels}
        onPick={(s) => {
          setIsStatusPickerOpen(false);
          void changeStatus(selectedIdList, s);
        }}
        onClose={() => setIsStatusPickerOpen(false)}
      />
      <BookingDetailModal
        isOpen={!!selectedBooking}
        onClose={closeDetail}
        booking={selectedBooking}
        onNavigateTab={onNavigateTab}
        onEdit={openEditBooking}
        linksReloadKey={bookingLinksSeq}
        onVesselSaved={() => void pollNotifications()}
      />

      <QuickVesselSearch
        isOpen={!!quickVesselBooking}
        onClose={closeQuickVessel}
        booking={quickVesselBooking}
        onNavigateTab={onNavigateTab}
        onSaved={() => void pollNotifications()}
      />

      <ImportModal
        isOpen={isImportOpen}
        onClose={() => setIsImportOpen(false)}
        tab="booking"
        collectionId={activeCollection?.id}
        collectionName={activeCollection?.name}
        onImported={() => void loadData('refresh')}
      />

      <ExportModal
        isOpen={isExportOpen}
        onClose={() => setIsExportOpen(false)}
        data={exportRows}
        allColumns={exportColumns}
        filenamePrefix={exportScope === 'selected' ? 'bookings_selected' : 'bookings'}
        tab="booking"
        collectionName={activeCollection?.name}
        portTemplates
      />

      <MoveToCollectionModal
        isOpen={isMoveOpen}
        onClose={() => setIsMoveOpen(false)}
        entity="bookings"
        ids={selectedIdList}
        onDone={(result) => {
          selection.clear();
          if (!result.copy) loadData('refresh');
        }}
      />

      <BookingTrashModal
        isOpen={isTrashOpen}
        onClose={() => setIsTrashOpen(false)}
        collectionId={activeCollection?.id ?? null}
        onChanged={() => loadData('refresh')}
      />

      <BulkVesselLookupModal
        isOpen={isBulkVesselLookupOpen}
        onClose={() => setIsBulkVesselLookupOpen(false)}
        selectedCount={selection.count}
        onStart={(mode) => handleBulkVesselLookup(mode)}
      />

      <ColumnConfigModal
        isOpen={isColumnConfigOpen}
        onClose={() => setIsColumnConfigOpen(false)}
        columns={columns}
        onChange={setColumns}
        onReset={resetColumns}
      />

      <ImageBookingModal
        isOpen={isImageModalOpen}
        onClose={() => setIsImageModalOpen(false)}
        focusItemId={focusImageId}
      />

      <PhoneCaptureModal
        isOpen={isPhoneCaptureOpen}
        onClose={() => setIsPhoneCaptureOpen(false)}
      />

      <BookingFormModal
        isOpen={!!bookingForm}
        mode={bookingForm?.mode ?? 'create'}
        booking={bookingForm?.booking}
        onClose={() => setBookingForm(null)}
        onSaved={handleBookingSaved}
      />
    </div>
  );
};

