import axios from 'axios';
import {
  Collection, Booking, BookingEditStats, BookingLinks, BookingStatus, ExportColumn, ExportTab, ExportTemplate, ImportTab, ImportMode, ImportPreview, ImportCommitResult, VesselSchedule, VesselWatchlist, ContainerInfo, ContainerWatchlist, ColorRule,
  AutoSyncStatus, AutoSyncMode, ImageExtractResult, ContainerImageResult, BulkEntity,
  VesselWatchlistBatchItem, ContainerWatchlistBatchItem, ResyncResult, RunSyncNowStatus,
  PageResult, ContainerPageResult, TableQuery, MobileSession, AppNotification, NotificationSettings,
  AutoImportSettings, AutoImportFile, AutoImportRunResult, AutoImportSchedule, BookingPageResult, BookingTask, BookingTasks,
  FleetVehicle, FleetDriver, FleetAssignment, FleetDocument, VehicleCategory, VehicleStatus, VehicleStatusResult, FleetHistoryPage,
  FleetTrashedVehicle, FleetTrashedDriver, FleetTrashedTrailer, DriverDocument, VehicleDocument, FleetTrailer, FleetHitch, FleetHitchPage, HitchResult, VehicleTrailerResult,
  FuelAttachCandidate, FuelEntriesResponse, FuelFilters, FuelEntry, FuelEntryInput, FuelEvidence, FuelProduct, FuelRole, FuelPhotoLabel, FuelPrice, FuelPriceInput, FuelProofSlot, FuelStats, FuelStatus, FuelView, FuelWatchedThread, ZaloConversation,
} from '../types';

// The Docker build sets VITE_API_BASE=/api/v1 (same origin as the page); Electron keeps the local backend.
const API_BASE: string = (import.meta as any).env?.VITE_API_BASE || 'http://127.0.0.1:8000/api/v1';

/** Timeout for long-running calls (ePort resync, PDF upload, image extraction). */
export const LONG_TIMEOUT = 180000;

export const DEFAULT_GEMINI_MODEL = 'gemini-2.5-flash';
export const FALLBACK_GEMINI_MODELS = ['gemini-2.5-flash', 'gemini-2.5-flash-lite', 'gemini-2.5-pro'];

export const apiClient = axios.create({
  baseURL: API_BASE,
  timeout: 60000,
});

import { reportClientLog, setClientLogTransport, ClientLogPayload } from './clientLogger';

export interface LogEntry { time: string; level: string; logger: string; request_id: string; message: string }

export const sendClientLogApi = async (payload: ClientLogPayload): Promise<void> => {
  await apiClient.post('/logs/client', payload, { timeout: 10000 });
};
setClientLogTransport(sendClientLogApi);

apiClient.interceptors.response.use(
  (res) => res,
  (error) => {
    const cfg = error?.config || {};
    const target = `${String(cfg.method || 'get').toUpperCase()} ${cfg.url || ''}`;
    if (!String(cfg.url || '').includes('/logs/client')) {
      if (!error?.response) {
        reportClientLog('warning', `Network error: ${target}`, { context: { code: error?.code } });
      } else if (error.response.status >= 500) {
        reportClientLog('error', `HTTP ${error.response.status}: ${target}`, {
          context: { request_id: error.response.headers?.['x-request-id'], detail: error.response.data?.detail },
        });
      }
    }
    return Promise.reject(error);
  }
);

export const getLogsApi = async (params: { source?: 'app' | 'errors'; level?: string; q?: string; limit?: number }) =>
  (await apiClient.get<{ entries: LogEntry[]; log_dir: string }>('/logs', { params })).data;

export const downloadLogsZipApi = async (): Promise<{ blob: Blob; filename: string }> => {
  const res = await apiClient.get('/logs/export', { responseType: 'blob', timeout: LONG_TIMEOUT });
  const match = /filename="?([^"]+)"?/.exec(res.headers['content-disposition'] || '');
  return { blob: res.data, filename: match?.[1] || 'auto-read-pdf-logs.zip' };
};

// Repeated keys ('carriers=A&carriers=B') as FastAPI reads lists, not axios' default 'carriers[]='
const listParams = { indexes: null } as const;

/** Distinct values of a table's filter column with their row counts ('' = blank). */
export interface ColumnValueCount {
  carrier: string;
  count: number;
}

const tableParams = (collectionId: number, q: TableQuery, extra: Record<string, number> = {}) => {
  const params: Record<string, string | number | string[]> = { collection_id: collectionId, ...extra };
  if (q.search_query) params.search_query = q.search_query;
  if (q.search_field && q.search_field !== 'all') params.search_field = q.search_field;
  if (q.event_type && q.event_type !== 'ALL') params.event_type = q.event_type;
  if (q.sort_by) {
    params.sort_by = q.sort_by;
    params.sort_dir = q.sort_dir || 'asc';
  }
  if (q.carriers?.length) params.carriers = q.carriers;
  if (q.statuses?.length) params.statuses = q.statuses;
  if (q.return_cys?.length) params.return_cys = q.return_cys;
  if (q.hide_closed) params.hide_closed = 'true';
  return params;
};

// Collections
export const getCollections = async (withCounts = false): Promise<Collection[]> => {
  const res = await apiClient.get<Collection[]>('/collections', { params: withCounts ? { with_counts: true } : undefined });
  return res.data;
};

export const createCollection = async (name: string): Promise<{ id: number; name: string }> => {
  const res = await apiClient.post('/collections', { name });
  return res.data;
};

export const renameCollectionApi = async (id: number, name: string): Promise<{ id: number; name: string }> =>
  (await apiClient.put<{ status: string; id: number; name: string }>(`/collections/${id}`, { name })).data;

export const deleteCollection = async (id: number): Promise<void> => {
  await apiClient.delete(`/collections/${id}`);
};

export const updateCollectionSettings = async (id: number, settings: string): Promise<void> => {
  await apiClient.put(`/collections/${id}/settings`, { settings });
};

// Bookings
export const getBookings = async (collectionId: number, query?: string, field?: string): Promise<Booking[]> => {
  const params: any = { collection_id: collectionId };
  if (query) params.search_query = query;
  if (field && field !== 'all') params.search_field = field;
  const res = await apiClient.get<Booking[]>('/bookings', { params });
  return res.data;
};

export const getBookingLinks = async (bookingId: number): Promise<BookingLinks> =>
  (await apiClient.get<BookingLinks>(`/bookings/${bookingId}/links`)).data;

export const getBookingsPage = async (collectionId: number, limit: number, offset: number, q: TableQuery): Promise<BookingPageResult> =>
  (await apiClient.get<BookingPageResult>('/bookings/page', { params: tableParams(collectionId, q, { limit, offset }), paramsSerializer: listParams })).data;
export const getBookingIds = async (collectionId: number, q: TableQuery): Promise<number[]> =>
  (await apiClient.get<{ ids: number[] }>('/bookings/ids', { params: tableParams(collectionId, q), paramsSerializer: listParams })).data.ids;
export const getBookingCarriers = async (collectionId: number): Promise<ColumnValueCount[]> =>
  (await apiClient.get<ColumnValueCount[]>('/bookings/carriers', { params: { collection_id: collectionId } })).data;
export const getBookingReturnCys = async (collectionId: number): Promise<ColumnValueCount[]> =>
  (await apiClient.get<ColumnValueCount[]>('/bookings/return-cys', { params: { collection_id: collectionId } })).data;
/** Bookings whose cut-off falls between two days ('YYYY-MM-DD'), with the table's filters (its sort is ignored). */
export const getBookingEditStatsApi = async (collectionId?: number): Promise<BookingEditStats> =>
  (await apiClient.get<BookingEditStats>('/bookings/edit-stats', { params: collectionId ? { collection_id: collectionId } : {} })).data;

export const getBookingsCalendar = async (
  collectionId: number, dateFrom: string, dateTo: string, q: TableQuery,
): Promise<{ items: Booking[]; undated: number }> =>
  (await apiClient.get<{ items: Booking[]; undated: number }>('/bookings/calendar', {
    params: { ...tableParams(collectionId, { ...q, sort_by: undefined }), date_from: dateFrom, date_to: dateTo },
    paramsSerializer: listParams,
  })).data;
