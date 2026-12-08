"""Permanent archive of every Zalo photo and file (docs/superpowers/specs/2026-11-26-zalo-media-archive-design.md).

Files live under archive_root()/<chat>/<YYYY-MM>/<YYYY-MM-DD HH-MM-SS> <label><ext>. The app never deletes them:
no clean-up, message delete or account switch touches this folder; only a verified move (move_files) relocates it."""
import errno
import hashlib
import logging
import os
import re
import shutil
import subprocess
import sys
import threading
import time
import uuid
from datetime import datetime, timedelta
from pathlib import Path
from typing import Any, Iterable, Optional
from urllib.parse import urlparse

import requests

from backend.app.core import database as db
from backend.app.core.timezone import DATETIME_FMT, now_vn_str

logger = logging.getLogger("backend.zalo_archive")

PENDING, SAVED, FAILED, EXPIRED, SKIPPED = "pending", "saved", "failed", "expired", "skipped"
STATUSES = (PENDING, SAVED, FAILED, EXPIRED, SKIPPED)
ROOT_SETTING = "zalo_archive_dir"
DEFAULT_FOLDER = "Zalo Archive"
INCOMING = ".incoming"  # half-written downloads; same volume as the archive so the final rename is atomic
FILE_HOSTS = (".zdn.vn", ".zadn.vn", ".dlfl.vn", ".zaloapp.com")
MAX_PATH = 240
MAX_CHAT_FOLDER = 80
BACKOFF_SECONDS = (60, 300, 1800, 7200)
BACKOFF_LAST = 21600
SWEEP_EVERY = 300
GAP_SECONDS = 0.5
MIN_FREE_BYTES = 200 * 1024 * 1024
FORBIDDEN_EXPIRES_AT_ATTEMPT = 4  # HTTP 403 may be a hiccup: retry with backoff before calling the link dead
WINDOWS_PATH_LIMIT = 259  # MAX_PATH 260 minus the terminating NUL: a move target whose paths reach this is refused
DOWNLOAD_DEADLINE = 15 * 60  # one file's whole body (videos included) must arrive within this; _io_lock is held meanwhile
FULL_SWEEP_EVERY = 30 * 60  # a normal sweep only looks at new messages; the whole table is rescanned this often
MASS_MISSING_MIN = 5  # startup_check does not requeue (only warns) when at least this many and over half are gone
ARCHIVED_TYPES = ("image", "file", "voice")  # photos, documents/videos and voice clips
_clock = time.monotonic  # looked up at call time so tests can move it


def create_archive_tables(conn) -> None:
    # No foreign key to zalo_messages on purpose: deleting a message must never drop its archived file's record.
    conn.execute("""
        CREATE TABLE IF NOT EXISTS zalo_media_archive (
            message_id INTEGER PRIMARY KEY,
            account_uid TEXT NOT NULL DEFAULT '',
            status TEXT NOT NULL,
            rel_path TEXT NOT NULL DEFAULT '',
            sha256 TEXT NOT NULL DEFAULT '',
            size INTEGER NOT NULL DEFAULT 0,
            attempts INTEGER NOT NULL DEFAULT 0,
            next_try_at TEXT NOT NULL DEFAULT '',
            error TEXT NOT NULL DEFAULT '',
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL
        );
    """)
    conn.execute("CREATE INDEX IF NOT EXISTS ix_zalo_archive_status ON zalo_media_archive(status, next_try_at);")
    conn.execute("""
        CREATE TABLE IF NOT EXISTS zalo_archive_folders (
            account_uid TEXT NOT NULL,
            thread_id TEXT NOT NULL,
            folder TEXT NOT NULL,
            PRIMARY KEY (account_uid, thread_id)
        );
    """)
    # Files that belong to no message (unmatched Zalo PC documents): moves, stats and the offline check count them.
    conn.execute("""
        CREATE TABLE IF NOT EXISTS zalo_archive_loose (
            rel_path TEXT PRIMARY KEY,
            sha256 TEXT NOT NULL,
            size INTEGER NOT NULL,
            created_at TEXT NOT NULL
        );
    """)


# ---------------------------------------------------------------------------
# Where and under which name
# ---------------------------------------------------------------------------
def default_root() -> Path:
    return Path(os.path.abspath(db.get_db_path())).parent / DEFAULT_FOLDER


def archive_root() -> Path:
    """The archive folder (not created here)."""
    custom = (db.get_system_setting(ROOT_SETTING, "") or "").strip()
    return Path(custom) if custom else default_root()


_FORBIDDEN = re.compile(r'[<>:"/\\|?*\x00-\x1f]')
_RESERVED = {"CON", "PRN", "AUX", "NUL", *(f"COM{i}" for i in range(1, 10)), *(f"LPT{i}" for i in range(1, 10))}
_EXT_RE = re.compile(r"\.([A-Za-z0-9]{1,5})$")


def safe_name(text: str, limit: int) -> str:
    """A Windows-safe file or folder name of at most `limit` characters."""
    name = _FORBIDDEN.sub("_", text or "")
    name = re.sub(r"\s+", " ", name).strip()
    name = name[:limit].rstrip(" .")
    if not name:
        return "_"
    if name.split(".")[0].upper() in _RESERVED:
        name = "_" + name
    return name


def stamp(created_at: str) -> tuple[str, str]:
    """('2026-11', '2026-11-26 13-41-05') from a stored '2026-11-26 13:41:05'."""
    try:
        dt = datetime.strptime((created_at or "")[:19], DATETIME_FMT)
    except ValueError:
        dt = datetime.strptime(now_vn_str()[:19], DATETIME_FMT)
    return dt.strftime("%Y-%m"), dt.strftime("%Y-%m-%d %H-%M-%S")


def guess_ext(file_name: str, head: bytes, url: str) -> str:
    m = _EXT_RE.search(file_name or "")
    if m:
        return "." + m.group(1).lower()
    if head.startswith(b"\xff\xd8\xff"):
        return ".jpg"
    if head.startswith(b"\x89PNG"):
        return ".png"
    if head.lstrip().startswith(b"%PDF"):
        return ".pdf"
    if head.startswith((b"GIF87a", b"GIF89a")):
        return ".gif"
    if head.startswith(b"RIFF") and head[8:12] == b"WEBP":
        return ".webp"
    if head[:2] in (b"\xff\xf1", b"\xff\xf9"):  # ADTS: a Zalo voice clip
        return ".aac"
    if head.startswith(b"#!AMR"):
        return ".amr"
    if head[4:8] == b"ftyp":
        return ".mp4"
    m = _EXT_RE.search(urlparse(url or "").path)
    if m:
        return "." + m.group(1).lower()
    return ".bin"


