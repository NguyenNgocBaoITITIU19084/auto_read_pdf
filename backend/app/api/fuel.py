"""Fuel log (sổ đổ dầu) read from watched Zalo chats or typed by hand (core/fuel.py). Errors answer {"detail": "..."}."""
import re
from typing import Optional

from fastapi import APIRouter, HTTPException, Query
from pydantic import BaseModel

from backend.app.core import fuel
from backend.app.core import zalo as zalo_core
from backend.app.services import fuel_photos

router = APIRouter(prefix="/fuel", tags=["Fuel"])

_DAY = re.compile(r"^\d{4}-\d{2}-\d{2}$")


class EntryIn(BaseModel):
    fuel_at: Optional[str] = None
    liters: Optional[float | str] = None
    ticket_no: Optional[str] = None
    plate: Optional[str] = None
    odo: Optional[int | str] = None
    note: Optional[str] = None


class StatusIn(BaseModel):
    status: str


class WatchIn(BaseModel):
    watch: bool


def _range(date_from: str, date_to: str) -> tuple[str, str]:
    for d in (date_from, date_to):
        if d and not _DAY.match(d):
            raise HTTPException(status_code=400, detail="Ngày phải có dạng YYYY-MM-DD")
    return date_from, date_to


def _run(fn, *args):
    try:
        return fn(*args)
    except fuel.FuelError as e:
        raise HTTPException(status_code=e.status, detail=str(e))


@router.get("/entries")
def list_entries(date_from: str = Query(""), date_to: str = Query(""), view: str = Query("all")):
    if view not in ("all", "waiting", "review", "confirmed", "dismissed"):
        raise HTTPException(status_code=400, detail="view không hợp lệ")
    res = fuel.list_entries(*_range(date_from, date_to), view)
    res["photos"] = fuel_photos.summary()
    return res


@router.post("/entries")
def create_entry(body: EntryIn):
    return _run(fuel.create_entry, body.model_dump())


@router.put("/entries/{entry_id}")
def update_entry(entry_id: int, body: EntryIn):
    return _run(fuel.update_entry, entry_id, body.model_dump(exclude_unset=True))


@router.post("/entries/{entry_id}/status")
def set_status(entry_id: int, body: StatusIn):
    return _run(fuel.set_status, entry_id, body.status)


@router.post("/messages/{message_id}/read")
def read_message(message_id: int):
    """Right-click "read into the fuel log" on a Zalo message."""
    return _run(fuel.read_message, message_id)


@router.get("/entries/{entry_id}/evidence")
def entry_evidence(entry_id: int):
    return _run(fuel.evidence, entry_id)


@router.get("/stats")
def get_stats(date_from: str = Query(""), date_to: str = Query("")):
    return fuel.stats(*_range(date_from, date_to))


@router.get("/summary")
def summary():
    return {"review": fuel.review_count(), "watched": len(fuel.watched_threads()), "photos": fuel_photos.summary()}


@router.get("/watch")
def list_watched():
    return fuel.watched_threads()


@router.post("/watch/{thread_id}")
def watch_thread(thread_id: str, body: WatchIn):
    if body.watch and not zalo_core.get_conversation(thread_id):
        raise HTTPException(status_code=404, detail="Không tìm thấy hội thoại")
    res = fuel.set_watch(thread_id, body.watch)
    # the Zalo tab redraws the chat (its header button, list badge) from this
    res["conversation"] = zalo_core.get_conversation(thread_id)
    return res


@router.post("/rescan")
def rescan():
    # photos nobody could read are tried again too (OCR, then Gemini)
    return {"added": fuel.sweep(reread=True), "photos": fuel_photos.requeue_failed()}
