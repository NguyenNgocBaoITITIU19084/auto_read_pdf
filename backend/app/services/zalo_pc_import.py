"""Import old photos and documents from Zalo PC's own data folder into the permanent archive
(docs/superpowers/specs/2026-11-26-zalo-pc-import-design.md). Read-only on Zalo PC's folder."""
import errno
import io
import json
import logging
import os
import re
import shutil
import threading
import time
from datetime import datetime
from pathlib import Path
from typing import Any, Optional

from backend.app.core import database as db

logger = logging.getLogger("backend.zalo_pc_import")

JPEG_QUALITY = 92


def jxl_decoder_ok() -> bool:
    try:
        import pillow_jxl  # noqa: F401  registers the JPEG XL format with Pillow
        return True
    except Exception as e:  # missing wheel / native library
        logger.warning(f"JPEG XL decoder unavailable: {e}")
        return False


def jxl_to_jpeg(data: bytes) -> bytes:
    """A JPEG XL photo as JPEG (quality 92, EXIF kept). ValueError when it cannot be decoded."""
    from PIL import Image

    import pillow_jxl  # noqa: F401

    try:
        with Image.open(io.BytesIO(data)) as im:
            exif = im.info.get("exif")
            rgb = im.convert("RGB")
            out = io.BytesIO()
            kwargs = {"quality": JPEG_QUALITY}
            if exif:
                kwargs["exif"] = exif
            rgb.save(out, "JPEG", **kwargs)
            return out.getvalue()
    except Exception as e:
        raise ValueError(f"Không đọc được ảnh JPEG XL: {e}") from e


PHOTO_RE = re.compile(r"^z(\d+)_[0-9a-fA-F]+\.(jxl|jpg|jpeg|png|webp)$", re.IGNORECASE)
MD5_RE = re.compile(r"^[0-9a-f]{32}$", re.IGNORECASE)
JXL_GROWTH = 1.8
ROOT_SETTING = "zalo_pc_root"


def create_import_tables(conn) -> None:
    conn.execute("""
        CREATE TABLE IF NOT EXISTS zalo_pc_import_jobs (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            root TEXT NOT NULL,
            account_uid TEXT NOT NULL,
            state TEXT NOT NULL,
            error TEXT NOT NULL DEFAULT '',
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL
        );
    """)
    cols = [r[1] for r in conn.execute("PRAGMA table_info(zalo_pc_import_items);")]
    if cols and "account_uid" not in cols:
        # Items were keyed by source_rel alone; a second account importing the same file names got nothing.
        # Rebuild keyed by (account_uid, source_rel), each row taking its job's account.
        conn.execute("DROP INDEX IF EXISTS ix_zpi_items_job;")
        conn.execute("ALTER TABLE zalo_pc_import_items RENAME TO zalo_pc_import_items_old;")
    conn.execute("""
        CREATE TABLE IF NOT EXISTS zalo_pc_import_items (
            account_uid TEXT NOT NULL,
            source_rel TEXT NOT NULL,
            job_id INTEGER NOT NULL,
            kind TEXT NOT NULL,
            thread_id TEXT NOT NULL DEFAULT '',
            thread_type TEXT NOT NULL DEFAULT 'user',
            msg_id TEXT NOT NULL DEFAULT '',
            size INTEGER NOT NULL DEFAULT 0,
            status TEXT NOT NULL,
            message_id INTEGER,
            error TEXT NOT NULL DEFAULT '',
            PRIMARY KEY (account_uid, source_rel)
        );
    """)
    if cols and "account_uid" not in cols:
        conn.execute("""
            INSERT OR IGNORE INTO zalo_pc_import_items
                (account_uid, source_rel, job_id, kind, thread_id, thread_type, msg_id, size, status, message_id, error)
            SELECT COALESCE(j.account_uid, ''), o.source_rel, o.job_id, o.kind, o.thread_id, o.thread_type, o.msg_id,
                   o.size, o.status, o.message_id, o.error
            FROM zalo_pc_import_items_old o LEFT JOIN zalo_pc_import_jobs j ON j.id = o.job_id
            ORDER BY o.rowid;
        """)
        conn.execute("DROP TABLE zalo_pc_import_items_old;")
    conn.execute("CREATE INDEX IF NOT EXISTS ix_zpi_items_job ON zalo_pc_import_items(job_id, status);")