def file_label(msg: dict) -> tuple[str, str]:
    """(label for the file name, the file's own name or ''). Documents keep their name; photos carry the sender."""
    if msg.get("msg_type") == "file":
        name = str(msg.get("content") or "")
        return (_EXT_RE.sub("", name) or "Tệp"), name
    who = str(msg.get("sender_name") or "") or ("Tôi" if msg.get("direction") == "out" else "Zalo")
    if msg.get("msg_type") == "voice":
        return f"Tin thoại {who}", ""
    return who, ""


def build_rel_path(folder: str, created_at: str, label: str, ext: str, root_len: int) -> str:
    month, ts = stamp(created_at)
    # root \ folder \ month \ "ts label" ext, plus room for a " (99)" clash suffix
    fixed = root_len + 1 + len(folder) + 1 + len(month) + 1 + len(ts) + 1 + len(ext) + 5
    room = max(8, MAX_PATH - fixed)
    return f"{folder}/{month}/{ts} {safe_name(label, room)}{ext}"


def chat_folder(conn, account_uid: str, thread_id: str) -> str:
    """The chat's folder name, fixed the first time it is asked for, so a renamed chat keeps one folder."""
    row = conn.execute(
        "SELECT folder FROM zalo_archive_folders WHERE account_uid = ? AND thread_id = ?;", (account_uid, thread_id)
    ).fetchone()
    if row:
        return row[0]
    conv = conn.execute(
        "SELECT display_name FROM zalo_conversations WHERE account_uid = ? AND thread_id = ?;", (account_uid, thread_id)
    ).fetchone()
    base = safe_name((conv[0] if conv and conv[0] else "") or thread_id, MAX_CHAT_FOLDER)
    taken = {str(r[0]).casefold() for r in conn.execute("SELECT folder FROM zalo_archive_folders;").fetchall()}
    folder = base
    if folder.casefold() in taken:
        # base + id tail, then the full id, then "(2)", "(3)"...: the first name no other chat holds
        folder = _fit(base, f" {thread_id[-6:]}")
        if folder.casefold() in taken:
            full = _fit(base, f" {thread_id}")
            folder, n = full, 2
            while folder.casefold() in taken:
                folder = _fit(full, f" ({n})")
                n += 1
    conn.execute(
        "INSERT INTO zalo_archive_folders (account_uid, thread_id, folder) VALUES (?, ?, ?);",
        (account_uid, thread_id, folder),
    )
    return folder


def _fit(base: str, tail: str) -> str:
    """base + tail, with base cut so the whole name stays within MAX_CHAT_FOLDER characters."""
    return safe_name(base[: max(1, MAX_CHAT_FOLDER - len(tail))] + tail, MAX_CHAT_FOLDER)


# ---------------------------------------------------------------------------
# Rows
# ---------------------------------------------------------------------------
_io_lock = threading.Lock()  # one writer at a time: the worker, store_bytes and a move never overlap


def _message(message_id: int) -> Optional[dict]:
    with db.get_connection() as conn:
        cur = conn.execute("SELECT * FROM zalo_messages WHERE id = ?;", (message_id,))
        row = cur.fetchone()
        return dict(zip([d[0] for d in cur.description], row)) if row else None


def _set(message_id: int, **fields: Any) -> None:
    now = now_vn_str()
    with db.get_connection() as conn:
        conn.execute(
            """
            INSERT OR IGNORE INTO zalo_media_archive (message_id, account_uid, status, created_at, updated_at)
            SELECT id, account_uid, ?, ?, ? FROM zalo_messages WHERE id = ?;
            """,
            (PENDING, now, now, message_id),
        )
        cols = ", ".join(f"{k} = ?" for k in fields)
        conn.execute(
            f"UPDATE zalo_media_archive SET {cols}, updated_at = ? WHERE message_id = ?;",
            (*fields.values(), now, message_id),
        )


def _saved_now(message_id: int) -> bool:
    """True when the row is already SAVED (another writer, e.g. the Zalo PC import, got there first)."""
    with db.get_connection() as conn:
        return conn.execute("SELECT 1 FROM zalo_media_archive WHERE message_id = ? AND status = ?;",
                            (message_id, SAVED)).fetchone() is not None


def _set_unless_saved(message_id: int, **fields: Any) -> str:
    """_set for a worker outcome (failed/expired): never overwrites a row another writer saved meanwhile.
    Returns the row's status afterwards."""
    now = now_vn_str()
    with db.get_connection() as conn:
        conn.execute(
            """
            INSERT OR IGNORE INTO zalo_media_archive (message_id, account_uid, status, created_at, updated_at)
            SELECT id, account_uid, ?, ?, ? FROM zalo_messages WHERE id = ?;
            """,
            (PENDING, now, now, message_id),
        )
        cols = ", ".join(f"{k} = ?" for k in fields)
        conn.execute(
            f"UPDATE zalo_media_archive SET {cols}, updated_at = ? WHERE message_id = ? AND status != ?;",
            (*fields.values(), now, message_id, SAVED),
        )
        row = conn.execute("SELECT status FROM zalo_media_archive WHERE message_id = ?;", (message_id,)).fetchone()
    return str(row[0]) if row else str(fields.get("status") or "")


# ---------------------------------------------------------------------------
# Writing: .incoming/<id>.part -> verified -> renamed into place, never over another file
# ---------------------------------------------------------------------------
def _sha_of(path: Path) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1024 * 1024), b""):
            h.update(chunk)
    return h.hexdigest()


def _has_saved() -> bool:
    """True once any file was ever placed in the archive: a row of any status still recording where it lives,
    or a loose file."""
    with db.get_connection() as conn:
        if conn.execute("SELECT 1 FROM zalo_media_archive WHERE rel_path != '' LIMIT 1;").fetchone() is not None:
            return True
        return conn.execute("SELECT 1 FROM zalo_archive_loose LIMIT 1;").fetchone() is not None


