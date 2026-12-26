"""Zalo messaging API: conversations, incoming/outgoing messages, driver linking, and message templates."""
import hashlib
import logging
import subprocess
from pathlib import Path
from typing import Literal, Optional
from urllib.parse import urlparse

import requests
from fastapi import APIRouter, HTTPException, Query
from fastapi.responses import Response
from pydantic import BaseModel

from fastapi.responses import FileResponse

from backend.app.core import fuel
from backend.app.core import zalo as zalo_core
from backend.app.services import storage, zalo_archive, zalo_booking, zalo_media, zalo_pc_import

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/zalo", tags=["Zalo"])


class SessionUpdateIn(BaseModel):
    uid: str = ""
    display_name: str = ""
    phone: str = ""
    avatar: str = ""
    status: str = "disconnected"
    last_error: str = ""


class ConversationUpsertIn(BaseModel):
    thread_id: str
    thread_type: str = "user"
    display_name: str = ""
    avatar: str = ""
    phone: str = ""
    driver_id: Optional[int] = None
    # groups: how many members, and a few members' avatar URLs (Zalo-style stacked picture)
    member_count: int = 0
    member_avatars: list[str] = []


class ConversationPatchIn(BaseModel):
    needs_attention: Optional[bool] = None
    driver_id: Optional[int] = None
    unlink_driver: bool = False
    display_name: Optional[str] = None
    phone: Optional[str] = None
    hidden: Optional[bool] = None


class MessageIn(BaseModel):
    thread_id: str
    msg_id: Optional[str] = None
    thread_type: str = "user"
    display_name: str = ""
    avatar: str = ""
    phone: str = ""
    sender_id: str = ""
    sender_name: str = ""
    msg_type: str = "text"
    content: str = ""
    media_url: str = ""
    booking_no: str = ""
    status: str = "received"
    created_at: Optional[str] = None
    is_history: bool = False
    unread_after: str = ""
    media_checksum: str = ""
    cli_msg_id: str = ""
    zalo_msg_type: str = ""
    raw_meta: str = ""
    quote_json: str = ""
    mentions_json: str = ""
    call_json: str = ""
    card_json: str = ""


class OutgoingMessageIn(BaseModel):
    thread_id: str
    msg_id: Optional[str] = None
    thread_type: str = "user"
    display_name: str = ""
    phone: str = ""
    msg_type: str = "text"
    content: str = ""
    media_url: str = ""
    booking_no: str = ""
    status: str = "sent"
    created_at: Optional[str] = None
    is_history: bool = False
    unread_after: str = ""
    media_checksum: str = ""
    cli_msg_id: str = ""
    zalo_msg_type: str = ""
    raw_meta: str = ""
    quote_json: str = ""
    mentions_json: str = ""
    call_json: str = ""
    card_json: str = ""


class LabelIn(BaseModel):
    name: str
    color: str = "slate"


class LabelPatchIn(BaseModel):
    name: Optional[str] = None
    color: Optional[str] = None
    sort: Optional[int] = None


class ConversationLabelsIn(BaseModel):
    label_ids: list[int]


class TemplateIn(BaseModel):
    name: str
    shortcut: str = ""
    category: str = "general"
    content: str


class TemplatePatchIn(BaseModel):
    name: Optional[str] = None
    shortcut: Optional[str] = None
    category: Optional[str] = None
    content: Optional[str] = None


@router.get("/session")
def get_session():
    return zalo_core.get_session()


@router.post("/session")
def update_session(body: SessionUpdateIn):
    return zalo_core.save_session(**body.model_dump())


@router.post("/logout")
def clear_on_logout():
    """Logging out keeps every account's data on this computer; it is only hidden until that account logs in again."""
    return zalo_core.logout_session()


@router.get("/conversations")
def list_conversations(
    filter: str = Query("all", pattern="^(all|drivers|unread|pending|hidden|watching)$"),
    q: str = Query(""),
    limit: int = Query(300, ge=1, le=500),
    label: Optional[int] = Query(None),
):
    return zalo_core.list_conversations(filter_by=filter, q=q, limit=limit, label_id=label)


