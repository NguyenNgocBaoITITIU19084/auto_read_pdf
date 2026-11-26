# Import from Zalo PC Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Copy old photos and documents that Zalo PC keeps in its data folder (e.g. `D:\Zalo Data`) into the permanent Zalo archive, attached to the right chat and message, so the "Ảnh, file, link" panel shows them again.

**Architecture:** A new backend module `backend/app/services/zalo_pc_import.py` scans `media\<uid>\ZaloDownloads`, reports a dry run, and runs a resumable background job. The job converts JXL to JPEG with `pillow-jxl-plugin` and stores each file through the existing archive (`zalo_archive.store_bytes`, plus a new `store_loose`).
- Photos map by folder (thread id) and `z<msg id>`.
- Photos of messages the app lacks get a placeholder message (`status='zalo_pc'`), which a later sync upgrades in place.
- Documents map by the MD5 checksum that Zalo sends with file messages; the bridge now records it.
- A 4-step modal in the Dashboard storage card drives the whole thing.

**Tech Stack:** Python 3.14 (dev) / 3.11 (CI), FastAPI, SQLite, Pillow + `pillow-jxl-plugin` 1.3.8; Electron bridge (Node, `node --test`); React + TypeScript + Vitest.

**Spec:** `docs/superpowers/specs/2026-11-26-zalo-pc-import-design.md`

## Global Constraints

- Read-only on Zalo PC's folder. Never write, move or delete anything there. Never read `message\Database` (encrypted) or `fileNoise\` (encrypted).
- Import only from `media\<uid>\ZaloDownloads` where `<uid>` equals the active Zalo account in `zalo_sessions` (id=1).
- Photo file names match `^z(\d+)_[0-9a-fA-F]+\.(jxl|jpg|jpeg|png|webp)$`. `z<digits>` is treated as the message id.
- A chat folder name minus a trailing `_group` is the `thread_id`. The suffix means `thread_type='group'`.
- JXL is converted to JPEG at quality 92, keeping EXIF when present. JPG/PNG/WEBP are stored as-is.
- Placeholders are marked with `status='zalo_pc'` (the existing `status` column; no new `source` column). They are only ever upgraded, never deleted.
- Unmatched documents go to `Zalo PC - chưa rõ chat/<YYYY-MM>/` inside the archive root.
- Each source file is imported at most once, keyed by its path relative to `ZaloDownloads` (`source_rel`, primary key).
- All writes go through `zalo_archive` (atomic, never-overwrite, offline gate). A disk or offline `OSError` pauses the job and keeps the item pending. A bad file is marked `failed`, and the job continues.
- Dry-run size estimate is JXL bytes × 1.8, plus other bytes.
- Run backend tests with `.venv/bin/python -m pytest ...` from the repo root. Run electron tests with `node --test electron/zalo_bridge.test.js`. Run frontend tests with `cd frontend && npm test -- <file>`.
- No `Co-Authored-By` or Claude attribution in commits. Never stage `tests/__pycache__` or `.superpowers/`.

## File Map

| File | Change |
|---|---|
| `requirements.txt`, `backend_app.spec` | Add `pillow-jxl-plugin==1.3.8`, and its hidden imports. |
| `backend/app/services/zalo_pc_import.py` | **Create.** JXL→JPEG, scan, dry run, job tables, worker, start/stats/cancel. |
| `backend/app/services/zalo_archive.py` | Add `store_loose()`. |
| `backend/app/services/zalo_media.py` | Image kind also lists `zalo_pc` placeholders. |
| `backend/app/core/zalo.py` | `media_checksum` column; duplicate handling upgrades placeholders and fills the checksum. |
| `backend/app/core/database.py` | Create import tables in `init_db()`. |
| `backend/app/api/zalo.py` | Accept `media_checksum`; `/pc-import/*` routes. |
| `backend/app/main.py` | Resume a running import job at start-up. |
| `electron/zalo_bridge.js` (+ `zalo_bridge.test.js`) | Carry `params.checksum` as `media_checksum`. |
| `frontend/src/types/index.ts`, `services/api.ts` | Import types and calls. |
| `frontend/src/components/dashboard/ZaloPcImportModal.tsx` (+ test) | **Create.** The 4-step modal. |
| `frontend/src/components/dashboard/StorageCard.tsx` (+ test), `i18n/translations.ts` | Button and progress line. |
| `tests/test_zalo_pc_import.py` | **Create.** |

---

### Task 1: JPEG XL decoding dependency

**Files:**
- Modify: `requirements.txt`, `backend_app.spec` (`hiddenimports` list, ~line 26)
- Create: `backend/app/services/zalo_pc_import.py` (first two functions only)
- Test: `tests/test_zalo_pc_import.py`

**Interfaces:**
- Produces: `zalo_pc_import.jxl_decoder_ok() -> bool`, `zalo_pc_import.jxl_to_jpeg(data: bytes) -> bytes` (raises `ValueError` on undecodable input).

- [ ] **Step 1: Write the failing tests**

Create `tests/test_zalo_pc_import.py`:

```python
import io

import pytest
from PIL import Image

from backend.app.services import zalo_pc_import as zpi


def make_jxl(color=(200, 50, 50), size=(40, 30)) -> bytes:
    import pillow_jxl  # noqa: F401  registers the JXL format

    buf = io.BytesIO()
    Image.new("RGB", size, color).save(buf, format="JXL")
    return buf.getvalue()


def test_jxl_decoder_available():
    assert zpi.jxl_decoder_ok() is True


def test_jxl_to_jpeg_converts():
    out = zpi.jxl_to_jpeg(make_jxl())
    assert out[:3] == b"\xff\xd8\xff"
    assert Image.open(io.BytesIO(out)).size == (40, 30)


def test_jxl_to_jpeg_rejects_garbage():
    with pytest.raises(ValueError):
        zpi.jxl_to_jpeg(b"\xff\x0anot really jxl")
```

- [ ] **Step 2: Run and see it fail**

Run: `.venv/bin/python -m pytest tests/test_zalo_pc_import.py -q`
Expected: collection error, `ModuleNotFoundError: backend.app.services.zalo_pc_import`.

- [ ] **Step 3: Implement**

`requirements.txt`: add the line `pillow-jxl-plugin==1.3.8` right after `Pillow==12.3.0`. Then run `.venv/bin/pip install -r requirements.txt`.

`backend_app.spec`: add `'pillow_jxl',` and `'pillow_jxl.JpegXLImagePlugin',` to the `hiddenimports` list.

Create `backend/app/services/zalo_pc_import.py`:

```python
"""Import old photos and documents from Zalo PC's own data folder into the permanent archive
(docs/superpowers/specs/2026-11-26-zalo-pc-import-design.md). Read-only on Zalo PC's folder."""
import io
import logging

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
```

- [ ] **Step 4: Run and see it pass**

Run: `.venv/bin/python -m pytest tests/test_zalo_pc_import.py -q`
Expected: 3 passed.

- [ ] **Step 5: Check Windows wheels exist for CI (Python 3.11)**

Run:
```bash
mkdir -p /tmp/jxlwhl && .venv/bin/pip download -q pillow-jxl-plugin==1.3.8 --no-deps --only-binary=:all: --platform win_amd64 --python-version 3.11 -d /tmp/jxlwhl && ls /tmp/jxlwhl
```
Expected: a `pillow_jxl_plugin-1.3.8-cp311-...-win_amd64.whl` file. If none exists, STOP and report BLOCKED with the pip output.