def _archived_files() -> list[tuple[str, str]]:
    """Every file the archive holds, as (rel_path, sha256): saved message files plus loose files, each rel once."""
    with db.get_connection() as conn:
        rows = conn.execute(
            "SELECT rel_path, sha256 FROM zalo_media_archive WHERE status = ? "
            "UNION SELECT rel_path, sha256 FROM zalo_archive_loose;", (SAVED,)
        ).fetchall()
    return list(dict((str(rel), str(sha)) for rel, sha in rows).items())


def _incoming_dir(root: Path, create: bool = False) -> Path:
    """<root>/.incoming. Once files are saved, a root without it is an offline share, a renamed folder, an empty
    mount point or a reassigned drive letter: recreating it would make the next start-up check believe every file
    was deleted. So it is only created by the first-ever write (no saved rows yet) or explicitly (create=True, the
    move's new root); otherwise OSError is raised and nothing is created."""
    d = root / INCOMING
    if d.is_dir():
        return d
    if not create and _has_saved():
        raise OSError(f"Không thấy kho Zalo ở {root} — ổ đĩa hoặc ổ mạng có thể chưa kết nối (archive root unavailable)")
    d.mkdir(parents=True, exist_ok=True)
    return d


def _write_part(root: Path, message_id: int, chunks: Iterable[bytes]) -> tuple[Path, str, int, bytes]:
    """Write the bytes to <root>/.incoming/<id>.part, fsync and re-read them: (part, sha256, size, first bytes)."""
    part = _incoming_dir(root) / f"{message_id}.part"
    h = hashlib.sha256()
    size = 0
    head = b""
    try:
        with open(part, "wb") as f:
            for chunk in chunks:
                if not chunk:
                    continue
                if len(head) < 64:
                    head += chunk[: 64 - len(head)]
                f.write(chunk)
                h.update(chunk)
                size += len(chunk)
            f.flush()
            os.fsync(f.fileno())
        sha = h.hexdigest()
        if part.stat().st_size != size or _sha_of(part) != sha:
            raise OSError("Tệp ghi ra đĩa không khớp dữ liệu tải về")
        return part, sha, size, head
    except BaseException:
        part.unlink(missing_ok=True)
        raise


def _place(part: Path, root: Path, rel: str, sha: str) -> str:
    """Move a verified .part to `rel`, or to "name (2).ext"... when another file holds that name. Same content is
    reused. Returns the rel path used."""
    target = root / rel
    target.parent.mkdir(parents=True, exist_ok=True)
    stem, ext = target.stem, target.suffix
    n = 1
    while True:
        try:
            # O_EXCL reserves the name atomically on NTFS/SMB, macOS and Linux (no hard links needed)
            os.close(os.open(target, os.O_CREAT | os.O_EXCL | os.O_WRONLY))
        except FileExistsError:
            if target.is_file() and _sha_of(target) == sha:
                part.unlink(missing_ok=True)
                return target.relative_to(root).as_posix()
            n += 1
            target = target.with_name(f"{stem} ({n}){ext}")
            continue
        break
    try:
        os.replace(part, target)  # only replaces our own empty reservation
    except BaseException:
        target.unlink(missing_ok=True)
        raise
    return target.relative_to(root).as_posix()


def _finish(message_id: int, msg: dict, part: Path, sha: str, size: int, head: bytes) -> str:
    """Place a verified .part and record it. Any failure removes the .part and is re-raised."""
    try:
        root = archive_root()
        with db.get_connection() as conn:
            folder = chat_folder(conn, str(msg.get("account_uid") or ""), str(msg.get("thread_id") or ""))
        label, own_name = file_label(msg)
        ext = guess_ext(own_name, head, str(msg.get("media_url") or ""))
        rel = build_rel_path(folder, str(msg.get("created_at") or ""), label, ext, len(str(root)))
        rel = _place(part, root, rel, sha)
        _set(message_id, status=SAVED, rel_path=rel, sha256=sha, size=size, error="", next_try_at="")
        return rel
    except BaseException:
        part.unlink(missing_ok=True)
        raise


def store_bytes(message_id: int, data: bytes, file_name: str = "") -> Optional[str]:
    """Archive bytes already in hand (a file sent from this app). Returns the rel path, or None when there is no
    such message or the data is empty. OSError (disk full, folder unavailable) is raised to the caller."""
    msg = _msg_to_store(message_id, data, file_name)
    if not msg:
        return None
    with _io_lock:
        return _store_locked(message_id, msg, data)


def store_loose(rel_dir: str, name: str, data: bytes) -> str:
    """Archive bytes that belong to no message (an unmatched Zalo PC document) at rel_dir/name, with the same
    atomic, never-overwrite placement. Returns the rel path; OSError when the archive is unavailable."""
    if not data:
        raise ValueError("Tệp rỗng")
    rel_dir = "/".join(safe_name(p, MAX_CHAT_FOLDER) for p in rel_dir.split("/") if p)
    stem, dot, ext = name.rpartition(".")
    clean = f"{safe_name(stem, 120)}.{safe_name(ext, 8)}" if dot else safe_name(name, 120)
    key = "loose-" + hashlib.sha256(f"{rel_dir}/{clean}".encode("utf-8")).hexdigest()[:16]
    with _io_lock:
        root = archive_root()
        part, sha, size, _head = _write_part(root, key, [data])  # type: ignore[arg-type]  # only used in the .part name
        try:
            rel = _place(part, root, f"{rel_dir}/{clean}", sha)
        except BaseException:
            part.unlink(missing_ok=True)
            raise
        # same bytes reuse the same rel, so one row per file
        with db.get_connection() as conn:
            conn.execute(
                "INSERT OR IGNORE INTO zalo_archive_loose (rel_path, sha256, size, created_at) VALUES (?, ?, ?, ?);",
                (rel, sha, size, now_vn_str()),
            )
        return rel


def _msg_to_store(message_id: int, data: bytes, file_name: str) -> Optional[dict]:
    msg = _message(message_id)
    if not msg or not data:
        return None
    if file_name and msg.get("msg_type") == "file" and not msg.get("content"):
        msg = {**msg, "content": file_name}
    return msg


def _store_locked(message_id: int, msg: dict, data: bytes) -> str:
    """store_bytes for a caller that already holds _io_lock."""
    part, sha, size, head = _write_part(archive_root(), message_id, [data])
    return _finish(message_id, msg, part, sha, size, head)


LOCK_WAIT = 1.0  # seconds the request thread waits for _io_lock before spooling to disk
SPOOL_SUFFIX = ".spool"


