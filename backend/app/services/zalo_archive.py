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
    folder = base
    if conn.execute("SELECT 1 FROM zalo_archive_folders WHERE folder = ? COLLATE NOCASE;", (folder,)).fetchone():
        folder = safe_name(f"{base} {thread_id[-6:]}", MAX_CHAT_FOLDER + 7)
    conn.execute(
        "INSERT INTO zalo_archive_folders (account_uid, thread_id, folder) VALUES (?, ?, ?);",
        (account_uid, thread_id, folder),
    )
    return folder


def wake() -> None:
    """Replaced in Task 3 by the real worker wake-up; a no-op until then."""