def _chat_folder_ok(name: str) -> bool:
    """A chat folder name that stays directly inside picture/ (no path parts, no hidden names)."""
    if not isinstance(name, str) or not name or name.startswith("."):
        return False
    if "/" in name or "\\" in name or name != os.path.basename(name):
        return False
    return name != "_group"


def _clean_folders(folders: list[str]) -> list[str]:
    """Validated, de-duplicated chat folder names (order kept). ValueError on a bad name."""
    out: list[str] = []
    for f in folders:
        if not _chat_folder_ok(f):
            raise ValueError(f"Tên thư mục chat không hợp lệ: {f}")
        if f not in out:
            out.append(f)
    return out


def _active_uid() -> str:
    with db.get_connection() as conn:
        row = conn.execute("SELECT uid FROM zalo_sessions WHERE id = 1;").fetchone()
    return str(row[0]) if row and row[0] else ""


def _accounts_in(media: Path) -> list[str]:
    try:
        return sorted(p.name for p in media.iterdir() if (p / "ZaloDownloads").is_dir())
    except OSError:
        return []


def find_downloads(root: str, uid: str) -> Path:
    """media/<uid>/ZaloDownloads under the chosen folder (the Zalo PC data folder or any folder inside it)."""
    start = Path(root)
    for p in [start, *start.parents]:
        if p.name == "ZaloDownloads" and p.parent.name == uid:
            return p
        cand = p / "media" / uid / "ZaloDownloads"
        if cand.is_dir():
            return cand
        if (p / "media").is_dir():
            others = _accounts_in(p / "media")
            if not others:
                continue
            raise ValueError(
                f"Thư mục Zalo PC này không có dữ liệu của tài khoản đang kết nối ({uid}). "
                f"Tài khoản có trong thư mục: {', '.join(others) or 'không có'}"
            )
    raise ValueError(f"Không thấy dữ liệu Zalo PC (media/{uid}/ZaloDownloads) trong thư mục đã chọn")


def _rescache(path: Path) -> Optional[dict[str, int]]:
    """{name: bytes} from a Zalo PC .rescache index, or None when it is missing or unreadable."""
    try:
        data = json.loads(path.read_text(encoding="utf-8"))["data"]
        return {str(k): int(v[1]) for k, v in data.items()}
    except (OSError, ValueError, KeyError, TypeError, IndexError, AttributeError):
        return None


def _photos(folder: Path) -> list[tuple[str, str, int]]:
    """[(file name, msg id, bytes)] of the photos in one chat folder, from its listing."""
    out = []
    try:
        with os.scandir(folder) as it:
            for e in it:
                m = PHOTO_RE.match(e.name)
                if m and e.is_file():
                    out.append((e.name, m.group(1), e.stat().st_size))
    except OSError:
        pass
    return out


def _documents(dl: Path) -> list[tuple[str, int]]:
    out = []
    try:
        with os.scandir(dl / "file") as it:
            for e in it:
                if MD5_RE.match(e.name) and e.is_file():
                    out.append((e.name, e.stat().st_size))
    except OSError:
        pass
    return out


def _thread_of(folder: str) -> tuple[str, bool]:
    return (folder[: -len("_group")], True) if folder.endswith("_group") else (folder, False)


def _saved_msg_ids(conn, uid: str, thread_id: str) -> set[str]:
    rows = conn.execute(
        """
        SELECT m.msg_id FROM zalo_messages m JOIN zalo_media_archive a ON a.message_id = m.id
        WHERE m.account_uid = ? AND m.thread_id = ? AND a.status = 'saved' AND m.msg_id IS NOT NULL;
        """,
        (uid, thread_id),
    ).fetchall()
    return {str(r[0]) for r in rows}


