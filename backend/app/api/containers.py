import asyncio
import logging
import os
from typing import List, Optional
from fastapi import APIRouter, File, Form, HTTPException, Query, UploadFile
from backend.app.core.database import (
    get_containers, insert_containers, delete_container, delete_containers_batch, clear_containers,
    get_container_watchlist, add_to_container_watchlist, remove_from_container_watchlist,
    add_container_watchlist_batch, remove_container_watchlist_batch, get_containers_by_ids,
    update_watchlist_sync_status, get_containers_page, get_container_ids, get_container_line_opers
)
from backend.app.api.trash import add_trash_routes
from backend.app.services.eport_client import search_containers, failed_containers
from backend.app.services.container_image_extractor import extract_container_from_image_detailed
from backend.app.services.change_detection import extra_gate_rows
from backend.app.core.database import get_notification_settings
from backend.app.schemas.models import (
    ContainerSearchRequest, ContainerWatchlistAddRequest, BatchDeleteRequest,
    ContainerWatchlistBatchAddRequest, BatchIdsRequest, ResyncRequest, ResyncResponse,
    ContainerResyncRequest, SpItcBookingSyncRequest, ContainerSaveResultsRequest
)

logger = logging.getLogger("backend.api.containers")
router = APIRouter(prefix="/containers", tags=["Containers"])
add_trash_routes(router, "container", logger, "container")

IMAGE_EXTENSIONS = {".png", ".jpg", ".jpeg", ".webp", ".bmp"}

# NOTE: every endpoint here is a plain `def` so FastAPI runs it in the threadpool —
# DB and ePort calls never block the event loop.

@router.get("")
def list_containers(
    collection_id: int = Query(..., description="ID of the collection"),
    search_query: Optional[str] = Query(None),
    search_field: Optional[str] = Query(None)
):
    return get_containers(collection_id, search_query, search_field)

@router.get("/page")
def list_containers_page(
    collection_id: int = Query(...),
    limit: int = Query(50),
    offset: int = Query(0),
    search_query: Optional[str] = Query(None),
    search_field: Optional[str] = Query(None),
    event_type: Optional[str] = Query(None),
    sort_by: Optional[str] = Query(None),
    sort_dir: Optional[str] = Query(None),
    carriers: Optional[List[str]] = Query(None, description="Only these line operators ('' = blank)"),
):
    return get_containers_page(collection_id, limit, offset, search_query, search_field, event_type,
                               sort_by, sort_dir, carriers)

@router.get("/ids")
def list_container_ids(
    collection_id: int = Query(...),
    search_query: Optional[str] = Query(None),
    search_field: Optional[str] = Query(None),
    event_type: Optional[str] = Query(None),
    sort_by: Optional[str] = Query(None),
    sort_dir: Optional[str] = Query(None),
    carriers: Optional[List[str]] = Query(None),
):
    return {"ids": get_container_ids(collection_id, search_query, search_field, event_type, sort_by, sort_dir, carriers)}

@router.get("/carriers")
def list_container_line_opers(collection_id: int = Query(...)):
    return get_container_line_opers(collection_id)

@router.post("/by-ids")
def list_containers_by_ids(payload: BatchIdsRequest):
    return get_containers_by_ids(payload.ids)

@router.get("/sp-itc-captcha")
def fetch_sp_itc_captcha():
    """Fetch a fresh captcha image for manual solving on SP-ITC."""
    try:
        from backend.app.services.sp_itc_client import get_manual_captcha
        return get_manual_captcha()
    except Exception as e:
        logger.exception(f"[API /containers/sp-itc-captcha] Error: {e}")
        raise HTTPException(status_code=400, detail=f"Không lấy được mã xác nhận từ SP-ITC: {e}")


