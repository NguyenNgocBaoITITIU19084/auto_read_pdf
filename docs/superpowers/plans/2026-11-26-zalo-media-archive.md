# Zalo Media Archive Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Save every Zalo photo and file once, permanently, into a folder the user can open in File Explorer, so nothing is lost when Zalo's CDN deletes it.

**Architecture:** A new backend module `backend/app/services/zalo_archive.py` owns two tables and one daemon worker thread. The worker sweeps `zalo_messages` for files that have no archive row, downloads them (newest first), writes each one atomically under `<root>/<chat>/<YYYY-MM>/`, and records the path, sha256 and status. Existing endpoints call it at a few hook points. A Dashboard card row and a Zalo tab warning show its state.

**Tech Stack:** Python 3.14, FastAPI, SQLite (`backend.app.core.database`), `requests`; React + TypeScript + Vite, Vitest; Electron (existing `window.electronAPI.selectFolder`).

**Spec:** `docs/superpowers/specs/2026-11-26-zalo-media-archive-design.md`

## Global Constraints

- Archive root setting key: `zalo_archive_dir` in `system_settings`. Empty means the default `<folder of booking_data.db>/Zalo Archive`.
- Layout: `<chat folder>/<YYYY-MM>/<YYYY-MM-DD HH-MM-SS> <label><ext>`; `rel_path` is stored with `/` separators, relative to the root.
- Full path must stay under 240 characters; chat folder name at most 80 characters.
- Archivable: `msg_type` in (`image`, `file`) and `media_url` host ends with `.zdn.vn`, `.zadn.vn`, `.dlfl.vn` or `.zaloapp.com`. Everything else becomes `skipped`.
- Statuses: `pending`, `saved`, `failed`, `expired`, `skipped`. HTTP 403/404/410 means `expired`. Network errors and other HTTP errors mean `failed`, retried after 60 s, 300 s, 1800 s, 7200 s, then every 21600 s.
- The app never deletes archived files or rows. The only exception is the verified move in Task 5. No foreign-key cascade from `zalo_messages`.
- JXL photos are fetched as JPEG first via `zalo_booking.jpeg_variant()`, falling back to the original link.
- One download at a time, 0.5 s pause between items.
- Run backend tests with `.venv/bin/python -m pytest ...` from the repo root. Run frontend tests with `npm test -- <file>` from `frontend/`.
- No `Co-Authored-By` or other Claude attribution in commit messages.

## File Map

| File | Change |
|---|---|
| `backend/app/services/zalo_archive.py` | **Create.** Tables, naming, atomic save, download/worker, stats, move. |
| `backend/app/core/database.py` | Call `create_archive_tables` in `init_db()`. |
| `backend/app/api/zalo.py` | Hooks, archive routes, archived-file route, `archive_status` in message list. |
| `backend/app/services/zalo_booking.py` | `process()` reads the archived copy before downloading. |
| `backend/app/main.py` | Start the worker in `lifespan`. |
| `tests/test_zalo_archive.py` | **Create.** All backend tests. |
| `frontend/src/types/index.ts` | `ZaloArchiveStatus`, `ZaloArchiveStats`, `ZaloMessage.archive_status`. |
| `frontend/src/services/api.ts` | Archive API calls. |
| `frontend/src/services/zaloApi.ts` | `zaloMessageMediaUrl()`. |
| `frontend/src/components/zalo/ZaloTab.tsx` | Use archived file URLs; paused warning. |
| `frontend/src/components/dashboard/StorageCard.tsx` (+ `.test.tsx`) | Archive row with Open / Move / Retry. |
| `frontend/src/i18n/translations.ts` | vi + en strings. |

---

### Task 1: Tables and naming rules

**Files:**
- Create: `backend/app/services/zalo_archive.py`
- Modify: `backend/app/core/database.py` (in `init_db()`, right after the `create_chat_tables(conn)` call near line 621)
- Test: `tests/test_zalo_archive.py`

**Interfaces:**
- Produces: `create_archive_tables(conn)`, `safe_name(text: str, limit: int) -> str`, `stamp(created_at: str) -> tuple[str, str]`, `guess_ext(file_name: str, head: bytes, url: str) -> str`, `file_label(msg: dict) -> tuple[str, str]`, `build_rel_path(folder, created_at, label, ext, root_len) -> str`, `chat_folder(conn, account_uid, thread_id) -> str`, `default_root() -> Path`, `archive_root() -> Path`, constants `PENDING SAVED FAILED EXPIRED SKIPPED ROOT_SETTING INCOMING FILE_HOSTS MAX_PATH MAX_CHAT_FOLDER`.

- [ ] **Step 1: Write the failing tests**

Create `tests/test_zalo_archive.py`:

```python
import hashlib
from pathlib import Path

import pytest

from backend.app.core import database as db
from backend.app.core import zalo as zalo_core
from backend.app.services import zalo_archive as za


@pytest.fixture(autouse=True)
def setup_database(tmp_path, monkeypatch):
    monkeypatch.setenv("DB_PATH", str(tmp_path / "test_archive.db"))
    db.init_db()
    with db.get_connection() as conn:
        conn.execute(
            "INSERT OR REPLACE INTO zalo_sessions (id, uid, status, updated_at) VALUES (1, 'u1', 'connected', '');"
        )
    monkeypatch.setattr(za, "wake", lambda: None)  # tests drive the worker by hand
    yield


def add_msg(thread="t1", name="An Lekhac 50H166.23", msg_type="image", content="",
            url="https://photo-stal-1.zdn.vn/gr/jpg/abc/x.jpg", created="2026-11-26 13:41:05",
            direction="in", sender="An Lekhac", msg_id=None) -> dict:
    res = zalo_core.record_message(
        thread_id=thread, direction=direction, content=content, msg_id=msg_id, display_name=name,
        sender_name=sender, msg_type=msg_type, media_url=url, created_at=created,
    )
    return res["message"]


# ---- Task 1: naming ----------------------------------------------------------------------------
def test_safe_name_strips_windows_forbidden_and_reserved():
    assert za.safe_name('a<b>c:d"e/f\\g|h?i*j', 80) == "a_b_c_d_e_f_g_h_i_j"
    assert za.safe_name("  tên.  ", 80) == "tên"
    assert za.safe_name("CON", 80) == "_CON"
    assert za.safe_name("nul.txt", 80) == "_nul.txt"
    assert za.safe_name("", 80) == "_"
    assert za.safe_name("x" * 100, 10) == "x" * 10


def test_stamp_from_created_at():
    assert za.stamp("2026-11-26 13:41:05") == ("2026-11", "2026-11-26 13-41-05")


def test_guess_ext_prefers_name_then_bytes_then_url():
    assert za.guess_ext("EIR_TCLU123.PDF", b"", "") == ".pdf"
    assert za.guess_ext("", b"\xff\xd8\xff\xe0", "https://a.zdn.vn/x.jxl") == ".jpg"
    assert za.guess_ext("", b"\x89PNG\r\n", "") == ".png"
    assert za.guess_ext("", b"%PDF-1.7", "") == ".pdf"
    assert za.guess_ext("", b"\x00\x00\x00\x18ftypmp42", "") == ".mp4"
    assert za.guess_ext("", b"????", "https://a.dlfl.vn/f/report.xlsx") == ".xlsx"
    assert za.guess_ext("", b"????", "https://a.dlfl.vn/f/noext") == ".bin"


def test_file_label_for_photos_and_files():
    assert za.file_label({"msg_type": "image", "sender_name": "An", "direction": "in"}) == ("An", "")
    assert za.file_label({"msg_type": "image", "sender_name": "", "direction": "out"}) == ("Tôi", "")
    assert za.file_label({"msg_type": "file", "content": "EIR_TCLU123.pdf"}) == ("EIR_TCLU123", "EIR_TCLU123.pdf")


def test_build_rel_path_layout_and_length():
    rel = za.build_rel_path("An Lekhac", "2026-11-26 13:41:05", "An", ".jpg", root_len=20)
    assert rel == "An Lekhac/2026-11/2026-11-26 13-41-05 An.jpg"
    long_rel = za.build_rel_path("Chat", "2026-11-26 13:41:05", "L" * 400, ".pdf", root_len=100)
    assert 100 + 1 + len(long_rel) <= za.MAX_PATH
    assert long_rel.endswith(".pdf")


def test_chat_folder_is_fixed_at_first_use_and_unique():
    add_msg(thread="t1", name="Đội xe")
    add_msg(thread="t2", name="Đội xe")
    with db.get_connection() as conn:
        f1 = za.chat_folder(conn, "u1", "t1")
        f2 = za.chat_folder(conn, "u1", "t2")
        conn.execute("UPDATE zalo_conversations SET display_name = 'Tên mới' WHERE thread_id = 't1';")
        assert za.chat_folder(conn, "u1", "t1") == f1
    assert f1 == "Đội xe"
    assert f2 != f1 and f2.startswith("Đội xe")


def test_archive_root_default_and_setting(tmp_path):
    assert za.archive_root() == Path(db.get_db_path()).parent / "Zalo Archive"
    db.set_system_setting(za.ROOT_SETTING, str(tmp_path / "Kho"))
    assert za.archive_root() == tmp_path / "Kho"
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `.venv/bin/python -m pytest tests/test_zalo_archive.py -v`
Expected: collection error `ModuleNotFoundError: No module named 'backend.app.services.zalo_archive'`.

- [ ] **Step 3: Create the module with tables and naming**

Create `backend/app/services/zalo_archive.py`:

```python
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
```

In `backend/app/core/database.py`, inside `init_db()`, directly after:

```python
        from backend.app.core.chat import create_chat_tables
        create_chat_tables(conn)