def _spool(message_id: int, data: bytes) -> Path:
    """Write the bytes to <root>/.incoming/sent-<id>.spool (unique temp name, fsync, then rename). No lock needed."""
    d = _incoming_dir(archive_root())
    tmp = d / f"sent-{message_id}.{uuid.uuid4().hex}.tmp"
    try:
        with open(tmp, "wb") as f:
            f.write(data)
            f.flush()
            os.fsync(f.fileno())
        spool = d / f"sent-{message_id}{SPOOL_SUFFIX}"
        os.replace(tmp, spool)
        return spool
    except BaseException:
        tmp.unlink(missing_ok=True)
        raise


_missing_logged: set[str] = set()


def _finalize_locked(spool: Path) -> bool:
    """Archive a spooled file for a caller that holds _io_lock; the spool is deleted only after it is saved."""
    try:
        message_id = int(spool.stem.split("-", 1)[1])
    except (IndexError, ValueError):
        return False
    if not spool.is_file():
        return False  # another thread finished it
    msg = _message(message_id)
    if not msg:
        if spool.name not in _missing_logged:  # keep the bytes; say so once, not every round
            _missing_logged.add(spool.name)
            logger.warning(f"Zalo archive: {spool.name} has no message row; keeping the file")
        return False
    part, sha, size, head = _write_part(archive_root(), message_id, _file_chunks(spool))
    _finish(message_id, msg, part, sha, size, head)
    spool.unlink(missing_ok=True)
    return True


def finalize_spool(spool: Path) -> bool:
    """Archive a spooled file under _io_lock and delete the spool only after it is saved. True when saved."""
    with _io_lock:
        return _finalize_locked(spool)


def _spool_files(root: Path) -> list[Path]:
    d = root / INCOMING
    return sorted(d.glob(f"sent-*{SPOOL_SUFFIX}")) if d.is_dir() else []


def finalize_spools() -> int:
    """Finish every spooled sent file. A disk-wide problem (disk full, archive folder gone) is raised so the worker
    pauses; a spool that fails for any other reason is logged and skipped so it cannot stall the round."""
    done = 0
    for spool in _spool_files(archive_root()):
        try:
            done += finalize_spool(spool)
        except Exception as e:
            if (isinstance(e, OSError) and e.errno == errno.ENOSPC) or root_problem():
                raise
            logger.warning(f"Zalo archive: could not finalize {spool.name}: {e}")
    return done


def store_sent(message_id: int, data: bytes, file_name: str = "") -> Optional[threading.Thread]:
    """Archive a sent file's bytes without ever holding the only copy in memory for long. Lock free within
    LOCK_WAIT: saved now (returns None). Busy: spooled to disk now, finished by a daemon thread (returned) or by
    the worker. If even spooling fails, falls back to the in-memory thread. When the archive is offline nothing is
    created on disk (see _incoming_dir): the failure is logged and the worker downloads the file later."""
    msg = _msg_to_store(message_id, data, file_name)
    if not msg:
        return None
    if _io_lock.acquire(timeout=LOCK_WAIT):
        try:
            _store_locked(message_id, msg, data)
        except OSError as e:  # archive offline or disk full: the worker downloads it later from Zalo's link
            logger.warning(f"Could not archive sent file {file_name} now: {e}")
        finally:
            _io_lock.release()
        return None
    try:
        spool = _spool(message_id, data)
    except OSError as e:
        logger.warning(f"Could not spool sent file {file_name} to disk, keeping it in memory: {e}")
        return store_bytes_later(message_id, data, file_name)

    def run() -> None:
        try:
            finalize_spool(spool)
        except Exception as e:  # the worker retries the spool on its next round
            logger.warning(f"Could not archive sent file {file_name}: {e}")

    t = threading.Thread(target=run, name="zalo-archive-spool", daemon=True)
    t.start()
    return t


def store_bytes_later(message_id: int, data: bytes, file_name: str = "") -> threading.Thread:
    """store_bytes on a daemon thread (waits for _io_lock, never drops the bytes); failures are only logged."""
    def run() -> None:
        try:
            store_bytes(message_id, data, file_name)
        except Exception as e:  # the worker downloads it later from Zalo's link
            logger.warning(f"Could not archive sent file {file_name}: {e}")

    t = threading.Thread(target=run, name="zalo-archive-store", daemon=True)
    t.start()
    return t


# ---------------------------------------------------------------------------
# Finding saved files
# ---------------------------------------------------------------------------
def local_path(message_id: int) -> Optional[Path]:
    with db.get_connection() as conn:
        row = conn.execute(
            "SELECT rel_path FROM zalo_media_archive WHERE message_id = ? AND status = ?;", (message_id, SAVED)
        ).fetchone()
    if not row or not row[0]:
        return None
    root = archive_root()
    path = root / row[0]
    try:
        path.resolve().relative_to(root.resolve())
    except (ValueError, OSError):
        return None
    return path if path.is_file() else None


def local_path_for_url(url: str) -> Optional[Path]:
    with db.get_connection() as conn:
        row = conn.execute(
            """
            SELECT a.message_id FROM zalo_media_archive a JOIN zalo_messages m ON m.id = a.message_id
            WHERE m.media_url = ? AND a.status = ? LIMIT 1;
            """,
            (url, SAVED),
        ).fetchone()
    return local_path(int(row[0])) if row else None


def statuses_for(message_ids: list[int]) -> dict[int, str]:
    if not message_ids:
        return {}
    marks = ",".join("?" * len(message_ids))
    with db.get_connection() as conn:
        rows = conn.execute(
            f"SELECT message_id, status FROM zalo_media_archive WHERE message_id IN ({marks});", tuple(message_ids)
        ).fetchall()
    return {int(r[0]): r[1] for r in rows}


def message_id_for(msg_id: str) -> Optional[int]:
    with db.get_connection() as conn:
        row = conn.execute(
            "SELECT id FROM zalo_messages WHERE msg_id = ? ORDER BY id DESC LIMIT 1;", (msg_id,)
        ).fetchone()
    return int(row[0]) if row else None