- [ ] **Step 6: Commit**

```bash
git add requirements.txt backend_app.spec backend/app/services/zalo_pc_import.py tests/test_zalo_pc_import.py
git commit -m "feat(zalo-pc-import): JPEG XL to JPEG conversion with pillow-jxl-plugin"
```

---

### Task 2: Message checksum and placeholder upgrades

**Files:**
- Modify: `backend/app/core/zalo.py` (`create_zalo_tables`, `record_message` duplicate branch ~line 704-712, `record_messages_batch` duplicate branch ~line 818-827)
- Modify: `backend/app/api/zalo.py` (`MessageIn`, `OutgoingMessageIn`, `BatchMessageItemIn`: add `media_checksum: str = ""`)
- Modify: `docs/superpowers/specs/2026-11-26-zalo-pc-import-design.md` (§4 photo rule 3 and §5.3: say `status='zalo_pc'` marks placeholders, with no `source` column)
- Test: `tests/test_zalo_pc_import.py`

**Interfaces:**
- Produces:
  - column `zalo_messages.media_checksum TEXT NOT NULL DEFAULT ''`;
  - `record_message(..., media_checksum: str = "")`;
  - batch items accept `media_checksum`;
  - a duplicate of a row with `status='zalo_pc'` upgrades that row in place: `direction`, `sender_id`, `sender_name`, `msg_type`, `content`, `media_url` (when given), `created_at` (when given), `status` and `media_checksum` (when empty). It returns `updated`.

- [ ] **Step 1: Write the failing tests** (append to `tests/test_zalo_pc_import.py`)

```python
from backend.app.core import database as db
from backend.app.core import zalo as zalo_core
from backend.app.services import zalo_archive as za


@pytest.fixture
def zdb(tmp_path, monkeypatch):
    monkeypatch.setenv("DB_PATH", str(tmp_path / "pcimport.db"))
    db.init_db()
    with db.get_connection() as conn:
        conn.execute("INSERT OR REPLACE INTO zalo_sessions (id, uid, status, updated_at) VALUES (1, 'u1', 'connected', '');")
    monkeypatch.setattr(za, "wake", lambda: None)
    return tmp_path


def _placeholder(thread="t1", msg_id="7792771902352"):
    with db.get_connection() as conn:
        conn.execute(
            "INSERT OR IGNORE INTO zalo_conversations (account_uid, thread_id, thread_type, display_name, updated_at)"
            " VALUES ('u1', ?, 'user', 'Chat', '');", (thread,))
        cur = conn.execute(
            "INSERT INTO zalo_messages (account_uid, msg_id, thread_id, direction, sender_id, sender_name, msg_type,"
            " content, media_url, booking_no, status, created_at) VALUES ('u1', ?, ?, 'in', '', '', 'image', '', '',"
            " '', 'zalo_pc', '2026-01-02 03:04:05');", (msg_id, thread))
        return cur.lastrowid


def _row(mid):
    with db.get_connection() as conn:
        cur = conn.execute("SELECT * FROM zalo_messages WHERE id = ?;", (mid,))
        return dict(zip([d[0] for d in cur.description], cur.fetchone()))


def test_checksum_column_and_live_message(zdb):
    m = zalo_core.record_message(thread_id="t1", direction="in", msg_id="f1", msg_type="file", content="a.pdf",
                                 media_url="https://f.dlfl.vn/a.pdf", media_checksum="abc123")["message"]
    assert _row(m["id"])["media_checksum"] == "abc123"


def test_live_message_upgrades_placeholder(zdb):
    pid = _placeholder()
    res = zalo_core.record_message(thread_id="t1", direction="out", msg_id="7792771902352", sender_id="u1",
                                   sender_name="Tôi", msg_type="image", media_url="https://photo.zdn.vn/x.jpg",
                                   created_at="2025-12-01 10:00:00")
    assert res["message"]["id"] == pid and not res["duplicate"]
    row = _row(pid)
    assert (row["direction"], row["sender_name"], row["status"], row["created_at"]) == \
        ("out", "Tôi", "received", "2025-12-01 10:00:00")
    assert row["media_url"] == "https://photo.zdn.vn/x.jpg"


def test_batch_upgrades_placeholder_and_fills_checksum(zdb):
    pid = _placeholder()
    f = zalo_core.record_message(thread_id="t1", direction="in", msg_id="f1", msg_type="file", content="a.pdf",
                                 media_url="https://f.dlfl.vn/a.pdf")["message"]
    zalo_core.record_messages_batch([
        {"thread_id": "t1", "msg_id": "7792771902352", "direction": "in", "sender_id": "s9", "sender_name": "An",
         "msg_type": "image", "content": "", "media_url": "", "created_at": "2025-11-30 09:00:00"},
        {"thread_id": "t1", "msg_id": "f1", "direction": "in", "msg_type": "file", "content": "a.pdf",
         "media_url": "https://f.dlfl.vn/a.pdf", "media_checksum": "def456"},
    ])
    row = _row(pid)
    assert (row["sender_id"], row["status"], row["created_at"]) == ("s9", "received", "2025-11-30 09:00:00")
    assert _row(f["id"])["media_checksum"] == "def456"


def test_normal_duplicate_is_not_rewritten(zdb):
    m = zalo_core.record_message(thread_id="t1", direction="in", msg_id="n1", msg_type="text", content="gốc")["message"]
    zalo_core.record_messages_batch([{"thread_id": "t1", "msg_id": "n1", "msg_type": "text", "content": "khác"}])
    assert _row(m["id"])["content"] == "gốc"
```

- [ ] **Step 2: Run and see it fail**

Run: `.venv/bin/python -m pytest tests/test_zalo_pc_import.py -q -k "checksum or placeholder or duplicate"`
Expected: FAIL. `record_message()` gets an unexpected keyword `media_checksum`, and there is no such column.

- [ ] **Step 3: Implement**

In `create_zalo_tables` (core/zalo.py), after the `zalo_messages` table and its indexes are created, add:

```python
    if "media_checksum" not in _columns(conn, "zalo_messages"):
        # MD5 Zalo sends with a file message (params.checksum): matches Zalo PC's file\<md5> copies
        conn.execute("ALTER TABLE zalo_messages ADD COLUMN media_checksum TEXT NOT NULL DEFAULT '';")
```

Add a helper next to `_fill_missing_media`:

```python
def _upgrade_duplicate(conn: sqlite3.Connection, msg_id: str, item: dict[str, Any]) -> bool:
    """A message that arrives again: a Zalo PC placeholder (status 'zalo_pc') takes the real message's fields, and an
    empty media_checksum is filled. Returns True when the row changed."""
    uid = _active_uid(conn)
    changed = 0
    checksum = str(item.get("media_checksum") or "")
    if checksum:
        changed += conn.execute(
            "UPDATE zalo_messages SET media_checksum = ? WHERE account_uid = ? AND msg_id = ? AND media_checksum = '';",
            (checksum, uid, msg_id),
        ).rowcount
    changed += conn.execute(
        """
        UPDATE zalo_messages
        SET direction = ?, sender_id = ?, sender_name = ?, msg_type = ?, content = ?,
            media_url = CASE WHEN ? != '' THEN ? ELSE media_url END,
            created_at = CASE WHEN ? != '' THEN ? ELSE created_at END,
            status = ?
        WHERE account_uid = ? AND msg_id = ? AND status = 'zalo_pc';
        """,
        (
            str(item.get("direction") or "in"), str(item.get("sender_id") or ""), str(item.get("sender_name") or ""),
            str(item.get("msg_type") or "text"), str(item.get("content") or ""),
            str(item.get("media_url") or ""), str(item.get("media_url") or ""),
            str(item.get("created_at") or ""), str(item.get("created_at") or ""),
            "sent" if item.get("direction") == "out" else "received",
            uid, msg_id,
        ),
    ).rowcount
    return changed > 0
```