/** Open bookings by cut-off (passed / today / tomorrow) of one collection, or of all when none is given */
export const getBookingTasksApi = async (collectionId?: number | null): Promise<BookingTasks> =>
  (await apiClient.get<BookingTasks>('/bookings/today', {
    params: collectionId ? { collection_id: collectionId } : {}, timeout: 15000,
  })).data;
/** Bookings of every collection whose booking no, vessel or carrier contains `q`, open ones first */
export const lookupBookingTasksApi = async (q: string, limit = 12): Promise<BookingTask[]> =>
  (await apiClient.get<BookingTask[]>('/bookings/lookup', { params: { q, limit } })).data;
export const getBookingStatuses = async (collectionId: number): Promise<ColumnValueCount[]> =>
  (await apiClient.get<{ status: string; count: number }[]>('/bookings/statuses', { params: { collection_id: collectionId } }))
    .data.map((s) => ({ carrier: s.status, count: s.count }));
export const setBookingStatusApi = async (ids: number[], status: BookingStatus): Promise<number> =>
  (await apiClient.post<{ updated: number }>('/bookings/status', { ids, status })).data.updated;
export const getBookingsByIds = async (ids: number[]): Promise<Booking[]> =>
  (await apiClient.post<Booking[]>('/bookings/by-ids', { ids }, { timeout: LONG_TIMEOUT })).data;

export interface PortTemplate { id: string; label: string }
export const getPortTemplatesApi = async (): Promise<PortTemplate[]> =>
  (await apiClient.get<PortTemplate[]>('/bookings/port-templates')).data;

export interface PortTemplateRequest { template: string; ids: number[]; goods: string; owner: string }
/** The sheet's headers, its first rows and its row count (one per container). */
export const previewPortTemplateApi = async (req: PortTemplateRequest, limit = 10): Promise<{ headers: string[]; rows: string[][]; total: number }> =>
  (await apiClient.post(`/bookings/port-template-preview?limit=${limit}`, req, { timeout: LONG_TIMEOUT })).data;
/** The port's container-registration sheet for these bookings, one row per container. */
export const exportPortTemplateApi = async (req: PortTemplateRequest, filename: string): Promise<Blob> =>
  (await apiClient.post('/bookings/export-port-template', { ...req, filename }, { responseType: 'blob', timeout: LONG_TIMEOUT })).data;

/**
 * Extract booking fields from an image. Returns the full result
 * `{data, engine_used, warnings}` so callers can surface engine failures.
 */
export const extractBookingImageDetailedApi = async (file: File, apiKey?: string, signal?: AbortSignal): Promise<ImageExtractResult> => {
  const formData = new FormData();
  formData.append('file', file);
  if (apiKey) {
    formData.append('api_key', apiKey);
  }
  const res = await apiClient.post<{
    status: string;
    data: Partial<Booking>;
    engine_used?: ImageExtractResult['engine_used'];
    warnings?: string[];
    model_used?: string | null;
    gemini_error_kind?: string | null;
  }>('/bookings/extract-image', formData, {
    headers: { 'Content-Type': 'multipart/form-data' },
    timeout: LONG_TIMEOUT,
    signal,
  });
  return {
    data: res.data?.data || {},
    engine_used: res.data?.engine_used || 'none',
    warnings: Array.isArray(res.data?.warnings) ? res.data.warnings : [],
    model_used: res.data?.model_used ?? null,
    gemini_error_kind: res.data?.gemini_error_kind ?? null,
  };
};

/** Reads container number / tare / max gross from a photo of a container door. Saves nothing. */
export const extractContainerImageApi = async (file: File, apiKey?: string, signal?: AbortSignal): Promise<ContainerImageResult> => {
  const formData = new FormData();
  formData.append('file', file);
  if (apiKey) formData.append('api_key', apiKey);
  const res = await apiClient.post<Partial<ContainerImageResult>>('/containers/extract-image', formData, {
    headers: { 'Content-Type': 'multipart/form-data' },
    timeout: LONG_TIMEOUT,
    signal,
  });
  return {
    data: res.data?.data || { container_no: '', tare_kg: null, max_gross_kg: null, check_digit_ok: null, seal_no: '', seal_brand: '' },
    engine_used: res.data?.engine_used || 'none',
    warnings: Array.isArray(res.data?.warnings) ? res.data.warnings : [],
    model_used: res.data?.model_used ?? null,
    gemini_error_kind: res.data?.gemini_error_kind ?? null,
  };
};

export interface PdfPreview {
  /** JPEG data URLs, one per rendered page */
  pages: string[];
  page_count: number;
  /** The PDF has more pages than were rendered */
  truncated: boolean;
}

/** Page images of a PDF for the review window (nothing is saved). */
export const pdfPreviewApi = async (file: File, signal?: AbortSignal): Promise<PdfPreview> => {
  const formData = new FormData();
  formData.append('file', file);
  const res = await apiClient.post<PdfPreview>('/bookings/pdf-preview', formData, {
    headers: { 'Content-Type': 'multipart/form-data' },
    timeout: LONG_TIMEOUT,
    signal,
  });
  return res.data;
};

/** Backward-compatible: returns only `.data`. Prefer `extractBookingImageDetailedApi`. */
export const extractBookingImageApi = async (file: File, apiKey?: string): Promise<Partial<Booking>> => {
  const result = await extractBookingImageDetailedApi(file, apiKey);
  return result.data;
};

/** Which of these Booking Nos already exist in the collection. */
export const checkBookingDuplicatesApi = async (collectionId: number, bookingNos: string[]): Promise<string[]> =>
  (await apiClient.post<{ existing: string[] }>('/bookings/check-duplicates', { collection_id: collectionId, booking_nos: bookingNos })).data.existing || [];

/** `overwrite` replaces the newest booking with the same Booking No instead of adding a row. */
export const saveManualBookingApi = async (
  collectionId: number,
  booking: Partial<Booking>,
  overwrite = false
): Promise<{ item: Booking; warnings: string[]; overwritten: boolean }> => {
  const res = await apiClient.post<{ status: string; id: number; item: Booking; warnings?: string[]; overwritten?: boolean }>('/bookings/manual-save', {
    collection_id: collectionId,
    booking,
    ...(overwrite ? { overwrite: true } : {}),
  });
  return { item: res.data.item, warnings: res.data.warnings || [], overwritten: !!res.data.overwritten };
};

export const updateBookingApi = async (id: number, booking: Partial<Booking>): Promise<{ item: Booking; warnings: string[] }> => {
  const res = await apiClient.put<{ status: string; item: Booking; warnings?: string[] }>(`/bookings/${id}`, { booking });
  return { item: res.data.item, warnings: res.data.warnings || [] };
};

export const deleteBooking = async (id: number): Promise<void> => {
  await apiClient.delete(`/bookings/${id}`);
};

export const clearBookings = async (collectionId: number): Promise<number> =>
  (await apiClient.delete<{ deleted: number }>(`/bookings/clear/${collectionId}`)).data.deleted;

export const deleteBookingsBatch = async (ids: number[]): Promise<{ status: string; deleted: number }> => {
  const res = await apiClient.post('/bookings/batch-delete', { ids });
  return res.data;
};

export interface TrashedRowFields { deleted_at: string; purge_at: string; days_left: number }
export type TrashedBooking = Booking & TrashedRowFields;