@router.post("/conversations")
def upsert_conversation(body: ConversationUpsertIn):
    return zalo_core.upsert_conversation(**body.model_dump())


@router.post("/conversations/batch")
def upsert_conversations_batch(items: list[ConversationUpsertIn]):
    synced = zalo_core.upsert_conversations_batch([i.model_dump() for i in items])
    return {"synced": synced}


@router.get("/conversations/{thread_id}")
def get_conversation(thread_id: str):
    conv = zalo_core.get_conversation(thread_id)
    if not conv:
        raise HTTPException(status_code=404, detail="Không tìm thấy hội thoại")
    return conv


@router.post("/conversations/{thread_id}/read")
def mark_read(thread_id: str):
    conv = zalo_core.mark_conversation_read(thread_id)
    if not conv:
        raise HTTPException(status_code=404, detail="Không tìm thấy hội thoại")
    return conv


@router.post("/conversations/{thread_id}/unread")
def mark_unread(thread_id: str):
    conv = zalo_core.mark_conversation_unread(thread_id)
    if not conv:
        raise HTTPException(status_code=404, detail="Không tìm thấy hội thoại")
    return conv


@router.patch("/conversations/{thread_id}")
def patch_conversation(thread_id: str, body: ConversationPatchIn):
    try:
        conv = zalo_core.update_conversation(thread_id, **body.model_dump())
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))
    if not conv:
        raise HTTPException(status_code=404, detail="Không tìm thấy hội thoại")
    return conv


@router.get("/messages/search")
def search_messages(
    q: str = Query("", max_length=200),
    thread_id: str = Query(""),
    msg_type: str = Query(""),
    recalled_only: bool = Query(False),
    date_from: str = Query(""),
    date_to: str = Query(""),
    limit: int = Query(100, ge=1, le=500),
    offset: int = Query(0, ge=0),
):
    """Look up saved messages (recalled ones included and marked) across every chat of the active account."""
    if msg_type and msg_type not in zalo_core.SEARCH_TYPES:
        raise HTTPException(status_code=400, detail="Loại tin không hợp lệ")
    res = zalo_core.search_messages(q=q, thread_id=thread_id, msg_type=msg_type, recalled_only=recalled_only,
                                    date_from=date_from, date_to=date_to, limit=limit, offset=offset)
    archived = zalo_archive.statuses_for([r["id"] for r in res["items"]])
    for r in res["items"]:
        r["archive_status"] = archived.get(r["id"])
    return res


@router.get("/conversations/{thread_id}/messages")
def get_messages(
    thread_id: str,
    limit: int = Query(50, ge=1, le=200),
    before_id: Optional[int] = Query(None),
    around_id: Optional[int] = Query(None),
    account_uid: str = Query(""),
):
    if around_id is not None:
        if account_uid != zalo_core.active_uid():
            raise HTTPException(status_code=409, detail="Hãy đăng nhập tài khoản Zalo của chứng từ để mở tin gốc")
        rows = zalo_core.message_neighborhood(thread_id, around_id, account_uid)
        if not rows:
            raise HTTPException(status_code=404, detail="Tin gốc không còn trong lịch sử đã đồng bộ")
    else:
        rows = zalo_core.list_messages(thread_id, limit=limit, before_id=before_id)
    ids = [r["id"] for r in rows]
    scans = zalo_booking.scans_for_messages(ids)
    fuel_statuses, fuel_products = fuel.message_statuses(ids), fuel.message_products(ids)
    archived = zalo_archive.statuses_for(ids)
    for r in rows:
        r["booking_scan"] = scans.get(r["id"])
        r["fuel_status"] = fuel_statuses.get(r["id"])
        r["fuel_product"] = fuel_products.get(r["id"])
        r["archive_status"] = archived.get(r["id"])
    return rows