```

add:

```python
        # Permanent archive of Zalo photos and files (services/zalo_archive.py)
        from backend.app.services.zalo_archive import create_archive_tables
        create_archive_tables(conn)
```

- [ ] **Step 4: Run the tests to verify they pass**

Run: `.venv/bin/python -m pytest tests/test_zalo_archive.py -v`
Expected: 7 passed.

- [ ] **Step 5: Commit**

```bash
git add backend/app/services/zalo_archive.py backend/app/core/database.py tests/test_zalo_archive.py
git commit -m "feat(zalo-archive): tables and Windows-safe naming for the media archive"
```

---

### Task 2: Atomic save, known bytes, lookups, start-up check

**Files:**
- Modify: `backend/app/services/zalo_archive.py`
- Test: `tests/test_zalo_archive.py`

**Interfaces:**
- Consumes: Task 1 functions.
- Produces: `_message(message_id) -> Optional[dict]`, `_set(message_id, **fields)`, `_sha_of(path) -> str`, `_write_part(root, message_id, chunks) -> tuple[Path, str, int, bytes]`, `_place(part, root, rel, sha) -> str`, `_finish(message_id, msg, part, sha, size, head) -> str`, `store_bytes(message_id: int, data: bytes, file_name: str = "") -> Optional[str]`, `local_path(message_id) -> Optional[Path]`, `local_path_for_url(url) -> Optional[Path]`, `statuses_for(ids) -> dict[int, str]`, `message_id_for(msg_id) -> Optional[int]`, `startup_check() -> int`, module lock `_io_lock`.

- [ ] **Step 1: Write the failing tests** (append to `tests/test_zalo_archive.py`)

```python
# ---- Task 2: atomic save -----------------------------------------------------------------------
JPEG = b"\xff\xd8\xff\xe0" + b"photo-bytes" * 10


def test_store_bytes_writes_file_and_row():
    m = add_msg()
    rel = za.store_bytes(m["id"], JPEG)
    assert rel == "An Lekhac 50H166.23/2026-11/2026-11-26 13-41-05 An Lekhac.jpg"
    path = za.local_path(m["id"])
    assert path and path.read_bytes() == JPEG
    with db.get_connection() as conn:
        row = conn.execute("SELECT status, sha256, size FROM zalo_media_archive WHERE message_id = ?;", (m["id"],)).fetchone()
    assert row == ("saved", hashlib.sha256(JPEG).hexdigest(), len(JPEG))
    assert not list((za.archive_root() / za.INCOMING).glob("*.part"))


def test_same_name_different_bytes_gets_numbered_same_bytes_reused():
    a = add_msg(msg_id="m1")
    b = add_msg(msg_id="m2")  # same second, same sender -> same name
    c = add_msg(msg_id="m3")
    rel_a = za.store_bytes(a["id"], JPEG)
    rel_b = za.store_bytes(b["id"], JPEG + b"other")
    rel_c = za.store_bytes(c["id"], JPEG)
    assert rel_b.endswith("An Lekhac (2).jpg")
    assert rel_c == rel_a


def test_file_message_keeps_its_name():
    m = add_msg(msg_type="file", content="EIR_TCLU123.pdf", url="https://f.dlfl.vn/x/EIR_TCLU123.pdf")
    rel = za.store_bytes(m["id"], b"%PDF-1.7 data")
    assert rel.endswith("2026-11-26 13-41-05 EIR_TCLU123.pdf")


def test_failed_write_leaves_no_final_file(monkeypatch):
    m = add_msg()

    def broken():
        yield b"\xff\xd8\xff"
        raise OSError("disk full")

    with pytest.raises(OSError):
        za._write_part(za.archive_root(), m["id"], broken())
    assert not list((za.archive_root() / za.INCOMING).glob("*.part"))
    assert za.local_path(m["id"]) is None


def test_lookups():
    m = add_msg(msg_id="zm-1")
    za.store_bytes(m["id"], JPEG)
    assert za.local_path_for_url(m["media_url"]) == za.local_path(m["id"])
    assert za.statuses_for([m["id"], 999]) == {m["id"]: "saved"}
    assert za.message_id_for("zm-1") == m["id"]
    assert za.message_id_for("nope") is None


def test_startup_check_removes_parts_and_requeues_missing_files():
    m = add_msg()
    za.store_bytes(m["id"], JPEG)
    za.local_path(m["id"]).unlink()
    stray = za.archive_root() / za.INCOMING / "77.part"
    stray.write_bytes(b"half")
    assert za.startup_check() == 1
    assert not stray.exists()
    assert za.statuses_for([m["id"]]) == {m["id"]: "pending"}


def test_startup_check_does_nothing_when_root_is_missing(tmp_path):
    m = add_msg()
    za.store_bytes(m["id"], JPEG)
    db.set_system_setting(za.ROOT_SETTING, str(tmp_path / "offline-share"))
    assert za.startup_check() == 0
    assert za.statuses_for([m["id"]]) == {m["id"]: "saved"}
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `.venv/bin/python -m pytest tests/test_zalo_archive.py -v -k "store_bytes or numbered or keeps_its_name or failed_write or lookups or startup_check"`
Expected: FAIL with `AttributeError: module 'backend.app.services.zalo_archive' has no attribute 'store_bytes'` (and similar).

- [ ] **Step 3: Implement** (append to `backend/app/services/zalo_archive.py`, above `def wake`)

