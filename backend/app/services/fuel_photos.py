"""Fuel report photos sent in chats watched for fuel: read one by one, then each run becomes fills in the log.

- A photo is read with local OCR first (no AI). When OCR gets nothing a fill needs from it, it goes to Gemini (the
  user's choice on 2026-12-16: "thử OCR trên máy trước nếu không được thì gửi cho AI"), when a key is set.
- The photos one person sends in a row (no gap over RUN_GAP_MINUTES, whatever the number of messages) are one run. Once every photo of a run is read
  and nothing came for QUIET_MINUTES, the run is assembled into fills (services/fuel_photo_parser.assemble). A photo
  that arrives later joins the fill of the same truck if that fill is still unchecked.
- Every fill keeps the messages it came from (`evidence`), so the user can open the chat at them as proof.
"""
import base64
import hashlib
import json
import logging
import os
import queue
import re
import threading
import time
from collections import Counter
from datetime import datetime, timedelta
from io import BytesIO
from typing import Any, Optional

import requests

from backend.app.core import database as db
from backend.app.core.timezone import VN_TZ, now_vn_str
from backend.app.services.fuel_parser import clean_plate, fold, parse_liters
from backend.app.services.fuel_photo_parser import assemble, describe, read_photo_text, useful

logger = logging.getLogger("backend.services.fuel_photos")

# One report can come over several messages (4 photos as 2+2, 3+1, 1+1+2, a line of text in between, a line split in
# two by a bad network). Messages of the same person in the same chat with no gap over this many minutes between two
# of them belong to one report. The photo's own time stamp can be minutes older than its message when the network is
# bad, so the gap is measured between sends.
REPORT_GAP_MINUTES = 15
RUN_GAP_MINUTES = REPORT_GAP_MINUTES
QUIET_MINUTES = 2
# Turning a chat on reads the photos of the last few days only (older ones stay unread, so no surprise AI bill)
HISTORY_DAYS = 3
# How long a failed photo rests before a reconnect reads it again. A failed download costs nothing; one that OCR and
# Gemini both failed on costs a Gemini call each time, and the connection can drop often.
RETRY_DOWNLOAD_MINUTES = 10
RETRY_READ_MINUTES = 360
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

    columns = {r[1] for r in conn.execute("PRAGMA table_info(fuel_photos)")}
    for column, kind in (("assigned_role", "TEXT NOT NULL DEFAULT ''"),
                         ("digest", "TEXT NOT NULL DEFAULT ''"),
                         ("group_id", "TEXT NOT NULL DEFAULT ''"),
                         ("history", "INTEGER NOT NULL DEFAULT 0"),
                         ("thread_type", "TEXT NOT NULL DEFAULT ''"),
                         ("thread_name", "TEXT NOT NULL DEFAULT ''"),
                         ("zalo_message_id", "TEXT NOT NULL DEFAULT ''"),
                         ("forced", "INTEGER NOT NULL DEFAULT 0"),
                         # the log the user sent this photo to ("diesel" / "urea"); '' = worked out when it is assembled
                         ("product", "TEXT NOT NULL DEFAULT ''")):
        if column not in columns:
            conn.execute(f"ALTER TABLE fuel_photos ADD COLUMN {column} {kind}")
    conn.execute("CREATE INDEX IF NOT EXISTS idx_fuel_digest ON fuel_photos(account_uid, group_id, digest)")
    conn.execute("""CREATE TABLE IF NOT EXISTS fuel_photo_files (
        message_id INTEGER PRIMARY KEY, media_type TEXT NOT NULL, data BLOB NOT NULL
    );""")
    conn.execute("""CREATE TABLE IF NOT EXISTS fuel_photo_roles (
        account_uid TEXT NOT NULL, sender TEXT NOT NULL, role TEXT NOT NULL,
        PRIMARY KEY (account_uid, sender)
    );""")
    conn.execute("""CREATE TABLE IF NOT EXISTS fuel_photo_labels (
        message_id INTEGER PRIMARY KEY, role TEXT NOT NULL, slot TEXT NOT NULL, fields TEXT NOT NULL DEFAULT '{}'
    );""")