def _after_record(res: dict, history: bool = False) -> dict:
    msg = res.get("message")
    if msg and not res.get("duplicate"):
        # Every photo and file goes to the permanent archive; a failure here must never block message intake
        # (the archive's sweep picks the message up later)
        if msg.get("media_url"):
            try:
                zalo_archive.enqueue(int(msg["id"]))
            except Exception as e:
                logger.warning(f"Zalo archive: could not queue message {msg.get('id')}: {e}")
        # A booking file in a watched chat (sent by anyone, the user included) goes to the scan queue
        zalo_booking.on_message(msg, res.get("conversation"), history=history)
        # A fuel report typed in a chat watched for fuel goes to the fuel log
        fuel.on_message(msg, res.get("conversation"), history=history)
    return res


@router.post("/messages/incoming")
def record_incoming_message(body: MessageIn):
    return _after_record(zalo_core.record_message(direction="in", **body.model_dump()), history=body.is_history)


@router.post("/messages/outgoing")
def record_outgoing_message(body: OutgoingMessageIn):
    return _after_record(zalo_core.record_message(direction="out", **body.model_dump()), history=body.is_history)


class BatchMessageItemIn(BaseModel):
    thread_id: str
    msg_id: Optional[str] = None
    thread_type: str = "user"
    display_name: str = ""
    direction: str = "in"
    sender_id: str = ""
    sender_name: str = ""
    msg_type: str = "text"
    content: str = ""
    media_url: str = ""
    created_at: Optional[str] = None
    media_checksum: str = ""
    cli_msg_id: str = ""
    zalo_msg_type: str = ""
    raw_meta: str = ""
    quote_json: str = ""
    mentions_json: str = ""
    call_json: str = ""
    card_json: str = ""


@router.post("/messages/batch")
def record_messages_batch(items: list[BatchMessageItemIn]):
    inserted = zalo_core.record_messages_batch([i.model_dump() for i in items])
    if inserted:
        try:
            zalo_archive.wake()  # its sweep picks up the new rows
        except Exception as e:
            logger.warning(f"Zalo archive: could not wake the worker: {e}")
        # a history sync may carry fuel reports of a watched chat; never fail the intake over it
        try:
            fuel.sweep()
        except Exception as e:
            logger.warning(f"Fuel log: could not read the synced messages: {e}")
    return {"inserted": inserted}


class ReactionIn(BaseModel):
    msg_id: str
    thread_id: str = ""
    sender_id: str
    sender_name: str = ""
    icon: str = ""
    created_at: Optional[str] = None
    # Zalo's id of the reaction event itself (each tap is one event)
    event_id: str = ""


@router.post("/reactions")
def record_reactions(items: list[ReactionIn]):
    return {"changed": zalo_core.record_reactions([i.model_dump() for i in items])}


class GroupLeftIn(BaseModel):
    left: bool = True


@router.post("/conversations/{thread_id}/left")
def set_group_left(thread_id: str, body: GroupLeftIn):
    conv = zalo_core.set_group_left(thread_id, body.left)
    if not conv:
        raise HTTPException(status_code=404, detail="Không tìm thấy hội thoại")
    return conv


class RecallIn(BaseModel):
    msg_id: str = ""
    cli_msg_id: str = ""


@router.post("/messages/recalls")
def record_recalls(items: list[RecallIn]):
    return {"threads": sorted(zalo_core.mark_recalled([i.model_dump() for i in items]))}


@router.post("/messages/{message_id}/recalled")
def mark_message_recalled(message_id: int):
    ref = zalo_core.message_ref(message_id)
    if not ref:
        raise HTTPException(status_code=404, detail="Không tìm thấy tin nhắn")
    zalo_core.mark_recalled([{"msg_id": ref["msg_id"], "cli_msg_id": ref["cli_msg_id"]}])
    return {"ok": True, "thread_id": ref["thread_id"]}


@router.get("/conversations/{thread_id}/pins")
def list_pinned_messages(thread_id: str):
    return zalo_core.list_pinned(thread_id)


class PinIn(BaseModel):
    on_zalo: bool = False


class ZaloPinRefIn(BaseModel):
    msg_id: str = ""
    cli_msg_id: str = ""