```python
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
    while target.exists():
        if _sha_of(target) == sha:
            part.unlink(missing_ok=True)
            return target.relative_to(root).as_posix()
        n += 1
        target = target.with_name(f"{stem} ({n}){ext}")
    os.replace(part, target)
    return target.relative_to(root).as_posix()


def _finish(message_id: int, msg: dict, part: Path, sha: str, size: int, head: bytes) -> str:
    root = archive_root()
    with db.get_connection() as conn:
        folder = chat_folder(conn, str(msg.get("account_uid") or ""), str(msg.get("thread_id") or ""))
    label, own_name = file_label(msg)
    ext = guess_ext(own_name, head, str(msg.get("media_url") or ""))
    rel = build_rel_path(folder, str(msg.get("created_at") or ""), label, ext, len(str(root)))
    rel = _place(part, root, rel, sha)
    _set(message_id, status=SAVED, rel_path=rel, sha256=sha, size=size, error="", next_try_at="")
    return rel


def store_bytes(message_id: int, data: bytes, file_name: str = "") -> Optional[str]:
    """Archive bytes already in hand (a file sent from this app). Returns the rel path, or None when there is no
    such message. OSError (disk full, folder unavailable) is raised to the caller."""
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
    the root folder itself is missing (an offline network share must not look like every file was deleted).
    Returns how many rows went back to pending."""
    root = archive_root()
    if not root.is_dir():
        return 0
    incoming = root / INCOMING
    if incoming.is_dir():
        for part in incoming.glob("*.part"):
            part.unlink(missing_ok=True)
    with db.get_connection() as conn:
        rows = conn.execute(
            "SELECT message_id, rel_path FROM zalo_media_archive WHERE status = ?;", (SAVED,)
        ).fetchall()
    missing = [int(mid) for mid, rel in rows if not (root / rel).is_file()]
    for mid in missing:
        _set(mid, status=PENDING, rel_path="", error="Tệp đã mất khỏi ổ, sẽ tải lại")
    return len(missing)
```

- [ ] **Step 4: Run the tests to verify they pass**

Run: `.venv/bin/python -m pytest tests/test_zalo_archive.py -v`
Expected: 14 passed.

- [ ] **Step 5: Commit**

```bash
git add backend/app/services/zalo_archive.py tests/test_zalo_archive.py
git commit -m "feat(zalo-archive): atomic, never-overwriting save and lookups"
```

---

### Task 3: Download, status flow, sweep and worker

**Files:**
- Modify: `backend/app/services/zalo_archive.py`
- Test: `tests/test_zalo_archive.py`

**Interfaces:**
- Consumes: Task 2 functions; `backend.app.services.zalo_booking.jpeg_variant(url) -> str`; `backend.app.services.storage.zalo_media_cache_dir() -> Path`.
- Produces: `archivable(media_url, msg_type) -> bool`, `_fetch(url) -> tuple[int, Optional[Iterable[bytes]], str]` (patched in tests), `process_one(message_id) -> str`, `sweep() -> int`, `due(limit) -> list[int]`, `process_pending(limit=20, gap=GAP_SECONDS) -> int`, `enqueue(message_id)`, `wake()`, `root_problem() -> str`, `retry_failed() -> int`, `_state: dict` with keys `paused` (str) and `move` (dict | None).

- [ ] **Step 1: Write the failing tests** (append)

```python
# ---- Task 3: download and status flow ----------------------------------------------------------
def fake_fetch(responses: dict):
    """url -> (status, bytes) ; unknown urls -> 404"""
    calls = []

    def _fetch(url):
        calls.append(url)
        code, body = responses.get(url, (404, b""))
        if code >= 400 or code == 0:
            return code, None, f"Zalo trả lỗi {code}" if code else "timeout"
        return code, iter([body]), ""

    _fetch.calls = calls
    return _fetch


def test_archivable():
    assert za.archivable("https://photo-stal-1.zdn.vn/gr/jxl/a/b.jxl", "image")
    assert za.archivable("https://f9-zpc.dlfl.vn/x/report.pdf", "file")
    assert not za.archivable("https://baomoi.com/x.epi", "image")
    assert not za.archivable("https://zalo.me/s/1/product", "image")
    assert not za.archivable("https://photo-stal-1.zdn.vn/x.jpg", "text")


def test_jxl_is_saved_as_jpeg(monkeypatch):
    jxl = "https://photo-stal-1.zdn.vn/gr/jxl/abc/x.jxl"
    m = add_msg(url=jxl)
    monkeypatch.setattr(za, "_fetch", fake_fetch({"https://photo-stal-1.zdn.vn/gr/jpg/abc/x.jpg": (200, JPEG)}))
    za.sweep()
    assert za.process_one(m["id"]) == "saved"
    assert za.local_path(m["id"]).suffix == ".jpg"


def test_404_is_expired_500_is_failed_with_backoff(monkeypatch):
    gone = add_msg(url="https://photo-stal-1.zdn.vn/gr/jpg/a/gone.jpg", msg_id="g")
    flaky = add_msg(url="https://photo-stal-1.zdn.vn/gr/jpg/a/flaky.jpg", msg_id="f")
    monkeypatch.setattr(za, "_fetch", fake_fetch({flaky["media_url"]: (500, b"")}))
    za.sweep()
    assert za.process_one(gone["id"]) == "expired"
    assert za.process_one(flaky["id"]) == "failed"
    with db.get_connection() as conn:
        attempts, next_try = conn.execute(
            "SELECT attempts, next_try_at FROM zalo_media_archive WHERE message_id = ?;", (flaky["id"],)
        ).fetchone()
    assert attempts == 1 and next_try > za.now_vn_str()
    assert flaky["id"] not in za.due(10)  # not due before its backoff
    assert gone["id"] not in za.due(10)


def test_web_page_links_are_skipped(monkeypatch):
    m = add_msg(url="https://baomoi.com/news.epi", content="Tin tức")
    monkeypatch.setattr(za, "_fetch", fake_fetch({}))
    za.sweep()
    assert za.process_one(m["id"]) == "skipped"
    assert za._fetch.calls == []


def test_sweep_finds_batch_history_and_filled_media(monkeypatch):
    zalo_core.record_messages_batch([{
        "thread_id": "t9", "msg_id": "h1", "msg_type": "image", "direction": "in",
        "media_url": "https://photo-stal-1.zdn.vn/gr/jpg/a/h1.jpg", "created_at": "2026-11-20 08:00:00",
    }])
    out = add_msg(direction="out", url="", msg_id="o1")  # sent from the app, link arrives later
    assert za.sweep() == 1
    zalo_core.record_message(thread_id="t1", direction="out", msg_id="o1", msg_type="image",
                             media_url="https://photo-stal-1.zdn.vn/gr/jpg/a/o1.jpg")
    assert za.sweep() == 1
    assert out["id"] in za.due(10)


def test_existing_booking_copy_is_reused_without_download(monkeypatch, tmp_path):
    m = add_msg()
    copy = tmp_path / "scan.jpg"
    copy.write_bytes(JPEG)
    with db.get_connection() as conn:
        conn.execute(
            "INSERT INTO zalo_booking_scans (message_id, account_uid, thread_id, local_path, status, created_at, updated_at)"
            " VALUES (?, 'u1', 't1', ?, 'saved', '', '');",
            (m["id"], str(copy)),
        )
    monkeypatch.setattr(za, "_fetch", fake_fetch({}))
    za.sweep()
    assert za.process_one(m["id"]) == "saved"
    assert za._fetch.calls == []
    assert za.local_path(m["id"]).read_bytes() == JPEG


def test_process_pending_newest_first_and_retry_failed(monkeypatch):
    old = add_msg(url="https://photo-stal-1.zdn.vn/gr/jpg/a/old.jpg", created="2026-11-01 08:00:00", msg_id="o")
    new = add_msg(url="https://photo-stal-1.zdn.vn/gr/jpg/a/new.jpg", created="2026-11-26 08:00:00", msg_id="n")
    fetch = fake_fetch({new["media_url"]: (200, JPEG), old["media_url"]: (0, b"")})
    monkeypatch.setattr(za, "_fetch", fetch)
    za.sweep()
    assert za.process_pending(limit=10, gap=0) == 2
    assert fetch.calls[0] == new["media_url"]
    assert za.statuses_for([old["id"]]) == {old["id"]: "failed"}
    assert za.retry_failed() == 1
    assert old["id"] in za.due(10)


def test_disk_error_propagates_and_keeps_row_pending(monkeypatch):
    m = add_msg()
    monkeypatch.setattr(za, "_fetch", fake_fetch({m["media_url"]: (200, JPEG)}))

    def no_space(*a, **k):
        raise OSError(28, "No space left on device")

    monkeypatch.setattr(za, "_write_part", no_space)
    za.sweep()
    with pytest.raises(OSError):
        za.process_pending(limit=10, gap=0)
    assert za.statuses_for([m["id"]]) == {m["id"]: "pending"}


def test_root_problem_reports_unwritable_folder(tmp_path):
    blocker = tmp_path / "file-not-folder"
    blocker.write_text("x")
    db.set_system_setting(za.ROOT_SETTING, str(blocker / "Kho"))
    assert "Không ghi được" in za.root_problem()
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `.venv/bin/python -m pytest tests/test_zalo_archive.py -v -k "archivable or jxl or expired or skipped or sweep or reused or newest or disk_error or root_problem"`
Expected: FAIL with `AttributeError: ... has no attribute 'archivable'`.

- [ ] **Step 3: Implement**

At the top of `backend/app/services/zalo_archive.py`, after the existing constants, add:

```python
BACKOFF_SECONDS = (60, 300, 1800, 7200)
BACKOFF_LAST = 21600
SWEEP_EVERY = 300
GAP_SECONDS = 0.5
MIN_FREE_BYTES = 200 * 1024 * 1024
```

Replace the placeholder `def wake() -> None:` block at the end of the file with:

```python
# ---------------------------------------------------------------------------
# Downloading
# ---------------------------------------------------------------------------
def archivable(media_url: str, msg_type: str) -> bool:
    parsed = urlparse(media_url or "")
    host = (parsed.hostname or "").lower()
    return (
        msg_type in ("image", "file")
        and parsed.scheme in ("http", "https")
        and any(host == s.lstrip(".") or host.endswith(s) for s in FILE_HOSTS)
    )