/** The /trash endpoints of the vessel and container routers (backend/app/api/trash.py). */
const trashApi = <T,>(base: string) => ({
  list: async (collectionId: number, limit: number, offset: number): Promise<PageResult<T> & { keep_days: number }> =>
    (await apiClient.get(`${base}/trash`, { params: { collection_id: collectionId, limit, offset } })).data,
  ids: async (collectionId: number): Promise<number[]> =>
    (await apiClient.get<{ ids: number[] }>(`${base}/trash/ids`, { params: { collection_id: collectionId } })).data.ids || [],
  count: async (collectionId: number): Promise<number> =>
    (await apiClient.get<{ count: number }>(`${base}/trash/count`, { params: { collection_id: collectionId } })).data.count,
  restore: async (ids: number[]): Promise<{ restored: number; superseded: number }> =>
    (await apiClient.post<{ restored: number; superseded: number }>(`${base}/trash/restore`, { ids })).data,
  deleteNow: async (ids: number[]): Promise<number> =>
    (await apiClient.post<{ deleted: number }>(`${base}/trash/delete`, { ids })).data.deleted,
});

export const getBookingTrash = async (
  collectionId: number, limit: number, offset: number,
): Promise<PageResult<TrashedBooking> & { keep_days: number }> =>
  (await apiClient.get('/bookings/trash', { params: { collection_id: collectionId, limit, offset } })).data;

export const getBookingTrashIds = async (collectionId: number): Promise<number[]> =>
  (await apiClient.get<{ ids: number[] }>('/bookings/trash/ids', { params: { collection_id: collectionId } })).data.ids || [];

export const deleteTrashedBookingsApi = async (ids: number[]): Promise<number> =>
  (await apiClient.post<{ status: string; deleted: number }>('/bookings/trash/delete', { ids })).data.deleted;

export const getBookingTrashCount = async (collectionId: number): Promise<number> =>
  (await apiClient.get<{ count: number }>('/bookings/trash/count', { params: { collection_id: collectionId } })).data.count;

export const restoreBookingsApi = async (ids: number[]): Promise<number> =>
  (await apiClient.post<{ status: string; restored: number }>('/bookings/trash/restore', { ids })).data.restored;

// Vessels
export const getVessels = async (collectionId: number, query?: string, field?: string): Promise<VesselSchedule[]> => {
  const params: any = { collection_id: collectionId };
  if (query) params.search_query = query;
  if (field && field !== 'all') params.search_field = field;
  const res = await apiClient.get<VesselSchedule[]>('/vessels', { params });
  return res.data;
};

export const getVesselsPage = async (collectionId: number, limit: number, offset: number, q: TableQuery): Promise<PageResult<VesselSchedule>> =>
  (await apiClient.get<PageResult<VesselSchedule>>('/vessels/page', { params: tableParams(collectionId, q, { limit, offset }), paramsSerializer: listParams })).data;
/** Vessel schedules whose closing time falls between two days ('YYYY-MM-DD'), with the table's search. */
export const getVesselsCalendar = async (
  collectionId: number, dateFrom: string, dateTo: string, q: TableQuery,
): Promise<{ items: VesselSchedule[]; undated: number }> =>
  (await apiClient.get<{ items: VesselSchedule[]; undated: number }>('/vessels/calendar', {
    params: { ...tableParams(collectionId, { ...q, sort_by: undefined }), date_from: dateFrom, date_to: dateTo },
    paramsSerializer: listParams,
  })).data;
export const getVesselIds = async (collectionId: number, q: TableQuery): Promise<number[]> =>
  (await apiClient.get<{ ids: number[] }>('/vessels/ids', { params: tableParams(collectionId, q), paramsSerializer: listParams })).data.ids;
export const getVesselsByIds = async (ids: number[]): Promise<VesselSchedule[]> =>
  (await apiClient.post<VesselSchedule[]>('/vessels/by-ids', { ids }, { timeout: LONG_TIMEOUT })).data;

export const searchVesselsApi = async (
  collectionId: number, siteId: string, vesselName: string, voyage?: string, options: { save?: boolean } = {}
): Promise<any> => {
  const res = await apiClient.post('/vessels/search', {
    collection_id: collectionId,
    site_id: siteId,
    vessel_name: vesselName,
    voyage: voyage || null,
    save: options.save ?? true,
  });
  return res.data;
};

export const saveVesselResultsApi = async (collectionId: number, items: Record<string, any>[]) =>
  (await apiClient.post<{ status: string; saved: number }>('/vessels/save', { collection_id: collectionId, items })).data;


export const deleteVessel = async (id: number): Promise<void> => {
  await apiClient.delete(`/vessels/${id}`);
};

export const deleteVesselsBatch = async (ids: number[]): Promise<number> =>
  (await apiClient.post<{ deleted_count: number }>('/vessels/batch-delete', { ids })).data.deleted_count;

export const clearVessels = async (collectionId: number): Promise<number> =>
  (await apiClient.delete<{ deleted: number }>(`/vessels/clear/${collectionId}`)).data.deleted;

export type TrashedVessel = VesselSchedule & TrashedRowFields;
export const vesselTrashApi = trashApi<TrashedVessel>('/vessels');

export const getVesselWatchlist = async (collectionId: number): Promise<VesselWatchlist[]> => {
  const res = await apiClient.get<VesselWatchlist[]>('/vessels/watchlist', { params: { collection_id: collectionId } });
  return res.data;
};

export const addVesselWatchlist = async (collectionId: number, siteId: string, vesselName: string, voyage: string): Promise<void> => {
  await apiClient.post('/vessels/watchlist', {
    collection_id: collectionId,
    site_id: siteId,
    vessel_name: vesselName,
    voyage,
  });
};

export const deleteVesselWatchlist = async (watchlistId: number): Promise<void> => {
  await apiClient.delete(`/vessels/watchlist/${watchlistId}`);
};

export const syncVesselWatchlist = async (collectionId: number): Promise<any> => {
  const res = await apiClient.post(`/vessels/watchlist/sync?collection_id=${collectionId}`, undefined, {
    timeout: LONG_TIMEOUT,
  });
  return res.data;
};

export const addVesselWatchlistBatch = async (
  collectionId: number,
  items: VesselWatchlistBatchItem[]
): Promise<{ status: string; added: number }> => {
  const res = await apiClient.post('/vessels/watchlist/batch-add', { collection_id: collectionId, items });
  return res.data;
};

export const removeVesselWatchlistBatch = async (ids: number[]): Promise<{ status: string; removed: number }> => {
  const res = await apiClient.post('/vessels/watchlist/batch-remove', { ids });
  return res.data;
};

/** Re-query ePort for the given vessel_schedules ids. */
export const resyncVesselsApi = async (ids: number[]): Promise<ResyncResult> => {
  const res = await apiClient.post<ResyncResult>('/vessels/resync', { ids }, { timeout: LONG_TIMEOUT });
  return res.data;
};

// Containers
export const getContainers = async (collectionId: number, query?: string, field?: string): Promise<ContainerInfo[]> => {
  const params: any = { collection_id: collectionId };
  if (query) params.search_query = query;
  if (field && field !== 'all') params.search_field = field;
  const res = await apiClient.get<ContainerInfo[]>('/containers', { params });
  return res.data;
};

export const getContainersPage = async (collectionId: number, limit: number, offset: number, q: TableQuery): Promise<ContainerPageResult> =>
  (await apiClient.get<ContainerPageResult>('/containers/page', { params: tableParams(collectionId, q, { limit, offset }), paramsSerializer: listParams })).data;
export const getContainerIds = async (collectionId: number, q: TableQuery): Promise<number[]> =>
  (await apiClient.get<{ ids: number[] }>('/containers/ids', { params: tableParams(collectionId, q), paramsSerializer: listParams })).data.ids;
/** Line operators of the collection's containers (the container table's filter column). */
export const getContainerLineOpers = async (collectionId: number): Promise<ColumnValueCount[]> =>
  (await apiClient.get<ColumnValueCount[]>('/containers/carriers', { params: { collection_id: collectionId } })).data;
export const getContainersByIds = async (ids: number[]): Promise<ContainerInfo[]> =>
  (await apiClient.post<ContainerInfo[]>('/containers/by-ids', { ids }, { timeout: LONG_TIMEOUT })).data;

export interface SpItcCaptchaResponse {
  session_id: string;
  image_data: string;
  /** Seconds until the app forgets this captcha (a code typed after that is refused as expired) */
  expires_in?: number;
}