@router.post("/conversations/{thread_id}/pins/zalo-sync")
def sync_zalo_pins(thread_id: str, items: list[ZaloPinRefIn]):
    return zalo_core.sync_zalo_pins(thread_id, [i.model_dump() for i in items])


@router.post("/messages/{message_id}/pin")
def pin_message(message_id: int, body: Optional[PinIn] = None):
    thread_id = zalo_core.pin_message(message_id, on_zalo=bool(body and body.on_zalo))
    if thread_id is None:
        raise HTTPException(status_code=404, detail="Không tìm thấy tin nhắn")
    return zalo_core.list_pinned(thread_id)


@router.delete("/messages/{message_id}/pin")
def unpin_message(message_id: int):
    ref = zalo_core.message_ref(message_id)
    zalo_core.unpin_message(message_id)
    return zalo_core.list_pinned(ref["thread_id"]) if ref else []


@router.get("/messages/{message_id}/zalo-ref")
def get_message_ref(message_id: int):
    ref = zalo_core.message_ref(message_id)
    if not ref:
        raise HTTPException(status_code=404, detail="Không tìm thấy tin nhắn")
    return ref


class ReceiptIn(BaseModel):
    thread_id: str
    uid: str
    name: str = ""
    kind: str
    msg_ids: list[str] = []


class PersonIn(BaseModel):
    uid: str
    name: str = ""
    avatar: str = ""


@router.post("/people")
def save_people(items: list[PersonIn]):
    return {"saved": zalo_core.save_people([i.model_dump() for i in items])}


@router.post("/receipts")
def record_receipts(items: list[ReceiptIn]):
    return {"changed": zalo_core.record_receipts([i.model_dump() for i in items])}


@router.get("/conversations/{thread_id}/receipts")
def get_receipts(thread_id: str):
    return zalo_core.receipt_summary(thread_id)


@router.get("/conversations/{thread_id}/seen-target")
def get_seen_target(thread_id: str):
    return zalo_core.seen_target(thread_id)


@router.get("/drivers/link-candidates")
def list_link_candidates():
    return zalo_core.list_link_candidates()


@router.get("/drivers/unlinked")
def list_unlinked_drivers():
    return zalo_core.list_unlinked_drivers()


@router.get("/labels")
def list_labels():
    return zalo_core.list_labels()


@router.post("/labels")
def create_label(body: LabelIn):
    if not body.name.strip():
        raise HTTPException(status_code=400, detail="Tên nhãn không được để trống")
    return zalo_core.create_label(body.name, body.color)


@router.put("/labels/{label_id}")
def update_label(label_id: int, body: LabelPatchIn):
    if body.name is not None and not body.name.strip():
        raise HTTPException(status_code=400, detail="Tên nhãn không được để trống")
    label = zalo_core.update_label(label_id, **body.model_dump())
    if not label:
        raise HTTPException(status_code=404, detail="Không tìm thấy nhãn")
    return label


@router.delete("/labels/{label_id}")
def delete_label(label_id: int):
    if not zalo_core.delete_label(label_id):
        raise HTTPException(status_code=404, detail="Không tìm thấy nhãn")
    return {"ok": True}


@router.put("/conversations/{thread_id}/labels")
def set_conversation_labels(thread_id: str, body: ConversationLabelsIn):
    conv = zalo_core.set_conversation_labels(thread_id, body.label_ids)
    if not conv:
        raise HTTPException(status_code=404, detail="Không tìm thấy hội thoại")
    return conv


@router.get("/templates")
def list_templates():
    return zalo_core.list_templates()


@router.post("/templates")
def create_template(body: TemplateIn):
    if not body.name.strip() or not body.content.strip():
        raise HTTPException(status_code=400, detail="Tên và nội dung mẫu không được để trống")
    return zalo_core.create_template(
        name=body.name,
        content=body.content,
        shortcut=body.shortcut,
        category=body.category,
    )