def _fetch(url: str) -> tuple[int, Optional[Iterable[bytes]], str]:
    """(HTTP status, chunk iterator or None, error). A network failure is status 0."""
    try:
        resp = requests.get(url, timeout=30, stream=True, headers={"User-Agent": "Mozilla/5.0"})
    except requests.RequestException as e:
        return 0, None, f"Không tải được: {e}"[:300]
    if resp.status_code >= 400:
        return resp.status_code, None, f"Zalo trả lỗi {resp.status_code}"
    return resp.status_code, resp.iter_content(256 * 1024), ""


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
    return cached if cached.is_file() else None


def _next_try(attempts: int) -> str:
    secs = BACKOFF_SECONDS[attempts - 1] if attempts - 1 < len(BACKOFF_SECONDS) else BACKOFF_LAST
    now = datetime.strptime(now_vn_str(), DATETIME_FMT)
    return (now + timedelta(seconds=secs)).strftime(DATETIME_FMT)


def process_one(message_id: int) -> str:
    """Archive one message's file and return its new status. Network trouble is recorded on the row; OSError from
    the disk (full, folder gone) is raised so the worker pauses with the row still pending."""
    from backend.app.services.zalo_booking import jpeg_variant  # lazy: zalo_booking imports this module lazily too

    msg = _message(message_id)
    if not msg:
        _set(message_id, status=SKIPPED, error="Tin nhắn không còn")
        return SKIPPED
    url = str(msg.get("media_url") or "")
    if not archivable(url, str(msg.get("msg_type") or "")):
        _set(message_id, status=SKIPPED, error="Không phải tệp Zalo")
        return SKIPPED
    root = archive_root()

    copy = _existing_copy(message_id, url)
    if copy:
        part, sha, size, head = _write_part(root, message_id, _file_chunks(copy))
        _finish(message_id, msg, part, sha, size, head)
        return SAVED

    with db.get_connection() as conn:
        row = conn.execute("SELECT attempts FROM zalo_media_archive WHERE message_id = ?;", (message_id,)).fetchone()
    attempts = (int(row[0]) if row else 0) + 1

    jpg = jpeg_variant(url)
    code, chunks, err = _fetch(jpg)
    if chunks is None and jpg != url:
        code, chunks, err = _fetch(url)
    if chunks is None:
        if code in (403, 404, 410):
            _set(message_id, status=EXPIRED, attempts=attempts, error="Zalo đã xoá tệp này")
            return EXPIRED
        _set(message_id, status=FAILED, attempts=attempts, error=err, next_try_at=_next_try(attempts))
        return FAILED
    try:
        part, sha, size, head = _write_part(root, message_id, chunks)
    except requests.RequestException as e:  # the connection dropped mid-download (subclass of OSError: catch first)
        _set(message_id, status=FAILED, attempts=attempts, error=f"Mất kết nối khi tải: {e}"[:300],
             next_try_at=_next_try(attempts))
        return FAILED
    _finish(message_id, msg, part, sha, size, head)
    return SAVED


# ---------------------------------------------------------------------------
# Queue
# ---------------------------------------------------------------------------
def sweep() -> int:
    """Give every message with a file a pending row: catches live, outgoing, history-batch and late-link messages."""
    now = now_vn_str()
    with db.get_connection() as conn:
        cur = conn.execute(
            """
            INSERT OR IGNORE INTO zalo_media_archive (message_id, account_uid, status, created_at, updated_at)
            SELECT m.id, m.account_uid, ?, ?, ? FROM zalo_messages m
            WHERE m.media_url != '' AND m.msg_type IN ('image', 'file')
              AND NOT EXISTS (SELECT 1 FROM zalo_media_archive a WHERE a.message_id = m.id);
            """,
            (PENDING, now, now),
        )
        return cur.rowcount or 0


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


def process_pending(limit: int = 20, gap: float = GAP_SECONDS) -> int:
    """Work through up to `limit` due rows, one at a time. Returns how many were handled."""
    done = 0
    for message_id in due(limit):
        with _io_lock:
            process_one(message_id)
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
            "UPDATE zalo_media_archive SET status = ?, next_try_at = '' WHERE status = ?;", (PENDING, FAILED)
        )
        count = cur.rowcount or 0
    wake()
    return count


# ---------------------------------------------------------------------------
# Worker
# ---------------------------------------------------------------------------
_state: dict[str, Any] = {"paused": "", "move": None}
_wake = threading.Event()
_worker: Optional[threading.Thread] = None
_worker_lock = threading.Lock()


def root_problem() -> str:
    """'' when the archive folder can be written and has room, else the reason (shown to the user)."""
    root = archive_root()
    try:
        probe = _incoming_dir(root) / ".probe"
        probe.write_bytes(b"ok")
        probe.unlink()
        free = shutil.disk_usage(root).free
    except OSError as e:
        return f"Không ghi được vào thư mục kho Zalo {root}: {e}"
    if free < MIN_FREE_BYTES:
        return f"Ổ đĩa chứa kho Zalo sắp đầy (còn dưới 200 MB) — đang tạm dừng lưu"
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


def _loop() -> None:
    checked = False
    while True:
        idle = True
        try:
            _state["paused"] = root_problem()
            if not _state["paused"]:
                if not checked:
                    startup_check()
                    checked = True
                sweep()
                idle = process_pending() == 0
        except OSError as e:
            _state["paused"] = f"Tạm dừng lưu kho Zalo: {e}"
            logger.warning(f"Zalo archive paused: {e}")
        except Exception:
            logger.exception("Zalo archive worker failed a round")
        if idle or _state["paused"]:
            _wake.wait(SWEEP_EVERY)
            _wake.clear()
```

- [ ] **Step 4: Run the tests to verify they pass**

Run: `.venv/bin/python -m pytest tests/test_zalo_archive.py -v`
Expected: 23 passed.

- [ ] **Step 5: Commit**

```bash
git add backend/app/services/zalo_archive.py tests/test_zalo_archive.py
git commit -m "feat(zalo-archive): download worker with retries, expiry and pause on disk errors"
```

---

### Task 4: Hook the archive into the app

**Files:**
- Modify: `backend/app/api/zalo.py` (`_after_record` ~line 170, `record_messages_batch` ~line 202, `list` endpoint ~line 163, `proxy_zalo_media` ~line 269, `message_local_copy` ~line 366; new route)
- Modify: `backend/app/services/zalo_booking.py` (`process`, step 1 ~line 497)
- Modify: `backend/app/main.py` (`lifespan`)
- Test: `tests/test_zalo_archive.py`

**Interfaces:**
- Consumes: `zalo_archive.enqueue`, `wake`, `store_bytes`, `message_id_for`, `local_path`, `local_path_for_url`, `statuses_for`.
- Produces: route `GET /api/v1/zalo/messages/{message_id}/file`; each message in `GET /api/v1/zalo/conversations/{thread_id}/messages` carries `archive_status` (`str | None`).

- [ ] **Step 1: Write the failing tests** (append)

```python
# ---- Task 4: hooks -----------------------------------------------------------------------------
from fastapi.testclient import TestClient  # noqa: E402