def saved_photo(message_id: int):
    with db.get_connection() as conn:
        return conn.execute("SELECT media_type, data FROM fuel_photo_files WHERE message_id = ?", (message_id,)).fetchone()


def _archive_photo(message_id: int, data: bytes) -> None:
    from PIL import Image
    try:
        with Image.open(BytesIO(data)) as img:
            media_type = Image.MIME.get(img.format)
    except (OSError, ValueError):
        return
    if media_type not in {"image/jpeg", "image/png", "image/webp", "image/gif", "image/bmp", "image/tiff"}:
        return
    with db.get_connection() as conn:
        conn.execute("UPDATE fuel_photos SET digest=? WHERE message_id=?", (hashlib.sha256(data).hexdigest(), message_id))
        conn.execute("INSERT OR IGNORE INTO fuel_photo_files VALUES (?, ?, ?)", (message_id, media_type, data))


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
            updated_at, zalo_message_id, thread_type, thread_name) VALUES (?, ?, ?, ?, ?, ?, 'queued', ?, ?,
            COALESCE((SELECT thread_type FROM zalo_conversations WHERE account_uid = ? AND thread_id = ?), ''),
            COALESCE((SELECT display_name FROM zalo_conversations WHERE account_uid = ? AND thread_id = ?), ''));
        """,
        (int(msg["id"]), msg.get("account_uid") or "", msg.get("thread_id") or "",
         msg.get("sender_id") or msg.get("sender_name") or "", msg.get("sender_name") or "",
         msg.get("created_at") or now_vn_str(), now_vn_str(), str(msg.get("msg_id") or ""),
         *([msg.get("account_uid") or "", msg.get("thread_id") or ""] * 2)),
    )
    if cur.rowcount:
        from backend.app.core.fuel import assignment
        group, role = assignment(conn, msg)
        conn.execute("UPDATE fuel_photos SET assigned_role=?, group_id=?, history=? WHERE message_id=?",
                     (role, group, int(history), msg["id"]))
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
    cols = "id, account_uid, thread_id, direction, sender_id, sender_name, msg_type, content, media_url, created_at"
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
    """Retry failed reads outside the log."""
    with db.get_connection() as conn:
        ids = [r[0] for r in conn.execute(
            "SELECT message_id FROM fuel_photos WHERE status IN (?, ?) AND assembled = 0;", (UNREAD, ERROR)).fetchall()]
        conn.executemany("UPDATE fuel_photos SET status = 'queued', assembled=0, error = '' WHERE message_id = ?;", [(i,) for i in ids])
    kick()
    return len(ids)


def retry_recent_failed() -> int:
    """After Zalo reconnects: the last days' photos that could not be downloaded or read are read again, each only
    after a rest. Photos the user skipped, or already in a row, are left alone."""
    now = datetime.now(VN_TZ)
    ago = lambda **t: (now - timedelta(**t)).strftime("%Y-%m-%d %H:%M:%S")
    with db.get_connection() as conn:
        count = conn.execute("""
            UPDATE fuel_photos SET status = ?, error = '', updated_at = ?
            WHERE assembled = 0 AND entry_id IS NULL AND created_at >= ?
              AND ((status = ? AND updated_at <= ?) OR (status = ? AND error != ? AND updated_at <= ?));
        """, (QUEUED, now_vn_str(), ago(days=HISTORY_DAYS), ERROR, ago(minutes=RETRY_DOWNLOAD_MINUTES),
              UNREAD, MSG_NO_KEY, ago(minutes=RETRY_READ_MINUTES))).rowcount
    kick()
    return count


def _in_log(rows: list[dict], product: str) -> list[dict]:
    """The photos not in a row yet that belong to this log: where the user sent them, else their chat's log."""
    from backend.app.core.fuel import default_product
    chats = {(r["account_uid"], r["thread_id"]) for r in rows}
    default = {c: default_product(*c) for c in chats}
    return [r for r in rows if (r["product"] or default[(r["account_uid"], r["thread_id"])]) == product]