@router.put("/templates/{template_id}")
def update_template(template_id: int, body: TemplatePatchIn):
    if (body.name is not None and not body.name.strip()) or (body.content is not None and not body.content.strip()):
        raise HTTPException(status_code=400, detail="Tên và nội dung mẫu không được để trống")
    tpl = zalo_core.update_template(template_id, **body.model_dump())
    if not tpl:
        raise HTTPException(status_code=404, detail="Không tìm thấy mẫu tin nhắn")
    return tpl


@router.delete("/templates/{template_id}")
def delete_template(template_id: int):
    if not zalo_core.delete_template(template_id):
        raise HTTPException(status_code=404, detail="Không tìm thấy mẫu tin nhắn")
    return {"ok": True}


_ALLOWED_MEDIA_SUFFIXES = (".zdn.vn", ".zadn.vn", ".dlfl.vn", ".zaloapp.com", ".zalo.me")
_MEDIA_CACHE_DIR = storage.zalo_media_cache_dir()


def _archived_file_response(path: Path) -> FileResponse:
    """Serve an archived file. The extension comes from the sender: only known-safe types render inline on the
    app's origin; anything else is a download. Never sniffed."""
    headers = {"X-Content-Type-Options": "nosniff"}
    media_type = _INLINE_TYPES.get(path.suffix.lower())
    if media_type:
        return FileResponse(path, filename=path.name, media_type=media_type,
                            content_disposition_type="inline", headers=headers)
    return FileResponse(path, filename=path.name, media_type="application/octet-stream",
                        content_disposition_type="attachment", headers=headers)


@router.get("/media")
def proxy_zalo_media(url: str = Query(...)):
    parsed = urlparse(url)
    host = (parsed.hostname or "").lower()
    if parsed.scheme not in ("http", "https") or not any(host == s.lstrip(".") or host.endswith(s) for s in _ALLOWED_MEDIA_SUFFIXES):
        raise HTTPException(status_code=400, detail="URL media không hợp lệ")

    archived = zalo_archive.local_path_for_url(url)
    if archived and archived.is_file():
        return _archived_file_response(archived)

    _MEDIA_CACHE_DIR.mkdir(parents=True, exist_ok=True)
    key = hashlib.sha256(url.encode("utf-8")).hexdigest()[:24]
    cached_jpg = _MEDIA_CACHE_DIR / f"{key}.jpg"
    if cached_jpg.exists():
        return Response(content=cached_jpg.read_bytes(), media_type="image/jpeg")

    # Browsers cannot show JPEG XL and sips (below) exists only on macOS, so ask Zalo for the JPEG copy first.
    jpg_url = zalo_booking.jpeg_variant(url)
    if jpg_url != url:
        try:
            jpg = requests.get(jpg_url, timeout=15, headers={"User-Agent": "Mozilla/5.0"})
            if jpg.ok and jpg.content[:3] == b"\xff\xd8\xff":
                cached_jpg.write_bytes(jpg.content)
                return Response(content=jpg.content, media_type="image/jpeg")
        except requests.RequestException:
            pass

    try:
        resp = requests.get(url, timeout=15, headers={"User-Agent": "Mozilla/5.0"})
        resp.raise_for_status()
    except Exception as e:
        raise HTTPException(status_code=502, detail=f"Không tải được ảnh Zalo: {e}")

    content_type = (resp.headers.get("Content-Type") or "").lower()
    is_jxl = url.lower().split("?")[0].endswith(".jxl") or "jxl" in content_type or resp.content[:2] == b"\xff\x0a"
    if is_jxl:
        raw_jxl = _MEDIA_CACHE_DIR / f"{key}.jxl"
        raw_jxl.write_bytes(resp.content)
        try:
            subprocess.run(
                ["sips", "-s", "format", "jpeg", str(raw_jxl), "--out", str(cached_jpg)],
                check=True,
                capture_output=True,
                timeout=10,
            )
            return Response(content=cached_jpg.read_bytes(), media_type="image/jpeg")
        except Exception:
            pass
        finally:
            raw_jxl.unlink(missing_ok=True)

    return Response(content=resp.content, media_type=content_type or "image/jpeg")