export const getSpItcCaptchaApi = async (): Promise<SpItcCaptchaResponse> => {
  const res = await apiClient.get<SpItcCaptchaResponse>('/containers/sp-itc-captcha');
  return res.data;
};

export const searchContainersApi = async (
  collectionId: number,
  siteId: string,
  containerNos: string,
  isSearchByInYard: boolean = false,
  isSearchByBatch: boolean = false,
  captchaCode?: string,
  captchaSessionId?: string,
  options: { save?: boolean } = {},
): Promise<any> => {
  const res = await apiClient.post('/containers/search', {
    collection_id: collectionId,
    site_id: siteId,
    container_nos: containerNos,
    is_search_by_in_yard: isSearchByInYard,
    is_search_by_batch: isSearchByBatch,
    captcha_code: captchaCode || undefined,
    captcha_session_id: captchaSessionId || undefined,
    save: options.save ?? true,
  });
  return res.data;
};

export const saveContainerResultsApi = async (collectionId: number, items: Record<string, any>[]) =>
  (await apiClient.post<{ status: string; saved: number }>('/containers/save', { collection_id: collectionId, items })).data;

export const deleteContainer = async (id: number): Promise<void> => {
  await apiClient.delete(`/containers/${id}`);
};

export const deleteContainersBatch = async (ids: number[]): Promise<number> =>
  (await apiClient.post<{ deleted_count: number }>('/containers/batch-delete', { ids })).data.deleted_count;

export const clearContainers = async (collectionId: number): Promise<number> =>
  (await apiClient.delete<{ deleted: number }>(`/containers/clear/${collectionId}`)).data.deleted;

export type TrashedContainer = ContainerInfo & TrashedRowFields;
export const containerTrashApi = trashApi<TrashedContainer>('/containers');

export const getContainerWatchlist = async (collectionId: number): Promise<ContainerWatchlist[]> => {
  const res = await apiClient.get<ContainerWatchlist[]>('/containers/watchlist', { params: { collection_id: collectionId } });
  return res.data;
};

export const addContainerWatchlist = async (collectionId: number, siteId: string, containerNo: string, eventType?: string): Promise<void> => {
  await apiClient.post('/containers/watchlist', {
    collection_id: collectionId,
    site_id: siteId,
    container_no: containerNo,
    event_type: eventType || '',
  });
};

export const deleteContainerWatchlist = async (watchlistId: number): Promise<void> => {
  await apiClient.delete(`/containers/watchlist/${watchlistId}`);
};

export const syncContainerWatchlist = async (collectionId: number): Promise<any> => {
  const res = await apiClient.post(`/containers/watchlist/sync?collection_id=${collectionId}`, undefined, {
    timeout: LONG_TIMEOUT,
  });
  return res.data;
};

export const addContainerWatchlistBatch = async (
  collectionId: number,
  items: ContainerWatchlistBatchItem[]
): Promise<{ status: string; added: number }> => {
  const res = await apiClient.post('/containers/watchlist/batch-add', { collection_id: collectionId, items });
  return res.data;
};

export const removeContainerWatchlistBatch = async (ids: number[]): Promise<{ status: string; removed: number }> => {
  const res = await apiClient.post('/containers/watchlist/batch-remove', { ids });
  return res.data;
};

/** Re-query ePort for the given containers ids. */
export const resyncContainersApi = async (ids: number[], options: { allEvents?: boolean } = {}): Promise<ResyncResult> => {
  const res = await apiClient.post<ResyncResult>('/containers/resync', { ids, all_events: !!options.allEvents }, { timeout: LONG_TIMEOUT });
  return res.data;
};

/** SP-ITC: look the booking up and save its containers linked to it (SP-ITC's container search has no booking no.) */
export const syncSpItcBookingApi = async (bookingId: number): Promise<ResyncResult> => {
  const res = await apiClient.post<ResyncResult>('/containers/sp-itc-booking',
    { booking_id: bookingId }, { timeout: LONG_TIMEOUT });
  return res.data;
};

// Collections — move / copy items between collections
export const moveItemsToCollection = async (
  entity: BulkEntity,
  ids: number[],
  targetCollectionId: number,
  copy: boolean = false
): Promise<{ status: string; moved: number }> => {
  const res = await apiClient.post('/collections/move', {
    entity,
    ids,
    target_collection_id: targetCollectionId,
    copy,
  });
  return res.data;
};

// Export & Backup
export const exportExcelApi = async (data: any[], selectedColumns: string[]): Promise<Blob> => {
  const res = await apiClient.post('/export/excel', {
    data,
    selected_columns: selectedColumns,
  }, { responseType: 'blob' });
  return res.data;
};

/** Rows keyed by column key; each column's header, colour and fill in order. */
export const exportColumnsExcelApi = async (data: Record<string, unknown>[], columns: ExportColumn[], filename: string): Promise<Blob> =>
  (await apiClient.post('/export/excel', { data, columns, filename }, { responseType: 'blob', timeout: LONG_TIMEOUT })).data;

/** Excel import: a blank template, a preview that writes nothing, then the commit of the previewed rows. */
export const importExcelApi = {
  template: async (tab: ImportTab): Promise<Blob> =>
    (await apiClient.get(`/import/${tab}/template`, { responseType: 'blob' })).data,
  preview: async (tab: ImportTab, file: File, mode: ImportMode, collectionId?: number | null, sheet?: string | null)
    : Promise<ImportPreview> => {
    const form = new FormData();
    form.append('file', file);
    form.append('mode', mode);
    if (collectionId) form.append('collection_id', String(collectionId));
    if (sheet) form.append('sheet', sheet);
    return (await apiClient.post<ImportPreview>(`/import/${tab}/preview`, form, { timeout: LONG_TIMEOUT })).data;
  },
  commit: async (tab: ImportTab, rows: { row_no: number; data: Record<string, unknown> }[], mode: ImportMode,
    collectionId?: number | null): Promise<ImportCommitResult> =>
    (await apiClient.post<ImportCommitResult>(`/import/${tab}/commit`,
      { rows, mode, collection_id: collectionId || null }, { timeout: LONG_TIMEOUT })).data,
};

type ExportTemplateInput = Pick<ExportTemplate, 'name' | 'filename' | 'columns'>;
export const exportTemplatesApi = {
  list: async (tab: ExportTab): Promise<ExportTemplate[]> =>
    (await apiClient.get<ExportTemplate[]>('/export/templates', { params: { tab } })).data,
  create: async (tab: ExportTab, input: ExportTemplateInput): Promise<ExportTemplate> =>
    (await apiClient.post<ExportTemplate>('/export/templates', { tab, ...input })).data,
  update: async (id: number, input: ExportTemplateInput): Promise<ExportTemplate> =>
    (await apiClient.put<ExportTemplate>(`/export/templates/${id}`, input)).data,
  remove: async (id: number): Promise<void> => {
    await apiClient.delete(`/export/templates/${id}`);
  },
};

export const getBackupDb = async (): Promise<any> => {
  const res = await apiClient.get('/backup');
  return res.data;
};

export type RestoreMode = 'merge' | 'replace';

export const restoreBackupDb = async (backupData: unknown, mode: RestoreMode = 'merge') => {
  const res = await apiClient.post<{ status: string; message: string; mode: RestoreMode }>(
    '/restore', backupData, { params: { mode }, timeout: LONG_TIMEOUT });
  return res.data;
};

const DEFAULT_AUTO_SYNC_STATUS: AutoSyncStatus = {
  enabled: false,
  mode: 'interval',
  interval_minutes: 10,
  times: [],
  running: false,
  last_run_at: null,
  last_run_result: null,
  next_run_at: null,
};

/** Normalizes a (possibly older-backend) scheduler payload into a full AutoSyncStatus. */
export const normalizeAutoSyncStatus = (raw: any): AutoSyncStatus => {
  const r = raw && typeof raw === 'object' ? raw : {};
  const interval = Number(r.interval_minutes);
  return {
    enabled: !!r.enabled,
    mode: r.mode === 'times' ? 'times' : 'interval',
    interval_minutes: Number.isFinite(interval) && interval > 0 ? interval : DEFAULT_AUTO_SYNC_STATUS.interval_minutes,
    times: Array.isArray(r.times) ? r.times.filter((x: unknown) => typeof x === 'string') : [],
    running: !!r.running,
    last_run_at: r.last_run_at ?? null,
    last_run_result: r.last_run_result ?? null,
    next_run_at: r.next_run_at ?? null,
  };
};

