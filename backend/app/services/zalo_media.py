"""The "Ảnh, file, link" list of one Zalo chat: its photos, files and links, newest first, for the side panel.

Reads only messages already in the app (the active Zalo account's copy of the chat). Archive status and size come
from the permanent archive (services/zalo_archive.py), so a photo Zalo has deleted still opens from the archive."""
import re
from typing import Any, Optional

from backend.app.core import database as db
from backend.app.core import zalo as zalo_core

KINDS = ("image", "file", "link")
MAX_LIMIT = 200

# Zalo's own file hosts (same list the archive downloads from). An "image" message whose link points anywhere
# else is an Official Account card (news, product), which belongs under Links.
_FILE_HOST_LIKES = ("%.zdn.vn/%", "%.zadn.vn/%", "%.dlfl.vn/%", "%.zaloapp.com/%")
_ON_FILE_HOST = "(" + " OR ".join("m.media_url LIKE ?" for _ in _FILE_HOST_LIKES) + ")"
_URL_RE = re.compile(r"https?://[^\s<>\"'）)\]]+", re.IGNORECASE)

_KIND_SQL = {
    "image": (f"m.msg_type = 'image' AND ({_ON_FILE_HOST} OR m.status = 'zalo_pc')", _FILE_HOST_LIKES),
    "file": ("m.msg_type = 'file' AND m.media_url != ''", ()),
    "link": (
        f"((m.msg_type = 'image' AND m.media_url LIKE 'http%' AND NOT {_ON_FILE_HOST})"
        " OR (m.msg_type IN ('text', 'other') AND (m.content LIKE '%http://%' OR m.content LIKE '%https://%')))",
        _FILE_HOST_LIKES,
    ),
}


def _active_uid(conn) -> str:
    row = conn.execute("SELECT uid FROM zalo_sessions WHERE id = 1;").fetchone()
    return str(row[0]) if row and row[0] else ""


def _rows(conn, sql: str, params: tuple) -> list[dict[str, Any]]:
    cur = conn.execute(sql, params)
    cols = [d[0] for d in cur.description]
    return [dict(zip(cols, r)) for r in cur.fetchall()]


def _trim_url(url: str) -> str:
    return url.rstrip(".,;:!?")


def _items(row: dict, kind: str) -> list[dict[str, Any]]:
    base = {
        "id": row["id"],
        "kind": kind,
        "msg_type": row["msg_type"],
        "created_at": row["created_at"],
        "direction": row["direction"],
        "sender_id": row["sender_id"],
        "sender_name": row["sender_name"],
        "media_url": row["media_url"],
        "archive_status": row["archive_status"],
        "size": row["size"] or 0,
    }
    if kind != "link":
        name = row["content"] if row["msg_type"] == "file" else ""
        return [{**base, "key": str(row["id"]), "name": name or "", "url": row["media_url"]}]
    if row["msg_type"] == "image":  # an Official Account card: its text is the title
        return [{**base, "key": str(row["id"]), "name": row["content"] or "", "url": row["media_url"]}]
    urls: list[str] = []
    for found in _URL_RE.findall(row["content"] or ""):
        url = _trim_url(found)
        if url not in urls:
            urls.append(url)
    return [
        {**base, "key": f"{row['id']}-{n}", "name": row["content"] or "", "url": url, "media_url": ""}
        for n, url in enumerate(urls)
    ]


def list_media(thread_id: str, kind: str, sender_id: Optional[str] = None, q: str = "",
               before_id: Optional[int] = None, limit: int = 60) -> dict[str, Any]:
    """{"items": [...], "next_before_id": id | None}. Pages by message, newest first, in the chat's own
    (created_at, id) order; a text message with several links gives several items."""
    if kind not in KINDS:
        raise ValueError(f"Loại không hợp lệ: {kind}")
    lim = max(1, min(int(limit), MAX_LIMIT))
    with db.get_connection() as conn:
        uid = _active_uid(conn)
        if not uid:
            return {"items": [], "next_before_id": None}
        where, params = _KIND_SQL[kind]
        sql = [f"m.account_uid = ? AND m.thread_id = ? AND {where}"]
        args: list[Any] = [uid, thread_id, *params]
        if sender_id:
            sql.append("m.sender_id = ?")
            args.append(sender_id)
        if q.strip():
            sql.append("(LOWER(m.content) LIKE ? OR LOWER(m.media_url) LIKE ?)")
            needle = f"%{q.strip().lower()}%"
            args += [needle, needle]
        if before_id:
            anchor = conn.execute(
                "SELECT created_at, id FROM zalo_messages WHERE id = ? AND account_uid = ? AND thread_id = ?;",
                (before_id, uid, thread_id),
            ).fetchone()
            if anchor:
                sql.append("(m.created_at < ? OR (m.created_at = ? AND m.id < ?))")
                args += [anchor[0], anchor[0], anchor[1]]
        rows = _rows(
            conn,
            f"""
            SELECT m.id, m.msg_type, m.content, m.media_url, m.created_at, m.direction, m.sender_id, m.sender_name,
                   a.status AS archive_status, a.size AS size
            FROM zalo_messages m LEFT JOIN zalo_media_archive a ON a.message_id = m.id
            WHERE {' AND '.join(sql)}
            ORDER BY m.created_at DESC, m.id DESC LIMIT ?;
            """,
            (*args, lim),
        )
        zalo_core._attach_senders(conn, rows)  # phone-synced messages carry no name: look it up like the chat does
    items = [item for row in rows for item in _items(row, kind)]
    return {"items": items, "next_before_id": rows[-1]["id"] if len(rows) == lim else None}


def list_senders(thread_id: str) -> list[dict[str, Any]]:
    """Who sent photos, files or links in this chat, most first: for the "Theo người gửi" filter."""
    with db.get_connection() as conn:
        uid = _active_uid(conn)
        if not uid:
            return []
        any_kind = " OR ".join(f"({w})" for w, _ in _KIND_SQL.values())
        params = [p for _, ps in _KIND_SQL.values() for p in ps]
        rows = _rows(
            conn,
            f"""
            SELECT m.sender_id, MAX(m.sender_name) AS sender_name, MAX(m.direction = 'out') AS is_me,
                   COUNT(*) AS count
            FROM zalo_messages m
            WHERE m.account_uid = ? AND m.thread_id = ? AND m.sender_id != '' AND ({any_kind})
            GROUP BY m.sender_id ORDER BY count DESC, sender_name;
            """,
            (uid, thread_id, *params),
        )
        # Phone-synced messages carry no sender name: look it up the way the chat itself does.
        named = [{**r, "direction": "out" if r["is_me"] else "in"} for r in rows]
        zalo_core._attach_senders(conn, named)
    return [
        {"sender_id": r["sender_id"], "sender_name": r["sender_name"], "is_me": bool(r["is_me"]), "count": r["count"]}
        for r in named
    ]