_INLINE_TYPES = {
    ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".png": "image/png", ".gif": "image/gif",
    ".webp": "image/webp", ".bmp": "image/bmp", ".pdf": "application/pdf",
    ".aac": "audio/aac", ".m4a": "audio/mp4", ".mp3": "audio/mpeg",
}


@router.get("/messages/{message_id}/file")
def archived_message_file(message_id: int):
    """The message's photo or file from the permanent archive: works after Zalo has deleted its copy."""
    _own_message(message_id)
    path = zalo_archive.local_path(message_id)
    if not path:
        raise HTTPException(status_code=404, detail="Tệp chưa có trong kho Zalo")
    return _archived_file_response(path)


class ArchiveMoveIn(BaseModel):
    path: str


@router.get("/archive")
def archive_stats():
    return zalo_archive.stats()


@router.post("/archive/retry")
def archive_retry():
    return {"queued": zalo_archive.retry_failed()}


@router.post("/archive/move")
def archive_move(body: ArchiveMoveIn):
    try:
        return zalo_archive.start_move(body.path)
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))


@router.post("/archive/open")
def archive_open():
    try:
        return {"root": zalo_archive.open_root()}
    except OSError as e:
        raise HTTPException(status_code=500, detail=f"Không mở được thư mục: {e}")


# ---------------------------------------------------------------------------
# One chat's photos, files and links (the "Ảnh, file, link" panel, services/zalo_media.py)
# ---------------------------------------------------------------------------
@router.get("/conversations/{thread_id}/media")
def conversation_media(
    thread_id: str,
    kind: Literal["image", "file", "link"] = Query("image"),
    sender_id: Optional[str] = Query(None),
    q: str = Query(""),
    before_id: Optional[int] = Query(None),
    limit: int = Query(60, ge=1, le=200),
):
    return zalo_media.list_media(thread_id, kind, sender_id=sender_id, q=q, before_id=before_id, limit=limit)


@router.get("/conversations/{thread_id}/media/senders")
def conversation_media_senders(thread_id: str):
    return zalo_media.list_senders(thread_id)


@router.post("/conversations/{thread_id}/archive-folder/open")
def open_conversation_archive_folder(thread_id: str):
    try:
        return {"path": zalo_archive.open_chat_folder(thread_id)}
    except LookupError as e:
        raise HTTPException(status_code=404, detail=str(e))
    except OSError as e:
        raise HTTPException(status_code=500, detail=f"Không mở được thư mục: {e}")


# ---------------------------------------------------------------------------
# Watched chats and booking scans (services/zalo_booking.py)
# ---------------------------------------------------------------------------
class WatchIn(BaseModel):
    watch: bool


class ScanHistoryIn(BaseModel):
    days: Optional[int] = None  # None = every file stored for the chat


class BookingSettingsIn(BaseModel):
    collection_id: Optional[int] = None
    image_mode: str = zalo_booking.DEFAULT_IMAGE_MODE


class ScanSavedIn(BaseModel):
    booking_id: int
    collection_id: Optional[int] = None


@router.post("/conversations/{thread_id}/watch")
def watch_conversation(thread_id: str, body: WatchIn):
    if not zalo_booking.set_watch(thread_id, body.watch):
        raise HTTPException(status_code=404, detail="Không tìm thấy hội thoại")
    conv = zalo_core.get_conversation(thread_id)
    # Turning it on: say how many older files there are, so the user can choose to scan them
    return {"conversation": conv, "history": zalo_booking.history_counts(thread_id) if body.watch else None}


@router.post("/conversations/{thread_id}/scan-history")
def scan_conversation_history(thread_id: str, body: ScanHistoryIn):
    if not zalo_core.get_conversation(thread_id):
        raise HTTPException(status_code=404, detail="Không tìm thấy hội thoại")
    if body.days is not None and body.days <= 0:
        raise HTTPException(status_code=400, detail="Số ngày phải lớn hơn 0")
    return {"queued": zalo_booking.scan_history(thread_id, body.days)}


class LocalCopyIn(BaseModel):
    msg_id: str
    file_name: str
    data_b64: str