def _query_sp_itc_manual(payload: ContainerSearchRequest) -> dict:
    """SP-ITC with a code the user typed: one container per code (see search_sp_itc_manual).
    "remaining" are the containers still to search, "next_captcha" the image to type for the next one."""
    from backend.app.services.sp_itc_client import search_sp_itc_manual
    try:
        res = search_sp_itc_manual(payload.container_nos, payload.captcha_code, payload.captcha_session_id)
    except Exception as e:
        logger.warning(f"[API /containers/search] SP-ITC manual search failed: {e}")
        raise HTTPException(status_code=400, detail=str(e))
    rows = res["rows"]
    saved = bool(rows) and payload.save is not False
    if saved:
        insert_containers(payload.collection_id, rows)
        logger.info(f"[API /containers/search] ✅ SP-ITC '{res['searched']}': saved {len(rows)} container event(s)")
    message = "" if rows else f"Không tìm thấy thông tin container {res['searched']} trên ePort SP-ITC"
    return {"count": len(rows), "items": rows, "message": message, "saved": saved, "searched": res["searched"],
            "remaining": res["remaining"], "next_captcha": res["captcha"]}


@router.post("/search")
def query_containers(payload: ContainerSearchRequest):
    logger.info(
        f"[API /containers/search] User searching: site='{payload.site_id}', containers='{payload.container_nos}', "
        f"is_in_yard={payload.is_search_by_in_yard}, is_batch={payload.is_search_by_batch}, collection_id={payload.collection_id}"
    )
    if (payload.site_id or "").strip().upper() == "ITC" and (payload.captcha_code or "").strip():
        return _query_sp_itc_manual(payload)
    try:
        results = search_containers(
            payload.site_id,
            payload.container_nos,
            is_search_by_in_yard=bool(payload.is_search_by_in_yard),
            is_search_by_batch=bool(payload.is_search_by_batch)
        )
        saved = bool(results) and payload.save is not False
        if saved:
            insert_containers(payload.collection_id, results)
            logger.info(f"[API /containers/search] ✅ Found and saved {len(results)} container event(s)")
        elif results:
            logger.info(f"[API /containers/search] ✅ Found {len(results)} container event(s) (not saved)")
        else:
            logger.warning(f"[API /containers/search] ⚠️ No container info found for '{payload.container_nos}'")
        message = "Không tìm thấy thông tin container trên ePort" if len(results) == 0 else ""
        return {"count": len(results), "items": results, "message": message, "saved": saved}
    except Exception as e:
        logger.exception(f"[API /containers/search] ❌ Error querying containers: {e}")
        raise HTTPException(status_code=400, detail=str(e))

@router.post("/save")
def save_container_results(payload: ContainerSaveResultsRequest):
    """Stores container events a look-up (save=false) returned and the user chose to add."""
    items = [it for it in payload.items if isinstance(it, dict) and (it.get("CONTAINERNO") or it.get("containerno"))]
    if items:
        insert_containers(payload.collection_id, items)
    logger.info(f"[API /containers/save] saved {len(items)} container event(s)")
    return {"status": "success", "saved": len(items)}

@router.post("/sp-itc-booking")
def sync_sp_itc_booking(payload: SpItcBookingSyncRequest):
    """Looks a booking up on SP-ITC and saves its containers with BILL_BOOK = the booking number, so they link
    to the booking (SP-ITC's container search has no booking number). Same answer shape as /resync."""
    from backend.app.services.sp_itc_client import search_sp_itc_booking
    from backend.app.core.database import get_booking_number_and_collection
    found = get_booking_number_and_collection(payload.booking_id)
    if not found:
        raise HTTPException(status_code=404, detail="Booking not found")
    booking_no, collection_id = found
    booking_no = booking_no.strip().upper()
    if not booking_no or booking_no == "NULL":
        return {"status": "success", "updated": 0, "not_found": [], "errors": []}
    try:
        rows = search_sp_itc_booking(booking_no)
    except Exception as e:
        logger.warning(f"[API /containers/sp-itc-booking] '{booking_no}' failed: {e}")
        return {"status": "error", "updated": 0, "not_found": [], "errors": [f"ITC: {e}"]}
    if not rows:
        return {"status": "success", "updated": 0, "not_found": [booking_no], "errors": []}
    insert_containers(collection_id, rows)
    count = len({r["CONTAINERNO"] for r in rows})
    logger.info(f"[API /containers/sp-itc-booking] '{booking_no}': saved {count} container(s), {len(rows)} event(s)")
    return {"status": "success", "updated": count, "not_found": [], "errors": []}