def scan(root: str) -> dict[str, Any]:
    uid = _active_uid()
    if not uid:
        raise ValueError("Chưa kết nối tài khoản Zalo trong app — kết nối trước rồi mới nhập từ Zalo PC")
    dl = find_downloads(root, uid)
    pic = dl / "picture"
    sizes = _rescache(pic / ".rescache")
    if sizes is None:
        sizes = {}
        try:
            for d in pic.iterdir():
                if d.is_dir() and _chat_folder_ok(d.name):
                    sizes[d.name] = sum(s for _, _, s in _photos(d))
        except OSError:
            pass
    chats = []
    with db.get_connection() as conn:
        for folder, size in sizes.items():
            if not _chat_folder_ok(folder):
                continue
            thread_id, is_group = _thread_of(folder)
            index = _rescache(pic / folder / ".rescache")
            ids = [PHOTO_RE.match(n).group(1) for n in index if PHOTO_RE.match(n)] if index is not None else \
                [mid for _, mid, _ in _photos(pic / folder)]
            if not ids:
                continue
            conv = conn.execute(
                "SELECT display_name FROM zalo_conversations WHERE account_uid = ? AND thread_id = ?;", (uid, thread_id)
            ).fetchone()
            saved = _saved_msg_ids(conn, uid, thread_id)
            chats.append({
                "folder": folder, "thread_id": thread_id, "is_group": is_group,
                "name": (conv[0] if conv and conv[0] else f"Chat {thread_id}"), "known": conv is not None,
                "photos": len(ids), "bytes": int(size), "saved": sum(1 for i in ids if i in saved),
            })
    docs = _documents(dl)
    chats.sort(key=lambda c: c["bytes"], reverse=True)
    db.set_system_setting(ROOT_SETTING, str(root))  # remembered for next time: only a folder that scanned fine
    return {
        "downloads": str(dl), "account_uid": uid, "decoder_ok": jxl_decoder_ok(),
        "other_accounts": [a for a in _accounts_in(dl.parent.parent) if a != uid],
        "chats": chats, "documents": {"count": len(docs), "bytes": sum(s for _, s in docs)},
    }


def _free_bytes() -> Optional[int]:
    from backend.app.services import zalo_archive

    root = zalo_archive.archive_root()
    probe = root if root.exists() else root.parent
    try:
        return shutil.disk_usage(probe).free
    except OSError:
        return None


def dry_run(root: str, folders: list[str], include_documents: bool) -> dict[str, Any]:
    uid = _active_uid()
    if not uid:
        raise ValueError("Chưa kết nối tài khoản Zalo trong app")
    folders = _clean_folders(folders)
    dl = find_downloads(root, uid)
    r = {"photos": 0, "matched": 0, "already_saved": 0, "placeholders": 0, "documents": 0,
         "documents_matched": 0, "documents_unmatched": 0, "need_bytes": 0, "free_bytes": _free_bytes()}
    with db.get_connection() as conn:
        for folder in folders:
            thread_id, _ = _thread_of(folder)
            saved = _saved_msg_ids(conn, uid, thread_id)
            known = {str(x[0]) for x in conn.execute(
                "SELECT msg_id FROM zalo_messages WHERE account_uid = ? AND thread_id = ? AND msg_id IS NOT NULL;",
                (uid, thread_id))}
            for name, mid, size in _photos(dl / "picture" / folder):
                r["photos"] += 1
                if mid in saved:
                    r["already_saved"] += 1
                    continue
                r["matched" if mid in known else "placeholders"] += 1
                r["need_bytes"] += int(size * JXL_GROWTH) if name.lower().endswith(".jxl") else size
        if include_documents:
            sums = {str(x[0]).lower() for x in conn.execute(
                "SELECT media_checksum FROM zalo_messages WHERE account_uid = ? AND media_checksum != '';", (uid,))}
            for md5, size in _documents(dl):
                r["documents"] += 1
                r["documents_matched" if md5.lower() in sums else "documents_unmatched"] += 1
                r["need_bytes"] += size
    return r


LOOSE_DIR = "Zalo PC - chưa rõ chat"
PAUSE_SECONDS = 0.02
RETRY_PAUSED_SECONDS = 300

_wake_event = threading.Event()
_worker: Optional[threading.Thread] = None
_worker_lock = threading.Lock()
_start_lock = threading.Lock()
_current = {"label": ""}


def _now() -> str:
    from backend.app.core.timezone import now_vn_str
    return now_vn_str()


