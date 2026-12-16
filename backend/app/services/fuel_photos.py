"""Fuel report photos sent in chats watched for fuel: read one by one, then each run becomes fills in the log.

- A photo is read with local OCR first (no AI). When OCR gets nothing a fill needs from it, it goes to Gemini (the
  user's choice on 2026-12-16: "thử OCR trên máy trước nếu không được thì gửi cho AI"), when a key is set.
- The photos one person sends in a row (no gap over RUN_GAP_MINUTES) are one run. Once every photo of a run is read
  and nothing came for QUIET_MINUTES, the run is assembled into fills (services/fuel_photo_parser.assemble). A photo
  that arrives later joins the fill of the same truck if that fill is still unchecked.
- Every fill keeps the messages it came from (`evidence`), so the user can open the chat at them as proof.
"""
import base64
import json
import logging
import os
import queue
import re
import threading
import time
from datetime import datetime, timedelta
from typing import Any, Optional

import requests

from backend.app.core import database as db
from backend.app.core.timezone import VN_TZ, now_vn_str
from backend.app.services.fuel_parser import clean_plate, parse_liters
from backend.app.services.fuel_photo_parser import assemble, describe, read_photo_text, useful

logger = logging.getLogger("backend.services.fuel_photos")

RUN_GAP_MINUTES = 10
QUIET_MINUTES = 2
# Turning a chat on reads the photos of the last few days only (older ones stay unread, so no surprise AI bill)
HISTORY_DAYS = 3
GEMINI_GAP_SECONDS = 3.0
IDLE_SECONDS = 30

QUEUED, READING, DONE, UNREAD, ERROR = "queued", "reading", "done", "unread", "error"
FINAL = (DONE, UNREAD, ERROR)
MSG_NO_KEY = "OCR không đọc được ảnh này và chưa có khoá Gemini"
MSG_GEMINI_FAILED = "OCR và Gemini đều không đọc được ảnh này"

_queue: "queue.Queue[int]" = queue.Queue()
_worker: Optional[threading.Thread] = None
_worker_lock = threading.Lock()
_last_gemini_at = 0.0


def create_photo_tables(conn) -> None:
    conn.execute("""
        CREATE TABLE IF NOT EXISTS fuel_photos (
            message_id INTEGER PRIMARY KEY,
            account_uid TEXT NOT NULL DEFAULT '',
            thread_id TEXT NOT NULL DEFAULT '',
            sender TEXT NOT NULL DEFAULT '',
            sender_name TEXT NOT NULL DEFAULT '',
            created_at TEXT NOT NULL,
            status TEXT NOT NULL DEFAULT 'queued',
            engine TEXT NOT NULL DEFAULT '',
            read_json TEXT NOT NULL DEFAULT '',
            ocr_text TEXT NOT NULL DEFAULT '',
            error TEXT NOT NULL DEFAULT '',
            entry_id INTEGER,
            assembled INTEGER NOT NULL DEFAULT 0,
            updated_at TEXT NOT NULL
        );
    """)
    conn.execute("CREATE INDEX IF NOT EXISTS idx_fuel_photos_run ON fuel_photos(assembled, thread_id, sender, created_at);")


def _rows(conn, sql: str, params: tuple = ()) -> list[dict]:
    cur = conn.execute(sql, params)
    cols = [c[0] for c in cur.description]
    return [dict(zip(cols, r)) for r in cur.fetchall()]


_in_queue: set[int] = set()
_in_queue_lock = threading.Lock()


def is_photo(msg: dict) -> bool:
    return msg.get("msg_type") == "image"


def _old(created_at: str, days: int) -> bool:
    since = (datetime.now(VN_TZ) - timedelta(days=days)).strftime("%Y-%m-%d %H:%M:%S")
    return str(created_at or "") < since