def startup_check() -> int:
    """Remove half-written .part files; send saved rows whose file is gone back to pending (keeping rel_path, so the
    app never loses track of where the file belongs). Runs under _io_lock. Skipped entirely when the root is missing
    or lacks .incoming (an offline share or empty mount point must not look like every file was deleted).
    When most files are missing at once (over half, and at least MASS_MISSING_MIN) it is the wrong disk, not files
    deleted by hand, or the wrong disk: nothing is reset (rows stay saved), a warning is shown and archiving goes on
    (the .incoming gate already proves this is the configured root). Returns how many rows went back to pending."""
    with _io_lock:
        _state["warning"] = ""
        root = archive_root()
        incoming = root / INCOMING
        if not incoming.is_dir():
            return 0
        for part in incoming.glob("*.part"):
            part.unlink(missing_ok=True)
        with db.get_connection() as conn:
            rows = conn.execute(
                "SELECT message_id, rel_path FROM zalo_media_archive WHERE status = ?;", (SAVED,)
            ).fetchall()
        missing = [(int(mid), rel) for mid, rel in rows if not (root / rel).is_file()]
        if len(missing) >= MASS_MISSING_MIN and len(missing) * 2 > len(rows):
            _state["warning"] = (f"Kho Zalo thiếu {len(missing)}/{len(rows)} tệp — không tự tải lại để tránh nhầm ổ; "
                                 "tệp mới vẫn được lưu")
            logger.warning(f"Zalo archive: {len(missing)}/{len(rows)} saved files missing under {root}; not requeuing")
            return 0
        for mid, rel in missing:
            _set(mid, status=PENDING, error=f"Tệp đã mất khỏi ổ ({rel}), sẽ tải lại")
        return len(missing)


# ---------------------------------------------------------------------------
# Downloading
# ---------------------------------------------------------------------------
def archivable(media_url: str, msg_type: str) -> bool:
    parsed = urlparse(media_url or "")
    host = (parsed.hostname or "").lower()
    return (
        msg_type in ARCHIVED_TYPES
        and parsed.scheme in ("http", "https")
        and any(host == s.lstrip(".") or host.endswith(s) for s in FILE_HOSTS)
    )


class _Stream:
    """The response body as an iterator that also closes the HTTP response (after the last chunk, on an error,
    or via close() when it was never read)."""

    def __init__(self, resp, deadline: Optional[float] = None):
        self._resp = resp
        self._limit = DOWNLOAD_DEADLINE if deadline is None else deadline
        self._start = _clock()
        self._it = self._chunks()

    def _chunks(self):
        # requests' timeout only bounds each read: a slow trickle could hold _io_lock for hours without this
        try:
            for chunk in self._resp.iter_content(256 * 1024):
                if _clock() - self._start > self._limit:
                    raise requests.exceptions.Timeout(f"Tải quá {int(self._limit // 60)} phút, sẽ thử lại sau")
                yield chunk
        finally:
            self._resp.close()

    def __iter__(self):
        return self._it

    def close(self) -> None:
        self._it.close()
        self._resp.close()


def _fetch(url: str) -> tuple[int, Optional[Iterable[bytes]], str]:
    """(HTTP status, chunk iterator or None, error). A network failure is status 0."""
    try:
        resp = requests.get(url, timeout=30, stream=True, headers={"User-Agent": "Mozilla/5.0"})
    except requests.RequestException as e:
        return 0, None, f"Không tải được: {e}"[:300]
    if resp.status_code >= 400:
        resp.close()
        return resp.status_code, None, f"Zalo trả lỗi {resp.status_code}"
    return resp.status_code, _Stream(resp), ""


def _file_chunks(path: Path) -> Iterable[bytes]:
    with open(path, "rb") as f:
        yield from iter(lambda: f.read(1024 * 1024), b"")


def _existing_copy(message_id: int, media_url: str) -> Optional[Path]:
    """A copy already on this computer: the booking scan's file, or the image proxy's cached JPEG."""
    from backend.app.services import storage

    with db.get_connection() as conn:
        row = conn.execute("SELECT local_path FROM zalo_booking_scans WHERE message_id = ?;", (message_id,)).fetchone()
    if row and row[0] and os.path.isfile(row[0]):
        return Path(row[0])
    key = hashlib.sha256(media_url.encode("utf-8")).hexdigest()[:24]
    cached = storage.zalo_media_cache_dir() / f"{key}.jpg"
    return cached if _whole_jpeg(cached) else None


def _whole_jpeg(path: Path) -> bool:
    """A cached proxy file may be a half-written download: take it only if it starts and ends like a JPEG."""
    try:
        if not path.is_file() or path.stat().st_size < 4:
            return False
        with open(path, "rb") as f:
            head = f.read(2)
            f.seek(-2, os.SEEK_END)
            tail = f.read(2)
    except OSError:
        return False
    return head == b"\xff\xd8" and tail == b"\xff\xd9"


def _next_try(attempts: int) -> str:
    secs = BACKOFF_SECONDS[attempts - 1] if attempts - 1 < len(BACKOFF_SECONDS) else BACKOFF_LAST
    now = datetime.strptime(now_vn_str(), DATETIME_FMT)
    return (now + timedelta(seconds=secs)).strftime(DATETIME_FMT)


def _restore_kept(message_id: int) -> bool:
    """A requeued (or expired) row whose recorded file is back on disk with the recorded sha256 is saved again
    without a download. True when restored."""
    with db.get_connection() as conn:
        row = conn.execute(
            "SELECT rel_path, sha256 FROM zalo_media_archive WHERE message_id = ? AND status != ?;", (message_id, SAVED)
        ).fetchone()
    if not row or not row[0] or not row[1]:
        return False
    with _io_lock:
        root = archive_root()
        path = root / row[0]
        try:
            path.resolve().relative_to(root.resolve())
            if not path.is_file() or _sha_of(path) != row[1]:
                return False
        except (ValueError, OSError):
            return False
        _set(message_id, status=SAVED, error="", next_try_at="")
    return True