In `record_message`:
- add the parameter `media_checksum: str = ""`;
- include `media_checksum` in the INSERT column list and values;
- in the `if dup:` branch, before the existing media check, add:

```python
                if _upgrade_duplicate(conn, msg_id, {
                    "direction": direction, "sender_id": sender_id, "sender_name": sender_name, "msg_type": msg_type,
                    "content": content, "media_url": media_url, "created_at": created_at or "",
                    "media_checksum": media_checksum,
                }):
                    dup = _rows(conn, "SELECT * FROM zalo_messages WHERE account_uid = ? AND msg_id = ?;", (uid, msg_id))
                    return {"message": dup[0], "duplicate": False, "updated": True, "conversation": get_conversation(thread_id)}
```

In `record_messages_batch`:
- in the `if dup:` branch, call `_upgrade_duplicate(conn, str(msg_id), item)` before `_fill_missing_media(...)`, then `continue` as today;
- include `media_checksum` (`str(item.get("media_checksum") or "")`) in its INSERT.

In `api/zalo.py`, add `media_checksum: str = ""` to `MessageIn`, `OutgoingMessageIn` and `BatchMessageItemIn`. They are passed through `model_dump()` already.

Update the spec text as listed under **Files**.

- [ ] **Step 4: Run and see it pass, plus existing Zalo tests**

Run: `.venv/bin/python -m pytest tests/test_zalo_pc_import.py tests/test_zalo_archive.py tests/test_zalo_media_list.py tests/test_api.py -q`
Expected: all pass.

- [ ] **Step 5: Commit**

```bash
git add backend/app/core/zalo.py backend/app/api/zalo.py tests/test_zalo_pc_import.py docs/superpowers/specs/2026-11-26-zalo-pc-import-design.md
git commit -m "feat(zalo): store file checksums and let a real message upgrade a Zalo PC placeholder"
```

---

### Task 3: Bridge carries the file checksum

**Files:**
- Modify: `electron/zalo_bridge.js` (`parseObjectPayload` ~line 53, `parseSyncedMessage` ~line 95, `parseIncomingMessage` ~line 163, phone-sync batch push ~line 607, `module.exports` line ~970)
- Create: `electron/zalo_bridge.test.js`

**Interfaces:**
- Produces:
  - `parseObjectPayload(...)` returns `checksum` (string, '' when absent);
  - `parseSyncedMessage` returns `checksum`;
  - `parseIncomingMessage` returns `media_checksum`;
  - phone-sync batch items include `media_checksum`;
  - `module.exports._test = { parseObjectPayload, parseSyncedMessage, parseIncomingMessage }`.

- [ ] **Step 1: Write the failing test**

Create `electron/zalo_bridge.test.js`:

```js
const test = require('node:test');
const assert = require('node:assert/strict');
const { _test } = require('./zalo_bridge');

const fileObj = {
  href: 'https://f9-zpc.dlfl.vn/x/EIR.pdf',
  title: 'EIR.pdf',
  params: JSON.stringify({ fileSize: '1234', checksum: '018acc46d329d68ea78909ec8c3ae2c6' }),
};

test('file payload carries the checksum', () => {
  const r = _test.parseObjectPayload(fileObj, 'share.file');
  assert.equal(r.msgType, 'file');
  assert.equal(r.checksum, '018acc46d329d68ea78909ec8c3ae2c6');
});

test('photo payload has an empty checksum', () => {
  const r = _test.parseObjectPayload({ href: 'https://photo.zdn.vn/a.jpg' }, 'chat.photo');
  assert.equal(r.checksum, '');
});

test('synced and incoming messages pass the checksum on', () => {
  const synced = _test.parseSyncedMessage({ msgType: 'share.file', content: JSON.stringify(fileObj) });
  assert.equal(synced.checksum, '018acc46d329d68ea78909ec8c3ae2c6');
  const incoming = _test.parseIncomingMessage({ threadId: 't1', data: { msgId: '1', msgType: 'share.file', content: fileObj, ts: '1700000000000' } });
  assert.equal(incoming.media_checksum, '018acc46d329d68ea78909ec8c3ae2c6');
});
```

- [ ] **Step 2: Run and see it fail**

Run: `node --test electron/zalo_bridge.test.js`
Expected: FAIL with `Cannot read properties of undefined (reading 'parseObjectPayload')`.

If requiring `zalo_bridge.js` throws because a top-level `require` (e.g. `electron` or `zca-js`) is unavailable under plain Node, move the three pure parse functions and their helpers (`safeJsonParse`, `isImageUrlOrExt`, `stickerToken`, `formatTs` if used) into a new `electron/zalo_parse.js`. Export them there, `require` them back in `zalo_bridge.js`, and point the test at `./zalo_parse`. Report this in your notes.

- [ ] **Step 3: Implement**

`parseObjectPayload`: compute `const checksum = String(params?.checksum || obj.checksum || '');` and add `checksum` to every returned object. Use `''` for the text-only return.

`parseSyncedMessage`: track `let checksum = '';`, set it from `parsedAtt.checksum` or `parsedObj.checksum` when present, and return `{ msgType, content, mediaUrl, checksum }`.

`parseIncomingMessage`: track `checksum` from `objRes.checksum` in both object branches, and add `media_checksum: checksum` to the returned object.

Phone-sync batch push (`syncMessagesFromPhone`): add `media_checksum: parsed.checksum,`.

At the bottom: `module.exports = { createZaloBridge, _test: { parseObjectPayload, parseSyncedMessage, parseIncomingMessage } };`

- [ ] **Step 4: Run and see it pass, plus all electron tests**

Run: `node --test electron/zalo_bridge.test.js && npm run test:electron`
Expected: all pass.

- [ ] **Step 5: Commit**

```bash
git add electron/zalo_bridge.js electron/zalo_bridge.test.js
git commit -m "feat(zalo-bridge): send the file checksum Zalo provides with each file message"
```
Add `electron/zalo_parse.js` to the commit if Step 2 needed it.

---

### Task 4: Archive `store_loose` and placeholder photos in the panel

**Files:**
- Modify: `backend/app/services/zalo_archive.py` (add `store_loose` next to `store_bytes`)
- Modify: `backend/app/services/zalo_media.py` (`_KIND_SQL["image"]`)
- Test: `tests/test_zalo_pc_import.py`

**Interfaces:**
- Consumes: archive internals `_io_lock`, `archive_root()`, `_write_part(root, key, chunks)`, `_place(part, root, rel, sha)`, `safe_name`, `guess_ext`.
- Produces:
  - `zalo_archive.store_loose(rel_dir: str, name: str, data: bytes) -> str` returns the rel path. It writes with the same atomic, no-clobber path, records no row, and raises OSError when the archive is offline.
  - In `zalo_media`, the image kind also lists `status='zalo_pc'` placeholders.