export const getAutoSyncStatus = async (): Promise<AutoSyncStatus> => {
  const res = await apiClient.get('/scheduler/status');
  return normalizeAutoSyncStatus(res.data);
};

export interface ToggleAutoSyncOptions {
  mode?: AutoSyncMode;
  times?: string[];
}

/** POST /scheduler/toggle — returns the full status after applying. */
export const toggleAutoSyncApi = async (
  enable: boolean,
  intervalMinutes: number = 10,
  options: ToggleAutoSyncOptions = {}
): Promise<AutoSyncStatus> => {
  const body: Record<string, unknown> = { enable, interval_minutes: intervalMinutes };
  if (options.mode) body.mode = options.mode;
  if (options.times) body.times = options.times;
  const res = await apiClient.post('/scheduler/toggle', body);
  return normalizeAutoSyncStatus(res.data);
};

export const runSyncNowApi = async (): Promise<{ status: RunSyncNowStatus }> => {
  const res = await apiClient.post('/scheduler/run-now');
  return res.data;
};

// Color Rules
export const getColorRulesApi = async (targetTable?: string): Promise<ColorRule[]> => {
  const params: any = {};
  if (targetTable && targetTable !== 'all') params.target_table = targetTable;
  const res = await apiClient.get<ColorRule[]>('/color-rules', { params });
  return res.data;
};

export const createColorRuleApi = async (rule: Partial<ColorRule>): Promise<ColorRule> => {
  const res = await apiClient.post<ColorRule>('/color-rules', rule);
  return res.data;
};

export const updateColorRuleApi = async (id: number, rule: Partial<ColorRule>): Promise<ColorRule> => {
  const res = await apiClient.put<ColorRule>(`/color-rules/${id}`, rule);
  return res.data;
};

export const deleteColorRuleApi = async (id: number): Promise<void> => {
  await apiClient.delete(`/color-rules/${id}`);
};

export const resetColorRulesApi = async (): Promise<ColorRule[]> => {
  const res = await apiClient.post<ColorRule[]>('/color-rules/reset');
  return res.data;
};

// Dashboard
export const getDashboardSummaryApi = async (collectionId?: number): Promise<import('../types').DashboardSummary> => {
  const params: any = {};
  if (collectionId !== undefined && collectionId !== null) {
    params.collection_id = collectionId;
  }
  const res = await apiClient.get<import('../types').DashboardSummary>('/dashboard/summary', { params });
  return res.data;
};

/** Backend version (from /health, which lives outside the /api/v1 prefix). */
export const getBackendVersionApi = async (): Promise<string> =>
  String((await apiClient.get('/health', { baseURL: API_BASE.replace(/\/api\/v1$/, ''), timeout: 5000 })).data?.version || '');

// System resources (dashboard resource monitor)
export const getSystemResourcesApi = async (): Promise<import('../types').SystemResources> =>
  (await apiClient.get<import('../types').SystemResources>('/system/resources', { timeout: 5000 })).data;

export const freeBackendMemoryApi = async (): Promise<{ rss_before: number; rss_after: number }> =>
  (await apiClient.post<{ rss_before: number; rss_after: number }>('/system/free-memory')).data;

// Disk used by the app's data, and the safe clean-ups (dashboard storage card)
export const getStorageUsageApi = async (): Promise<import('../types').StorageUsage> =>
  (await apiClient.get<import('../types').StorageUsage>('/system/storage', { timeout: 20000 })).data;

export const cleanStorageApi = async (target: 'zalo_media_cache' | 'backups' | 'database'): Promise<{ target: string; freed_bytes: number }> =>
  (await apiClient.post<{ target: string; freed_bytes: number }>(`/system/storage/clean/${target}`, null, { timeout: LONG_TIMEOUT })).data;

// Permanent archive of Zalo photos and files (dashboard storage card, Zalo tab warning)
export const getZaloArchiveApi = async (): Promise<import('../types').ZaloArchiveStats> =>
  (await apiClient.get<import('../types').ZaloArchiveStats>('/zalo/archive')).data;

export const retryZaloArchiveApi = async (): Promise<{ queued: number }> =>
  (await apiClient.post<{ queued: number }>('/zalo/archive/retry')).data;

export const moveZaloArchiveApi = async (path: string): Promise<import('../types').ZaloArchiveStats['move']> =>
  (await apiClient.post('/zalo/archive/move', { path })).data;

// Import old photos/documents from Zalo PC's data folder into the archive
export const scanZaloPcApi = async (root: string): Promise<import('../types').ZaloPcScan> =>
  (await apiClient.post('/zalo/pc-import/scan', { root }, { timeout: LONG_TIMEOUT })).data;
export const dryRunZaloPcApi = async (root: string, folders: string[], include_documents: boolean): Promise<import('../types').ZaloPcDryRun> =>
  (await apiClient.post('/zalo/pc-import/dry-run', { root, folders, include_documents }, { timeout: LONG_TIMEOUT })).data;
export const startZaloPcImportApi = async (root: string, folders: string[], include_documents: boolean): Promise<import('../types').ZaloPcImportStats> =>
  (await apiClient.post('/zalo/pc-import/start', { root, folders, include_documents }, { timeout: LONG_TIMEOUT })).data;
export const getZaloPcImportApi = async (): Promise<import('../types').ZaloPcImportStats> =>
  (await apiClient.get('/zalo/pc-import')).data;
export const cancelZaloPcImportApi = async (): Promise<import('../types').ZaloPcImportStats> =>
  (await apiClient.post('/zalo/pc-import/cancel')).data;
export const resumeZaloPcImportApi = async (): Promise<import('../types').ZaloPcImportStats> =>
  (await apiClient.post('/zalo/pc-import/resume')).data;

export const openZaloArchiveApi = async (): Promise<void> => {
  await apiClient.post('/zalo/archive/open');
};

// Gate-open hours before the cut-off, per port and cargo type: {"ITC": {"dry": 144, "reefer": 72, "haz": 48}}
export type PortGateHours = Record<string, { dry: number; reefer: number; haz: number }>;

export const getPortGateHoursApi = async (): Promise<PortGateHours> =>
  (await apiClient.get<{ hours: PortGateHours }>('/settings/port-gate-hours')).data.hours;

export const savePortGateHoursApi = async (hours: PortGateHours): Promise<PortGateHours> =>
  (await apiClient.put<{ hours: PortGateHours }>('/settings/port-gate-hours', { hours })).data.hours;

// AI & System Settings
export const getAISettingsApi = async (): Promise<import('../types').AISettings> => {
  const res = await apiClient.get<import('../types').AISettings>('/settings/ai');
  return res.data;
};

export const saveAISettingsApi = async (settings: {
  gemini_api_key?: string;
  gemini_model?: string;
  ocr_engine?: string;
}): Promise<{ status: string; message: string }> => {
  const res = await apiClient.post('/settings/ai', settings);
  return res.data;
};

export type AIKeyErrorType = 'invalid_key' | 'model_not_found' | 'quota' | 'network' | 'unknown';

export interface AIKeyTestResult {
  valid: boolean;
  message: string;
  /** Present on newer backends */
  error_type?: AIKeyErrorType | null;
}

export const testAIApiKeyApi = async (
  apiKey: string,
  model?: string
): Promise<AIKeyTestResult> => {
  const res = await apiClient.post('/settings/ai/test', {
    gemini_api_key: apiKey,
    gemini_model: model || DEFAULT_GEMINI_MODEL,
  });
  return res.data;
};