from backend.app.main import app  # noqa: E402
from backend.app.services import storage  # noqa: E402

client = TestClient(app)


def test_incoming_message_is_queued_and_listed_with_status():
    res = client.post("/api/v1/zalo/messages/incoming", json={
        "thread_id": "t1", "msg_id": "live1", "msg_type": "image", "display_name": "Đội xe",
        "media_url": "https://photo-stal-1.zdn.vn/gr/jpg/a/live1.jpg",
    })
    mid = res.json()["message"]["id"]
    assert za.statuses_for([mid]) == {mid: "pending"}
    rows = client.get("/api/v1/zalo/conversations/t1/messages").json()
    assert next(r for r in rows if r["id"] == mid)["archive_status"] == "pending"


def test_archived_file_route_serves_the_saved_copy():
    m = add_msg()
    za.store_bytes(m["id"], JPEG)
    res = client.get(f"/api/v1/zalo/messages/{m['id']}/file")
    assert res.status_code == 200 and res.content == JPEG
    assert client.get("/api/v1/zalo/messages/999999/file").status_code == 404


def test_media_proxy_serves_archived_copy_without_network(monkeypatch):
    m = add_msg(url="https://photo-stal-1.zdn.vn/gr/jxl/a/b.jxl")
    za.store_bytes(m["id"], JPEG)
    monkeypatch.setattr("backend.app.api.zalo.requests.get", lambda *a, **k: (_ for _ in ()).throw(AssertionError()))
    res = client.get("/api/v1/zalo/media", params={"url": m["media_url"]})
    assert res.status_code == 200 and res.content == JPEG


def test_local_copy_of_sent_file_is_archived_for_any_chat():
    import base64

    m = add_msg(direction="out", msg_type="file", content="KH_DOI_XE.xlsx", url="", msg_id="sent1")
    client.post("/api/v1/zalo/messages/local-copy", json={
        "msg_id": "sent1", "file_name": "KH_DOI_XE.xlsx", "data_b64": base64.b64encode(b"PK\x03\x04xlsx").decode(),
    })
    assert za.local_path(m["id"]).name.endswith("KH_DOI_XE.xlsx")


def test_no_clean_up_touches_the_archive(monkeypatch, tmp_path):
    # keep the clean-up away from this machine's real image cache in the OS temp folder
    monkeypatch.setattr(storage, "zalo_media_cache_dir", lambda: tmp_path / "media-cache")
    m = add_msg()
    za.store_bytes(m["id"], JPEG)
    path = za.local_path(m["id"])
    for target in storage.CLEAN_TARGETS:
        storage.clean(target)
    assert path.read_bytes() == JPEG
    assert za.statuses_for([m["id"]]) == {m["id"]: "saved"}
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `.venv/bin/python -m pytest tests/test_zalo_archive.py -v -k "incoming or archived_file or media_proxy or local_copy or clean_up"`
Expected: `test_no_clean_up_touches_the_archive` passes already. The others FAIL: no `archive_status` key, 404 on `/file`, the proxy calls `requests.get`, and there is no archived file after local-copy.

- [ ] **Step 3: Implement the hooks**

In `backend/app/api/zalo.py`:

1. Change the services import line to:
```python
from backend.app.services import storage, zalo_archive, zalo_booking
```
and below the imports add (if the module has no `logger` yet):
```python
import logging

logger = logging.getLogger(__name__)
```

2. Message list, where `booking_scan` is attached:
```python
    rows = zalo_core.list_messages(thread_id, limit=limit, before_id=before_id)
    ids = [r["id"] for r in rows]
    scans = zalo_booking.scans_for_messages(ids)
    archived = zalo_archive.statuses_for(ids)
    for r in rows:
        r["booking_scan"] = scans.get(r["id"])
        r["archive_status"] = archived.get(r["id"])
    return rows
```

3. `_after_record`:
```python
def _after_record(res: dict) -> dict:
    msg = res.get("message")
    if msg and not res.get("duplicate"):
        # A booking file in a watched chat (sent by anyone, the user included) goes to the scan queue
        zalo_booking.on_message(msg, res.get("conversation"))
        # Every photo and file goes to the permanent archive
        if msg.get("media_url"):
            zalo_archive.enqueue(int(msg["id"]))
    return res
```

4. `record_messages_batch`:
```python
@router.post("/messages/batch")
def record_messages_batch(items: list[BatchMessageItemIn]):
    inserted = zalo_core.record_messages_batch([i.model_dump() for i in items])
    if inserted:
        zalo_archive.wake()  # its sweep picks up the new rows
    return {"inserted": inserted}
```

5. In `proxy_zalo_media`, right after the host validation `raise` and before `_MEDIA_CACHE_DIR.mkdir(...)`:
```python
    archived = zalo_archive.local_path_for_url(url)
    if archived:
        return FileResponse(archived)
```

6. New route, placed after `proxy_zalo_media`:
```python
@router.get("/messages/{message_id}/file")
def archived_message_file(message_id: int):
    """The message's photo or file from the permanent archive: works after Zalo has deleted its copy."""
    path = zalo_archive.local_path(message_id)
    if not path:
        raise HTTPException(status_code=404, detail="Tệp chưa có trong kho Zalo")
    return FileResponse(path, filename=path.name, content_disposition_type="inline")
```

7. In `message_local_copy`, replace the final `return` with:
```python
    message_id = zalo_archive.message_id_for(body.msg_id)
    if message_id is not None:
        try:
            zalo_archive.store_bytes(message_id, data, body.file_name)
        except OSError as e:  # the worker downloads it later from Zalo's link
            logger.warning(f"Could not archive sent file {body.file_name}: {e}")
    return {"scan": zalo_booking.attach_local_copy(body.msg_id, body.file_name, data)}
```

In `backend/app/services/zalo_booking.py`, `process()`, replace:
```python
    data: Optional[bytes] = None
    local = scan.get("local_path") or ""
    if local and os.path.exists(local):
        with open(local, "rb") as f:
            data = f.read()
    else:
```
with:
```python
    data: Optional[bytes] = None
    local = scan.get("local_path") or ""
    if not (local and os.path.exists(local)):
        from backend.app.services import zalo_archive  # lazy: zalo_archive imports this module lazily too

        archived = zalo_archive.local_path(message_id)
        local = str(archived) if archived else ""
    if local:
        with open(local, "rb") as f:
            data = f.read()
    else:
```

In `backend/app/main.py`, `lifespan`, after `init_db()` and the default collection lines:
```python
    # Permanent Zalo photo/file archive: sweeps for files not saved yet and downloads them in the background
    from backend.app.services import zalo_archive
    zalo_archive.wake()
```

- [ ] **Step 4: Run all backend tests that touch Zalo**

Run: `.venv/bin/python -m pytest tests/test_zalo_archive.py tests/test_zalo_media.py tests/test_api.py -v`
Expected: all pass.

- [ ] **Step 5: Commit**

```bash
git add backend/app/api/zalo.py backend/app/services/zalo_booking.py backend/app/main.py tests/test_zalo_archive.py
git commit -m "feat(zalo-archive): archive every incoming, sent and synced file; serve archived copies"
```

---

### Task 5: Stats, open, retry and the verified move

**Files:**
- Modify: `backend/app/services/zalo_archive.py`
- Modify: `backend/app/api/zalo.py` (new routes)
- Test: `tests/test_zalo_archive.py`

