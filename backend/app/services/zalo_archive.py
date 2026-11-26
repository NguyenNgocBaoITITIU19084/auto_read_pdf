"""Permanent archive of every Zalo photo and file (docs/superpowers/specs/2026-11-26-zalo-media-archive-design.md).

Files live under archive_root()/<chat>/<YYYY-MM>/<YYYY-MM-DD HH-MM-SS> <label><ext>. The app never deletes them:
no clean-up, message delete or account switch touches this folder; only a verified move (move_files) relocates it."""
import hashlib
import logging
import os
import re
import shutil
import subprocess
import sys
import threading
import time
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


# ---------------------------------------------------------------------------
# Writing: .incoming/<id>.part -> verified -> renamed into place, never over another file
# ---------------------------------------------------------------------------
def _sha_of(path: Path) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1024 * 1024), b""):
            h.update(chunk)
    return h.hexdigest()


def _incoming_dir(root: Path) -> Path:
    d = root / INCOMING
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
    msg = _message(message_id)
    if not msg or not data:
        return None
    if file_name and msg.get("msg_type") == "file" and not msg.get("content"):
        msg = {**msg, "content": file_name}
    with _io_lock:
        part, sha, size, head = _write_part(archive_root(), message_id, [data])
        return _finish(message_id, msg, part, sha, size, head)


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
    path = archive_root() / row[0]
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
    """Remove half-written .part files; send saved rows whose file is gone back to pending. Skipped entirely when
    the root is missing or lacks .incoming (an offline share or empty mount point must not look like every file was
    deleted; the app creates .incoming on its first write).
    Returns how many rows went back to pending."""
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
    for mid, rel in missing:
        _set(mid, status=PENDING, rel_path="", error=f"Tệp đã mất khỏi ổ ({rel}), sẽ tải lại")
    return len(missing)


def wake() -> None:
    """Replaced in Task 3 by the real worker wake-up; a no-op until then."""