def unread_photos(product: str = "diesel") -> list[dict]:
    with db.get_connection() as conn:
        rows = _rows(conn, """SELECT p.message_id AS id, p.product, p.account_uid, p.thread_id, p.sender_name,
                   COALESCE(NULLIF(p.thread_name, ''), c.display_name, p.thread_id) AS thread_name,
                   p.created_at, p.error, p.engine, m.media_url, a.status AS archive_status,
                   f.message_id IS NOT NULL AS saved, m.id IS NOT NULL AS source_available
            FROM fuel_photos p
            LEFT JOIN zalo_messages m ON m.id=p.message_id
            LEFT JOIN zalo_conversations c ON c.account_uid=p.account_uid AND c.thread_id=p.thread_id
            LEFT JOIN zalo_media_archive a ON a.message_id=p.message_id
            LEFT JOIN fuel_photo_files f ON f.message_id=p.message_id
            WHERE p.assembled=0 AND p.entry_id IS NULL AND p.status IN (?, ?)
            ORDER BY p.created_at DESC, p.message_id DESC""", (UNREAD, ERROR))
    return _in_log(rows, product)


def resolve_unread(message_id: int, retry: bool) -> bool:
    # Keep skipped originals and their seen markers. A global rescan must not requeue them.
    with db.get_connection() as conn:
        changed = conn.execute("""UPDATE fuel_photos SET status=?, assembled=?, updated_at=?
            WHERE message_id=? AND assembled=0 AND entry_id IS NULL AND status IN (?, ?)""",
            (QUEUED if retry else "skipped", int(not retry), now_vn_str(), message_id, UNREAD, ERROR)).rowcount
    if retry and changed:
        kick()
    return bool(changed)


MANUAL_KINDS = {"ticket": "ticket", "plate": "plate", "pump": "pump", "odo": "odometer"}


def type_unread(message_id: int, slot: str, fields: dict) -> bool:
    """The user types what a photo nobody could read shows: from here it is a read photo like any other. A photo of a
    run that already made a row (its other photos were read or typed first) completes that row. False: handled already."""
    read = {"kind": MANUAL_KINDS[slot], "plate": fields.get("plate") or "", "liters": fields.get("liters"),
            "ticket_no": fields.get("ticket_no") or "", "odo": fields.get("odo"), "at": ""}
    read["fields"] = sum(1 for k in ("plate", "liters", "ticket_no", "odo") if read[k] not in (None, ""))
    if slot == "ticket":
        read["app_kind"] = "old" if read["ticket_no"] else "unknown"
    if not saved_photo(message_id):
        archive_existing_photo(message_id)
    with db.get_connection() as conn:
        conn.execute("BEGIN IMMEDIATE")
        row = conn.execute("""SELECT p.entry_id FROM fuel_photos p LEFT JOIN fuel_entries e ON e.id = p.entry_id
            WHERE p.message_id=? AND p.status IN (?, ?)
              AND (e.status = 'new' OR (p.entry_id IS NULL AND p.assembled = 0))""",
            (message_id, UNREAD, ERROR)).fetchone()
        if not row:
            return False
        conn.execute("UPDATE fuel_photos SET status=?, engine='manual', read_json=?, error='', updated_at=? WHERE message_id=?",
                     (DONE, json.dumps(read, ensure_ascii=False), now_vn_str(), message_id))
        if row[0]:
            from backend.app.core import fuel
            fuel.finish_reread(conn, row[0])
    if not row[0]:
        _put(message_id)        # wakes the worker: nothing to read, it puts the run together right away
        _ensure_worker()
    return True


def summary(product: str = "diesel") -> dict:
    with db.get_connection() as conn:
        photos = _rows(conn, """SELECT p.status, p.account_uid, p.thread_id, COALESCE(e.product, p.product) AS product
            FROM fuel_photos p LEFT JOIN fuel_entries e ON e.id = p.entry_id
            WHERE p.assembled = 0 OR p.status IN ('queued','reading')""")
    rows = Counter(r["status"] for r in _in_log(photos, product))
    return {"reading": rows.get(QUEUED, 0) + rows.get(READING, 0), "waiting": rows.get(DONE, 0),
            "unread": rows.get(UNREAD, 0) + rows.get(ERROR, 0)}


