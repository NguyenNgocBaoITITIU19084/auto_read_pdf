import json
import sqlite3
import uuid
from typing import Any, Optional

from backend.app.core.timezone import now_vn_str


def create_chat_tables(conn: sqlite3.Connection) -> None:
    """Create chat_sessions and chat_messages tables if they do not exist."""
    conn.execute("""
        CREATE TABLE IF NOT EXISTS chat_sessions (
            id TEXT PRIMARY KEY,
            title TEXT NOT NULL,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL
        );
    """)
    conn.execute("""
        CREATE TABLE IF NOT EXISTS chat_messages (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            session_id TEXT NOT NULL,
            role TEXT NOT NULL,
            content TEXT NOT NULL DEFAULT '',
            tool_calls_json TEXT,
            actions_json TEXT,
            pdf_name TEXT,
            created_at TEXT NOT NULL,
            FOREIGN KEY (session_id) REFERENCES chat_sessions(id) ON DELETE CASCADE
        );
    """)
    conn.execute(
        "CREATE INDEX IF NOT EXISTS idx_chat_messages_session ON chat_messages(session_id, id);"
    )


def create_chat_session(title: str = "Cuộc trò chuyện mới") -> dict[str, Any]:
    """Create and persist a new chat session."""
    from backend.app.core.database import get_connection

    session_id = uuid.uuid4().hex[:12]
    now = now_vn_str()
    clean_title = (title or "Cuộc trò chuyện mới").strip()[:120]
    with get_connection() as conn:
        conn.execute(
            "INSERT INTO chat_sessions (id, title, created_at, updated_at) VALUES (?, ?, ?, ?);",
            (session_id, clean_title, now, now),
        )
    return {
        "id": session_id,
        "title": clean_title,
        "created_at": now,
        "updated_at": now,
    }


def list_chat_sessions(limit: int = 30) -> list[dict[str, Any]]:
    """Return recent chat sessions ordered by updated_at descending."""
    from backend.app.core.database import get_connection

    safe_limit = max(1, min(limit, 100))
    with get_connection() as conn:
        conn.row_factory = sqlite3.Row
        rows = conn.execute(
            """
            SELECT id, title, created_at, updated_at
            FROM chat_sessions
            ORDER BY updated_at DESC, rowid DESC
            LIMIT ?;
            """,
            (safe_limit,),
        ).fetchall()
    return [dict(r) for r in rows]


def get_chat_session(session_id: str) -> Optional[dict[str, Any]]:
    """Return a single chat session with its messages, or None if not found."""
    from backend.app.core.database import get_connection

    with get_connection() as conn:
        conn.row_factory = sqlite3.Row
        row = conn.execute(
            "SELECT id, title, created_at, updated_at FROM chat_sessions WHERE id = ?;",
            (session_id,),
        ).fetchone()
        if not row:
            return None
        msg_rows = conn.execute(
            """
            SELECT id, session_id, role, content, tool_calls_json, actions_json, pdf_name, created_at
            FROM chat_messages
            WHERE session_id = ?
            ORDER BY id ASC;
            """,
            (session_id,),
        ).fetchall()

    messages = []
    for m in msg_rows:
        item = dict(m)
        item["tool_calls"] = json.loads(item.pop("tool_calls_json") or "null")
        item["actions"] = json.loads(item.pop("actions_json") or "null")
        messages.append(item)

    session = dict(row)
    session["messages"] = messages
    return session


def update_chat_session_title(session_id: str, title: str) -> None:
    """Update a chat session title and updated_at timestamp."""
    from backend.app.core.database import get_connection

    now = now_vn_str()
    clean_title = (title or "Cuộc trò chuyện mới").strip()[:120]
    with get_connection() as conn:
        conn.execute(
            "UPDATE chat_sessions SET title = ?, updated_at = ? WHERE id = ?;",
            (clean_title, now, session_id),
        )


def delete_chat_session(session_id: str) -> bool:
    """Delete a chat session and its messages. Returns True if a row was deleted."""
    from backend.app.core.database import get_connection

    with get_connection() as conn:
        cur = conn.execute("DELETE FROM chat_sessions WHERE id = ?;", (session_id,))
        return cur.rowcount > 0


def append_chat_message(
    session_id: str,
    role: str,
    content: str,
    tool_calls: Optional[list[dict[str, Any]]] = None,
    actions: Optional[list[dict[str, Any]]] = None,
    pdf_name: Optional[str] = None,
) -> int:
    """Append a message to a chat session and bump session updated_at."""
    from backend.app.core.database import get_connection

    now = now_vn_str()
    tc_json = json.dumps(tool_calls, ensure_ascii=False) if tool_calls else None
    act_json = json.dumps(actions, ensure_ascii=False) if actions else None
    with get_connection() as conn:
        cur = conn.execute(
            """
            INSERT INTO chat_messages (session_id, role, content, tool_calls_json, actions_json, pdf_name, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?);
            """,
            (session_id, role, content, tc_json, act_json, pdf_name, now),
        )
        conn.execute(
            "UPDATE chat_sessions SET updated_at = ? WHERE id = ?;",
            (now, session_id),
        )
        return int(cur.lastrowid)