def process_one(message_id: int) -> str:
    """Archive one message's file and return its new status. Network trouble is recorded on the row; OSError from
    the disk (full, folder gone) is raised so the worker pauses with the row still pending."""
    from backend.app.services.zalo_booking import jpeg_variant  # lazy: zalo_booking imports this module lazily too

    msg = _message(message_id)
    if not msg:
        _set(message_id, status=SKIPPED, error="Tin nhắn không còn")
        return SKIPPED
    if _restore_kept(message_id):
        return SAVED
    url = str(msg.get("media_url") or "")
    if not archivable(url, str(msg.get("msg_type") or "")):
        _set(message_id, status=SKIPPED, error="Không phải tệp Zalo")
        return SKIPPED

    copy = _existing_copy(message_id, url)
    if copy:
        try:
            with _io_lock:
                if not _saved_now(message_id):  # the Zalo PC import may have saved it meanwhile
                    part, sha, size, head = _write_part(archive_root(), message_id, _file_chunks(copy))
                    _finish(message_id, msg, part, sha, size, head)
            return SAVED
        except OSError as e:
            # An unreadable or locked local copy is not a reason to lose the file: download it instead.
            # A disk-wide problem is still raised so the worker pauses.
            if e.errno == errno.ENOSPC or root_problem():
                raise
            logger.warning(f"Zalo archive: local copy of message {message_id} unreadable ({e}); downloading instead")

    with db.get_connection() as conn:
        row = conn.execute("SELECT attempts FROM zalo_media_archive WHERE message_id = ?;", (message_id,)).fetchone()
    attempts = (int(row[0]) if row else 0) + 1

    # The HTTP request and headers are fetched outside _io_lock; only the body stream is written inside it.
    jpg = jpeg_variant(url)
    gone, err, chunks = [], "", None
    for link in ([jpg, url] if jpg != url else [url]):
        code, chunks, err = _fetch(link)
        if chunks is not None:
            break
        gone.append(code in (404, 410) or (code == 403 and attempts >= FORBIDDEN_EXPIRES_AT_ATTEMPT))
    if chunks is None:
        if all(gone):
            return _set_unless_saved(message_id, status=EXPIRED, attempts=attempts, error="Zalo đã xoá tệp này")
        return _set_unless_saved(message_id, status=FAILED, attempts=attempts, error=err,
                                 next_try_at=_next_try(attempts))
    try:
        with _io_lock:
            # Re-checked under the lock: the Zalo PC import may have saved this file while it downloaded.
            if not _saved_now(message_id):
                part, sha, size, head = _write_part(archive_root(), message_id, chunks)
                _finish(message_id, msg, part, sha, size, head)
    except requests.RequestException as e:  # the connection dropped mid-download (subclass of OSError: catch first)
        return _set_unless_saved(message_id, status=FAILED, attempts=attempts,
                                 error=f"Mất kết nối khi tải: {e}"[:300], next_try_at=_next_try(attempts))
    finally:
        close = getattr(chunks, "close", None)
        if close:
            close()
    return SAVED


# ---------------------------------------------------------------------------
# Queue
# ---------------------------------------------------------------------------
_SWEEP_WHERE = "m.media_url != '' AND m.msg_type IN ('image', 'file', 'voice')"


def sweep() -> int:
    """Give every message with a file a pending row: catches live, outgoing, history-batch and late-link messages.
    A normal round only looks above the highest eligible message id already swept (_state["sweep_mark"]); the whole
    table is rescanned on the first round and every FULL_SWEEP_EVERY seconds, which catches a link filled in later
    on an older message (_fill_missing_media)."""
    now = now_vn_str()
    last_full = _state.get("full_sweep_at")
    full = last_full is None or _clock() - last_full >= FULL_SWEEP_EVERY
    mark = 0 if full else int(_state.get("sweep_mark") or 0)
    with db.get_connection() as conn:
        top = conn.execute(f"SELECT MAX(m.id) FROM zalo_messages m WHERE {_SWEEP_WHERE} AND m.id > ?;", (mark,)).fetchone()
        top = int(top[0]) if top and top[0] is not None else mark
        cur = conn.execute(
            f"""
            INSERT OR IGNORE INTO zalo_media_archive (message_id, account_uid, status, created_at, updated_at)
            SELECT m.id, m.account_uid, ?, ?, ? FROM zalo_messages m
            WHERE m.id > ? AND m.id <= ? AND {_SWEEP_WHERE}
              AND NOT EXISTS (SELECT 1 FROM zalo_media_archive a WHERE a.message_id = m.id);
            """,
            (PENDING, now, now, mark, top),
        )
        count = cur.rowcount or 0
    _state["sweep_mark"] = max(top, int(_state.get("sweep_mark") or 0))
    if full:
        _state["full_sweep_at"] = _clock()
    return count


def due(limit: int) -> list[int]:
    """Pending rows and failed rows whose retry time has come, newest message first (those links are still alive)."""
    with db.get_connection() as conn:
        rows = conn.execute(
            """
            SELECT a.message_id FROM zalo_media_archive a JOIN zalo_messages m ON m.id = a.message_id
            WHERE a.status = ? OR (a.status = ? AND a.next_try_at <= ?)
            ORDER BY m.created_at DESC, a.message_id DESC LIMIT ?;
            """,
            (PENDING, FAILED, now_vn_str(), limit),
        ).fetchall()
    return [int(r[0]) for r in rows]


def process_pending(limit: int = 20, gap: Optional[float] = None) -> int:
    """Work through up to `limit` due rows, one at a time. Returns how many were handled. A disk problem is raised
    (the worker pauses); any other error fails only that row, so one bad row never stalls the queue."""
    gap = GAP_SECONDS if gap is None else gap
    done = 0
    for message_id in due(limit):
        try:
            process_one(message_id)
        except Exception as e:
            if (isinstance(e, OSError) and e.errno == errno.ENOSPC) or root_problem():
                raise
            logger.exception(f"Zalo archive: message {message_id} failed")
            with db.get_connection() as conn:
                row = conn.execute(
                    "SELECT attempts FROM zalo_media_archive WHERE message_id = ?;", (message_id,)
                ).fetchone()
            attempts = (int(row[0]) if row else 0) + 1
            _set(message_id, status=FAILED, attempts=attempts, next_try_at=_next_try(attempts),
                 error=f"{type(e).__name__}: {e}"[:300])
        done += 1
        if gap:
            time.sleep(gap)
    return done


def enqueue(message_id: int) -> None:
    now = now_vn_str()
    with db.get_connection() as conn:
        conn.execute(
            """
            INSERT OR IGNORE INTO zalo_media_archive (message_id, account_uid, status, created_at, updated_at)
            SELECT id, account_uid, ?, ?, ? FROM zalo_messages WHERE id = ? AND media_url != '';
            """,
            (PENDING, now, now, message_id),
        )
    wake()


def retry_failed() -> int:
    with db.get_connection() as conn:
        cur = conn.execute(
            "UPDATE zalo_media_archive SET status = ?, next_try_at = '', attempts = 0 WHERE status IN (?, ?);",
            (PENDING, FAILED, EXPIRED),
        )
        count = cur.rowcount or 0
    wake()
    return count