def _job(conn, states=("running", "paused")) -> Optional[dict]:
    marks = ",".join("?" * len(states))
    cur = conn.execute(f"SELECT * FROM zalo_pc_import_jobs WHERE state IN ({marks}) ORDER BY id DESC LIMIT 1;", states)
    row = cur.fetchone()
    return dict(zip([d[0] for d in cur.description], row)) if row else None


def _set_job(conn, job_id: int, state: str, error: str = "") -> None:
    conn.execute("UPDATE zalo_pc_import_jobs SET state = ?, error = ?, updated_at = ? WHERE id = ?;",
                 (state, error[:300], _now(), job_id))


def start(root: str, folders: list[str], include_documents: bool) -> dict:
    uid = _active_uid()
    if not uid:
        raise ValueError("Chưa kết nối tài khoản Zalo trong app")
    folders = _clean_folders(folders)
    dl = find_downloads(root, uid)
    if not folders and not include_documents:
        raise ValueError("Chưa chọn chat hay tài liệu nào để nhập")
    # List the source folders before opening a write transaction: a slow drive must not hold other writers.
    rows = []
    for folder in folders:
        thread_id, is_group = _thread_of(folder)
        for name, mid, size in _photos(dl / "picture" / folder):
            rows.append((f"picture/{folder}/{name}", "photo", thread_id, "group" if is_group else "user", mid, size))
    if include_documents:
        for md5, size in _documents(dl):
            rows.append((f"file/{md5}", "document", "", "user", "", size))
    with _start_lock, db.get_connection() as conn:
        if _job(conn):
            raise ValueError("Đang có một lần nhập chạy — chờ xong hoặc huỷ trước")
        known = dict(conn.execute("SELECT source_rel, status FROM zalo_pc_import_items WHERE account_uid = ?;", (uid,)))
        # New files, plus ones a past job left pending or failed; anything already imported stays as it is.
        fresh = [r for r in rows if r[0] not in known]
        retry = [r[0] for r in rows if known.get(r[0]) in ("pending", "failed")]
        if not fresh and not retry:
            raise ValueError("Không có gì mới để nhập — các file này đã được nhập trước đó")
        now = _now()
        job_id = conn.execute(
            "INSERT INTO zalo_pc_import_jobs (root, account_uid, state, created_at, updated_at) VALUES (?, ?, 'running', ?, ?);",
            (str(dl), uid, now, now),
        ).lastrowid
        conn.executemany(
            "INSERT OR IGNORE INTO zalo_pc_import_items"
            " (account_uid, source_rel, job_id, kind, thread_id, thread_type, msg_id, size, status)"
            " VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending');", [(uid, r[0], job_id, *r[1:]) for r in fresh])
        conn.executemany(
            "UPDATE zalo_pc_import_items SET job_id = ?, status = 'pending', error = ''"
            " WHERE account_uid = ? AND source_rel = ? AND status IN ('pending', 'failed');",
            [(job_id, uid, rel) for rel in retry])
    wake()
    return stats()


def _mtime_vn(path: Path) -> str:
    from backend.app.core.timezone import DATETIME_FMT, VN_TZ
    try:
        return datetime.fromtimestamp(path.stat().st_mtime, VN_TZ).strftime(DATETIME_FMT)
    except OSError:
        return _now()


def _message_for(conn, uid: str, msg_id: str) -> Optional[int]:
    """The message with this id in the account, whatever chat it is in: (account_uid, msg_id) is unique, so a
    placeholder for an id already recorded under another thread would collide."""
    row = conn.execute("SELECT id FROM zalo_messages WHERE account_uid = ? AND msg_id = ?;",
                       (uid, msg_id)).fetchone()
    return int(row[0]) if row else None


def _is_saved(conn, message_id: int) -> bool:
    return conn.execute("SELECT 1 FROM zalo_media_archive WHERE message_id = ? AND status = 'saved';",
                        (message_id,)).fetchone() is not None


def _placeholder(conn, uid: str, thread_id: str, thread_type: str, msg_id: str, created_at: str) -> int:
    conn.execute(
        "INSERT OR IGNORE INTO zalo_conversations (account_uid, thread_id, thread_type, display_name, updated_at)"
        " VALUES (?, ?, ?, ?, ?);", (uid, thread_id, thread_type, f"Chat {thread_id}", _now()))
    return conn.execute(
        "INSERT INTO zalo_messages (account_uid, msg_id, thread_id, direction, sender_id, sender_name, msg_type,"
        " content, media_url, booking_no, status, created_at) VALUES (?, ?, ?, 'in', '', '', 'image', '', '', '',"
        " 'zalo_pc', ?);", (uid, msg_id, thread_id, created_at)).lastrowid