**Interfaces:**
- Consumes: Tasks 1–3.
- Produces: `stats() -> dict` with keys `root, default_root, counts{pending,saved,failed,expired,skipped}, saved_bytes, free_bytes, paused, move`; `move_files(old_root: Path, new_root: Path) -> None`; `start_move(new_dir: str) -> dict`; `open_root() -> str`. Routes: `GET /api/v1/zalo/archive`, `POST /api/v1/zalo/archive/retry`, `POST /api/v1/zalo/archive/move` body `{"path": str}`, `POST /api/v1/zalo/archive/open`.

- [ ] **Step 1: Write the failing tests** (append)

```python
# ---- Task 5: stats and move --------------------------------------------------------------------
def test_stats_counts_and_bytes(monkeypatch):
    a = add_msg(msg_id="a")
    za.store_bytes(a["id"], JPEG)
    add_msg(url="https://photo-stal-1.zdn.vn/gr/jpg/a/p.jpg", msg_id="p")
    za.sweep()
    s = za.stats()
    assert s["counts"]["saved"] == 1 and s["counts"]["pending"] == 1
    assert s["saved_bytes"] == len(JPEG)
    assert s["root"] == str(za.archive_root())
    assert client.get("/api/v1/zalo/archive").json()["counts"]["saved"] == 1


def test_move_files_copies_verifies_then_switches(tmp_path):
    m = add_msg()
    za.store_bytes(m["id"], JPEG)
    old_root = za.archive_root()
    old_file = za.local_path(m["id"])
    new_root = tmp_path / "D" / "Kho Zalo"
    new_root.mkdir(parents=True)
    za.move_files(old_root, new_root)
    assert za.archive_root() == new_root
    assert za.local_path(m["id"]).read_bytes() == JPEG
    assert not old_file.exists()


def test_move_refuses_to_overwrite_a_different_file(tmp_path):
    m = add_msg()
    rel = za.store_bytes(m["id"], JPEG)
    old_root = za.archive_root()
    new_root = tmp_path / "Kho2"
    (new_root / rel).parent.mkdir(parents=True)
    (new_root / rel).write_bytes(b"someone else's file")
    with pytest.raises(OSError):
        za.move_files(old_root, new_root)
    assert za.archive_root() == old_root
    assert (old_root / rel).read_bytes() == JPEG
    assert (new_root / rel).read_bytes() == b"someone else's file"


def test_start_move_validates_target(tmp_path):
    with pytest.raises(ValueError):
        za.start_move(str(za.archive_root()))
    with pytest.raises(ValueError):
        za.start_move(str(za.archive_root() / "inside"))
    res = client.post("/api/v1/zalo/archive/move", json={"path": str(za.archive_root())})
    assert res.status_code == 400
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `.venv/bin/python -m pytest tests/test_zalo_archive.py -v -k "stats or move"`
Expected: FAIL with `AttributeError: ... has no attribute 'stats'`.

- [ ] **Step 3: Implement** (append to `backend/app/services/zalo_archive.py`)

```python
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
        "free_bytes": free,
        "paused": _state["paused"],
        "move": _state["move"],
    }


def open_root() -> str:
    """Open the archive folder in Finder / File Explorer (the backend runs on the user's own computer)."""
    root = archive_root()
    root.mkdir(parents=True, exist_ok=True)
    if sys.platform == "win32":
        os.startfile(str(root))  # type: ignore[attr-defined]
    elif sys.platform == "darwin":
        subprocess.Popen(["open", str(root)])
    else:
        subprocess.Popen(["xdg-open", str(root)])
    return str(root)


def _remove_empty_dirs(root: Path) -> None:
    for dirpath, _, _ in sorted(os.walk(root), key=lambda t: len(t[0]), reverse=True):
        try:
            os.rmdir(dirpath)  # only succeeds when empty
        except OSError:
            pass


def move_files(old_root: Path, new_root: Path) -> None:
    """Copy every saved file to the same place under new_root and verify each by sha256; only then switch the
    setting and delete the old copies. Any failure raises OSError with the old setting and old files untouched."""
    with _io_lock:
        with db.get_connection() as conn:
            rows = conn.execute(
                "SELECT rel_path, sha256 FROM zalo_media_archive WHERE status = ?;", (SAVED,)
            ).fetchall()
        move = _state["move"] or {}
        move.update({"done": 0, "total": len(rows)})
        copied: list[Path] = []
        for rel, sha in rows:
            src, dst = old_root / rel, new_root / rel
            if not src.is_file():
                move["done"] += 1
                continue  # startup_check re-downloads it
            if dst.exists():
                if _sha_of(dst) != sha:
                    raise OSError(f"Thư mục mới đã có tệp khác cùng tên: {rel}")
            else:
                dst.parent.mkdir(parents=True, exist_ok=True)
                tmp = dst.with_name(dst.name + ".part")
                shutil.copy2(src, tmp)
                if _sha_of(tmp) != sha:
                    tmp.unlink(missing_ok=True)
                    raise OSError(f"Bản chép không khớp bản gốc: {rel}")
                os.replace(tmp, dst)
            copied.append(src)
            move["done"] += 1
        db.set_system_setting(ROOT_SETTING, str(new_root))
    for src in copied:
        src.unlink(missing_ok=True)
    _remove_empty_dirs(old_root)


def start_move(new_dir: str) -> dict:
    """Check the target, then move in the background. ValueError (shown to the user) when the target is unusable."""
    new_root = Path(new_dir).expanduser().resolve()
    old_root = archive_root().resolve()
    if new_root == old_root:
        raise ValueError("Thư mục mới trùng thư mục hiện tại")
    if old_root in new_root.parents or new_root in old_root.parents:
        raise ValueError("Không chọn thư mục nằm trong, hoặc chứa, thư mục kho hiện tại")
    if (_state["move"] or {}).get("state") == "running":
        raise ValueError("Đang chuyển kho, chờ xong rồi thử lại")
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
    _state["move"] = {"state": "running", "done": 0, "total": 0, "error": "", "target": str(new_root)}

    def run() -> None:
        try:
            move_files(old_root, new_root)
            _state["move"]["state"] = "done"
        except Exception as e:
            logger.exception("Zalo archive move failed")
            _state["move"].update({"state": "failed", "error": str(e)[:300]})
        wake()

    threading.Thread(target=run, name="zalo-archive-move", daemon=True).start()
    return _state["move"]
```

In `backend/app/api/zalo.py`, after the `archived_message_file` route, add:

```python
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
```

- [ ] **Step 4: Run the tests to verify they pass**

Run: `.venv/bin/python -m pytest tests/test_zalo_archive.py -v`
Expected: 32 passed.

- [ ] **Step 5: Commit**

```bash
git add backend/app/services/zalo_archive.py backend/app/api/zalo.py tests/test_zalo_archive.py
git commit -m "feat(zalo-archive): status, open folder, retry and verified folder move"
```

---

### Task 6: Frontend — archived copies in the chat, Dashboard card row, paused warning

**Files:**
- Modify: `frontend/src/types/index.ts` (near `ZaloMessage` ~line 590 and `StorageUsage` ~line 345)
- Modify: `frontend/src/services/api.ts` (next to `cleanStorageApi` ~line 674)
- Modify: `frontend/src/services/zaloApi.ts` (next to `getZaloMediaUrl` ~line 120)
- Modify: `frontend/src/components/zalo/ZaloTab.tsx`
- Modify: `frontend/src/components/dashboard/StorageCard.tsx` and `StorageCard.test.tsx`
- Modify: `frontend/src/i18n/translations.ts` (vi `dashboard.storage` ~line 141, en ~line 2026)

**Interfaces:**
- Consumes: the Task 4 and Task 5 routes.
- Produces: `zaloMessageMediaUrl(m: ZaloMessage): string`, `getZaloArchiveApi()`, `retryZaloArchiveApi()`, `moveZaloArchiveApi(path)`, `openZaloArchiveApi()`.

- [ ] **Step 1: Write the failing StorageCard test**

In `frontend/src/components/dashboard/StorageCard.test.tsx`, extend the api mock and add a test:

```tsx
const getZaloArchiveApi = vi.fn();
const openZaloArchiveApi = vi.fn();
const retryZaloArchiveApi = vi.fn();
const moveZaloArchiveApi = vi.fn();
vi.mock('../../services/api', () => ({
  getStorageUsageApi: () => getStorageUsageApi(),
  cleanStorageApi: (target: string) => cleanStorageApi(target),
  getZaloArchiveApi: () => getZaloArchiveApi(),
  openZaloArchiveApi: () => openZaloArchiveApi(),
  retryZaloArchiveApi: () => retryZaloArchiveApi(),
  moveZaloArchiveApi: (p: string) => moveZaloArchiveApi(p),
}));