/** GET /settings/ai/models — falls back to a static list on any error. */
export const getAIModelsApi = async (apiKey?: string): Promise<string[]> => {
  try {
    const params: Record<string, string> = {};
    if (apiKey) params.api_key = apiKey;
    const res = await apiClient.get<{ models: string[] }>('/settings/ai/models', { params });
    const models = Array.isArray(res.data?.models) ? res.data.models.filter((m) => typeof m === 'string' && m) : [];
    return models.length > 0 ? models : [...FALLBACK_GEMINI_MODELS];
  } catch (e) {
    console.warn('Failed to load AI models, using fallback list:', e);
    return [...FALLBACK_GEMINI_MODELS];
  }
};

// Mobile phone session (QR pairing)
export const startMobileSessionApi = async (ip?: string): Promise<MobileSession> => {
  const body: Record<string, any> = {};
  if (ip !== undefined) {
    body.ip = ip;
  }
  const res = await apiClient.post<MobileSession>('/mobile/session', body);
  return res.data;
};

export const getMobileSessionApi = async (): Promise<MobileSession> => {
  const res = await apiClient.get<MobileSession>('/mobile/session');
  return res.data;
};

export const stopMobileSessionApi = async (): Promise<void> => {
  await apiClient.delete('/mobile/session');
};

export const fetchMobilePhotoApi = async (id: string, filename: string): Promise<File> => {
  const res = await apiClient.get(`/mobile/photos/${id}`, { responseType: 'blob' });
  return new File([res.data], filename, { type: 'image/jpeg' });
};

export const ackMobilePhotoApi = async (id: string): Promise<void> => {
  await apiClient.delete(`/mobile/photos/${id}`);
};



// ---------------------------------------------------------------------------
// Change notifications
// ---------------------------------------------------------------------------
/** `auto_import_seq` goes up whenever the folder auto-import added bookings, `booking_links_seq` whenever bookings
 *  may have met new ePort vessel schedules (a lookup, a sync, a move, a restore) */
type NotificationsPoll = { new_fuel_reviews?: number[]; items: AppNotification[]; unread: number; auto_import_seq?: number; booking_links_seq?: number };
export const getNotificationsApi = async (limit = 50): Promise<NotificationsPoll> =>
  (await apiClient.get<NotificationsPoll>('/notifications', { params: { limit }, timeout: 8000 })).data;

/** Open bookings on the vessel/voyage of a schedule-change notification (for the message sent on to the team) */
export const getNotificationBookingsApi = async (id: number): Promise<Booking[]> =>
  (await apiClient.get<{ items: Booking[] }>(`/notifications/${id}/bookings`, { timeout: 8000 })).data.items;

/** ids omitted = mark everything read */
export const markNotificationsReadApi = async (ids?: number[]): Promise<void> => {
  await apiClient.post('/notifications/mark-read', ids ? { ids } : {});
};

export const clearNotificationsApi = async (readOnly = true): Promise<void> => {
  await apiClient.delete('/notifications', { params: { read_only: readOnly } });
};

/** Creates a sample notification that travels the real path (bell, toast, desktop popup). */
export const sendTestNotificationApi = async (): Promise<AppNotification> =>
  (await apiClient.post<AppNotification>('/notifications/test')).data;

export const getNotificationSettingsApi = async (): Promise<NotificationSettings> =>
  (await apiClient.get<NotificationSettings>('/notifications/settings')).data;

/** `briefTime` omitted = left as it is */
export const saveNotificationSettingsApi = async (kinds: string[], osEnabled: boolean, briefTime?: string): Promise<NotificationSettings> =>
  (await apiClient.put<NotificationSettings>('/notifications/settings', {
    kinds, os_enabled: osEnabled, ...(briefTime ? { brief_time: briefTime } : {}),
  })).data;

// ---------------------------------------------------------------------------
// Auto import (watched folder)
// ---------------------------------------------------------------------------
export const getAutoImportSettingsApi = async (): Promise<AutoImportSettings> =>
  (await apiClient.get<AutoImportSettings>('/auto-import/settings')).data;

/** `importExisting`: also read the PDFs already in a newly chosen folder (default: they are left as they are).
 *  `schedule` left out: the scan schedule stays as it is. */
export const saveAutoImportSettingsApi = async (
  enabled: boolean, folder: string, collectionId: number | null, importExisting = false, schedule?: AutoImportSchedule,
): Promise<AutoImportSettings> =>
  (await apiClient.put<AutoImportSettings>('/auto-import/settings', {
    enabled, folder, collection_id: collectionId, import_existing: importExisting, ...(schedule || {}),
  })).data;

export const runAutoImportNowApi = async (): Promise<AutoImportRunResult> =>
  (await apiClient.post<AutoImportRunResult>('/auto-import/run', null, { timeout: LONG_TIMEOUT })).data;

export const getAutoImportHistoryApi = async (limit = 30): Promise<AutoImportFile[]> =>
  (await apiClient.get<{ items: AutoImportFile[] }>('/auto-import/history', { params: { limit } })).data.items;

/** The file is read again on the next scan */
export const forgetAutoImportFileApi = async (sha256: string): Promise<void> => {
  await apiClient.delete(`/auto-import/history/${encodeURIComponent(sha256)}`);
};

// ---------------------------------------------------------------------------
// Fleet (trucks, drivers, assignments). Errors carry a Vietnamese `detail` naming the conflict.
// ---------------------------------------------------------------------------
export type VehicleInput = Partial<Pick<FleetVehicle,
  'plate' | 'trailer_plate' | 'vehicle_type' | 'body_type' | 'payload' | 'registration_expiry' | 'insurance_expiry' | 'status'
  | 'note'>> & { /** on create only (tractor when left out) */ category?: VehicleCategory;
  /** trucks: khối lượng toàn bộ in kg, as typed ('' = not entered) */ gross_weight?: string | number };
export type DriverInput = Partial<Pick<FleetDriver,
  'name' | 'phone' | 'id_number' | 'license_no' | 'license_class' | 'license_expiry' | 'status' | 'note'>> & {
};

export const getFleetVehiclesApi = async (): Promise<FleetVehicle[]> =>
  (await apiClient.get<FleetVehicle[]>('/fleet/vehicles')).data;
export const createFleetVehicleApi = async (data: VehicleInput): Promise<FleetVehicle> =>
  (await apiClient.post<FleetVehicle>('/fleet/vehicles', data)).data;
export const updateFleetVehicleApi = async (id: number, data: VehicleInput): Promise<FleetVehicle> =>
  (await apiClient.put<FleetVehicle>(`/fleet/vehicles/${id}`, data)).data;
export const deleteFleetVehicleApi = async (id: number): Promise<void> => {
  await apiClient.delete(`/fleet/vehicles/${id}`);
};
/** Status change and, for a truck that stops running, where its driver goes (null: gets off it) — one step.
 *  `bringHomeDriver` ("Đã sửa xong"): a truck running again also gets its home driver back from a temporary truck. */
export const setFleetVehicleStatusApi = async (
  id: number, status: VehicleStatus, reason = '', moveToVehicleId: number | null = null,
): Promise<VehicleStatusResult> =>
  (await apiClient.post<VehicleStatusResult>(`/fleet/vehicles/${id}/status`, {
    status, reason, move_to_vehicle_id: moveToVehicleId,
  })).data;

export const getFleetDriversApi = async (): Promise<FleetDriver[]> =>
  (await apiClient.get<FleetDriver[]>('/fleet/drivers')).data;
export const createFleetDriverApi = async (data: DriverInput): Promise<FleetDriver> =>
  (await apiClient.post<FleetDriver>('/fleet/drivers', data)).data;
export const updateFleetDriverApi = async (id: number, data: DriverInput): Promise<FleetDriver> =>
  (await apiClient.put<FleetDriver>(`/fleet/drivers/${id}`, data)).data;
export const deleteFleetDriverApi = async (id: number): Promise<void> => {
  await apiClient.delete(`/fleet/drivers/${id}`);
};
/** Giao xe / Đổi xe: put a working driver on a free truck that can run (409 when it is driven or cannot run). */
export const assignDriverVehicleApi = async (id: number, vehicleId: number, reason = ''): Promise<FleetDriver> =>
  (await apiClient.post<FleetDriver>(`/fleet/drivers/${id}/assign`, { vehicle_id: vehicleId, reason })).data;