def _import_one(dl: Path, uid: str, item: dict) -> tuple[str, Optional[int]]:
    """(new status, message id). ValueError = this file is bad (the item fails). An OSError from the archive is left
    to run_pending: it pauses the job when the disk is full or the archive is offline, otherwise the item fails."""
    from backend.app.services import zalo_archive

    src = dl / item["source_rel"]
    try:
        with open(src, "rb") as f:  # read-only; Zalo PC may have it open
            data = f.read()
    except OSError as e:  # an unreadable source is this file's problem, not the archive's
        raise ValueError(f"Không đọc được tệp nguồn: {e}") from e
    if not data:
        raise ValueError("Tệp rỗng")
    if item["kind"] == "photo":
        if src.suffix.lower() == ".jxl":
            data = jxl_to_jpeg(data)
        with db.get_connection() as conn:
            mid = _message_for(conn, uid, item["msg_id"])
            if mid is not None and _is_saved(conn, mid):
                return "skipped_existing", mid
            if mid is None:
                mid = _placeholder(conn, uid, item["thread_id"], item["thread_type"], item["msg_id"], _mtime_vn(src))
            is_placeholder = conn.execute("SELECT status FROM zalo_messages WHERE id = ?;", (mid,)).fetchone()[0] == "zalo_pc"
        if zalo_archive.store_bytes(mid, data) is None:
            raise ValueError("Không lưu được ảnh vào kho")
        return ("placeholder_saved" if is_placeholder else "saved"), mid
    md5 = src.name.lower()
    with db.get_connection() as conn:
        row = conn.execute(
            "SELECT id, content FROM zalo_messages WHERE account_uid = ? AND LOWER(media_checksum) = ? LIMIT 1;",
            (uid, md5)).fetchone()
        if row and _is_saved(conn, int(row[0])):
            return "skipped_existing", int(row[0])
    if row:
        if zalo_archive.store_bytes(int(row[0]), data, str(row[1] or "")) is None:
            raise ValueError("Không lưu được tệp vào kho")
        return "saved", int(row[0])
    stamp = _mtime_vn(src)
    ext = zalo_archive.guess_ext("", data[:64], "")
    name = f"{stamp.replace(':', '-')} {md5[:8]}{ext}"
    zalo_archive.store_loose(f"{LOOSE_DIR}/{stamp[:7]}", name, data)
    return "loose_saved", None


def run_pending(limit: int = 50) -> int:
    """Import up to `limit` pending items of the running job, one by one. Returns how many were handled."""
    with db.get_connection() as conn:
        job = _job(conn, ("running",))
        if not job:
            return 0
        items = [dict(zip(("source_rel", "kind", "thread_id", "thread_type", "msg_id"), r)) for r in conn.execute(
            "SELECT source_rel, kind, thread_id, thread_type, msg_id FROM zalo_pc_import_items"
            " WHERE job_id = ? AND status = 'pending' ORDER BY rowid LIMIT ?;", (job["id"], limit))]
    dl, uid, handled = Path(job["root"]), job["account_uid"], 0
    for item in items:
        with db.get_connection() as conn:
            if conn.execute("SELECT state FROM zalo_pc_import_jobs WHERE id = ?;", (job["id"],)).fetchone()[0] != "running":
                return handled  # cancelled meanwhile
        _current["label"] = item["thread_id"] or "Tài liệu"
        try:
            status, mid = _import_one(dl, uid, item)
            error = ""
        except ValueError as e:
            status, mid, error = "failed", None, str(e)
        except OSError as e:
            from backend.app.services import zalo_archive
            if e.errno == errno.ENOSPC or zalo_archive.root_problem():
                # archive offline / disk full: keep the item pending, pause the job
                with db.get_connection() as conn:
                    conn.execute("UPDATE zalo_pc_import_jobs SET state = 'paused', error = ?, updated_at = ?"
                                 " WHERE id = ? AND state = 'running';", (f"Tạm dừng: {e}"[:300], _now(), job["id"]))
                logger.warning(f"Zalo PC import paused: {e}")
                return handled
            logger.exception(f"Zalo PC import: {item['source_rel']} failed")
            status, mid, error = "failed", None, str(e)
        except Exception as e:  # one unexpected error must not livelock the queue
            logger.exception(f"Zalo PC import: {item['source_rel']} failed")
            status, mid, error = "failed", None, f"{type(e).__name__}: {e}"
        with db.get_connection() as conn:
            conn.execute("UPDATE zalo_pc_import_items SET status = ?, message_id = ?, error = ?"
                         " WHERE account_uid = ? AND source_rel = ?;",
                         (status, mid, error[:300], uid, item["source_rel"]))
        handled += 1
        if PAUSE_SECONDS:
            time.sleep(PAUSE_SECONDS)
    with db.get_connection() as conn:
        left = conn.execute("SELECT 1 FROM zalo_pc_import_items WHERE job_id = ? AND status = 'pending' LIMIT 1;",
                            (job["id"],)).fetchone()
        if not left:
            conn.execute("UPDATE zalo_pc_import_jobs SET state = 'done', error = '', updated_at = ? WHERE id = ? AND state = 'running';",
                         (_now(), job["id"]))
    return handled