- [ ] **Step 1: Write the failing tests** (append)

```python
from backend.app.services import zalo_media as zm

JPEG = b"\xff\xd8\xff\xe0" + b"x" * 50 + b"\xff\xd9"


def test_store_loose_writes_without_a_row(zdb):
    rel = za.store_loose("Zalo PC - chưa rõ chat/2026-01", "2026-01-02 03-04-05 018acc46.pdf", b"%PDF-1.3 doc")
    assert rel == "Zalo PC - chưa rõ chat/2026-01/2026-01-02 03-04-05 018acc46.pdf"
    assert (za.archive_root() / rel).read_bytes() == b"%PDF-1.3 doc"
    rel2 = za.store_loose("Zalo PC - chưa rõ chat/2026-01", "2026-01-02 03-04-05 018acc46.pdf", b"%PDF-1.3 doc")
    assert rel2 == rel  # same bytes reuse the file


def test_placeholder_photo_listed_in_panel(zdb):
    pid = _placeholder()
    za.store_bytes(pid, JPEG)
    items = zm.list_media("t1", "image")["items"]
    assert [i["id"] for i in items] == [pid] and items[0]["archive_status"] == "saved"
```

- [ ] **Step 2: Run and see it fail**

Run: `.venv/bin/python -m pytest tests/test_zalo_pc_import.py -q -k "store_loose or placeholder_photo"`
Expected: FAIL with `AttributeError: store_loose`, and an empty image list.

- [ ] **Step 3: Implement**

In `zalo_archive.py`, after `store_bytes`:

```python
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
        part, sha, _size, _head = _write_part(root, key, [data])
        try:
            return _place(part, root, f"{rel_dir}/{clean}", sha)
        except BaseException:
            part.unlink(missing_ok=True)
            raise
```

`_write_part` builds its part name from its second argument. If it requires an `int`, adapt `key` to what it accepts, keep it unique per target, and say so in the report.

In `zalo_media.py`, change the image entry of `_KIND_SQL` to:

```python
    "image": (f"m.msg_type = 'image' AND ({_ON_FILE_HOST} OR m.status = 'zalo_pc')", _FILE_HOST_LIKES),
```

- [ ] **Step 4: Run and see it pass**

Run: `.venv/bin/python -m pytest tests/test_zalo_pc_import.py tests/test_zalo_media_list.py tests/test_zalo_archive.py -q`
Expected: all pass.

- [ ] **Step 5: Commit**

```bash
git add backend/app/services/zalo_archive.py backend/app/services/zalo_media.py tests/test_zalo_pc_import.py
git commit -m "feat(zalo-archive): store files with no message; show Zalo PC placeholders in the panel"
```

---

### Task 5: Scan and dry run

**Files:**
- Modify: `backend/app/services/zalo_pc_import.py`
- Modify: `backend/app/core/database.py` (`init_db()`: call `create_import_tables`, right after `create_archive_tables`)
- Test: `tests/test_zalo_pc_import.py`

**Interfaces:**
- Produces:
  - `create_import_tables(conn)`;
  - `find_downloads(root: str, uid: str) -> Path` (ValueError with a Vietnamese message);
  - `scan(root: str) -> dict`;
  - `dry_run(root: str, folders: list[str], include_documents: bool) -> dict`;
  - `PHOTO_RE`.
- `scan` returns:
  ```
  {"downloads": str, "account_uid": str, "decoder_ok": bool, "other_accounts": [str],
   "chats": [{"folder", "thread_id", "is_group", "name", "known", "photos", "bytes", "saved"}],
   "documents": {"count", "bytes"}}
  ```
  Chats are sorted by `bytes` descending.
- `dry_run` returns:
  ```
  {"photos": n, "matched": n, "already_saved": n, "placeholders": n, "documents": n, "documents_matched": n,
   "documents_unmatched": n, "need_bytes": n, "free_bytes": n|None}
  ```

- [ ] **Step 1: Write the failing tests** (append)

```python
import json
import os


def make_zalo_pc(tmp_path, uid="u1"):
    """A fake D:\\Zalo Data with two chats and two documents."""
    root = tmp_path / "Zalo Data"
    dl = root / "media" / uid / "ZaloDownloads"
    g = dl / "picture" / "1017308797658031355_group"
    u = dl / "picture" / "t1"
    for d in (g, u, dl / "file", dl / "fileNoise", root / "message" / "Database"):
        d.mkdir(parents=True, exist_ok=True)
    jxl = make_jxl()
    (g / "z7792771902352_bb3fe290ade26476947ab36c9ca9d186.jxl").write_bytes(jxl)
    (g / "z7916471037736_401937c27b23d8181354af9e9a1d667a.jxl").write_bytes(jxl)
    (u / "z1111111111111_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.jpg").write_bytes(JPEG)
    (u / "notes.txt").write_text("ignore me")
    pdf = b"%PDF-1.3\n" + b"y" * 40
    import hashlib
    md5 = hashlib.md5(pdf).hexdigest()
    (dl / "file" / md5).write_bytes(pdf)
    (dl / "file" / "0" * 32).write_bytes(b"RIFF\x00\x00\x00\x00WEBPVP8 rest")
    (dl / "picture" / ".rescache").write_text(json.dumps({"_version_": 1, "data": {
        "1017308797658031355_group": [1, 2 * len(jxl)], "t1": [1, len(JPEG)]}}))
    (g / ".rescache").write_text(json.dumps({"_version_": 1, "data": {
        p.name: [0, p.stat().st_size] for p in g.iterdir() if p.suffix == ".jxl"}}))
    (dl / "file" / ".rescache").write_text(json.dumps({"_version_": 1, "count": 2, "data": {md5: [0, len(pdf)]}}))
    return root, dl, md5


def test_find_downloads_accepts_root_or_inside(zdb):
    root, dl, _ = make_zalo_pc(zdb)
    assert zpi.find_downloads(str(root), "u1") == dl
    assert zpi.find_downloads(str(dl / "picture"), "u1") == dl
    with pytest.raises(ValueError, match="u1"):
        zpi.find_downloads(str(root), "u1x")


def test_scan_lists_chats_and_documents(zdb):
    root, dl, _ = make_zalo_pc(zdb)
    zalo_core.record_message(thread_id="t1", direction="in", display_name="Mạnh hùng", msg_type="text", content="hi")
    s = zpi.scan(str(root))
    assert s["account_uid"] == "u1" and s["decoder_ok"] is True
    chats = {c["thread_id"]: c for c in s["chats"]}
    assert chats["1017308797658031355"]["is_group"] is True and chats["1017308797658031355"]["photos"] == 2
    assert chats["1017308797658031355"]["known"] is False
    assert chats["t1"]["name"] == "Mạnh hùng" and chats["t1"]["known"] is True and chats["t1"]["photos"] == 1
    assert s["documents"]["count"] == 2  # counted from the folder: the .rescache may be stale


def test_scan_refuses_without_session(zdb):
    root, _, _ = make_zalo_pc(zdb)
    with db.get_connection() as conn:
        conn.execute("UPDATE zalo_sessions SET uid = '' WHERE id = 1;")
    with pytest.raises(ValueError, match="Zalo"):
        zpi.scan(str(root))


def test_scan_reports_other_accounts(zdb):
    root, _, _ = make_zalo_pc(zdb, uid="u2")
    with pytest.raises(ValueError) as e:
        zpi.scan(str(root))
    assert "u2" in str(e.value)


def test_dry_run_counts(zdb):
    root, dl, md5 = make_zalo_pc(zdb)
    zalo_core.record_message(thread_id="1017308797658031355", thread_type="group", direction="in",
                             msg_id="7792771902352", msg_type="image", media_url="https://photo.zdn.vn/gone.jpg")
    zalo_core.record_message(thread_id="t1", direction="in", msg_id="f1", msg_type="file", content="EIR.pdf",
                             media_url="https://f.dlfl.vn/EIR.pdf", media_checksum=md5)
    r = zpi.dry_run(str(root), ["1017308797658031355_group", "t1"], include_documents=True)
    assert (r["photos"], r["matched"], r["already_saved"], r["placeholders"]) == (3, 1, 0, 2)
    assert (r["documents"], r["documents_matched"], r["documents_unmatched"]) == (2, 1, 1)
    assert r["need_bytes"] > 0 and r["free_bytes"] is not None
```