@router.post("/batch-delete")
def remove_containers_batch(payload: BatchDeleteRequest):
    deleted = delete_containers_batch(payload.ids)
    logger.info(f"Moved {deleted} container(s) to the trash")
    return {"status": "success", "deleted_count": deleted}

def _result_container_no(r: dict) -> str:
    return str(r.get("CONTAINERNO", r.get("containerno", "")) or "").strip().upper()

@router.post("/resync", response_model=ResyncResponse)
def resync_containers(payload: ContainerResyncRequest):
    """Re-query ePort for the selected rows (one call per site). Only events of the selected rows' types are
    saved unless all_events=true."""
    rows = get_containers_by_ids(payload.ids)

    # site_id -> container_no -> {"collections": set[int], "events": set[str] ("" = any event)}
    by_site: dict[str, dict[str, dict]] = {}
    for r in rows:
        cont_no = (r.get("containerno") or "").strip().upper()
        if not cont_no:
            continue
        site_id = (r.get("site_id") or "").strip().upper()
        entry = by_site.setdefault(site_id, {}).setdefault(cont_no, {"collections": set(), "events": set()})
        entry["collections"].add(r["collection_id"])
        entry["events"].add((r.get("event_type") or "").strip().upper())

    updated = 0
    not_found: list[str] = []
    errors: list[str] = []
    for site_id, conts in by_site.items():
        cont_nos = sorted(conts)
        try:
            results = search_containers(site_id, ",".join(cont_nos)) or []
        except Exception as e:
            logger.exception(f"[API /containers/resync] ❌ Error resyncing site '{site_id}': {e}")
            errors.append(f"{site_id or '-'}: {e}")
            continue

        found: set[str] = set()
        per_collection: dict[int, list[dict]] = {}
        for res in results:
            cont_no = _result_container_no(res)
            entry = conts.get(cont_no)
            if not entry:
                continue
            event = str(res.get("EVENT_TYPE", res.get("event_type", "")) or "").strip().upper()
            if not (payload.all_events or "" in entry["events"] or event in entry["events"]):
                continue
            found.add(cont_no)
            for col_id in entry["collections"]:
                per_collection.setdefault(col_id, []).append(res)

        try:
            for col_id, items in per_collection.items():
                insert_containers(col_id, items)
                updated += len(items)
        except Exception as e:
            logger.exception(f"[API /containers/resync] ❌ Error saving results for site '{site_id}': {e}")
            errors.append(f"{site_id or '-'}: {e}")

        failed = failed_containers(results)
        errors.extend(f"{site_id or '-'} {c}: {e}" for c, e in failed.items())
        not_found.extend(c for c in cont_nos if c not in found and c not in failed)

    logger.info(f"[API /containers/resync] Done. all_events={payload.all_events}, updated={updated}, not_found={len(not_found)}, errors={len(errors)}")
    return {"status": "success", "updated": updated, "not_found": not_found, "errors": errors}

@router.delete("/{cont_id}")
def remove_container(cont_id: int):
    delete_container(cont_id)
    return {"status": "success", "deleted_id": cont_id}

@router.delete("/clear/{collection_id}")
def clear_all_containers(collection_id: int):
    deleted = clear_containers(collection_id)
    logger.info(f"Moved all {deleted} container(s) of collection {collection_id} to the trash")
    return {"status": "success", "cleared_collection_id": collection_id, "deleted": deleted}

@router.get("/watchlist")
def list_container_watchlist(collection_id: int = Query(...)):
    return get_container_watchlist(collection_id)

@router.post("/watchlist")
def add_container_watchlist_item(payload: ContainerWatchlistAddRequest):
    add_to_container_watchlist(
        payload.collection_id,
        payload.site_id,
        payload.container_no,
        payload.event_type or ""
    )
    return {"status": "success"}

@router.post("/watchlist/batch-add")
def add_container_watchlist_batch_items(payload: ContainerWatchlistBatchAddRequest):
    added = add_container_watchlist_batch(payload.collection_id, [it.model_dump() for it in payload.items])
    return {"status": "success", "added": added}