def enqueue(conn, msg: dict, history: bool = False) -> bool:
    """Records a photo to read (once). `history`: from turning a chat on, so photos older than HISTORY_DAYS wait.
    Call kick() once the caller's transaction is committed, so the worker finds the row."""
    if history and _old(msg.get("created_at") or "", HISTORY_DAYS):
        return False
    cur = conn.execute(
        """
        INSERT OR IGNORE INTO fuel_photos (message_id, account_uid, thread_id, sender, sender_name, created_at, status,
            updated_at) VALUES (?, ?, ?, ?, ?, ?, 'queued', ?);
        """,
        (int(msg["id"]), msg.get("account_uid") or "", msg.get("thread_id") or "",
         msg.get("sender_id") or msg.get("sender_name") or "", msg.get("sender_name") or "",
         msg.get("created_at") or now_vn_str(), now_vn_str()),
    )
    return bool(cur.rowcount)


def _put(message_id: int) -> None:
    with _in_queue_lock:
        if message_id in _in_queue:
            return
        _in_queue.add(message_id)
    _queue.put(message_id)


def _take(message_id: int) -> None:
    with _in_queue_lock:
        _in_queue.discard(message_id)


def kick() -> int:
    """Hands every photo waiting to be read to the worker (each once)."""
    with db.get_connection() as conn:
        ids = [r[0] for r in conn.execute(
            "SELECT message_id FROM fuel_photos WHERE status = ? ORDER BY created_at, message_id;", (QUEUED,)).fetchall()]
    for i in ids:
        _put(i)
    if ids:
        _ensure_worker()
    return len(ids)


def run_around(conn, msg: dict) -> list[dict]:
    """The photos the same person sent in a row around this one (no gap over RUN_GAP_MINUTES), in send order."""
    sender = msg.get("sender_id") or msg.get("sender_name") or ""
    cols = "id, account_uid, thread_id, sender_id, sender_name, msg_type, content, media_url, created_at"
    rows = _rows(conn, f"""
        SELECT {cols} FROM zalo_messages
        WHERE account_uid = ? AND thread_id = ? AND msg_type = 'image' AND COALESCE(NULLIF(sender_id, ''), sender_name) = ?
          AND created_at BETWEEN datetime(?, '-6 hours') AND datetime(?, '+6 hours')
        ORDER BY created_at, id;
    """, (msg.get("account_uid") or "", msg.get("thread_id") or "", sender, msg["created_at"], msg["created_at"]))
    at = next((i for i, r in enumerate(rows) if r["id"] == msg["id"]), None)
    if at is None:
        return [msg]
    lo = hi = at
    while lo > 0 and _minutes(rows[lo - 1]["created_at"], rows[lo]["created_at"]) <= RUN_GAP_MINUTES:
        lo -= 1
    while hi < len(rows) - 1 and _minutes(rows[hi]["created_at"], rows[hi + 1]["created_at"]) <= RUN_GAP_MINUTES:
        hi += 1
    return rows[lo:hi + 1]


def reset_for_reread(conn, message_id: int) -> bool:
    """A photo already handled without becoming part of a row (unreadable, or judged not part of a fill) is read
    again. A photo that is proof of a row is left alone."""
    cur = conn.execute(
        "UPDATE fuel_photos SET status = 'queued', assembled = 0, error = '', updated_at = ? "
        "WHERE message_id = ? AND entry_id IS NULL AND status IN (?, ?, ?);",
        (now_vn_str(), message_id, DONE, UNREAD, ERROR))
    return bool(cur.rowcount)


def requeue_failed() -> int:
    """The "read again" button: photos nobody could read (or that failed to download) are read again."""
    with db.get_connection() as conn:
        ids = [r[0] for r in conn.execute(
            "SELECT message_id FROM fuel_photos WHERE status IN (?, ?) AND assembled = 0;", (UNREAD, ERROR)).fetchall()]
        conn.executemany("UPDATE fuel_photos SET status = 'queued', error = '' WHERE message_id = ?;", [(i,) for i in ids])
    kick()
    return len(ids)