- [ ] **Step 2: Run and see it fail**

Run: `.venv/bin/python -m pytest tests/test_zalo_pc_import.py -q -k "find_downloads or scan or dry_run"`
Expected: FAIL with `AttributeError: find_downloads`.

- [ ] **Step 3: Implement** (append to `zalo_pc_import.py`; extend the imports at the top)

```python
import json
import os
import re
import shutil
from pathlib import Path
from typing import Any, Optional

from backend.app.core import database as db

PHOTO_RE = re.compile(r"^z(\d+)_[0-9a-fA-F]+\.(jxl|jpg|jpeg|png|webp)$", re.IGNORECASE)
MD5_RE = re.compile(r"^[0-9a-f]{32}$")
JXL_GROWTH = 1.8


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
    conn.execute("""
        CREATE TABLE IF NOT EXISTS zalo_pc_import_items (
            source_rel TEXT PRIMARY KEY,
            job_id INTEGER NOT NULL,
            kind TEXT NOT NULL,
            thread_id TEXT NOT NULL DEFAULT '',
            thread_type TEXT NOT NULL DEFAULT 'user',
            msg_id TEXT NOT NULL DEFAULT '',
            size INTEGER NOT NULL DEFAULT 0,
            status TEXT NOT NULL,
            message_id INTEGER,
            error TEXT NOT NULL DEFAULT ''
        );
    """)
    conn.execute("CREATE INDEX IF NOT EXISTS ix_zpi_items_job ON zalo_pc_import_items(job_id, status);")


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
    except (OSError, ValueError, KeyError, TypeError, IndexError):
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
                if d.is_dir():
                    sizes[d.name] = sum(s for _, _, s in _photos(d))
        except OSError:
            pass
    chats = []
    with db.get_connection() as conn:
        for folder, size in sizes.items():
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
            sums = {str(x[0]) for x in conn.execute(
                "SELECT media_checksum FROM zalo_messages WHERE account_uid = ? AND media_checksum != '';", (uid,))}
            for md5, size in _documents(dl):
                r["documents"] += 1
                r["documents_matched" if md5 in sums else "documents_unmatched"] += 1
                r["need_bytes"] += size
    return r
```

`database.py`, `init_db()`, right after the archive tables:

```python
        from backend.app.services.zalo_pc_import import create_import_tables
        create_import_tables(conn)
```

- [ ] **Step 4: Run and see it pass**

Run: `.venv/bin/python -m pytest tests/test_zalo_pc_import.py -q`
Expected: all pass.

- [ ] **Step 5: Commit**

```bash
git add backend/app/services/zalo_pc_import.py backend/app/core/database.py tests/test_zalo_pc_import.py
git commit -m "feat(zalo-pc-import): scan Zalo PC's folder and dry-run an import"
```

---

### Task 6: Import job, worker, API and resume

**Files:**
- Modify: `backend/app/services/zalo_pc_import.py`
- Modify: `backend/app/api/zalo.py` (routes), `backend/app/main.py` (`lifespan`: `zalo_pc_import.resume()`)
- Test: `tests/test_zalo_pc_import.py`

**Interfaces:**
- Consumes: Tasks 1, 2, 4 and 5; `zalo_archive.store_bytes(message_id, data, file_name="")`, `zalo_archive.store_loose(rel_dir, name, data)`, `zalo_archive.guess_ext(name, head, url)`; `backend.app.core.timezone.VN_TZ`, `DATETIME_FMT`.
- Produces:
  - `start(root, folders, include_documents) -> dict` (ValueError when a job is running or the input is bad);
  - `run_pending(limit: int = 50) -> int`, which processes items synchronously and is used by the worker and by tests;
  - `stats() -> dict` with `{"state", "job_id", "total", "done", "counts": {status: n}, "current", "error"}`;
  - `cancel()`;
  - `resume()`;
  - `wake()`;
  - item statuses `pending`, `saved`, `skipped_existing`, `placeholder_saved`, `loose_saved`, `failed`;
  - job states `running`, `paused`, `done`, `cancelled`, `failed`.
- Routes, with request bodies `{root}`, `{root, folders, include_documents}`; a ValueError becomes 400:
  - `POST /zalo/pc-import/scan`
  - `POST /zalo/pc-import/dry-run`
  - `POST /zalo/pc-import/start`
  - `GET /zalo/pc-import`
  - `POST /zalo/pc-import/cancel`

- [ ] **Step 1: Write the failing tests** (append)