const archive = (over: Partial<{ failed: number; paused: string }> = {}) => ({
  root: 'C:\\Data\\Zalo Archive',
  default_root: 'C:\\Data\\Zalo Archive',
  counts: { pending: 3, saved: 120, failed: over.failed ?? 2, expired: 5, skipped: 9 },
  saved_bytes: 50 * MB,
  free_bytes: 100 * GB,
  paused: over.paused ?? '',
  move: null,
});
```

Replace the old `vi.mock('../../services/api', ...)` block with the one above. In the existing `beforeEach`, add `getZaloArchiveApi.mockReset(); getZaloArchiveApi.mockResolvedValue(archive());`. Then add:

```tsx
  it('shows the Zalo archive with open and retry but no clean button', async () => {
    getStorageUsageApi.mockResolvedValue(usage());
    render(<StorageCard />);
    const label = await screen.findByText(s.zaloArchive);
    const row = label.closest('div.flex') as HTMLElement;
    expect(row.textContent).toContain('120');
    expect(screen.getByRole('button', { name: s.archiveOpen })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: s.archiveRetry }));
    await waitFor(() => expect(retryZaloArchiveApi).toHaveBeenCalled());
    expect(row.textContent).not.toContain(s.clean);
  });

  it('warns when the archive is paused', async () => {
    getStorageUsageApi.mockResolvedValue(usage());
    getZaloArchiveApi.mockResolvedValue(archive({ paused: 'Ổ đĩa chứa kho Zalo sắp đầy' }));
    render(<StorageCard />);
    expect(await screen.findByText(/Ổ đĩa chứa kho Zalo sắp đầy/)).toBeTruthy();
  });
```

- [ ] **Step 2: Run the test to verify it fails**

Run (in `frontend/`): `npm test -- src/components/dashboard/StorageCard.test.tsx`
Expected: FAIL; `s.zaloArchive` is undefined, so `findByText` finds nothing.

- [ ] **Step 3: Types, API calls and strings**

`frontend/src/types/index.ts`, above `export interface ZaloMessage`:
```ts
export type ZaloArchiveStatus = 'pending' | 'saved' | 'failed' | 'expired' | 'skipped';

export interface ZaloArchiveStats {
  root: string;
  default_root: string;
  counts: Record<ZaloArchiveStatus, number>;
  saved_bytes: number;
  free_bytes: number | null;
  /** Why saving is paused (disk full, folder unavailable); '' while it runs */
  paused: string;
  move: { state: 'running' | 'done' | 'failed'; done: number; total: number; error: string; target: string } | null;
}
```
and inside `ZaloMessage`, after `booking_scan`:
```ts
  /** Where this message's photo/file stands in the permanent archive (null: no file) */
  archive_status?: ZaloArchiveStatus | null;
```

`frontend/src/services/api.ts`, after `cleanStorageApi`:
```ts
// Permanent archive of Zalo photos and files (dashboard storage card, Zalo tab warning)
export const getZaloArchiveApi = async (): Promise<import('../types').ZaloArchiveStats> =>
  (await apiClient.get<import('../types').ZaloArchiveStats>('/zalo/archive')).data;

export const retryZaloArchiveApi = async (): Promise<{ queued: number }> =>
  (await apiClient.post<{ queued: number }>('/zalo/archive/retry')).data;

export const moveZaloArchiveApi = async (path: string): Promise<import('../types').ZaloArchiveStats['move']> =>
  (await apiClient.post('/zalo/archive/move', { path })).data;

export const openZaloArchiveApi = async (): Promise<void> => {
  await apiClient.post('/zalo/archive/open');
};
```

`frontend/src/services/zaloApi.ts`, after `getZaloMediaUrl` (add `ZaloMessage` to the existing type import from `../types` if it is not imported yet):
```ts
/** The message's photo/file: the archived copy once saved (works after Zalo deletes it), else Zalo's link. */
export const zaloMessageMediaUrl = (m: Pick<ZaloMessage, 'id' | 'media_url' | 'archive_status'>): string => {
  if (m.archive_status === 'saved') return `${apiClient.defaults.baseURL || ''}/zalo/messages/${m.id}/file`;
  return getZaloMediaUrl(m.media_url);
};
```

`frontend/src/i18n/translations.ts`. In vi `dashboard.storage`, after `zalo_media_cache: "Cache ảnh Zalo",`:
```ts
        zaloArchive: "Kho ảnh & file Zalo",
        archiveCounts: "{saved} file · chờ {pending} · lỗi {failed} · Zalo đã xoá {expired}",
        archiveOpen: "Mở thư mục",
        archiveMove: "Đổi thư mục",
        archiveRetry: "Thử lại file lỗi",
        archiveMoving: "Đang chuyển kho {done}/{total}",
        archiveMoveDone: "Đã chuyển kho sang {target}",
        archiveMoveFailed: "Không chuyển được kho: {error}",
        archiveMoveConfirmTitle: "Chuyển kho Zalo?",
        archiveMoveConfirm: "Chép {n} file sang {target}, kiểm tra từng file rồi mới xoá bản ở chỗ cũ.",
        archiveMoveConfirmButton: "Chuyển",
        archiveRetried: "Đã đưa {n} file vào hàng chờ tải lại",
```
In en `dashboard.storage`, after `zalo_media_cache: "Zalo image cache",`:
```ts
        zaloArchive: "Zalo photo & file archive",
        archiveCounts: "{saved} files · {pending} waiting · {failed} failed · {expired} deleted by Zalo",
        archiveOpen: "Open folder",
        archiveMove: "Change folder",
        archiveRetry: "Retry failed files",
        archiveMoving: "Moving archive {done}/{total}",
        archiveMoveDone: "Archive moved to {target}",
        archiveMoveFailed: "Could not move the archive: {error}",
        archiveMoveConfirmTitle: "Move the Zalo archive?",
        archiveMoveConfirm: "Copy {n} files to {target}, check each one, then delete the old copies.",
        archiveMoveConfirmButton: "Move",
        archiveRetried: "{n} files queued to download again",
```

- [ ] **Step 4: StorageCard row**

In `frontend/src/components/dashboard/StorageCard.tsx`:

Imports:
```tsx
import { AlertTriangle, Eraser, FolderInput, FolderOpen, HardDrive, Loader2, RefreshCw, RotateCw } from 'lucide-react';
import { StorageItem, StorageUsage, ZaloArchiveStats } from '../../types';
import {
  cleanStorageApi, getStorageUsageApi, getZaloArchiveApi, moveZaloArchiveApi, openZaloArchiveApi, retryZaloArchiveApi,
} from '../../services/api';
```

State, next to `usage`:
```tsx
  const [archive, setArchive] = useState<ZaloArchiveStats | null>(null);
```

In `load`, add the archive to the `Promise.all` and store it. Keep the existing variable names; only the third entry is new:
```tsx
      const [data, ui, arc] = await Promise.all([
        getStorageUsageApi(),
        electronAPI?.getRendererCacheSize ? electronAPI.getRendererCacheSize().catch(() => null) : Promise.resolve(null),
        getZaloArchiveApi().catch(() => null),
      ]);
      setArchive(arc);