export const unassignDriverApi = async (id: number, reason = ''): Promise<FleetDriver> =>
  (await apiClient.post<FleetDriver>(`/fleet/drivers/${id}/unassign`, { reason })).data;
/** Thu hồi xe: the driver gets off the truck they drive (400 when they drive none). */
export const revokeDriverVehicleApi = async (id: number, reason = ''): Promise<FleetDriver> =>
  (await apiClient.post<FleetDriver>(`/fleet/drivers/${id}/revoke`, { reason })).data;

/** URL of a stored truck / driver photo ('' when there is none). */
export const fleetPhotoUrl = (name: string | null | undefined): string =>
  name ? `${API_BASE}/fleet/photos/${encodeURIComponent(name)}` : '';

const uploadPhoto = async <T,>(path: string, file: Blob): Promise<T> => {
  const form = new FormData();
  form.append('file', file, (file as File).name || 'photo.jpg');
  return (await apiClient.post<T>(path, form, { timeout: LONG_TIMEOUT })).data;
};
export const uploadFleetVehiclePhotoApi = (id: number, file: Blob) => uploadPhoto<FleetVehicle>(`/fleet/vehicles/${id}/photo`, file);
export const deleteFleetVehiclePhotoApi = async (id: number): Promise<FleetVehicle> =>
  (await apiClient.delete<FleetVehicle>(`/fleet/vehicles/${id}/photo`)).data;
export const uploadFleetDriverPhotoApi = (id: number, file: Blob) => uploadPhoto<FleetDriver>(`/fleet/drivers/${id}/photo`, file);
export const deleteFleetDriverPhotoApi = async (id: number): Promise<FleetDriver> =>
  (await apiClient.delete<FleetDriver>(`/fleet/drivers/${id}/photo`)).data;

/** A scan of a truck's đăng kiểm / bảo hiểm / đăng ký xe, front or back. */
export const uploadFleetVehicleDocumentApi = (id: number, which: VehicleDocument, file: Blob) =>
  uploadPhoto<FleetVehicle>(`/fleet/vehicles/${id}/documents/${which}`, file);
export const deleteFleetVehicleDocumentApi = async (id: number, which: VehicleDocument): Promise<FleetVehicle> =>
  (await apiClient.delete<FleetVehicle>(`/fleet/vehicles/${id}/documents/${which}`)).data;
/** A scan of the driver's licence / CCCD, front or back. */
export const uploadFleetDriverDocumentApi = (id: number, which: DriverDocument, file: Blob) =>
  uploadPhoto<FleetDriver>(`/fleet/drivers/${id}/documents/${which}`, file);
export const deleteFleetDriverDocumentApi = async (id: number, which: DriverDocument): Promise<FleetDriver> =>
  (await apiClient.delete<FleetDriver>(`/fleet/drivers/${id}/documents/${which}`)).data;

export const getFleetHistoryApi = async (params: { driver_id?: number; vehicle_id?: number; limit?: number } = {}) =>
  (await apiClient.get<FleetAssignment[]>('/fleet/history', { params })).data;
/** A page of the assignment history, sorted and filtered on the server (newest first by default). */
export const getFleetHistoryPageApi = async (params: {
  driver_id?: number; vehicle_id?: number; kinds?: string[]; states?: string[]; q?: string;
  sort_by?: string; sort_dir?: 'asc' | 'desc'; limit: number; offset: number;
  /** only the tractors' / the trucks' assignments */
  category?: VehicleCategory;
}): Promise<FleetHistoryPage> =>
  (await apiClient.get<FleetHistoryPage>('/fleet/history/page', { params, paramsSerializer: listParams })).data;
/** The fleet trash, shaped like the collections' trash APIs (TrashModal); fleet data has no collection, so the
 *  collection argument is ignored. */
export type FleetTrashKind = 'vehicle' | 'truck' | 'driver' | 'trailer';
const fleetTrashApi = <T,>(kind: FleetTrashKind) => ({
  list: async (_collectionId: number, limit: number, offset: number) =>
    (await apiClient.get<PageResult<T> & { keep_days?: number }>('/fleet/trash', { params: { kind, limit, offset } })).data,
  ids: async (_collectionId: number) =>
    (await apiClient.get<{ ids: number[] }>('/fleet/trash/ids', { params: { kind } })).data.ids,
  restore: async (ids: number[]) =>
    (await apiClient.post<{ restored: number }>('/fleet/trash/restore', { kind, ids })).data,
  deleteNow: async (ids: number[]) =>
    (await apiClient.post<{ deleted: number }>('/fleet/trash/delete', { kind, ids })).data.deleted,
});
export const fleetVehicleTrashApi = fleetTrashApi<FleetTrashedVehicle>('vehicle');
export const fleetTruckTrashApi = fleetTrashApi<FleetTrashedVehicle>('truck');
export const fleetDriverTrashApi = fleetTrashApi<FleetTrashedDriver>('driver');
export const fleetTrailerTrashApi = fleetTrashApi<FleetTrashedTrailer>('trailer');
/** vehicle: the tractors; truck: the trucks */
export type FleetTrashCount = Record<FleetTrashKind, number>;
export const getFleetTrashCountApi = async (): Promise<FleetTrashCount> =>
  (await apiClient.get<FleetTrashCount>('/fleet/trash/count')).data;

// Trailers
export type TrailerInput = Partial<Pick<FleetTrailer, 'plate' | 'trailer_type' | 'chassis_no' | 'payload' | 'year'
  | 'registration_expiry' | 'insurance_expiry' | 'status' | 'note'>> & { vehicle_id?: number | null };
export const getFleetTrailersApi = async (): Promise<FleetTrailer[]> =>
  (await apiClient.get<FleetTrailer[]>('/fleet/trailers')).data;
export const createFleetTrailerApi = async (data: TrailerInput): Promise<FleetTrailer> =>
  (await apiClient.post<FleetTrailer>('/fleet/trailers', data)).data;
export const updateFleetTrailerApi = async (id: number, data: TrailerInput): Promise<FleetTrailer> =>
  (await apiClient.put<FleetTrailer>(`/fleet/trailers/${id}`, data)).data;
export const deleteFleetTrailerApi = async (id: number): Promise<void> => {
  await apiClient.delete(`/fleet/trailers/${id}`);
};
/** Onto a tractor (vehicleId null: off). It comes off any other tractor, and the tractor's own trailer comes off. */
export const hitchFleetTrailerApi = async (id: number, vehicleId: number | null, reason = ''): Promise<HitchResult> =>
  (await apiClient.post<HitchResult>(`/fleet/trailers/${id}/hitch`, { vehicle_id: vehicleId, reason })).data;
/** From the tractor: Ghép rơ moóc (a trailer that can run; 409 otherwise) or, with null, Tháo rơ moóc. */
export const setFleetVehicleTrailerApi = async (vehicleId: number, trailerId: number | null, reason = ''): Promise<VehicleTrailerResult> =>
  (await apiClient.post<VehicleTrailerResult>(`/fleet/vehicles/${vehicleId}/trailer`, { trailer_id: trailerId, reason })).data;
export const uploadFleetTrailerPhotoApi = (id: number, file: Blob) => uploadPhoto<FleetTrailer>(`/fleet/trailers/${id}/photo`, file);
export const deleteFleetTrailerPhotoApi = async (id: number): Promise<FleetTrailer> =>
  (await apiClient.delete<FleetTrailer>(`/fleet/trailers/${id}/photo`)).data;
/** A scan of the trailer's đăng kiểm / bảo hiểm / đăng ký xe, front or back. */
export const uploadFleetTrailerDocumentApi = (id: number, which: VehicleDocument, file: Blob) =>
  uploadPhoto<FleetTrailer>(`/fleet/trailers/${id}/documents/${which}`, file);
export const deleteFleetTrailerDocumentApi = async (id: number, which: VehicleDocument): Promise<FleetTrailer> =>
  (await apiClient.delete<FleetTrailer>(`/fleet/trailers/${id}/documents/${which}`)).data;