def summary() -> dict:
    with db.get_connection() as conn:
        rows = dict(conn.execute("SELECT status, COUNT(*) FROM fuel_photos WHERE assembled = 0 GROUP BY status;").fetchall())
    return {"reading": rows.get(QUEUED, 0) + rows.get(READING, 0), "waiting": rows.get(DONE, 0),
            "unread": rows.get(UNREAD, 0) + rows.get(ERROR, 0)}


# ---------------------------------------------------------------------------
# Reading one photo
# ---------------------------------------------------------------------------
def _photo_bytes(msg: dict) -> tuple[Optional[bytes], str]:
    from backend.app.services import zalo_archive, zalo_booking
    path = zalo_archive.local_path(int(msg["id"]))
    if path:
        try:
            return path.read_bytes(), ""
        except OSError:
            pass
    if not msg.get("media_url"):
        return None, "Ảnh không có link và chưa có trong kho Zalo"
    data, _status, message = zalo_booking._download(msg["media_url"])
    return data, message


GEMINI_PROMPT = """Ảnh này thuộc một báo cáo đổ dầu cho xe tải ở Việt Nam. Hãy cho biết ảnh là loại nào và đọc các số trên ảnh.
Trả về đúng một đối tượng JSON:
{"kind": "ticket" nếu là ảnh chụp màn hình app "TẠO PHIẾU THÀNH CÔNG" (có Mã phiếu, Ngày tạo phiếu, Số xe, Số lượng),
         "form" nếu là form nhập (Số xe, Nhập số lượng, Nhập số KM hiện tại),
         "plate" nếu là ảnh biển số / số xe sơn trên thùng xe,
         "pump" nếu là màn hình trụ bơm (TỔNG SỐ / LÍT / ĐƠN GIÁ),
         "odometer" nếu là đồng hồ táp-lô có số ODO,
         "other" nếu không phải các loại trên,
 "plate": "biển số xe đúng như trên ảnh, ví dụ 50E-760.04, hoặc chuỗi rỗng",
 "liters": số lít đã đổ (số, ví dụ 400) hoặc null,
 "ticket_no": "mã phiếu, ví dụ FLM000043044, hoặc chuỗi rỗng",
 "odo": số km ODO (số nguyên, không phải TRIP) hoặc null,
 "datetime": "YYYY-MM-DD HH:MM" nếu ảnh có ngày giờ tạo phiếu, hoặc chuỗi rỗng}
Không đoán: số nào không đọc rõ thì để null hoặc chuỗi rỗng."""


def _gemini_read(image_bytes: bytes) -> tuple[Optional[dict], str]:
    """(read, error): Gemini's reading in the same shape as read_photo_text, or why there is none."""
    from backend.app.services import image_extractor as ie
    api_key = (db.get_system_setting("gemini_api_key", os.environ.get("GEMINI_API_KEY", "")) or "").strip()
    if not api_key:
        return None, MSG_NO_KEY
    chosen = (db.get_system_setting("gemini_model", ie.DEFAULT_MODEL) or ie.DEFAULT_MODEL).strip()

    def call(model: str, timeout: float) -> dict:
        payload = {
            "contents": [{"parts": [
                {"text": GEMINI_PROMPT},
                {"inline_data": {"mime_type": ie.get_image_mime_type(image_bytes),
                                 "data": base64.b64encode(image_bytes).decode("ascii")}},
            ]}],
            "generationConfig": {"temperature": 0.1, "response_mime_type": "application/json"},
        }
        try:
            resp = requests.post(ie.GEMINI_API_URL.format(model=model), json=payload,
                                 headers={"x-goog-api-key": api_key}, timeout=timeout)
        except requests.exceptions.RequestException as e:
            raise ie.GeminiError("network", str(e))
        if resp.status_code != 200:
            msg = ie._error_message_from_response(resp)
            raise ie.GeminiError(ie.classify_gemini_http_error(resp.status_code, msg), msg, resp.status_code)
        try:
            text = resp.json()["candidates"][0]["content"]["parts"][0]["text"]
            text = re.sub(r"^```(?:json)?|```$", "", text.strip()).strip()
            data = json.loads(text)
            if not isinstance(data, dict):
                raise ValueError("not an object")
            return data
        except Exception as e:
            raise ie.GeminiError("bad_response", f"Gemini trả về không đọc được: {e}")

    global _last_gemini_at
    wait = GEMINI_GAP_SECONDS - (time.monotonic() - _last_gemini_at)
    if wait > 0:
        time.sleep(wait)
    _last_gemini_at = time.monotonic()
    res = ie.run_gemini_with_fallback(api_key, chosen, call)
    data = res.get("data")
    if not data:
        return None, "; ".join(res.get("warnings") or []) or MSG_GEMINI_FAILED
    return normalize_gemini(data), ""


