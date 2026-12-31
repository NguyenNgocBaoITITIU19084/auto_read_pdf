"""Fuel log (sổ đổ dầu) read from watched Zalo chats or typed by hand (core/fuel.py). Errors answer {"detail": "..."}."""
import re
from datetime import datetime
from typing import Literal, Optional

from fastapi import APIRouter, HTTPException, Query
from fastapi.responses import Response
from pydantic import BaseModel, Field, field_validator

from backend.app.core import fuel
from backend.app.core import fuel_prices
from backend.app.core import zalo as zalo_core
from backend.app.services import fuel_photos
from backend.app.services.fuel_parser import clean_plate

router = APIRouter(prefix="/fuel", tags=["Fuel"])

Product = Literal["diesel", "urea"]
_DAY = re.compile(r"^\d{4}-\d{2}-\d{2}$")


class EntryIn(BaseModel):
    fuel_at: Optional[str] = None
    liters: Optional[float | str] = None
    ticket_no: Optional[str] = None
    plate: Optional[str] = None
    odo: Optional[int | str] = None
    note: Optional[str] = None
    # litres the ticket allowed; `liters` is what was pumped
    ticket_liters: Optional[float | str] = None
    full_tank: Optional[bool] = None
    # the log the row is in; changing it moves the row to the other log
    product: Optional[Product] = None


class StatusIn(BaseModel):
    status: str


class WatchIn(BaseModel):
    watch: bool


class PhotoFields(BaseModel):
    app_kind: Optional[str] = Field(None, pattern="^(new|old|unknown)$")
    ticket_no: Optional[str] = Field(None, max_length=64)
    plate: Optional[str] = Field(None, max_length=32)
    liters: Optional[float] = Field(None, gt=0, le=fuel.MAX_LITERS)
    odo: Optional[int] = Field(None, ge=0, le=fuel.MAX_ODO)
    at: Optional[str] = None

    @field_validator("at")
    @classmethod
    def photo_time(cls, value):
        if value is None:
            return None
        return datetime.strptime(value, "%Y-%m-%dT%H:%M:%S").strftime("%Y-%m-%d %H:%M:%S")


class PhotoLabel(BaseModel):
    role: str
    slot: str
    remember: bool = False
    attach_ticket: str = Field("", max_length=64)
    fields: PhotoFields = Field(default_factory=PhotoFields)


class PhotoTyped(BaseModel):
    """What the user reads on a photo nobody could read. `plate` may go with any photo: it says which truck it is."""
    slot: Literal["ticket", "plate", "pump", "odo"]
    fields: PhotoFields


def _range(date_from: str, date_to: str) -> tuple[str, str]:
    for d in (date_from, date_to):
        if d:
            try:
                datetime.strptime(d, "%Y-%m-%d")
                if not _DAY.fullmatch(d):
                    raise ValueError(d)
            except ValueError:
                raise HTTPException(status_code=400, detail="Ngày không hợp lệ (YYYY-MM-DD)") from None
    if date_from and date_to and date_from > date_to:
        raise HTTPException(status_code=400, detail="Từ ngày phải trước hoặc bằng đến ngày")
    return date_from, date_to


def _run(fn, *args):
    try:
        return fn(*args)
    except fuel.FuelError as e:
        raise HTTPException(status_code=e.status, detail=str(e))


@router.get("/entries")
def list_entries(date_from: str = Query(""), date_to: str = Query(""), view: str = Query("all"),
                 truck: str = Query("", max_length=64), sender: str = Query("", max_length=160),
                 q: str = Query("", max_length=250), manual: str = Query("", pattern="^(pending|done)?$"),
                 role: str = Query("", pattern="^(guard|dispatcher|manager)?$"), include_confirmed: bool = False,
                 product: Product = "diesel"):
    if view not in ("all", "waiting", "pending", "review", "confirmed", "dismissed"):
        raise HTTPException(status_code=400, detail="view không hợp lệ")
    res = fuel.list_entries(*_range(date_from, date_to), view, truck, sender, q, manual, role, include_confirmed, product)
    res["photos"] = fuel_photos.summary(product)
    return res