```python
@pytest.fixture
def no_worker(monkeypatch):
    monkeypatch.setattr(zpi, "wake", lambda: None)


def _items():
    with db.get_connection() as conn:
        return {r[0]: r[1] for r in conn.execute("SELECT source_rel, status FROM zalo_pc_import_items;")}


def test_import_matched_placeholder_and_documents(zdb, no_worker):
    root, dl, md5 = make_zalo_pc(zdb)
    m = zalo_core.record_message(thread_id="1017308797658031355", thread_type="group", direction="in",
                                 msg_id="7792771902352", msg_type="image", media_url="https://photo.zdn.vn/gone.jpg")["message"]
    f = zalo_core.record_message(thread_id="t1", direction="in", msg_id="f1", msg_type="file", content="EIR.pdf",
                                 media_url="https://f.dlfl.vn/EIR.pdf", media_checksum=md5)["message"]
    zpi.start(str(root), ["1017308797658031355_group", "t1"], include_documents=True)
    assert zpi.run_pending(100) == 5
    st = zpi.stats()
    assert st["state"] == "done" and st["counts"] == {"saved": 2, "placeholder_saved": 2, "loose_saved": 1}
    p = za.local_path(m["id"])
    assert p.suffix == ".jpg" and p.read_bytes()[:3] == b"\xff\xd8\xff"
    assert za.local_path(f["id"]).read_bytes().startswith(b"%PDF")
    placeholders = zm.list_media("1017308797658031355", "image")["items"]
    assert len(placeholders) == 2 and all(i["archive_status"] == "saved" for i in placeholders)
    loose = list((za.archive_root() / "Zalo PC - chưa rõ chat").rglob("*.webp"))
    assert len(loose) == 1
    assert not any(p.suffix == ".part" for p in za.archive_root().rglob("*"))


def test_reimport_never_duplicates(zdb, no_worker):
    root, _, _ = make_zalo_pc(zdb)
    zpi.start(str(root), ["t1"], include_documents=False)
    zpi.run_pending(100)
    files_before = sorted(p for p in za.archive_root().rglob("*") if p.is_file() and ".incoming" not in p.parts)
    zpi.start(str(root), ["t1"], include_documents=False)
    assert zpi.run_pending(100) == 0
    files_after = sorted(p for p in za.archive_root().rglob("*") if p.is_file() and ".incoming" not in p.parts)
    assert files_after == files_before


def test_placeholder_upgraded_by_later_sync_keeps_file(zdb, no_worker):
    root, _, _ = make_zalo_pc(zdb)
    zpi.start(str(root), ["t1"], include_documents=False)
    zpi.run_pending(100)
    zalo_core.record_messages_batch([{"thread_id": "t1", "msg_id": "1111111111111", "direction": "in",
                                      "sender_id": "s1", "sender_name": "An", "msg_type": "image",
                                      "media_url": "https://photo.zdn.vn/old.jpg", "created_at": "2025-10-01 08:00:00"}])
    with db.get_connection() as conn:
        mid, status, name = conn.execute(
            "SELECT id, status, sender_name FROM zalo_messages WHERE msg_id = '1111111111111';").fetchone()
    assert (status, name) == ("received", "An")
    assert za.local_path(mid) is not None


def test_bad_photo_fails_alone(zdb, no_worker):
    root, dl, _ = make_zalo_pc(zdb)
    bad = dl / "picture" / "t1" / "z2222222222222_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb.jxl"
    bad.write_bytes(b"\xff\x0abroken")
    zpi.start(str(root), ["t1"], include_documents=False)
    zpi.run_pending(100)
    items = _items()
    assert items["picture/t1/z2222222222222_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb.jxl"] == "failed"
    assert items["picture/t1/z1111111111111_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.jpg"] == "placeholder_saved"


def test_archive_offline_pauses_and_keeps_pending(zdb, no_worker, monkeypatch):
    root, _, _ = make_zalo_pc(zdb)
    zpi.start(str(root), ["t1"], include_documents=False)

    def offline(*a, **k):
        raise OSError("archive root unavailable")

    monkeypatch.setattr(za, "store_bytes", offline)
    zpi.run_pending(100)
    assert zpi.stats()["state"] == "paused"
    assert set(_items().values()) == {"pending"}


def test_cancel_and_routes(zdb, no_worker):
    root, _, _ = make_zalo_pc(zdb)
    from fastapi.testclient import TestClient
    from backend.app.main import app
    client = TestClient(app)
    assert client.post("/api/v1/zalo/pc-import/scan", json={"root": str(root)}).json()["account_uid"] == "u1"
    assert client.post("/api/v1/zalo/pc-import/scan", json={"root": str(zdb / "nope")}).status_code == 400
    dr = client.post("/api/v1/zalo/pc-import/dry-run", json={"root": str(root), "folders": ["t1"], "include_documents": False})
    assert dr.json()["photos"] == 1
    assert client.post("/api/v1/zalo/pc-import/start", json={"root": str(root), "folders": ["t1"], "include_documents": False}).status_code == 200
    assert client.post("/api/v1/zalo/pc-import/start", json={"root": str(root), "folders": ["t1"], "include_documents": False}).status_code == 400
    client.post("/api/v1/zalo/pc-import/cancel")
    assert client.get("/api/v1/zalo/pc-import").json()["state"] == "cancelled"
    assert zpi.run_pending(100) == 0


def test_resume_marks_running_job_for_the_worker(zdb, no_worker):
    root, _, _ = make_zalo_pc(zdb)
    zpi.start(str(root), ["t1"], include_documents=False)
    zpi.resume()  # as at app start: the job is still running, items pending
    assert zpi.stats()["state"] == "running" and zpi.run_pending(100) == 1
```

- [ ] **Step 2: Run and see it fail**

Run: `.venv/bin/python -m pytest tests/test_zalo_pc_import.py -q -k "import_ or reimport or upgraded or bad_photo or offline or cancel or resume"`
Expected: FAIL with `AttributeError: start`.

- [ ] **Step 3: Implement** (append to `zalo_pc_import.py`; add `import threading, time` and `from datetime import datetime` at the top)