export const getFleetHitchesApi = async (params: { trailer_id?: number; vehicle_id?: number; limit?: number } = {}) =>
  (await apiClient.get<FleetHitch[]>('/fleet/trailers/history', { params })).data;
export const getFleetHitchPageApi = async (params: {
  trailer_id?: number; vehicle_id?: number; states?: string[]; q?: string; sort_by?: string; sort_dir?: 'asc' | 'desc';
  limit?: number; offset?: number;
}): Promise<FleetHitchPage> =>
  (await apiClient.get<FleetHitchPage>('/fleet/trailers/history/page', { params, paramsSerializer: listParams })).data;

export const getFleetExpiringApi = async (days = 30): Promise<FleetDocument[]> =>
  (await apiClient.get<FleetDocument[]>('/fleet/expiring', { params: { days } })).data;

// ---- Fuel log (sổ đổ dầu) ----
export const getFuelEntriesApi = async (params: FuelFilters & { view?: FuelView; include_confirmed?: boolean }): Promise<FuelEntriesResponse> =>
  (await apiClient.get<FuelEntriesResponse>('/fuel/entries', { params })).data;
export const createFuelEntryApi = async (data: FuelEntryInput): Promise<FuelEntry> =>
  (await apiClient.post<FuelEntry>('/fuel/entries', data)).data;
export const getFuelRolesApi = async (groupId: string) =>
  (await apiClient.get<{ roles: Record<string, FuelRole>; members: { uid: string; name: string }[] }>(`/fuel/groups/${encodeURIComponent(groupId)}/roles`)).data;
export const setFuelRolesApi = async (groupId: string, roles: Record<string, FuelRole>) =>
  apiClient.put(`/fuel/groups/${encodeURIComponent(groupId)}/roles`, roles);
export const setFuelManualCreatedApi = async (id: number, created: boolean) =>
  apiClient.put(`/fuel/entries/${id}/manual-created`, null, { params: { created } });
export const updateFuelEntryApi = async (id: number, data: FuelEntryInput, approve = false): Promise<FuelEntry> =>
  (await apiClient.put<FuelEntry>(`/fuel/entries/${id}`, data, { params: { approve } })).data;
export const setFuelEntryStatusApi = async (id: number, status: FuelStatus): Promise<FuelEntry> =>
  (await apiClient.post<FuelEntry>(`/fuel/entries/${id}/status`, { status })).data;
export const getFuelStatsApi = async (params: FuelFilters): Promise<FuelStats> =>
  (await apiClient.get<FuelStats>('/fuel/stats', { params })).data;
export const getFuelPricesApi = async (scope?: { product?: FuelProduct }): Promise<FuelPrice[]> =>
  (await apiClient.get<{ items: FuelPrice[] }>('/fuel/prices', { params: scope })).data.items;
export const saveFuelPriceApi = async (data: FuelPriceInput, scope?: { product?: FuelProduct }, id?: number): Promise<FuelPrice> =>
  (id == null ? await apiClient.post<FuelPrice>('/fuel/prices', data, { params: scope })
    : await apiClient.put<FuelPrice>(`/fuel/prices/${id}`, data)).data;
export const deleteFuelPriceApi = async (id: number) =>
  (await apiClient.delete(`/fuel/prices/${id}`)).data;
export const getFuelWatchedApi = async (scope?: { product?: FuelProduct }): Promise<FuelWatchedThread[]> =>
  (await apiClient.get<FuelWatchedThread[]>('/fuel/watch', { params: scope })).data;
export const setFuelWatchApi = async (threadId: string, watch: boolean, scope?: { product?: FuelProduct }): Promise<{ added: number; conversation: ZaloConversation | null }> =>
  (await apiClient.post<{ added: number; conversation: ZaloConversation | null }>(`/fuel/watch/${encodeURIComponent(threadId)}`, { watch }, { params: scope })).data;
export const rereadFuelEntryApi = async (id: number) =>
  (await apiClient.post<{ photos: number }>(`/fuel/entries/${id}/reread`)).data;
export const deleteFuelEntryApi = async (id: number) =>
  (await apiClient.delete(`/fuel/entries/${id}`)).data;
export const rescanFuelApi = async (): Promise<{ added: number; photos: number }> =>
  (await apiClient.post<{ added: number; photos: number }>('/fuel/rescan')).data;
export interface FuelReadResult {
  status: 'exists' | 'added' | 'nothing' | 'reading';
  entry_id?: number;
  /** the log it went to */
  product?: FuelProduct;
  photos?: number;
  queued?: number;
  parsed?: { liters: number | null; ticket_no: string; plate: string; odo: number | null };
}
export const getFuelEntryForMessage = async (messageId: number): Promise<{ entry_id: number; product: FuelProduct }> =>
  (await apiClient.get<{ entry_id: number; product: FuelProduct }>(`/fuel/messages/${messageId}/entry`)).data;
/** `scope`: the log the user picked; none = the one the message names, else its chat's */
export const readFuelMessageApi = async (messageId: number, scope?: { product?: FuelProduct }): Promise<FuelReadResult> =>
  (await apiClient.post<FuelReadResult>(`/fuel/messages/${messageId}/read`, null, { params: scope })).data;
export const fuelEvidenceImageUrl = (id: number) => API_BASE + '/fuel/evidence/' + id + '/image';

export const updateFuelEvidenceApi = async (entryId: number, messageId: number, payload: FuelPhotoLabel) =>
  (await apiClient.put<FuelEvidence[]>(`/fuel/entries/${entryId}/evidence/${messageId}`, payload)).data;

export interface FuelAttachResult {
  status: 'attached' | 'exists';
  entry_id: number;
  /** a photo: read in the background, the ticket's figures fill in a little later */
  reading: boolean;
}
/** Add a Zalo message in no ticket yet (photo or text) to this ticket by hand. 409 when it is in another ticket. */
export const attachFuelEvidenceApi = async (entryId: number, messageId: number): Promise<FuelAttachResult> =>
  (await apiClient.post<FuelAttachResult>(`/fuel/entries/${entryId}/evidence/${messageId}`)).data;
/** Photos and texts sent near this fill in its chats, in no ticket yet (nearest first). */
export const getFuelAttachCandidatesApi = async (entryId: number): Promise<FuelAttachCandidate[]> =>
  (await apiClient.get<FuelAttachCandidate[]>(`/fuel/entries/${entryId}/candidates`)).data;

export const getFuelEvidenceApi = async (id: number): Promise<FuelEvidence[]> =>
  (await apiClient.get<FuelEvidence[]>(`/fuel/entries/${id}/evidence`)).data;

export interface UnreadFuelPhoto {
  id: number;
  account_uid: string;
  thread_id: string;
  thread_name: string;
  sender_name: string;
  created_at: string;
  error: string;
  media_url: string | null;
  archive_status: FuelEvidence['archive_status'] | null;
  saved: boolean;
  source_available: boolean;
}
/** A photo of a watched chat that is in no fuel / urea log yet and waits for the user. */
export interface UnscannedFuelPhoto {
  id: number;
  thread_id: string;
  thread_name: string;
  sender_name: string;
  created_at: string;
  product: FuelProduct;
  reason: string;
}
export const getUnscannedFuelPhotos = async () =>
  (await apiClient.get<UnscannedFuelPhoto[]>('/fuel/unscanned')).data;
export const getUnreadFuelPhotos = async (scope?: { product?: FuelProduct }) =>
  (await apiClient.get<UnreadFuelPhoto[]>('/fuel/unread', { params: scope })).data;
/** The figures the user reads on a photo the app could not: the photo then goes into a ticket like a read one. */
export const typeUnreadFuelPhoto = async (id: number, slot: FuelProofSlot, fields: FuelPhotoLabel['fields']) =>
  apiClient.put(`/fuel/unread/${id}`, { slot, fields });
export const resolveUnreadFuelPhoto = async (id: number, action: 'retry' | 'skip') =>
  apiClient.post(`/fuel/unread/${id}/${action}`);