@router.post("/entries")
def create_entry(body: EntryIn):
    return _run(fuel.create_entry, body.model_dump())


@router.put("/entries/{entry_id}")
def update_entry(entry_id: int, body: EntryIn, approve: bool = False):
    return _run(fuel.update_entry, entry_id, body.model_dump(exclude_unset=True), approve)


@router.post("/entries/{entry_id}/reread")
def reread_entry(entry_id: int):
    return _run(fuel.reread_entry, entry_id)


@router.delete("/entries/{entry_id}")
def delete_entry(entry_id: int):
    return _run(fuel.set_status, entry_id, "dismissed")


@router.post("/entries/{entry_id}/status")
def set_status(entry_id: int, body: StatusIn):
    return _run(fuel.set_status, entry_id, body.status)


@router.get("/messages/{message_id}/entry")
def get_message_entry(message_id: int):
    """Open an existing fill without scheduling OCR or creating a new entry."""
    with fuel._conn() as conn:
        entry_id = fuel.entry_for_message(conn, message_id)
        if not entry_id or not conn.execute(
            "SELECT 1 FROM fuel_entries WHERE id=? AND status!='dismissed'", (entry_id,)
        ).fetchone():
            raise HTTPException(status_code=404, detail="Phiếu không còn trong sổ đổ dầu")
        return {"entry_id": entry_id, "product": fuel._product_of(conn, entry_id)}


@router.post("/messages/{message_id}/read")
def read_message(message_id: int, product: Literal["", "diesel", "urea"] = ""):
    """Right-click "read into the fuel log" / "read into the urea log" on a Zalo message."""
    return _run(fuel.read_message, message_id, product)


@router.get("/entries/{entry_id}/evidence")
def entry_evidence(entry_id: int):
    return _run(fuel.evidence, entry_id)


@router.put("/entries/{entry_id}/evidence/{message_id}")
def update_evidence(entry_id: int, message_id: int, body: PhotoLabel):
    return _run(fuel.label_photo, entry_id, message_id, body.model_dump())


@router.post("/entries/{entry_id}/evidence/{message_id}")
def attach_evidence(entry_id: int, message_id: int):
    """Adds a Zalo message in no row yet (photo or text) to this row by hand."""
    return _run(fuel.attach_message, entry_id, message_id)


@router.get("/entries/{entry_id}/candidates")
def attach_candidates(entry_id: int):
    """Photos and texts near this fill, in its chats, that "Thêm ảnh từ chat" can add."""
    return _run(fuel.attach_candidates, entry_id)


@router.get("/evidence/{message_id}/image")
def evidence_image(message_id: int):
    with fuel._conn() as conn:
        if not fuel.entry_for_message(conn, message_id) and not conn.execute(
            "SELECT 1 FROM fuel_photos WHERE message_id=? AND assembled=0 AND status IN (?, ?)",
            (message_id, fuel_photos.UNREAD, fuel_photos.ERROR),
        ).fetchone():
            raise HTTPException(status_code=404, detail="Không tìm thấy ảnh chứng từ")
    photo = fuel_photos.saved_photo(message_id)
    if not photo:
        raise HTTPException(status_code=404, detail="Chưa lưu được ảnh chứng từ")
    return Response(photo[1], media_type=photo[0], headers={"X-Content-Type-Options": "nosniff"})


@router.get("/unscanned")
def list_unscanned():
    """Both logs together, for the alert button of the Zalo tab."""
    return fuel.unscanned()


@router.get("/unread")
def list_unread(product: Product = "diesel"):
    return fuel_photos.unread_photos(product)