def normalize_gemini(data: dict) -> dict:
    kind = str(data.get("kind") or "other").lower()
    if kind not in ("ticket", "form", "plate", "pump", "odometer"):
        kind = "other"
    liters = data.get("liters")
    liters = float(liters) if isinstance(liters, (int, float)) else parse_liters(str(liters or ""))
    odo = data.get("odo")
    try:
        odo = int(re.sub(r"[.,\s]", "", str(odo))) if odo not in (None, "") else None
    except ValueError:
        odo = None
    at = str(data.get("datetime") or "").strip()
    at = at + ":00" if re.fullmatch(r"\d{4}-\d{2}-\d{2} \d{2}:\d{2}", at) else ""
    out = {"kind": kind, "plate": clean_plate(data.get("plate") or ""), "liters": liters,
           "ticket_no": str(data.get("ticket_no") or "").strip().upper(), "odo": odo, "at": at}
    out["fields"] = sum(1 for k in ("plate", "liters", "ticket_no", "odo") if out[k] not in (None, ""))
    return out


def _local_ocr(image_bytes: bytes) -> str:
    from backend.app.services.image_extractor import run_local_ocr
    try:
        return run_local_ocr(image_bytes)[0] or ""
    except Exception:
        logger.exception("Local OCR failed on a fuel photo")
        return ""


def read_one(message_id: int) -> None:
    with db.get_connection() as conn:
        msgs = _rows(conn, "SELECT * FROM zalo_messages WHERE id = ?;", (message_id,))
        conn.execute("UPDATE fuel_photos SET status = ?, updated_at = ? WHERE message_id = ?;",
                     (READING, now_vn_str(), message_id))
    if not msgs:
        _save(message_id, ERROR, error="Tin nhắn không còn")
        return
    msg = msgs[0]
    data, err = _photo_bytes(msg)
    if not data:
        _save(message_id, ERROR, error=err or "Không tải được ảnh")
        return
    caption = str(msg.get("content") or "")
    text = _local_ocr(data)
    read = read_photo_text("\n".join(t for t in (text, caption) if t))
    if useful(read):
        _save(message_id, DONE, engine="ocr", read=read, ocr_text=text)
        return
    gem, gem_err = _gemini_read(data)
    if gem and useful(gem):
        _save(message_id, DONE, engine="gemini", read=gem, ocr_text=text)
    elif gem:
        # Gemini looked and saw no part of a fill: a photo of something else, nothing to check
        _save(message_id, DONE, engine="gemini", read=gem, ocr_text=text)
    else:
        _save(message_id, UNREAD, read=read, ocr_text=text, error=gem_err)


def _save(message_id: int, status: str, engine: str = "", read: Optional[dict] = None, ocr_text: str = "",
          error: str = "") -> None:
    with db.get_connection() as conn:
        conn.execute(
            "UPDATE fuel_photos SET status = ?, engine = ?, read_json = ?, ocr_text = ?, error = ?, updated_at = ? "
            "WHERE message_id = ?;",
            (status, engine, json.dumps(read or {}, ensure_ascii=False), ocr_text[:4000], error[:500], now_vn_str(),
             message_id))