def stats() -> dict:
    with db.get_connection() as conn:
        cur = conn.execute("SELECT * FROM zalo_pc_import_jobs ORDER BY id DESC LIMIT 1;")
        row = cur.fetchone()
        if not row:
            return {"state": "idle", "job_id": None, "total": 0, "done": 0, "counts": {}, "current": "", "error": "",
                    "saved_root": saved_root()}
        job = dict(zip([d[0] for d in cur.description], row))
        counts = {s: n for s, n in conn.execute(
            "SELECT status, COUNT(*) FROM zalo_pc_import_items WHERE job_id = ? GROUP BY status;", (job["id"],))}
    total = sum(counts.values())
    pending = counts.pop("pending", 0)
    return {"state": job["state"], "job_id": job["id"], "total": total, "done": total - pending, "counts": counts,
            "current": _current["label"] if job["state"] == "running" else "", "error": job["error"],
            "saved_root": saved_root()}


def saved_root() -> str:
    """The Zalo PC folder the last successful scan used ('' before the first one)."""
    return db.get_system_setting(ROOT_SETTING, "")


def cancel() -> dict:
    with db.get_connection() as conn:
        job = _job(conn)
        if job:
            _set_job(conn, job["id"], "cancelled")
    return stats()


def resume() -> None:
    """At app start: a paused job is tried again; a running one continues."""
    with db.get_connection() as conn:
        job = _job(conn)
        if job and job["state"] == "paused":
            _set_job(conn, job["id"], "running")
    if job:
        wake()


def wake() -> None:
    global _worker
    with _worker_lock:
        if not (_worker and _worker.is_alive()):
            _worker = threading.Thread(target=_loop, name="zalo-pc-import", daemon=True)
            _worker.start()
    _wake_event.set()


def _retry_paused(job_id: int) -> None:
    """Back to running after a pause - unless the job was cancelled (or otherwise changed) meanwhile."""
    with db.get_connection() as conn:
        conn.execute("UPDATE zalo_pc_import_jobs SET state = 'running', error = '', updated_at = ?"
                     " WHERE id = ? AND state = 'paused';",
                     (_now(), job_id))


def retry_now() -> dict:
    """The user's "try again" on a paused job: back to running and the worker wakes at once."""
    with db.get_connection() as conn:
        job = _job(conn, ("paused",))
    if job:
        _retry_paused(job["id"])
        wake()
    return stats()


def _loop() -> None:
    while True:
        try:
            if run_pending(50):
                continue
            with db.get_connection() as conn:
                job = _job(conn)
            if job and job["state"] == "paused":
                _wake_event.wait(RETRY_PAUSED_SECONDS)
                _wake_event.clear()
                _retry_paused(job["id"])
                continue
        except Exception:
            logger.exception("Zalo PC import round failed")
        _wake_event.wait(RETRY_PAUSED_SECONDS)
        _wake_event.clear()