@router.put("/unread/{message_id}")
def type_unread(message_id: int, body: PhotoTyped):
    fields = body.fields.model_dump(exclude_none=True)
    if fields.get("plate", "").strip():
        fields["plate"] = clean_plate(fields["plate"])
        if not fields["plate"]:
            raise HTTPException(status_code=400, detail="Biển số không hợp lệ")
    fields["ticket_no"] = fields.get("ticket_no", "").strip().upper()
    needed = {"ticket": ("ticket_no", "liters"), "plate": ("plate",), "pump": ("liters",), "odo": ("odo",)}[body.slot]
    if all(fields.get(k) in (None, "") for k in needed):
        raise HTTPException(status_code=400, detail="Chưa nhập số trên ảnh")
    if not fuel_photos.type_unread(message_id, body.slot, fields):
        raise HTTPException(status_code=409, detail="Ảnh đã được xử lý. Vui lòng tải lại danh sách.")
    return {"ok": True}


@router.post("/unread/{message_id}/{action}")
def resolve_unread(message_id: int, action: Literal["retry", "skip"]):
    if not fuel_photos.resolve_unread(message_id, action == "retry"):
        raise HTTPException(status_code=409, detail="Ảnh đã được xử lý. Vui lòng tải lại danh sách.")
    return {"ok": True}


@router.get("/stats")
def get_stats(date_from: str = Query(""), date_to: str = Query(""),
              truck: str = Query("", max_length=64), sender: str = Query("", max_length=160),
              q: str = Query("", max_length=250), manual: str = Query("", pattern="^(pending|done)?$"),
              role: str = Query("", pattern="^(guard|dispatcher|manager)?$"), product: Product = "diesel"):
    return fuel.stats(*_range(date_from, date_to), truck, sender, q, manual, role, product)


class PriceIn(BaseModel):
    effective_from: str = Field("", max_length=10)
    price: float | str = ""
    vat_rate: Optional[float | str] = None
    note: str = Field("", max_length=200)


def _price_call(fn, *args):
    try:
        return fn(*args)
    except fuel_prices.PriceError as e:
        raise HTTPException(status_code=e.status, detail=str(e))


@router.get("/prices")
def list_prices(product: Product = "diesel"):
    return {"items": fuel_prices.list_prices(product)}


@router.post("/prices")
def add_price(body: PriceIn, product: Product = "diesel"):
    return _price_call(fuel_prices.save_price, product, body.model_dump())


@router.put("/prices/{price_id}")
def update_price(price_id: int, body: PriceIn):
    return _price_call(fuel_prices.save_price, "", body.model_dump(), price_id)


@router.delete("/prices/{price_id}")
def delete_price(price_id: int):
    _price_call(fuel_prices.delete_price, price_id)
    return {"ok": True}


@router.get("/summary")
def summary(product: Product = "diesel"):
    return {"review": fuel.review_count(product), "watched": len(fuel.watched_threads(product)),
            "photos": fuel_photos.summary(product)}


@router.get("/watch")
def list_watched(product: Product = "diesel"):
    return fuel.watched_threads(product)


@router.post("/watch/{thread_id}")
def watch_thread(thread_id: str, body: WatchIn, product: Product = "diesel"):
    if body.watch and not zalo_core.get_conversation(thread_id):
        raise HTTPException(status_code=404, detail="Không tìm thấy hội thoại")
    res = fuel.set_watch(thread_id, body.watch, product)
    # the Zalo tab redraws the chat (its header button, list badge) from this
    res["conversation"] = zalo_core.get_conversation(thread_id)
    return res


@router.post("/rescan")
def rescan():
    # photos nobody could read are tried again too (OCR, then Gemini)
    return {"added": fuel.sweep(reread=True), "photos": fuel_photos.requeue_failed()}


@router.post("/catch-up")
def catch_up():
    """Called by the app each time Zalo reconnects: what the watched chats hold but was never read, and recent photos
    that failed. Unlike /rescan it does not read again what was already judged not to be a report."""
    return {"added": fuel.sweep(), "photos": fuel_photos.retry_recent_failed()}


@router.get("/groups/{group_id}/roles")
def get_roles(group_id: str):
    return _run(fuel.group_roles, group_id)


@router.put("/groups/{group_id}/roles")
def save_roles(group_id: str, roles: dict[str, str]):
    return _run(fuel.group_roles, group_id, roles)


@router.put("/entries/{entry_id}/manual-created")
def manual_created(entry_id: int, created: bool):
    return _run(fuel.set_manual_created, entry_id, created)
