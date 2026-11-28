"""Import old photos and documents from Zalo PC's own data folder into the permanent archive
(docs/superpowers/specs/2026-11-26-zalo-pc-import-design.md). Read-only on Zalo PC's folder."""
import io
import json
import logging
import os
import re
import shutil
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