# ---------------------------------------------------------------------------
# Worker
# ---------------------------------------------------------------------------
_state: dict[str, Any] = {"paused": "", "warning": "", "move": None, "checked": False, "sweep_mark": 0,
                          "full_sweep_at": None}
_wake = threading.Event()
_worker: Optional[threading.Thread] = None
_worker_lock = threading.Lock()


def root_problem() -> str:
    """'' when the archive folder can be written and has room, else the reason (shown to the user).
    Once files are saved, a root without .incoming is an offline share or empty mount point: nothing is created."""
    root = archive_root()
    try:
        if _has_saved() and not (root / INCOMING).is_dir():
            return f"Không thấy kho Zalo ở {root} — ổ đĩa hoặc ổ mạng có thể chưa kết nối"
        probe = _incoming_dir(root) / ".probe"
        probe.write_bytes(b"ok")
        probe.unlink()
        free = shutil.disk_usage(root).free
    except OSError as e:
        return f"Không ghi được vào thư mục kho Zalo {root}: {e}"
    if free < MIN_FREE_BYTES:
        return "Ổ đĩa chứa kho Zalo sắp đầy (còn dưới 200 MB) — đang tạm dừng lưu"
    return ""


def wake() -> None:
    _ensure_worker()
    _wake.set()


def _ensure_worker() -> None:
    global _worker
    with _worker_lock:
        if _worker and _worker.is_alive():
            return
        _worker = threading.Thread(target=_loop, name="zalo-archive", daemon=True)
        _worker.start()


def run_round() -> bool:
    """One pass of the worker. True when there was nothing to do (or the archive is paused)."""
    idle = True
    try:
        _state["paused"] = root_problem()
        if not _state["paused"]:
            if not _state["checked"]:
                startup_check()
                _state["checked"] = True
            finalize_spools()
            sweep()
            idle = process_pending() == 0
    except OSError as e:
        _state["paused"] = f"Tạm dừng lưu kho Zalo: {e}"
        logger.warning(f"Zalo archive paused: {e}")
    except Exception:
        logger.exception("Zalo archive worker failed a round")
        try:
            _state["paused"] = root_problem()  # show a pause at once, not on the next round
        except Exception:
            pass
    return idle


def _loop() -> None:
    while True:
        idle = run_round()
        if idle or _state["paused"]:
            _wake.wait(SWEEP_EVERY)
            _wake.clear()


# ---------------------------------------------------------------------------
# Status, open, move
# ---------------------------------------------------------------------------
def stats() -> dict:
    root = archive_root()
    counts = {s: 0 for s in STATUSES}
    saved_bytes = 0
    with db.get_connection() as conn:
        for status, count, size in conn.execute(
            "SELECT status, COUNT(*), COALESCE(SUM(size), 0) FROM zalo_media_archive GROUP BY status;"
        ):
            counts[status] = int(count)
            if status == SAVED:
                saved_bytes = int(size)
        loose_files, loose_bytes = conn.execute(
            "SELECT COUNT(*), COALESCE(SUM(size), 0) FROM zalo_archive_loose;"
        ).fetchone()
    saved_bytes += int(loose_bytes)
    probe = root if root.exists() else root.parent
    try:
        free: Optional[int] = shutil.disk_usage(probe).free
    except OSError:
        free = None
    return {
        "root": str(root),
        "default_root": str(default_root()),
        "counts": counts,
        "saved_bytes": saved_bytes,
        "loose_files": int(loose_files),  # files that belong to no message (unmatched Zalo PC documents)
        "free_bytes": free,
        "paused": _state["paused"],
        "warning": _state.get("warning", ""),
        "move": _state["move"],
    }


def open_root() -> str:
    """Open the archive folder in Finder / File Explorer (the backend runs on the user's own computer)."""
    root = archive_root()
    _incoming_dir(root)  # creates the root on a fresh archive; raises OSError (nothing created) when it is offline
    _open_path(root)
    return str(root)


def _open_path(path: Path) -> None:
    if sys.platform == "win32":
        os.startfile(str(path))  # type: ignore[attr-defined]
    elif sys.platform == "darwin":
        subprocess.Popen(["open", str(path)])
    else:
        subprocess.Popen(["xdg-open", str(path)])


def open_chat_folder(thread_id: str) -> str:
    """Open one chat's folder in the archive (active Zalo account). LookupError when nothing of it is saved yet;
    OSError when the archive is offline (nothing is created then)."""
    with db.get_connection() as conn:
        row = conn.execute(
            """
            SELECT f.folder FROM zalo_archive_folders f JOIN zalo_sessions s ON s.id = 1 AND s.uid = f.account_uid
            WHERE f.thread_id = ?;
            """,
            (thread_id,),
        ).fetchone()
    if not row:
        raise LookupError("Chưa có ảnh hay tệp nào của cuộc trò chuyện này được lưu vào kho")
    root = archive_root()
    _incoming_dir(root)  # the offline gate: raises instead of creating anything
    path = root / row[0]
    if not path.is_dir():
        raise LookupError("Chưa có ảnh hay tệp nào của cuộc trò chuyện này được lưu vào kho")
    _open_path(path)
    return str(path)


def _remove_empty_dirs(root: Path) -> None:
    for dirpath, _, _ in sorted(os.walk(root), key=lambda t: len(t[0]), reverse=True):
        try:
            os.rmdir(dirpath)  # only succeeds when empty
        except OSError:
            pass


def _same_path(a: Path, b: Path) -> bool:
    """True when both names reach the same folder or file: samefile when both exist (folds case, mapped drive vs
    UNC, links), else a normalised string comparison."""
    try:
        if a.exists() and b.exists():
            return os.path.samefile(a, b)
    except OSError:
        pass
    return os.path.normcase(os.path.normpath(str(a))) == os.path.normcase(os.path.normpath(str(b)))


def _is_inside(child: Path, parent: Path) -> bool:
    return any(_same_path(p, parent) for p in child.parents)