```python
LOOSE_DIR = "Zalo PC - chưa rõ chat"
PAUSE_SECONDS = 0.02
RETRY_PAUSED_SECONDS = 300

_wake_event = threading.Event()
_worker: Optional[threading.Thread] = None
_worker_lock = threading.Lock()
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
    dl = find_downloads(root, uid)
    if not folders and not include_documents:
        raise ValueError("Chưa chọn chat hay tài liệu nào để nhập")
    with db.get_connection() as conn:
        if _job(conn):
            raise ValueError("Đang có một lần nhập chạy — chờ xong hoặc huỷ trước")
        now = _now()
        job_id = conn.execute(
            "INSERT INTO zalo_pc_import_jobs (root, account_uid, state, created_at, updated_at) VALUES (?, ?, 'running', ?, ?);",
            (str(dl), uid, now, now),
        ).lastrowid
        rows = []
        for folder in folders:
            thread_id, is_group = _thread_of(folder)
            for name, mid, size in _photos(dl / "picture" / folder):
                rows.append((f"picture/{folder}/{name}", job_id, "photo", thread_id, "group" if is_group else "user", mid, size))
        if include_documents:
            for md5, size in _documents(dl):
                rows.append((f"file/{md5}", job_id, "document", "", "user", "", size))
        conn.executemany(
            "INSERT OR IGNORE INTO zalo_pc_import_items (source_rel, job_id, kind, thread_id, thread_type, msg_id, size, status)"
            " VALUES (?, ?, ?, ?, ?, ?, ?, 'pending');", rows)
        # Items a past job left pending or failed join this job; anything already imported stays as it is.
        conn.executemany(
            "UPDATE zalo_pc_import_items SET job_id = ?, status = 'pending', error = '' WHERE source_rel = ? AND status IN ('pending', 'failed');",
            [(job_id, r[0]) for r in rows])
    wake()
    return stats()


def _mtime_vn(path: Path) -> str:
    from backend.app.core.timezone import DATETIME_FMT, VN_TZ
    try:
        return datetime.fromtimestamp(path.stat().st_mtime, VN_TZ).strftime(DATETIME_FMT)
    except OSError:
        return _now()


def _message_for(conn, uid: str, thread_id: str, msg_id: str) -> Optional[int]:
    row = conn.execute("SELECT id FROM zalo_messages WHERE account_uid = ? AND thread_id = ? AND msg_id = ?;",
                       (uid, thread_id, msg_id)).fetchone()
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
    """(new status, message id). ValueError = this file is bad (item fails); OSError = archive/disk (job pauses)."""
    from backend.app.services import zalo_archive

    src = dl / item["source_rel"]
    with open(src, "rb") as f:  # read-only; Zalo PC may have it open
        data = f.read()
    if item["kind"] == "photo":
        if src.suffix.lower() == ".jxl":
            data = jxl_to_jpeg(data)
        with db.get_connection() as conn:
            mid = _message_for(conn, uid, item["thread_id"], item["msg_id"])
            if mid is not None and _is_saved(conn, mid):
                return "skipped_existing", mid
            created = mid is None
            if created:
                mid = _placeholder(conn, uid, item["thread_id"], item["thread_type"], item["msg_id"], _mtime_vn(src))
        zalo_archive.store_bytes(mid, data)
        return ("placeholder_saved" if created else "saved"), mid
    md5 = src.name
    with db.get_connection() as conn:
        row = conn.execute("SELECT id, content FROM zalo_messages WHERE account_uid = ? AND media_checksum = ? LIMIT 1;",
                           (uid, md5)).fetchone()
    if row:
        if _is_saved_conn(int(row[0])):
            return "skipped_existing", int(row[0])
        zalo_archive.store_bytes(int(row[0]), data, str(row[1] or ""))
        return "saved", int(row[0])
    stamp = _mtime_vn(src)
    ext = zalo_archive.guess_ext("", data[:64], "")
    name = f"{stamp.replace(':', '-')} {md5[:8]}{ext}"
    zalo_archive.store_loose(f"{LOOSE_DIR}/{stamp[:7]}", name, data)
    return "loose_saved", None


def _is_saved_conn(message_id: int) -> bool:
    with db.get_connection() as conn:
        return _is_saved(conn, message_id)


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
        except (ValueError, FileNotFoundError) as e:
            status, mid, error = "failed", None, str(e)
        except OSError as e:  # archive offline / disk full: keep the item pending, pause the job
            with db.get_connection() as conn:
                _set_job(conn, job["id"], "paused", f"Tạm dừng: {e}")
            logger.warning(f"Zalo PC import paused: {e}")
            return handled
        with db.get_connection() as conn:
            conn.execute("UPDATE zalo_pc_import_items SET status = ?, message_id = ?, error = ? WHERE source_rel = ?;",
                         (status, mid, error[:300], item["source_rel"]))
        handled += 1
        if PAUSE_SECONDS:
            time.sleep(PAUSE_SECONDS)
    with db.get_connection() as conn:
        left = conn.execute("SELECT 1 FROM zalo_pc_import_items WHERE job_id = ? AND status = 'pending' LIMIT 1;",
                            (job["id"],)).fetchone()
        if not left:
            _set_job(conn, job["id"], "done")
    return handled


def stats() -> dict:
    with db.get_connection() as conn:
        cur = conn.execute("SELECT * FROM zalo_pc_import_jobs ORDER BY id DESC LIMIT 1;")
        row = cur.fetchone()
        if not row:
            return {"state": "idle", "job_id": None, "total": 0, "done": 0, "counts": {}, "current": "", "error": ""}
        job = dict(zip([d[0] for d in cur.description], row))
        counts = {s: n for s, n in conn.execute(
            "SELECT status, COUNT(*) FROM zalo_pc_import_items WHERE job_id = ? GROUP BY status;", (job["id"],))}
    total = sum(counts.values())
    pending = counts.pop("pending", 0)
    return {"state": job["state"], "job_id": job["id"], "total": total, "done": total - pending, "counts": counts,
            "current": _current["label"] if job["state"] == "running" else "", "error": job["error"]}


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
                    _set_job(conn, job["id"], "running")
                    continue
        except Exception:
            logger.exception("Zalo PC import round failed")
        _wake_event.wait(RETRY_PAUSED_SECONDS)
        _wake_event.clear()
```

Simplify while implementing: `_is_saved_conn` duplicates `_is_saved`, so fold it into one connection-taking path. Keep the behaviour.

`api/zalo.py` (import `zalo_pc_import` in the services import line):

```python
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
```

`main.py` `lifespan`, after `zalo_archive.wake()`:

```python
    from backend.app.services import zalo_pc_import
    zalo_pc_import.resume()
```

- [ ] **Step 4: Run and see it pass, then the full backend suite**

Run: `.venv/bin/python -m pytest tests/test_zalo_pc_import.py -q && .venv/bin/python -m pytest -q`
Expected: all pass.

- [ ] **Step 5: Commit**

```bash
git add backend/app/services/zalo_pc_import.py backend/app/api/zalo.py backend/app/main.py tests/test_zalo_pc_import.py
git commit -m "feat(zalo-pc-import): resumable background import of Zalo PC photos and documents"
```

---

### Task 7: Import modal and storage card entry

**Files:**
- Modify: `frontend/src/types/index.ts`, `frontend/src/services/api.ts` (next to the archive calls), `frontend/src/i18n/translations.ts` (vi + en `dashboard.storage`)
- Create: `frontend/src/components/dashboard/ZaloPcImportModal.tsx`, `ZaloPcImportModal.test.tsx`
- Modify: `frontend/src/components/dashboard/StorageCard.tsx` (+ `StorageCard.test.tsx` api mock)

**Interfaces:**
- Consumes: the Task 6 routes.
- Produces: types `ZaloPcScan`, `ZaloPcChat`, `ZaloPcDryRun`, `ZaloPcImportStats`; API calls `scanZaloPcApi(root)`, `dryRunZaloPcApi(root, folders, include_documents)`, `startZaloPcImportApi(...)`, `getZaloPcImportApi()`, `cancelZaloPcImportApi()`.

- [ ] **Step 1: Types and API** (`types/index.ts`, `services/api.ts`)

```ts
export interface ZaloPcChat {
  folder: string; thread_id: string; is_group: boolean; name: string; known: boolean;
  photos: number; bytes: number; saved: number;
}
export interface ZaloPcScan {
  downloads: string; account_uid: string; decoder_ok: boolean; other_accounts: string[];
  chats: ZaloPcChat[]; documents: { count: number; bytes: number };
}
export interface ZaloPcDryRun {
  photos: number; matched: number; already_saved: number; placeholders: number;
  documents: number; documents_matched: number; documents_unmatched: number;
  need_bytes: number; free_bytes: number | null;
}
export interface ZaloPcImportStats {
  state: 'idle' | 'running' | 'paused' | 'done' | 'cancelled' | 'failed';
  job_id: number | null; total: number; done: number; counts: Record<string, number>; current: string; error: string;
}
```

```ts
export const scanZaloPcApi = async (root: string): Promise<import('../types').ZaloPcScan> =>
  (await apiClient.post('/zalo/pc-import/scan', { root }, { timeout: LONG_TIMEOUT })).data;
export const dryRunZaloPcApi = async (root: string, folders: string[], include_documents: boolean): Promise<import('../types').ZaloPcDryRun> =>
  (await apiClient.post('/zalo/pc-import/dry-run', { root, folders, include_documents }, { timeout: LONG_TIMEOUT })).data;
export const startZaloPcImportApi = async (root: string, folders: string[], include_documents: boolean): Promise<import('../types').ZaloPcImportStats> =>
  (await apiClient.post('/zalo/pc-import/start', { root, folders, include_documents }, { timeout: LONG_TIMEOUT })).data;
export const getZaloPcImportApi = async (): Promise<import('../types').ZaloPcImportStats> =>
  (await apiClient.get('/zalo/pc-import')).data;
export const cancelZaloPcImportApi = async (): Promise<import('../types').ZaloPcImportStats> =>
  (await apiClient.post('/zalo/pc-import/cancel')).data;
```

- [ ] **Step 2: Write the failing modal test** (`ZaloPcImportModal.test.tsx`)