@router.post("/messages/local-copy")
def message_local_copy(body: LocalCopyIn):
    import base64
    import binascii

    try:
        data = base64.b64decode(body.data_b64, validate=True)
    except (binascii.Error, ValueError):
        raise HTTPException(status_code=400, detail="Dữ liệu tệp không hợp lệ")
    message_id = zalo_archive.message_id_for(body.msg_id)
    if message_id is not None:
        try:  # saved now, or spooled to disk when the archive is busy; never fails the request
            zalo_archive.store_sent(message_id, data, body.file_name)
        except Exception as e:  # the worker downloads it later from Zalo's link
            logger.warning(f"Could not archive sent file {body.file_name}: {e}")
    return {"scan": zalo_booking.attach_local_copy(body.msg_id, body.file_name, data)}


def _own_message(message_id: int) -> None:
    """Only a message of the Zalo account logged in now can be opened or changed."""
    if not zalo_core.message_in_active_account(message_id):
        raise HTTPException(status_code=404, detail="Không tìm thấy tin nhắn")


@router.post("/messages/{message_id}/scan")
def scan_message(message_id: int):
    _own_message(message_id)
    try:
        return zalo_booking.scan_now(message_id)
    except LookupError as e:
        raise HTTPException(status_code=404, detail=str(e))
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))


@router.get("/booking-scans")
def list_booking_scans(status: str = Query(zalo_booking.PENDING_REVIEW)):
    if status not in zalo_booking.STATUSES:
        raise HTTPException(status_code=400, detail="Trạng thái không hợp lệ")
    return zalo_booking.list_queue(status)


@router.get("/booking-scans/summary")
def booking_scans_summary():
    return zalo_booking.summary()


@router.get("/booking-scans/{message_id}/file")
def booking_scan_file(message_id: int):
    _own_message(message_id)
    path = zalo_booking.file_path(message_id)
    if not path:
        raise HTTPException(status_code=404, detail="Không còn tệp trên máy")
    media = "application/pdf" if path.endswith(".pdf") else "image/jpeg"
    return FileResponse(path, media_type=media)


@router.post("/booking-scans/{message_id}/saved")
def booking_scan_saved(message_id: int, body: ScanSavedIn):
    _own_message(message_id)
    res = zalo_booking.mark_saved(message_id, body.booking_id, body.collection_id)
    if not res:
        raise HTTPException(status_code=404, detail="Không tìm thấy lượt quét")
    return res


@router.post("/booking-scans/{message_id}/dismiss")
def booking_scan_dismiss(message_id: int):
    _own_message(message_id)
    res = zalo_booking.dismiss(message_id)
    if not res:
        raise HTTPException(status_code=404, detail="Không tìm thấy lượt quét")
    return res


@router.get("/booking-settings")
def get_booking_settings():
    return zalo_booking.get_settings()


@router.put("/booking-settings")
def put_booking_settings(body: BookingSettingsIn):
    try:
        return zalo_booking.save_settings(body.collection_id, body.image_mode)
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))


class PcImportRootIn(BaseModel):
    root: str


class PcImportIn(BaseModel):
    root: str
    folders: list[str] = []
    include_documents: bool = False


def _bad_input(fn, *args):
    try:
        return fn(*args)
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))


@router.post("/pc-import/scan")
def pc_import_scan(body: PcImportRootIn):
    return _bad_input(zalo_pc_import.scan, body.root)


@router.post("/pc-import/dry-run")
def pc_import_dry_run(body: PcImportIn):
    return _bad_input(zalo_pc_import.dry_run, body.root, body.folders, body.include_documents)


@router.post("/pc-import/start")
def pc_import_start(body: PcImportIn):
    return _bad_input(zalo_pc_import.start, body.root, body.folders, body.include_documents)


@router.get("/pc-import")
def pc_import_stats():
    return zalo_pc_import.stats()


@router.post("/pc-import/cancel")
def pc_import_cancel():
    return zalo_pc_import.cancel()


@router.post("/pc-import/resume")
def pc_import_resume():
    return zalo_pc_import.retry_now()