def _carry_spools(old_root: Path, new_root: Path) -> None:
    """Spools written to the old root while the move ran: copy them into the new .incoming (fsync, size check)
    and only then remove the old ones; the worker finalizes them there. Failures are logged; the old spool stays."""
    for spool in _spool_files(old_root):
        try:
            dst = _incoming_dir(new_root, create=True) / spool.name
            if dst.exists():
                logger.warning(f"Zalo archive: {dst} already exists; leaving {spool} in the old folder")
                continue
            tmp = dst.with_name(f"{spool.stem}.{uuid.uuid4().hex}.tmp")
            try:
                shutil.copyfile(spool, tmp)
                with open(tmp, "rb+") as f:
                    os.fsync(f.fileno())
                if tmp.stat().st_size != spool.stat().st_size:
                    raise OSError("size mismatch")
                os.replace(tmp, dst)
            finally:
                tmp.unlink(missing_ok=True)
            spool.unlink(missing_ok=True)
        except OSError as e:
            logger.warning(f"Zalo archive: could not carry {spool.name} to the new folder: {e}")


def move_files(old_root: Path, new_root: Path) -> None:
    """Copy every saved and loose file to the same place under new_root and verify each by sha256; only then switch the
    setting and delete the old copies. Any failure raises OSError with the old setting and old files untouched.
    Pending spools are finished first (never deleted); the old .incoming leftovers are not copied.
    Nothing is ever deleted unless the new copy is a different file with the recorded content."""
    if new_root.exists() and old_root.exists() and os.path.samefile(new_root, old_root):
        raise OSError("Thư mục mới trùng thư mục kho hiện tại")
    with _io_lock:
        if not _same_path(archive_root(), old_root):
            raise OSError("Thư mục kho đã đổi, chưa chuyển được")
        for spool in _spool_files(old_root):
            try:
                _finalize_locked(spool)
            except Exception as e:
                logger.warning(f"Zalo archive: could not finalize {spool.name} before the move: {e}")
        left = [p.name for p in _spool_files(old_root)]
        if left:
            raise OSError("Còn tệp chưa lưu xong trong kho cũ, chưa chuyển được: " + ", ".join(left))
        rows = _archived_files()
        if rows and not (old_root / INCOMING).is_dir():
            raise OSError(f"Kho cũ đang thiếu {len(rows)} tệp — kiểm tra ổ đĩa trước khi chuyển")
        missing = [rel for rel, _ in rows if not (old_root / rel).is_file()]
        if missing:
            names = ", ".join(missing[:3]) + (", …" if len(missing) > 3 else "")
            raise OSError(f"Kho cũ đang thiếu {len(missing)} tệp ({names}) — kiểm tra ổ đĩa trước khi chuyển")
        move = _state["move"] or {}
        move.update({"done": 0, "total": len(rows)})
        # copies go through a short temp name on the new root's volume: "<long name>.<32hex>.part" next to the
        # target would pass Windows' 260-character limit. root_problem() also needs .incoming on the new root.
        new_incoming = _incoming_dir(new_root, create=True)
        copied: list[Path] = []
        for rel, sha in rows:
            src, dst = old_root / rel, new_root / rel
            if dst.exists():
                if os.path.samefile(dst, src):
                    raise OSError(f"Thư mục mới chính là thư mục cũ: {rel}")
                if _sha_of(dst) != sha:
                    raise OSError(f"Thư mục mới đã có tệp khác cùng tên: {rel}")
            else:
                dst.parent.mkdir(parents=True, exist_ok=True)
                tmp = new_incoming / f"{uuid.uuid4().hex}.part"
                try:
                    shutil.copy2(src, tmp)
                    if _sha_of(tmp) != sha:
                        if _sha_of(src) != sha:
                            raise OSError(f"Tệp gốc đã thay đổi, không khớp bản ghi: {rel}")
                        raise OSError(f"Bản chép không khớp bản gốc: {rel}")
                    os.replace(tmp, dst)
                finally:
                    tmp.unlink(missing_ok=True)
            copied.append(src)
            move["done"] += 1
        db.set_system_setting(ROOT_SETTING, str(new_root))
        _carry_spools(old_root, new_root)
    for src in copied:
        src.unlink(missing_ok=True)
    _remove_empty_dirs(old_root)


_move_claim = threading.Lock()


def _longest_path_under(new_root: Path) -> int:
    """Length of the longest path the move would create under new_root: every archived file and the copy's temp
    name."""
    rels = [rel for rel, _ in _archived_files()]
    temp = len(str(new_root / INCOMING / f"{'0' * 32}.part"))
    return max([temp, *(len(str(new_root / rel)) for rel in rels)])


def start_move(new_dir: str) -> dict:
    """Check the target, then move in the background. ValueError (shown to the user) when the target is unusable."""
    new_root = Path(new_dir).expanduser().resolve()
    old_root = archive_root().resolve()
    with _move_claim:  # one move at a time: checking and claiming must be one step
        if (_state["move"] or {}).get("state") == "running":
            raise ValueError("Đang chuyển kho, chờ xong rồi thử lại")
        if _same_path(new_root, old_root):
            raise ValueError("Thư mục mới trùng thư mục hiện tại")
        if _is_inside(new_root, old_root) or _is_inside(old_root, new_root):
            raise ValueError("Không chọn thư mục nằm trong, hoặc chứa, thư mục kho hiện tại")
        longest = _longest_path_under(new_root)
        if longest >= WINDOWS_PATH_LIMIT:
            raise ValueError(f"Thư mục mới quá sâu: đường dẫn dài nhất sẽ là {longest} ký tự (Windows giới hạn "
                             f"{WINDOWS_PATH_LIMIT - 1}) — chọn thư mục có đường dẫn ngắn hơn")
        try:
            new_root.mkdir(parents=True, exist_ok=True)
            probe = new_root / ".probe"
            probe.write_bytes(b"ok")
            probe.unlink()
            free = shutil.disk_usage(new_root).free
        except OSError as e:
            raise ValueError(f"Không ghi được vào {new_root}: {e}")
        need = int(stats()["saved_bytes"] * 1.1)
        if free < need:
            raise ValueError(f"Không đủ chỗ trống ở {new_root}: cần khoảng {need // (1024 * 1024)} MB")
        state = {"state": "running", "done": 0, "total": 0, "error": "", "target": str(new_root)}
        _state["move"] = state

    def run() -> None:
        try:
            move_files(old_root, new_root)
            state["state"] = "done"
        except Exception as e:
            logger.exception("Zalo archive move failed")
            state.update({"state": "failed", "error": str(e)[:300]})
        wake()

    threading.Thread(target=run, name="zalo-archive-move", daemon=True).start()
    return state