Mock `../../services/api` (the 5 calls), `../../context/AppContext` (`useApp: () => ({ t: translations.vi, addToast })`), and `./StorageCard` (`sizeText`). Set `window.electronAPI = { selectFolder: vi.fn().mockResolvedValue('D:\\Zalo Data'), platform: 'win32' }`.

Tests:
1. **Pick and scan.** Clicking "Chọn thư mục Zalo PC" calls `selectFolder` then `scanZaloPcApi('D:\\Zalo Data')`. The chat list then shows each chat's name, photo count and a "Nhóm" badge for a group.
2. **Selection total.** Ticking two chats shows the sum of their sizes. "Tài liệu (N file)" is its own checkbox.
3. **Dry run.** "Kiểm tra" calls `dryRunZaloPcApi` with the selected folders, then shows matched, placeholder and need-vs-free figures. When `need_bytes > free_bytes`, "Nhập" is disabled and the not-enough-space text is shown.
4. **Start and progress.** "Nhập" calls `startZaloPcImportApi`. Polling `getZaloPcImportApi` shows `done/total`. "Huỷ" calls `cancelZaloPcImportApi`.
5. **Scan errors.** When the scan rejects with `{response:{data:{detail:'Thư mục Zalo PC này không có dữ liệu của tài khoản đang kết nối'}}}`, the detail text is shown.
6. **Decoder missing.** When `decoder_ok` is false, a warning says photos can't be converted, and only documents can be selected.

- [ ] **Step 3: Run and see it fail**

Run: `cd frontend && npm test -- src/components/dashboard/ZaloPcImportModal.test.tsx`
Expected: FAIL (module not found).

- [ ] **Step 4: Implement `ZaloPcImportModal.tsx`**

Props: `{ open: boolean; onClose: () => void; onStarted: () => void }`. State machine: `pick` → `choose` → `check` → `run`.

- **pick.**
  - Button "Chọn thư mục Zalo PC" opens `window.electronAPI.selectFolder(lastRoot || 'D:\\Zalo Data')`, then calls `scanZaloPcApi`.
  - `lastRoot` is remembered in `localStorage['zaloPcRoot']`; wrap every access in try/catch.
  - Show a note that this is for Windows when `electronAPI.platform !== 'win32'`, but still allow it.
  - Errors show `e.response.data.detail`.
- **choose.**
  - Search input, "Chọn tất cả" / "Bỏ chọn".
  - A scrollable list of `scan.chats`: checkbox, name, `Nhóm` badge, `{photos} ảnh · {sizeText(bytes)}`, and `đã lưu {saved}` when > 0. Disable all chat checkboxes when `!scan.decoder_ok`, with the warning shown.
  - The documents checkbox, and the footer total `{n} chat · {sizeText(sum)}`.
  - "Kiểm tra" is disabled when nothing is selected.
- **check.**
  - Show "Ghép đúng tin nhắn: {matched}", "Ảnh chưa có tin nhắn (tạo tin giữ chỗ): {placeholders}", "Đã có trong kho: {already_saved}".
  - Show documents matched/unmatched, and "Cần khoảng {need} · ổ còn trống {free}".
  - "Nhập" is disabled when `free_bytes !== null && need_bytes > free_bytes`.
  - Also a "Quay lại" button.
- **run.**
  - Poll `getZaloPcImportApi` every 2 s while `state` is `running` or `paused`, and clear the interval on unmount or close.
  - Progress bar `done/total`, current chat, `counts` per status with Vietnamese labels, the `error` text when paused, and a "Huỷ" button.
  - "Đóng" just closes; the import continues.
  - Call `onStarted()` after a successful start.

Use the StorageCard's existing visual style (Tailwind classes) and a fixed overlay `fixed inset-0 z-50 bg-black/50`. Labels are in Vietnamese and live in `translations.ts` under `dashboard.storage.pcImport*` (vi and en), following the pattern of the existing `archive*` keys.

- [ ] **Step 5: Hook it into StorageCard**

- In the Zalo archive row's buttons (next to Open/Move/Retry), add an icon button (`Import` icon from lucide, label `s.pcImport` = "Nhập từ Zalo PC"). It is shown when `electronAPI?.selectFolder` exists and opens the modal.
- While a job is `running` or `paused`, show under the row `tf(s.pcImportProgress, { done, total })`, e.g. "Đang nhập từ Zalo PC {done}/{total}". Read it by calling `getZaloPcImportApi()` in `load()` with `.catch(() => null)`. Poll every 5 s only while running.
- In `StorageCard.test.tsx`, add `getZaloPcImportApi` (resolving `{state:'idle',...}`) and the other 4 calls to the api mock. Add a test that the button shows with `electronAPI.selectFolder` and opens the modal.

- [ ] **Step 6: Run tests, typecheck, full suite**

Run: `cd frontend && npm test -- src/components/dashboard && npx tsc --noEmit -p . && npm test`
Expected: all pass, tsc clean.

- [ ] **Step 7: Commit**

```bash
git add frontend/src/types/index.ts frontend/src/services/api.ts frontend/src/i18n/translations.ts \
  frontend/src/components/dashboard/ZaloPcImportModal.tsx frontend/src/components/dashboard/ZaloPcImportModal.test.tsx \
  frontend/src/components/dashboard/StorageCard.tsx frontend/src/components/dashboard/StorageCard.test.tsx
git commit -m "feat(zalo-pc-import): import modal in the storage card"
```

---

### Task 8: End-to-end check and packaging

**Files:** none, unless something must be fixed. Fix it in the owning task's files and re-run that task's tests.

- [ ] **Step 1: Full suites**

Run: `.venv/bin/python -m pytest -q && npm run test:electron && (cd frontend && npx tsc --noEmit -p . && npm test)`
Expected: all green.

- [ ] **Step 2: Real-data smoke test on this Mac**

Build a fake `Zalo Data` folder in the scratchpad with `make_zalo_pc`'s layout, using 20 real-looking JXL photos made with the plugin. Run the backend on a copy of `backend/booking_data.db` (port 8002, as done for the archive) and the frontend on 5174 with `VITE_API_BASE`. Then:
- open the modal;
- pick the folder (in the browser pane there is no Electron picker, so call the API directly for scan/dry-run/start);
- confirm photos land in `Zalo Archive/<chat>/<month>/…jpg` and show in the "Ảnh, file, link" panel.

Stop the servers and revert any temporary `.claude/launch.json` entries afterwards.

- [ ] **Step 3: PyInstaller check (macOS)**

Run: `.venv/bin/pyinstaller backend_app.spec --noconfirm --clean 2>&1 | tail -5`, then start the built backend binary briefly and call `POST /api/v1/zalo/pc-import/scan` on the fake folder. `decoder_ok` must be `true` in the packaged build. Remove `build/` and `dist/` outputs afterwards if they were clean before; check `git status`.

- [ ] **Step 4: Report what still needs the Windows machine**

The Windows packaged build (CI `build-windows`) and the real `D:\Zalo Data` dry run can only be checked on the user's PC. List exactly what to look at:
- `decoder_ok` is true;
- the dry-run "Ghép đúng tin nhắn" count is high for chats the app already synced, which confirms assumption A2;
- documents matched rises after a 1-year "Đồng bộ tin nhắn", which confirms A3.