# ---------------------------------------------------------------------------
# Reading one photo
# ---------------------------------------------------------------------------
def _photo_bytes(msg: dict) -> tuple[Optional[bytes], str]:
    from backend.app.services import zalo_archive, zalo_booking
    stored = saved_photo(int(msg["id"]))
    if stored:
        return stored[1], ""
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


def archive_existing_photo(message_id: int) -> bool:
    with db.get_connection() as conn:
        rows = _rows(conn, "SELECT * FROM zalo_messages WHERE id = ?", (message_id,))
    if not rows or not is_photo(rows[0]):
        return False
    data, _error = _photo_bytes(rows[0])
    if data:
        _archive_photo(message_id, data)
    return bool(data)


GEMINI_PROMPT = """Ảnh này thuộc một báo cáo đổ dầu hoặc đổ urê (AdBlue) cho xe tải ở Việt Nam. Hãy cho biết ảnh là loại nào và đọc các số trên ảnh.
Trả về đúng một đối tượng JSON:
{"app_kind": "new" nếu Driver App mục Đổ dầu (lít dầu, tiêu thụ, chuẩn, lịch sử), "old" nếu mẫu tạo phiếu thành công, còn lại "unknown",
 "kind": "ticket" cho thẻ Đổ dầu của Driver App kể cả khi không có mã (đọc lít yêu cầu, bỏ qua khoảng km), hoặc nếu là ảnh chụp màn hình app "TẠO PHIẾU THÀNH CÔNG" (có Mã phiếu, Ngày tạo phiếu, Số xe, Số lượng),
         "form" nếu là form nhập (Số xe, Nhập số lượng, Nhập số KM hiện tại),
         "plate" nếu là ảnh biển số / số xe sơn trên thùng xe,
         "pump" nếu là màn hình trụ bơm (TỔNG SỐ / LÍT / ĐƠN GIÁ),
         "odometer" nếu là đồng hồ táp-lô có số ODO,
         "other" nếu không phải các loại trên,
 "plate": "biển số xe đúng như trên ảnh, ví dụ 50E-760.04, hoặc chuỗi rỗng",
 "liters": số lít đã đổ (số, ví dụ 400) hoặc null,
 "ticket_no": "mã phiếu, ví dụ FLM000043044, hoặc chuỗi rỗng",
 "odo": số km ODO (số nguyên, không phải TRIP) hoặc null,
 "product": "urea" nếu ảnh có ghi URE / urê / AdBlue, "diesel" nếu ghi dầu / DO / diesel, còn lại chuỗi rỗng,
 "datetime": "YYYY-MM-DD HH:MM:SS" nếu có ngày giờ tạo phiếu hoặc dấu giờ chụp trên ảnh, hoặc chuỗi rỗng}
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
    if re.fullmatch(r"\d{4}-\d{2}-\d{2} \d{2}:\d{2}", at):
        at += ":00"
    try:
        at = datetime.strptime(at, "%Y-%m-%d %H:%M:%S").strftime("%Y-%m-%d %H:%M:%S")
    except ValueError:
        at = ""
    out = {"kind": kind, "plate": clean_plate(data.get("plate") or ""), "liters": liters,
           "ticket_no": str(data.get("ticket_no") or "").strip().upper(), "odo": odo, "at": at}
    if str(data.get("product") or "").lower() == "urea":
        out["product"] = "urea"
    if data.get("app_kind") in ("old", "unknown") and kind in ("ticket", "form"):
        out["app_kind"] = data["app_kind"]
    if data.get("app_kind") == "new" and kind in ("ticket", "form"):
        out.update(kind="ticket", app_kind="new", odo=None)
    out["fields"] = sum(1 for k in ("plate", "liters", "ticket_no", "odo") if out[k] not in (None, ""))
    return out


def _local_ocr(image_bytes: bytes) -> str:
    from backend.app.services.image_extractor import OcrLanguageMissing, _ocr_tesseract, _ocr_windows, run_local_ocr
    from PIL import Image, ImageChops, ImageFilter, ImageOps

    try:
        text, engines = run_local_ocr(image_bytes, tesseract_config="--psm 11", prefer_tesseract=True)
        if not engines or engines[-1] not in ("tesseract", "windows"):
            return text
        engine = engines[-1]
        read = read_photo_text(text)
        if read["kind"] == "ticket" and read["fields"] == 3:
            return text
        with Image.open(BytesIO(image_bytes)) as source:
            image = ImageOps.exif_transpose(source).convert("RGB")
        width, height = image.size

        def crop(left, top, right, bottom):
            return image.crop((round(left * width), round(top * height), round(right * width), round(bottom * height)))

        def ocr(region, config="--psm 6", *, enhance=True):
            if enhance:
                region = ImageOps.autocontrast(region.convert("L"), cutoff=1)
                region = region.resize((region.width * 3, region.height * 3), Image.Resampling.BICUBIC)
            buf = BytesIO()
            region.save(buf, "PNG")
            if engine == "tesseract":
                return _ocr_tesseract(buf.getvalue(), 3, config)
            try:
                return _ocr_windows(buf.getvalue(), 5)
            except OcrLanguageMissing:
                return ""

        if width > height:
            dashboard = ocr(crop(.40, .06, .70, .40))
            return dashboard + "\n" + text if read_photo_text(dashboard)["kind"] == "odometer" else text

        labels = fold(ocr(crop(0, .25, .32, .65)))
        if re.search(r"\blit\b", labels) and re.search(r"(?:ng so|on gia)", labels):
            # On this three-line pump display, the middle LED row has two fixed decimal places.
            # Read it twice at different colour thresholds and accept only agreement.
            _red, green, blue = crop(.23, .375, .72, .486).split()
            chroma = ImageChops.subtract(green, blue)
            readings = []
            for threshold in (70, 75):
                ink = chroma.point(lambda value: 255 if value >= threshold else 0)
                mask = ImageOps.invert(ink).filter(ImageFilter.MinFilter(5))
                mask = mask.resize((mask.width * 2, mask.height * 2))
                mask = ImageOps.expand(mask, border=20, fill=255)
                raw = ocr(mask, "--psm 7 -c tessedit_char_whitelist=0123456789.,", enhance=False)
                raw = re.sub(r"[ \t]+", "", raw)
                if re.fullmatch(r"\d{1,4}[.,]\d{2}", raw):
                    readings.append(parse_liters(raw))
                elif re.fullmatch(r"\d{3,6}", raw):
                    readings.append(int(raw) / 100)
            if len(readings) == 2 and readings[0] == readings[1] and 0 < readings[0] <= 5000:
                return f"ĐƠN GIÁ\n{readings[0]:.2f} LÍT\n{text}"
        plate = ocr(crop(.06, .42, .99, .65), "--psm 7")
        if read_photo_text(plate)["kind"] == "plate":
            return plate + "\n" + text
        return text
    except (OSError, ValueError) as exc:
        logger.warning("Fuel OCR image processing failed: %s", exc)
        return ""


def read_one(message_id: int) -> None:
    with db.get_connection() as conn:
        msgs = _rows(conn, "SELECT * FROM zalo_messages WHERE id = ?;", (message_id,))
        if not conn.execute("UPDATE fuel_photos SET status=?, updated_at=? WHERE message_id=? AND status=?",
                            (READING, now_vn_str(), message_id, QUEUED)).rowcount:
            return
    if not msgs and not saved_photo(message_id):
        _save(message_id, ERROR, error="Tin nhắn không còn")
        return
    msg = msgs[0] if msgs else {"id": message_id}
    data, err = _photo_bytes(msg)
    if not data:
        _save(message_id, ERROR, error=err or "Không tải được ảnh")
        return
    _archive_photo(message_id, data)
    caption = str(msg.get("content") or "")
    text = _local_ocr(data)
    # A report pasted as an album caption must not turn a pump or dashboard into a ticket.
    read = read_photo_text(text)
    if not useful(read) and not read.get("app_kind") and caption:
        read = read_photo_text("\n".join((text, caption)))
    if read.get("kind") in ("ticket", "form") and "app_kind" not in read:
        read["app_kind"] = "old" if "tao phieu thanh cong" in fold(text) else "unknown"
    if useful(read) or read.get("app_kind") == "new":
        _save(message_id, DONE, engine="ocr", read=read, ocr_text=text)
        return
    gem, gem_err = _gemini_read(data)
    if gem and useful(gem):
        if gem.get("kind") in ("ticket", "form") and "app_kind" not in gem:
            gem["app_kind"] = "old" if gem.get("ticket_no") else "unknown"
        _save(message_id, DONE, engine="gemini", read=gem, ocr_text=text)
    elif gem:
        # Gemini looked and saw no part of a fill: a photo of something else, nothing to check
        _save(message_id, DONE, engine="gemini", read=gem, ocr_text=text)
    else:
        _save(message_id, UNREAD, read=read, ocr_text=text, error=gem_err)


def _save(message_id: int, status: str, engine: str = "", read: Optional[dict] = None, ocr_text: str = "",
          error: str = "") -> None:
    with db.get_connection() as conn:
        linked = conn.execute("SELECT entry_id FROM fuel_photos WHERE message_id=?", (message_id,)).fetchone()
        if linked and linked[0] and (status != DONE or (read or {}).get("kind") == "other"):
            # Keep the last successful reading available for manual verification.
            conn.execute("UPDATE fuel_photos SET status='reread_failed', error=?, updated_at=? WHERE message_id=?",
                         (error[:500] or "Không nhận diện được ảnh", now_vn_str(), message_id))
        else:
            conn.execute(
                "UPDATE fuel_photos SET status=?, engine=?, read_json=?, ocr_text=?, error=?, updated_at=? "
                "WHERE message_id=?",
                (status, engine, json.dumps(read or {}, ensure_ascii=False), ocr_text[:4000], error[:500],
                 now_vn_str(), message_id))
        if linked and linked[0]:
            from backend.app.core import fuel
            fuel.finish_reread(conn, linked[0])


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
        if (last and r["assigned_role"] not in ("manager", "dispatcher")
                and all(last[k] == r[k] for k in ("assigned_role", "account_uid", "thread_id", "sender"))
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
        if any(r["status"] not in FINAL for r in run):
            continue
        if (run[0]["assigned_role"] not in ("manager", "dispatcher")
                and _minutes(run[-1]["created_at"], now) < QUIET_MINUTES):
            continue
        photos = []
        for r in run:
            try:
                read = json.loads(r["read_json"] or "{}")
            except ValueError:
                read = {}
            photos.append({"message_id": r["message_id"], "created_at": r["created_at"],
                           "read": read if read else {"kind": "other", "fields": 0}})
        recognized = any(useful(p["read"]) or p["read"].get("app_kind") == "new" for p in photos)
        if not recognized and not any(r["forced"] for r in run):
            # Nothing of a fill in this run. Photos read as something else are done with; photos nobody could read
            # (no key, Gemini quota, download failed) stay unread so the "read again" button can still reach them.
            with db.get_connection() as conn:
                conn.executemany("UPDATE fuel_photos SET assembled = 1 WHERE message_id = ?;",
                                 [(r["message_id"],) for r in run if r["status"] == DONE])
                conn.executemany("DELETE FROM fuel_photo_files WHERE message_id = ?;",
                                 [(r["message_id"],) for r in run if r["status"] == DONE])
            continue
        first = run[0]
        for fill in assemble(photos):
            if fuel.save_photo_fill(fill, account_uid=first["account_uid"], thread_id=first["thread_id"],
                                    sender_name=first["sender_name"], raw_text=describe(fill["parts"]),
                                    sender=first["sender"]):
                touched += 1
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