```

Poll while a move runs (add below the existing mount `useEffect`):
```tsx
  useEffect(() => {
    if (archive?.move?.state !== 'running') return;
    const id = window.setInterval(async () => {
      const next = await getZaloArchiveApi().catch(() => null);
      if (!next) return;
      setArchive(next);
      if (next.move?.state === 'done') addToast(tf(s.archiveMoveDone, { target: next.move.target }), 'success');
      if (next.move?.state === 'failed') addToast(tf(s.archiveMoveFailed, { error: next.move.error }), 'error');
    }, 2000);
    return () => window.clearInterval(id);
  }, [archive?.move?.state, addToast, s]);
```

Actions (above `const row = ...`):
```tsx
  const iconButton = (label: string, icon: React.ReactNode, onClick: () => void, disabled = false) => (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      aria-label={label}
      title={label}
      className="shrink-0 p-1 rounded-md border border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-800 disabled:opacity-40 cursor-pointer"
    >
      {icon}
    </button>
  );

  const moveArchive = async () => {
    if (!archive || !electronAPI?.selectFolder) return;
    const picked = await electronAPI.selectFolder(archive.root).catch(() => null);
    if (!picked) return;
    const ok = await confirm({
      title: s.archiveMoveConfirmTitle,
      message: tf(s.archiveMoveConfirm, { n: archive.counts.saved, target: picked }),
      confirmText: s.archiveMoveConfirmButton,
    });
    if (!ok) return;
    try {
      await moveZaloArchiveApi(picked);
      setArchive(await getZaloArchiveApi());
    } catch (e: any) {
      addToast(tf(s.archiveMoveFailed, { error: e?.response?.data?.detail || e?.message || '' }), 'error');
    }
  };
```
`confirm` takes `{ title, message, confirmText, danger? }`, the same keys `runClean` uses for backups.

Row, inside `body()` directly after the `zalo_files` row:
```tsx
          {archive && (
            <>
              {row(
                s.zaloArchive,
                archive.saved_bytes,
                <span title={archive.root}>
                  {archive.move?.state === 'running'
                    ? tf(s.archiveMoving, { done: archive.move.done, total: archive.move.total })
                    : tf(s.archiveCounts, archive.counts)}
                </span>,
                <div className="flex items-center gap-1">
                  {iconButton(s.archiveOpen, <FolderOpen className="w-3 h-3" />, () => void openZaloArchiveApi())}
                  {electronAPI?.selectFolder &&
                    iconButton(s.archiveMove, <FolderInput className="w-3 h-3" />, () => void moveArchive(),
                      archive.move?.state === 'running')}
                  {archive.counts.failed > 0 &&
                    iconButton(s.archiveRetry, <RotateCw className="w-3 h-3" />, async () => {
                      const r = await retryZaloArchiveApi();
                      addToast(tf(s.archiveRetried, { n: r.queued }), 'success');
                      void load();
                    })}
                </div>,
              )}
              {archive.paused && (
                <div className="flex items-center gap-1 px-2 py-1 text-[10px] font-semibold text-rose-600 dark:text-rose-400">
                  <AlertTriangle className="w-3 h-3 shrink-0" />
                  <span>{archive.paused}</span>
                </div>
              )}
            </>
          )}
```

- [ ] **Step 5: Run the StorageCard tests**

Run (in `frontend/`): `npm test -- src/components/dashboard/StorageCard.test.tsx`
Expected: all pass, the existing ones included.

- [ ] **Step 6: Zalo tab — archived URLs and paused warning**

In `frontend/src/components/zalo/ZaloTab.tsx`:

1. Add `zaloMessageMediaUrl` to the import list that already contains `getZaloMediaUrl` (~line 55). Add `import { getZaloArchiveApi } from '../../services/api';` next to the existing `getBookingTasksApi` import.
2. Replace each message media URL:
   - Photo grid tile: `src={getZaloMediaUrl(m.media_url)}` → `src={zaloMessageMediaUrl(m)}` (inside `renderPhotoGroup`).
   - Single image bubble: `src={getZaloMediaUrl(m.media_url)}` → `src={zaloMessageMediaUrl(m)}`.
   - File link: `href={m.media_url}` → `href={zaloMessageMediaUrl(m)}`.
   - Lightbox link and image: `getZaloMediaUrl(lightboxMsg.media_url)` → `zaloMessageMediaUrl(lightboxMsg)` (2 places).

   Check: `grep -n "getZaloMediaUrl(\|href={m.media_url}" src/components/zalo/ZaloTab.tsx` should print nothing.
3. State and polling, next to the other `useState` hooks near `bookingSettings`:
```tsx
  const [archivePaused, setArchivePaused] = useState('');
  useEffect(() => {
    let alive = true;
    const check = () => getZaloArchiveApi().then((a) => alive && setArchivePaused(a.paused)).catch(() => {});
    check();
    const id = window.setInterval(check, 120_000);
    return () => {
      alive = false;
      window.clearInterval(id);
    };
  }, []);
```
4. In the top bar, directly after the `{bridgeState.lastError && (...)}` block:
```tsx
          {archivePaused && (
            <span className="text-xs font-semibold text-rose-600 dark:text-rose-400 truncate max-w-md" title={archivePaused}>
              ⚠ {archivePaused}
            </span>
          )}
```

- [ ] **Step 7: Typecheck and run all frontend tests**

Run (in `frontend/`): `npx tsc --noEmit -p . && npm test`
Expected: no type errors; all tests pass.

- [ ] **Step 8: Commit**

```bash
git add frontend/src/types/index.ts frontend/src/services/api.ts frontend/src/services/zaloApi.ts \
  frontend/src/components/zalo/ZaloTab.tsx frontend/src/components/dashboard/StorageCard.tsx \
  frontend/src/components/dashboard/StorageCard.test.tsx frontend/src/i18n/translations.ts
git commit -m "feat(zalo-archive): archived copies in chat, storage card row and paused warning"
```

---

### Task 7: Check it in the running app

**Files:** none (verification only). Fix anything found in the task that owns that code, then re-run that task's tests.

- [ ] **Step 1: Run the full backend suite**

Run: `.venv/bin/python -m pytest -q`
Expected: no new failures. If a test fails, run it on the commit before Task 1 (`git stash -u && git checkout <that commit>` is not needed: use `git worktree add /tmp/base <commit>` and run it there) to tell a pre-existing failure from a new one.

- [ ] **Step 2: Start the backend from this checkout and watch the backfill**

Start `backend-dev` from `.claude/launch.json` (Browser pane `preview_start {name: "backend-dev"}`) and the frontend dev server. After about a minute:

Run: `sqlite3 backend/booking_data.db "SELECT status, COUNT(*) FROM zalo_media_archive GROUP BY status;"`
Expected: a `saved` count rising. Photos older than about three weeks show as `expired`; Official Account links show as `skipped`.

Run: `ls "backend/Zalo Archive"` and then `ls "backend/Zalo Archive/<one chat>/2026-11" | head`
Expected: chat folders, month folders, and files named `2026-11-26 14-12-09 <sender>.jpg`.

- [ ] **Step 3: Check the UI**

- Dashboard → Bộ nhớ dữ liệu: the "Kho ảnh & file Zalo" row shows counts and size. **Mở thư mục** opens Finder. There is no Dọn button on this row.
- Zalo tab → the "Ngân" chat with 5 photos: images load. In the browser network panel their URLs are `/api/v1/zalo/messages/<id>/file`.
- Make a saved photo's Zalo link unreachable (`UPDATE zalo_messages SET media_url = 'https://photo-stal-1.zdn.vn/gone.jpg' WHERE id = <id>;`). The photo still shows, because it loads by message id from the archive.

- [ ] **Step 4: Update the spec's one changed detail**

In `docs/superpowers/specs/2026-11-26-zalo-media-archive-design.md`, section 6 item 1, change "Bytes go to `<name>.part` in the target folder" to "Bytes go to `<archive root>/.incoming/<message id>.part` (same volume, so the final rename is atomic)".

```bash
git add docs/superpowers/specs/2026-11-26-zalo-media-archive-design.md
git commit -m "docs(zalo): archive writes parts under .incoming"
```