# ---------------------------------------------------------------------------
# Runs of photos -> fills
# ---------------------------------------------------------------------------
def _minutes(a: str, b: str) -> float:
    try:
        return (datetime.strptime(b[:19], "%Y-%m-%d %H:%M:%S") - datetime.strptime(a[:19], "%Y-%m-%d %H:%M:%S")).total_seconds() / 60
    except ValueError:
        return 1e9


def _runs(rows: list[dict]) -> list[list[dict]]:
    runs: list[list[dict]] = []
    for r in rows:
        last = runs[-1][-1] if runs else None
        if (last and last["thread_id"] == r["thread_id"] and last["sender"] == r["sender"]
                and _minutes(last["created_at"], r["created_at"]) <= RUN_GAP_MINUTES):
            runs[-1].append(r)
        else:
            runs.append([r])
    return runs


def assemble_ready(now: Optional[str] = None) -> int:
    """Turns every finished, quiet run into fills. Returns how many rows were made or completed."""
    from backend.app.core import fuel
    now = now or now_vn_str()
    with db.get_connection() as conn:
        rows = _rows(conn, """
            SELECT p.*, m.content AS caption FROM fuel_photos p LEFT JOIN zalo_messages m ON m.id = p.message_id
            WHERE p.assembled = 0 ORDER BY p.account_uid, p.thread_id, p.sender, p.created_at, p.message_id;
        """)
    touched = 0
    for run in _runs(rows):
        if any(r["status"] not in FINAL for r in run) or _minutes(run[-1]["created_at"], now) < QUIET_MINUTES:
            continue
        photos = []
        for r in run:
            try:
                read = json.loads(r["read_json"] or "{}")
            except ValueError:
                read = {}
            photos.append({"message_id": r["message_id"], "created_at": r["created_at"],
                           "read": read if read else {"kind": "other", "fields": 0}})
        if not any(useful(p["read"]) for p in photos):
            # Nothing of a fill in this run. Photos read as something else are done with; photos nobody could read
            # (no key, Gemini quota, download failed) stay unread so the "read again" button can still reach them.
            with db.get_connection() as conn:
                conn.executemany("UPDATE fuel_photos SET assembled = 1 WHERE message_id = ?;",
                                 [(r["message_id"],) for r in run if r["status"] == DONE])
            continue
        first = run[0]
        for fill in assemble(photos):
            entry_id = fuel.save_photo_fill(fill, account_uid=first["account_uid"], thread_id=first["thread_id"],
                                            sender_name=first["sender_name"], raw_text=describe(fill["parts"]))
            touched += 1
            with db.get_connection() as conn:
                conn.executemany("UPDATE fuel_photos SET assembled = 1, entry_id = ? WHERE message_id = ?;",
                                 [(entry_id, m) for m in fill["evidence"]])
    return touched


# ---------------------------------------------------------------------------
# Worker
# ---------------------------------------------------------------------------
def _ensure_worker() -> None:
    global _worker
    with _worker_lock:
        if _worker is None or not _worker.is_alive():
            _worker = threading.Thread(target=_run, name="fuel-photos", daemon=True)
            _worker.start()


def _run() -> None:
    while True:
        try:
            message_id = _queue.get(timeout=IDLE_SECONDS)
            _take(message_id)
        except queue.Empty:
            message_id = None
        try:
            if message_id is not None:
                read_one(message_id)
            assemble_ready()
        except Exception:
            logger.exception("Fuel photo worker step failed")


def drain() -> None:
    """Tests: read everything queued, in this thread."""
    while True:
        try:
            message_id = _queue.get_nowait()
        except queue.Empty:
            return
        _take(message_id)
        read_one(message_id)


def resume() -> None:
    """At start-up: photos left queued or half read by the last run are read again."""
    with db.get_connection() as conn:
        conn.execute("UPDATE fuel_photos SET status = ? WHERE status = ?;", (QUEUED, READING))
        pending_runs = conn.execute("SELECT COUNT(*) FROM fuel_photos WHERE assembled = 0;").fetchone()[0]
    if not kick() and pending_runs:
        _ensure_worker()