@router.post("/watchlist/batch-remove")
def remove_container_watchlist_batch_items(payload: BatchIdsRequest):
    removed = remove_container_watchlist_batch(payload.ids)
    return {"status": "success", "removed": removed}

@router.delete("/watchlist/{watchlist_id}")
def delete_container_watchlist_item(watchlist_id: int):
    remove_from_container_watchlist(watchlist_id)
    return {"status": "success", "deleted_id": watchlist_id}

def _record_status(watchlist_id: int, status: str, message: str = ""):
    try:
        update_watchlist_sync_status("container", watchlist_id, status, message)
    except Exception:
        logger.exception("[API /containers/watchlist/sync] Could not record sync status")

@router.post("/watchlist/sync")
def sync_collection_container_watchlist(collection_id: int = Query(...)):
    watchlist = get_container_watchlist(collection_id)
    if not watchlist:
        return {"updated_count": 0, "errors": []}

    by_site = {}
    for item in watchlist:
        by_site.setdefault(item["site_id"], []).append(item)

    updated_count = 0
    errors = []
    for site, items in by_site.items():
        unique_cont_nos = list(set([it["container_no"].strip().upper() for it in items if it.get("container_no")]))
        if not unique_cont_nos:
            continue
        try:
            res = search_containers(site, ",".join(unique_cont_nos)) or []
            # Filter results to strictly match watched container_no AND event_type (if specified)
            filtered_res = []
            matched_ids = set()
            for r in res:
                r_cont = _result_container_no(r)
                r_event = str(r.get("EVENT_TYPE", r.get("event_type", ""))).strip().upper()
                matched = False
                for it in items:
                    it_event = (it.get("event_type") or "").strip().upper()
                    if it["container_no"].strip().upper() == r_cont and (not it_event or it_event == "ALL" or it_event == r_event):
                        matched_ids.add(it["id"])
                        matched = True
                if matched:
                    filtered_res.append(r)

            # keep the gate events of watched containers too, so they are stored and can raise a notification
            filtered_res.extend(extra_gate_rows(res, set(unique_cont_nos), filtered_res, get_notification_settings()["kinds"]))
            if filtered_res:
                insert_containers(collection_id, filtered_res)
                updated_count += len(filtered_res)
            failed = failed_containers(res)
            for it in items:
                if it["id"] in matched_ids:
                    _record_status(it["id"], "ok")
                elif it["container_no"].strip().upper() in failed:
                    _record_status(it["id"], "error", failed[it["container_no"].strip().upper()])
                    errors.append(f"Site {site}: {failed[it['container_no'].strip().upper()]}")
                else:
                    _record_status(it["id"], "not_found", "Không tìm thấy thông tin container phù hợp trên ePort")
        except Exception as e:
            logger.exception(f"[API /containers/watchlist/sync] ❌ Error syncing site {site}: {e}")
            errors.append(f"Site {site}: {e}")
            for it in items:
                _record_status(it["id"], "error", str(e))

    return {"updated_count": updated_count, "errors": errors}


@router.post("/extract-image")
async def extract_container_image(file: UploadFile = File(...), api_key: Optional[str] = Form(None)):
    """Reads container number / tare / max gross from a photo. Saves nothing: the user reviews the result first."""
    filename = file.filename or "image"
    if os.path.splitext(filename)[1].lower() not in IMAGE_EXTENSIONS:
        raise HTTPException(status_code=400, detail="Chỉ hỗ trợ ảnh PNG, JPG, WEBP, BMP")
    image_bytes = await file.read()
    if not image_bytes:
        raise HTTPException(status_code=400, detail="Ảnh rỗng")
    try:
        result = await asyncio.to_thread(extract_container_from_image_detailed, image_bytes, api_key)
    except Exception as e:
        logger.exception("Container image extraction failed")
        raise HTTPException(status_code=500, detail=f"Không đọc được ảnh: {e}")
    logger.info(f"Container image extract engine={result['engine_used']} model={result['model_used']} "
                f"gemini_error={result['gemini_error_kind']} warnings={result['warnings']}")
    return {"status": "success", **result}
