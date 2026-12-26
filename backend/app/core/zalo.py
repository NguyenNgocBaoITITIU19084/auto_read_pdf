"""Zalo messaging persistence: sessions, conversations, messages, templates, and driver matching."""
import logging
import os
import re
import json
import sqlite3
import unicodedata
from datetime import datetime
from typing import Any, Optional

logger = logging.getLogger("backend.zalo")

_PHONE_DIGITS = re.compile(r"\D+")

DEFAULT_TEMPLATES = (
    (
        "Lệnh điều xe",
        "/dieu-xe",
        "dispatch",
        "Chào anh {driver_name} ({vehicle_plate}),\nAnh nhận lệnh chạy Booking {booking_no} ({qty_type}):\n• Lấy rỗng: {empty_pickup_cy}\n• Hạ hàng: {full_return_cy}\n• Hạn cut-off: {cutoff_time}\nCó gì phát sinh báo em ngay nhé.",
    ),
    (
        "Nhắc hạn Cut-off",
        "/cutoff",
        "booking",
        "Anh {driver_name} lưu ý Booking {booking_no} sắp tới hạn cut-off lúc {cutoff_time} tại {full_return_cy}. Anh cập nhật tiến độ giúp em nhé.",
    ),
    (
        "Báo đổi lịch tàu",
        "/doi-lich",
        "vessel",
        "Thông báo đổi lịch tàu {vessel}:\nBooking {booking_no} thay đổi giờ cut-off mới: {cutoff_time}.\nAnh {driver_name} nắm thông tin điều chỉnh lịch chạy giúp em nhé.",
    ),
    (
        "Hỏi tiến độ / Xin ảnh",
        "/tien-do",
        "general",
        "Anh {driver_name} ơi, xe {vehicle_plate} tới đâu rồi ạ? Xong anh chụp giúp em ảnh phiếu cân / số cont / seal gửi qua đây nhé.",
    ),
)


# Colours a label may take (the frontend maps each to its Tailwind shades).
LABEL_COLORS = ("blue", "emerald", "amber", "rose", "violet", "sky", "orange", "teal", "pink", "slate")

DEFAULT_LABELS = (
    ("Khách hàng", "blue"),
    ("Hãng tàu / Đại lý", "violet"),
    ("Nhà xe ngoài", "orange"),
    ("Nội bộ", "teal"),
    ("Ưu tiên", "rose"),
    ("Trả lời sau", "amber"),
)


def _conn():
    from backend.app.core.database import get_connection
    return get_connection()


def _now() -> str:
    from backend.app.core.database import _now_str
    return _now_str()


def normalize_phone(phone: Optional[str]) -> str:
    """Normalize a Vietnamese phone number to 0xxxxxxxxx digits for matching."""
    digits = _PHONE_DIGITS.sub("", str(phone or ""))
    if not digits:
        return ""
    if digits.startswith("84") and len(digits) >= 10:
        digits = "0" + digits[2:]
    return digits


# Every conversation, message and reaction belongs to the Zalo account (its uid) that received it, so two accounts
# never mix and logging out does not have to delete anything. '' = not assigned to an account yet.
_CONVERSATIONS_SQL = """
    CREATE TABLE IF NOT EXISTS {name} (
        account_uid TEXT NOT NULL DEFAULT '',
        thread_id TEXT NOT NULL,
        thread_type TEXT NOT NULL DEFAULT 'user',
        display_name TEXT NOT NULL DEFAULT '',
        avatar TEXT NOT NULL DEFAULT '',
        phone TEXT NOT NULL DEFAULT '',
        driver_id INTEGER REFERENCES fleet_drivers(id) ON DELETE SET NULL,
        unread_count INTEGER NOT NULL DEFAULT 0,
        needs_attention INTEGER NOT NULL DEFAULT 0,
        last_message_preview TEXT NOT NULL DEFAULT '',
        last_message_at TEXT NOT NULL DEFAULT '',
        last_direction TEXT NOT NULL DEFAULT '',
        updated_at TEXT NOT NULL DEFAULT '',
        hidden INTEGER NOT NULL DEFAULT 0,
        watch_booking INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (account_uid, thread_id)
    );
"""

_MESSAGES_SQL = """
    CREATE TABLE IF NOT EXISTS {name} (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        account_uid TEXT NOT NULL DEFAULT '',
        msg_id TEXT,
        thread_id TEXT NOT NULL,
        direction TEXT NOT NULL DEFAULT 'in',
        sender_id TEXT NOT NULL DEFAULT '',
        sender_name TEXT NOT NULL DEFAULT '',
        msg_type TEXT NOT NULL DEFAULT 'text',
        content TEXT NOT NULL DEFAULT '',
        media_url TEXT NOT NULL DEFAULT '',
        booking_no TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'received',
        created_at TEXT NOT NULL,
        UNIQUE (account_uid, msg_id),
        FOREIGN KEY (account_uid, thread_id) REFERENCES zalo_conversations(account_uid, thread_id) ON DELETE CASCADE
    );
"""

# One row per (account, message, person). icon = their latest one; counts = JSON {icon: taps}, since Zalo adds up every
# tap (one person tapping the heart 5 times shows 5). last_event_id = the last Zalo event applied (see record_reactions).
_REACTIONS_SQL = """
    CREATE TABLE IF NOT EXISTS {name} (
        account_uid TEXT NOT NULL DEFAULT '',
        msg_id TEXT NOT NULL,
        thread_id TEXT NOT NULL DEFAULT '',
        sender_id TEXT NOT NULL,
        sender_name TEXT NOT NULL DEFAULT '',
        icon TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        counts TEXT NOT NULL DEFAULT '',
        last_event_id TEXT NOT NULL DEFAULT '',
        PRIMARY KEY (account_uid, msg_id, sender_id)
    );
"""

# What the phone sync puts in place of a recalled message's text.
SYNCED_RECALL_TEXT = "Tin nhắn đã được thu hồi"

# Columns a repeat of a message may fill when empty (see _fill_meta).
_META_COLS = ("cli_msg_id", "zalo_msg_type", "raw_meta", "quote_json", "mentions_json", "call_json", "card_json")

_CONV_COLS = ("thread_id, thread_type, display_name, avatar, phone, driver_id, unread_count, needs_attention, "
              "last_message_preview, last_message_at, last_direction, updated_at, hidden, watch_booking")
_MSG_COLS = ("id, msg_id, thread_id, direction, sender_id, sender_name, msg_type, content, media_url, booking_no, "
             "status, created_at")
_REACTION_COLS = "msg_id, thread_id, sender_id, sender_name, icon, updated_at"


def create_zalo_tables(conn: sqlite3.Connection) -> None:
    conn.execute("""
        CREATE TABLE IF NOT EXISTS zalo_sessions (
            id INTEGER PRIMARY KEY CHECK (id = 1),
            uid TEXT NOT NULL DEFAULT '',
            display_name TEXT NOT NULL DEFAULT '',
            phone TEXT NOT NULL DEFAULT '',
            avatar TEXT NOT NULL DEFAULT '',
            status TEXT NOT NULL DEFAULT 'disconnected',
            last_error TEXT NOT NULL DEFAULT '',
            updated_at TEXT NOT NULL DEFAULT ''
        );
    """)

    # Every Zalo account that has logged in on this computer.
    conn.execute("""
        CREATE TABLE IF NOT EXISTS zalo_accounts (
            uid TEXT PRIMARY KEY,
            display_name TEXT NOT NULL DEFAULT '',
            phone TEXT NOT NULL DEFAULT '',
            avatar TEXT NOT NULL DEFAULT '',
            first_login_at TEXT NOT NULL DEFAULT '',
            last_login_at TEXT NOT NULL DEFAULT '',
            last_sync_at TEXT NOT NULL DEFAULT ''
        );
    """)

    # A database from before accounts: the old one-account tables are rebuilt with an account on every row.
    if _table_exists(conn, "zalo_conversations") and "account_uid" not in _columns(conn, "zalo_conversations"):
        migrate_to_accounts(conn)

    conn.execute(_CONVERSATIONS_SQL.format(name="zalo_conversations"))
    conn.execute(_MESSAGES_SQL.format(name="zalo_messages"))
    conn.execute(_REACTIONS_SQL.format(name="zalo_reactions"))
    reaction_cols = _columns(conn, "zalo_reactions")
    for col in ("counts", "last_event_id"):
        if col not in reaction_cols:
            conn.execute(f"ALTER TABLE zalo_reactions ADD COLUMN {col} TEXT NOT NULL DEFAULT '';")
    conn.execute("CREATE INDEX IF NOT EXISTS ix_zalo_conv_driver ON zalo_conversations(driver_id);")
    conn.execute("CREATE INDEX IF NOT EXISTS ix_zalo_conv_last_at ON zalo_conversations(account_uid, last_message_at DESC);")
    conn.execute("CREATE INDEX IF NOT EXISTS ix_zalo_msg_thread ON zalo_messages(account_uid, thread_id, id DESC);")
    if "media_checksum" not in _columns(conn, "zalo_messages"):
        # MD5 Zalo sends with a file message (params.checksum): matches Zalo PC's file\<md5> copies
        conn.execute("ALTER TABLE zalo_messages ADD COLUMN media_checksum TEXT NOT NULL DEFAULT '';")
    # What Zalo needs back to reply, react, recall or mark seen, and what a message carries besides its text
    # (mentions, the message it quotes, a call log). Filled once; a repeat of the message never overwrites them.
    if "left_at" not in _columns(conn, "zalo_conversations"):
        # When we left (or were removed from) a group: its history stays, sending is closed.
        conn.execute("ALTER TABLE zalo_conversations ADD COLUMN left_at TEXT NOT NULL DEFAULT '';")
    conv_cols = _columns(conn, "zalo_conversations")
    if "member_count" not in conv_cols:
        # A group's size and a few members' avatars (JSON list), for the Zalo-style stacked group picture.
        conn.execute("ALTER TABLE zalo_conversations ADD COLUMN member_count INTEGER NOT NULL DEFAULT 0;")
    if "member_avatars" not in conv_cols:
        conn.execute("ALTER TABLE zalo_conversations ADD COLUMN member_avatars TEXT NOT NULL DEFAULT '';")
    msg_cols = _columns(conn, "zalo_messages")
    for col in _META_COLS + ("recalled_at",):
        if col not in msg_cols:
            conn.execute(f"ALTER TABLE zalo_messages ADD COLUMN {col} TEXT NOT NULL DEFAULT '';")
    # The phone sync gives a recalled message (type 36) as the sentence "Tin nhắn đã được thu hồi" without its
    # text. Rows stored that way before recalls were tracked become recalled messages with no content; a live
    # message ('webchat' etc.) that says the sentence is left alone.
    conn.execute(
        "UPDATE zalo_messages SET recalled_at = created_at, content = '' "
        "WHERE recalled_at = '' AND content = ? AND zalo_msg_type IN ('36', '');",
        (SYNCED_RECALL_TEXT,),
    )
    # Photos whose caption was once taken for a file name ("xe 51C-123.45"). Forgetting that the fuel log saw them
    # lets its next sweep (a history sync, or the user's "read again") take the recent ones; older ones it skips.
    if conn.execute("SELECT 1 FROM zalo_messages WHERE msg_type = 'file' AND zalo_msg_type = 'chat.photo' LIMIT 1;").fetchone():
        if _table_exists(conn, "fuel_seen") and "purged" in _columns(conn, "fuel_seen"):
            conn.execute("DELETE FROM fuel_seen WHERE purged = 0 AND message_id IN (SELECT id FROM zalo_messages "
                         "WHERE msg_type = 'file' AND zalo_msg_type = 'chat.photo');")
        conn.execute("UPDATE zalo_messages SET msg_type = 'image' WHERE msg_type = 'file' AND zalo_msg_type = 'chat.photo';")
    # Who has received / seen how far in each chat (the latest message each person reached).
    conn.execute("""
        CREATE TABLE IF NOT EXISTS zalo_receipts (
            account_uid TEXT NOT NULL DEFAULT '',
            thread_id TEXT NOT NULL,
            uid TEXT NOT NULL,
            name TEXT NOT NULL DEFAULT '',
            delivered_id INTEGER,
            seen_id INTEGER,
            updated_at TEXT NOT NULL DEFAULT '',
            PRIMARY KEY (account_uid, thread_id, uid)
        );
    """)
    # Names / avatars of Zalo users met in group member lists, so group chats show faces offline too.
    conn.execute("""
        CREATE TABLE IF NOT EXISTS zalo_people (
            account_uid TEXT NOT NULL DEFAULT '',
            uid TEXT NOT NULL,
            name TEXT NOT NULL DEFAULT '',
            avatar TEXT NOT NULL DEFAULT '',
            updated_at TEXT NOT NULL DEFAULT '',
            PRIMARY KEY (account_uid, uid)
        );
    """)

    # One row per message with a file: the booking read from it and where it stands (services/zalo_booking.py).
    conn.execute("""
        CREATE TABLE IF NOT EXISTS zalo_booking_scans (
            message_id INTEGER PRIMARY KEY REFERENCES zalo_messages(id) ON DELETE CASCADE,
            account_uid TEXT NOT NULL DEFAULT '',
            thread_id TEXT NOT NULL,
            file_name TEXT NOT NULL DEFAULT '',
            kind TEXT NOT NULL DEFAULT '',
            sha256 TEXT NOT NULL DEFAULT '',
            local_path TEXT NOT NULL DEFAULT '',
            status TEXT NOT NULL,
            data_json TEXT NOT NULL DEFAULT '',
            engine_used TEXT NOT NULL DEFAULT '',
            booking_no TEXT NOT NULL DEFAULT '',
            db_duplicate INTEGER NOT NULL DEFAULT 0,
            booking_id INTEGER,
            collection_id INTEGER,
            message TEXT NOT NULL DEFAULT '',
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL
        );
    """)
    conn.execute("CREATE INDEX IF NOT EXISTS ix_zalo_scan_status ON zalo_booking_scans(account_uid, status);")
    conn.execute("CREATE INDEX IF NOT EXISTS ix_zalo_scan_sha ON zalo_booking_scans(sha256);")

    conn.execute("""
        CREATE TABLE IF NOT EXISTS zalo_templates (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            name TEXT NOT NULL,
            shortcut TEXT NOT NULL DEFAULT '',
            category TEXT NOT NULL DEFAULT 'general',
            content TEXT NOT NULL,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL
        );
    """)

    # Conversation labels ("Khách hàng", "Hãng tàu"...): the user's own list, shared by every account; which chat
    # has which label belongs to the account. The presets go in only when the table is first made, so deleting
    # them all does not bring them back.
    labels_new = not _table_exists(conn, "zalo_labels")
    conn.execute("""
        CREATE TABLE IF NOT EXISTS zalo_labels (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            name TEXT NOT NULL,
            color TEXT NOT NULL DEFAULT 'slate',
            sort INTEGER NOT NULL DEFAULT 0,
            created_at TEXT NOT NULL DEFAULT ''
        );
    """)
    conn.execute("""
        CREATE TABLE IF NOT EXISTS zalo_conversation_labels (
            account_uid TEXT NOT NULL DEFAULT '',
            thread_id TEXT NOT NULL,
            label_id INTEGER NOT NULL REFERENCES zalo_labels(id) ON DELETE CASCADE,
            PRIMARY KEY (account_uid, thread_id, label_id)
        );
    """)
    # Messages pinned to the top of a chat. on_zalo = also pinned on Zalo (the other person / the group sees it, and a
    # sync from Zalo may remove it); 0 = kept in the app only (offline, or a message Zalo cannot pin).
    conn.execute("""
        CREATE TABLE IF NOT EXISTS zalo_pinned_messages (
            account_uid TEXT NOT NULL DEFAULT '',
            thread_id TEXT NOT NULL,
            message_id INTEGER NOT NULL REFERENCES zalo_messages(id) ON DELETE CASCADE,
            pinned_at TEXT NOT NULL DEFAULT '',
            on_zalo INTEGER NOT NULL DEFAULT 0,
            PRIMARY KEY (account_uid, message_id)
        );
    """)
    if "on_zalo" not in _columns(conn, "zalo_pinned_messages"):
        conn.execute("ALTER TABLE zalo_pinned_messages ADD COLUMN on_zalo INTEGER NOT NULL DEFAULT 0;")
    if labels_new:
        now = _now()
        for i, (name, color) in enumerate(DEFAULT_LABELS):
            conn.execute("INSERT INTO zalo_labels (name, color, sort, created_at) VALUES (?, ?, ?, ?);",
                         (name, color, i, now))

    existing_tpl = conn.execute("SELECT COUNT(*) FROM zalo_templates;").fetchone()[0]
    if existing_tpl == 0:
        now = _now()
        for name, shortcut, category, content in DEFAULT_TEMPLATES:
            conn.execute(
                """
                INSERT INTO zalo_templates (name, shortcut, category, content, created_at, updated_at)
                VALUES (?, ?, ?, ?, ?, ?);
                """,
                (name, shortcut, category, content, now, now),
            )


_PENDING_CLEARED_KEY = "zalo_pending_marks_cleared"


def clear_automatic_pending_marks(conn: sqlite3.Connection) -> None:
    """Once per database: take every chat out of "Chờ xử lý". Before v2.22.0 each incoming message put its chat
    there, and those marks stayed after the update; they cannot be told from marks set by hand, so all go.
    The chats concerned are kept in system_settings."""
    if conn.execute("SELECT 1 FROM system_settings WHERE key = ?;", (_PENDING_CLEARED_KEY,)).fetchone():
        return
    marked = conn.execute(
        "SELECT account_uid, thread_id FROM zalo_conversations WHERE needs_attention != 0;").fetchall()
    conn.execute("UPDATE zalo_conversations SET needs_attention = 0 WHERE needs_attention != 0;")
    conn.execute("INSERT INTO system_settings (key, value, updated_at) VALUES (?, ?, ?);",
                 (_PENDING_CLEARED_KEY, json.dumps([list(row) for row in marked]), _now()))
    if marked:
        logger.info("Cleared the old automatic 'Chờ xử lý' mark of %d Zalo chats", len(marked))


def _table_exists(conn: sqlite3.Connection, name: str) -> bool:
    return conn.execute("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?;", (name,)).fetchone() is not None


def _columns(conn: sqlite3.Connection, table: str) -> set[str]:
    return {row[1] for row in conn.execute(f"PRAGMA table_info({table});")}


def _backup_before_migration(conn: sqlite3.Connection, tag: str) -> Optional[str]:
    """Copy the whole database next to it (booking_data.db.bak-<tag>-<time>) with SQLite's backup API, which is safe
    with WAL and an open connection. Returns the copy's path, or None for a database that is not a file."""
    row = conn.execute("PRAGMA database_list;").fetchone()
    path = row[2] if row else ""
    if not path or not os.path.exists(path):
        return None
    dest_path = f"{path}.bak-{tag}-{datetime.now().strftime('%Y%m%d-%H%M%S')}"
    dest = sqlite3.connect(dest_path)
    try:
        conn.backup(dest)
        dest.execute("PRAGMA journal_mode = DELETE;")  # one self-contained file, no -wal / -shm beside it
    finally:
        dest.close()
    return dest_path


def migrate_to_accounts(conn: sqlite3.Connection) -> None:
    """Rebuild the one-account Zalo tables so every conversation, message and reaction names its Zalo account.
    Existing rows go to the account logged in now ('' when none: claimed by the next login). Runs once, in one
    transaction, after a full copy of the database; any mismatch rolls everything back."""
    uid_row = conn.execute("SELECT uid FROM zalo_sessions WHERE id = 1;").fetchone()
    uid = str(uid_row[0]) if uid_row and uid_row[0] else ""
    counts = {t: conn.execute(f"SELECT COUNT(*) FROM {t};").fetchone()[0]
              for t in ("zalo_conversations", "zalo_messages", "zalo_reactions", "zalo_booking_scans")
              if _table_exists(conn, t)}
    # Commit what init_db did so far first: a backup from a connection with an open write never finishes.
    conn.commit()
    backup = _backup_before_migration(conn, "zalo-accounts") if any(counts.values()) else None

    # Off while the tables are swapped: dropping the old ones must not cascade into messages / booking scans.
    conn.execute("PRAGMA foreign_keys = OFF;")
    try:
        conn.execute("BEGIN;")
        conn.execute(_CONVERSATIONS_SQL.format(name="zalo_conversations_new"))
        conn.execute(_MESSAGES_SQL.format(name="zalo_messages_new"))
        conn.execute(_REACTIONS_SQL.format(name="zalo_reactions_new"))

        old_conv = _columns(conn, "zalo_conversations")
        conv_select = ", ".join(c if c in old_conv else "0" for c in (x.strip() for x in _CONV_COLS.split(",")))
        conn.execute(f"INSERT INTO zalo_conversations_new (account_uid, {_CONV_COLS}) "
                     f"SELECT ?, {conv_select} FROM zalo_conversations;", (uid,))
        if _table_exists(conn, "zalo_messages"):
            conn.execute(f"INSERT INTO zalo_messages_new (account_uid, {_MSG_COLS}) "
                         f"SELECT ?, {_MSG_COLS} FROM zalo_messages;", (uid,))
        if _table_exists(conn, "zalo_reactions"):
            conn.execute(f"INSERT INTO zalo_reactions_new (account_uid, {_REACTION_COLS}) "
                         f"SELECT ?, {_REACTION_COLS} FROM zalo_reactions;", (uid,))

        for old, new in (("zalo_conversations", "zalo_conversations_new"), ("zalo_messages", "zalo_messages_new"),
                         ("zalo_reactions", "zalo_reactions_new")):
            if old in counts:
                moved = conn.execute(f"SELECT COUNT(*) FROM {new};").fetchone()[0]
                if moved != counts[old]:
                    raise RuntimeError(f"{old}: {counts[old]} rows before, {moved} after")

        # Messages first: their old table points at the old conversations.
        conn.execute("DROP TABLE IF EXISTS zalo_messages;")
        conn.execute("DROP TABLE zalo_conversations;")
        conn.execute("DROP TABLE IF EXISTS zalo_reactions;")
        conn.execute("ALTER TABLE zalo_conversations_new RENAME TO zalo_conversations;")
        conn.execute("ALTER TABLE zalo_messages_new RENAME TO zalo_messages;")
        conn.execute("ALTER TABLE zalo_reactions_new RENAME TO zalo_reactions;")

        if _table_exists(conn, "zalo_booking_scans"):
            if "account_uid" not in _columns(conn, "zalo_booking_scans"):
                conn.execute("ALTER TABLE zalo_booking_scans ADD COLUMN account_uid TEXT NOT NULL DEFAULT '';")
            conn.execute("""
                UPDATE zalo_booking_scans
                SET account_uid = COALESCE((SELECT m.account_uid FROM zalo_messages m WHERE m.id = message_id), '');
            """)
            conn.execute("DROP INDEX IF EXISTS ix_zalo_scan_status;")  # recreated with the account first

        if uid:
            sess = conn.execute("SELECT display_name, phone, avatar, updated_at FROM zalo_sessions WHERE id = 1;").fetchone()
            conn.execute(
                """
                INSERT OR IGNORE INTO zalo_accounts (uid, display_name, phone, avatar, first_login_at, last_login_at)
                VALUES (?, ?, ?, ?, ?, ?);
                """,
                (uid, sess[0], sess[1], sess[2], sess[3] or _now(), sess[3] or _now()),
            )

        broken = conn.execute("PRAGMA foreign_key_check;").fetchall()
        broken = [b for b in broken if str(b[0]).startswith("zalo_")]
        if broken:
            raise RuntimeError(f"foreign key check failed: {broken[:5]}")
        conn.commit()
    except Exception:
        conn.rollback()
        logger.exception("Zalo account migration failed; nothing changed (backup: %s)", backup)
        raise
    finally:
        conn.execute("PRAGMA foreign_keys = ON;")
    logger.info("Zalo data moved to account %r: %s (backup: %s)", uid or "(none)", counts, backup)


def _rows(conn: sqlite3.Connection, sql: str, params: tuple | dict = ()) -> list[dict[str, Any]]:
    cur = conn.execute(sql, params)
    cols = [d[0] for d in cur.description]
    return [dict(zip(cols, row)) for row in cur.fetchall()]


def _active_uid(conn: sqlite3.Connection) -> str:
    """The Zalo account logged in now: new rows belong to it."""
    row = conn.execute("SELECT uid FROM zalo_sessions WHERE id = 1;").fetchone()
    return str(row[0]) if row and row[0] else ""


def _match_driver_id(conn: sqlite3.Connection, phone: Optional[str]) -> Optional[int]:
    norm = normalize_phone(phone)
    if not norm:
        return None
    for row in conn.execute("SELECT id, phone FROM fleet_drivers WHERE deleted_at IS NULL AND phone IS NOT NULL;"):
        if normalize_phone(row[1]) == norm:
            return int(row[0])
    return None


def get_session() -> dict[str, Any]:
    with _conn() as conn:
        rows = _rows(conn, "SELECT * FROM zalo_sessions WHERE id = 1;")
        if rows:
            return rows[0]
        return {
            "id": 1,
            "uid": "",
            "display_name": "",
            "phone": "",
            "avatar": "",
            "status": "disconnected",
            "last_error": "",
            "updated_at": "",
        }


def save_session(
    *,
    uid: str = "",
    display_name: str = "",
    phone: str = "",
    avatar: str = "",
    status: str = "disconnected",
    last_error: str = "",
) -> dict[str, Any]:
    now = _now()
    with _conn() as conn:
        conn.execute(
            """
            INSERT INTO zalo_sessions (id, uid, display_name, phone, avatar, status, last_error, updated_at)
            VALUES (1, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(id) DO UPDATE SET
                uid = excluded.uid,
                display_name = excluded.display_name,
                phone = excluded.phone,
                avatar = excluded.avatar,
                status = excluded.status,
                last_error = excluded.last_error,
                updated_at = excluded.updated_at;
            """,
            (uid, display_name, phone, avatar, status, last_error, now),
        )
        if uid:
            conn.execute(
                """
                INSERT INTO zalo_accounts (uid, display_name, phone, avatar, first_login_at, last_login_at)
                VALUES (?, ?, ?, ?, ?, ?)
                ON CONFLICT(uid) DO UPDATE SET
                    display_name = COALESCE(NULLIF(excluded.display_name, ''), display_name),
                    phone = COALESCE(NULLIF(excluded.phone, ''), phone),
                    avatar = COALESCE(NULLIF(excluded.avatar, ''), avatar),
                    last_login_at = excluded.last_login_at;
                """,
                (uid, display_name, phone, avatar, now, now),
            )
    return get_session()


def logout_session() -> dict[str, Any]:
    """Log out: no account is active any more, so nothing of any account is shown. The account's chats, messages,
    links and flags stay on this computer and come back when it logs in again."""
    return save_session(status="disconnected")


def active_uid() -> str:
    """The Zalo account logged in now ('' = none: every read returns nothing)."""
    with _conn() as conn:
        return _active_uid(conn)


def message_in_active_account(message_id: int) -> bool:
    with _conn() as conn:
        uid = _active_uid(conn)
        return bool(uid) and conn.execute(
            "SELECT 1 FROM zalo_messages WHERE id = ? AND account_uid = ?;", (message_id, uid)
        ).fetchone() is not None


_CONV_SELECT = """
    SELECT
        c.*,
        d.name AS driver_name,
        d.phone AS driver_phone,
        d.status AS driver_status,
        v.plate AS vehicle_plate
    FROM zalo_conversations c
    LEFT JOIN fleet_drivers d ON d.id = c.driver_id AND d.deleted_at IS NULL
    LEFT JOIN fleet_assignments a ON a.driver_id = d.id AND a.ended_at IS NULL
    LEFT JOIN fleet_vehicles v ON v.id = a.vehicle_id AND v.deleted_at IS NULL
"""


def get_conversation(thread_id: str) -> Optional[dict[str, Any]]:
    with _conn() as conn:
        uid = _active_uid(conn)
        if not uid:
            return None
        rows = _rows(conn, _CONV_SELECT + " WHERE c.account_uid = ? AND c.thread_id = ?;", (uid, thread_id))
        _attach_labels(conn, uid, rows)
        _attach_group_faces(conn, uid, rows)
        _attach_fuel_watch(conn, uid, rows)
        return rows[0] if rows else None


def _attach_fuel_watch(conn: sqlite3.Connection, uid: str, rows: list[dict[str, Any]]) -> None:
    """`watch_fuel` / `watch_urea` (0/1): the chat is read for fuel / urea reports (core/fuel.py keeps those lists in
    system_settings)."""
    for field, key in (("watch_fuel", "fuel_watch_threads"), ("watch_urea", "urea_watch_threads")):
        try:
            row = conn.execute("SELECT value FROM system_settings WHERE key = ?;", (key,)).fetchone()
            items = json.loads(row[0]) if row and row[0] else []
        except (sqlite3.Error, ValueError):
            items = []
        watched = {i.get("thread_id") for i in items if isinstance(i, dict) and i.get("account_uid", "") == uid}
        for r in rows:
            r[field] = 1 if r.get("thread_id") in watched else 0


def _attach_group_faces(conn: sqlite3.Connection, uid: str, rows: list[dict[str, Any]]) -> None:
    """Give each group without its own picture `member_avatars`: a few members' avatar URLs for the stacked
    picture Zalo draws. Those Zalo listed with the group come first; else the people who wrote in it last."""
    need: list[str] = []
    for r in rows:
        faces = _json_or_empty(r.get("member_avatars") or "")
        r["member_avatars"] = faces if isinstance(faces, list) else []
        r["member_count"] = int(r.get("member_count") or 0)
        if r.get("thread_type") == "group" and not r.get("avatar") and len(r["member_avatars"]) < 3:
            need.append(r["thread_id"])
    if not need:
        return
    marks = ",".join("?" * len(need))
    writers: dict[str, list[str]] = {}
    for tid, sid in conn.execute(
        f"SELECT thread_id, sender_id FROM zalo_messages WHERE account_uid = ? AND direction = 'in' "
        f"AND sender_id != '' AND thread_id IN ({marks}) GROUP BY thread_id, sender_id "
        f"ORDER BY MAX(created_at) DESC;",
        (uid, *need),
    ):
        writers.setdefault(tid, []).append(sid)
    _, avatars = _people(conn, sorted({s for ids in writers.values() for s in ids}))
    for r in rows:
        if r["thread_id"] not in writers:
            continue
        faces = list(r["member_avatars"])
        for sid in writers[r["thread_id"]]:
            a = avatars.get(sid)
            if a and a not in faces:
                faces.append(a)
            if len(faces) >= 3:
                break
        r["member_avatars"] = faces


def list_conversations(filter_by: str = "all", q: str = "", limit: int = 300,
                       label_id: Optional[int] = None) -> dict[str, Any]:
    with _conn() as conn:
        uid = _active_uid(conn)
        all_rows = [] if not uid else _rows(
            conn,
            _CONV_SELECT
            + """
            WHERE c.account_uid = ?
            ORDER BY
                CASE WHEN c.last_message_at != '' THEN 0 ELSE 1 END,
                c.last_message_at DESC,
                (c.thread_type = 'group') DESC,
                (c.driver_id IS NOT NULL) DESC,
                COALESCE(NULLIF(d.name, ''), c.display_name) COLLATE NOCASE ASC;
            """,
            (uid,),
        )
        _attach_labels(conn, uid, all_rows)
        _attach_group_faces(conn, uid, all_rows)
        _attach_fuel_watch(conn, uid, all_rows)
        # Hidden chats leave every count and list except the "hidden" one, so they never raise the badge.
        visible = [r for r in all_rows if not r.get("hidden")]
        label_counts: dict[int, int] = {}
        for r in visible:
            for lid in r["label_ids"]:
                label_counts[lid] = label_counts.get(lid, 0) + 1
        counts = {
            "all": len(visible),
            "drivers": sum(1 for r in visible if r.get("driver_id") is not None),
            "unread": sum(1 for r in visible if (r.get("unread_count") or 0) > 0),
            "pending": sum(1 for r in visible if r.get("needs_attention")),
            "unread_messages": sum(int(r.get("unread_count") or 0) for r in visible),
            "hidden": len(all_rows) - len(visible),
            "watching": sum(1 for r in visible if r.get("watch_booking")),
            "labels": label_counts,
        }

        items = visible
        if filter_by == "hidden":
            items = [r for r in all_rows if r.get("hidden")]
        elif filter_by == "watching":
            items = [r for r in items if r.get("watch_booking")]
        elif filter_by == "drivers":
            items = [r for r in items if r.get("driver_id") is not None]
        elif filter_by == "unread":
            items = [r for r in items if (r.get("unread_count") or 0) > 0]
        elif filter_by == "pending":
            items = [r for r in items if r.get("needs_attention")]
        if label_id is not None:
            items = [r for r in items if label_id in r["label_ids"]]

        needle = str(q or "").strip().lower()
        if needle:
            items = [
                r for r in items
                if needle in (r.get("display_name") or "").lower()
                or needle in (r.get("driver_name") or "").lower()
                or needle in (r.get("phone") or "").lower()
                or needle in (r.get("driver_phone") or "").lower()
                or needle in (r.get("vehicle_plate") or "").lower()
                or needle in (r.get("last_message_preview") or "").lower()
            ]

        return {"items": items[:max(1, min(limit, 500))], "counts": counts}


def upsert_conversation(
    *,
    thread_id: str,
    thread_type: str = "user",
    display_name: str = "",
    avatar: str = "",
    phone: str = "",
    driver_id: Optional[int] = None,
    member_count: int = 0,
    member_avatars: Optional[list[str]] = None,
) -> dict[str, Any]:
    now = _now()
    # groups: kept as the batch upsert keeps them (a count of 0 / no faces leaves what is stored)
    count = int(member_count or 0)
    faces = [str(a) for a in (member_avatars or []) if str(a or "").startswith("http")][:4]
    faces_json = json.dumps(faces) if faces else ""
    with _conn() as conn:
        uid = _active_uid(conn)
        existing = _rows(conn, "SELECT * FROM zalo_conversations WHERE account_uid = ? AND thread_id = ?;", (uid, thread_id))
        resolved_driver_id = driver_id
        if resolved_driver_id is None and existing:
            resolved_driver_id = existing[0].get("driver_id")
        if resolved_driver_id is None and phone:
            resolved_driver_id = _match_driver_id(conn, phone)

        if existing:
            cur = existing[0]
            conn.execute(
                """
                UPDATE zalo_conversations
                SET thread_type = ?,
                    display_name = COALESCE(NULLIF(?, ''), display_name),
                    avatar = COALESCE(NULLIF(?, ''), avatar),
                    phone = COALESCE(NULLIF(?, ''), phone),
                    driver_id = ?,
                    member_count = CASE WHEN ? > 0 THEN ? ELSE member_count END,
                    member_avatars = COALESCE(NULLIF(?, ''), member_avatars),
                    updated_at = ?
                WHERE account_uid = ? AND thread_id = ?;
                """,
                (
                    thread_type or cur["thread_type"],
                    display_name,
                    avatar,
                    phone,
                    resolved_driver_id,
                    count,
                    count,
                    faces_json,
                    now,
                    uid,
                    thread_id,
                ),
            )
        else:
            conn.execute(
                """
                INSERT INTO zalo_conversations
                    (account_uid, thread_id, thread_type, display_name, avatar, phone, driver_id, member_count,
                     member_avatars, updated_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?);
                """,
                (uid, thread_id, thread_type or "user", display_name or thread_id, avatar, phone,
                 resolved_driver_id, count, faces_json, now),
            )
    return get_conversation(thread_id)  # type: ignore[return-value]


def upsert_conversations_batch(items: list[dict[str, Any]]) -> int:
    """Bulk upsert friends/groups from Zalo so existing contacts appear immediately."""
    if not items:
        return 0
    now = _now()
    count = 0
    with _conn() as conn:
        uid = _active_uid(conn)
        for item in items:
            thread_id = str(item.get("thread_id") or "").strip()
            if not thread_id:
                continue
            thread_type = str(item.get("thread_type") or "user")
            display_name = str(item.get("display_name") or "").strip()
            avatar = str(item.get("avatar") or "").strip()
            phone = str(item.get("phone") or "").strip()
            member_count = int(item.get("member_count") or 0)
            faces = [str(a) for a in (item.get("member_avatars") or []) if str(a or "").startswith("http")][:4]
            member_avatars = json.dumps(faces) if faces else ""
            existing = _rows(conn, "SELECT driver_id FROM zalo_conversations WHERE account_uid = ? AND thread_id = ?;",
                             (uid, thread_id))
            driver_id = item.get("driver_id")
            if driver_id is None and existing:
                driver_id = existing[0].get("driver_id")
            if driver_id is None and phone:
                driver_id = _match_driver_id(conn, phone)

            if existing:
                conn.execute(
                    """
                    UPDATE zalo_conversations
                    SET thread_type = ?,
                        display_name = COALESCE(NULLIF(?, ''), display_name),
                        avatar = COALESCE(NULLIF(?, ''), avatar),
                        phone = COALESCE(NULLIF(?, ''), phone),
                        driver_id = ?,
                        member_count = CASE WHEN ? > 0 THEN ? ELSE member_count END,
                        member_avatars = COALESCE(NULLIF(?, ''), member_avatars),
                        updated_at = ?
                    WHERE account_uid = ? AND thread_id = ?;
                    """,
                    (thread_type, display_name, avatar, phone, driver_id, member_count, member_count, member_avatars,
                     now, uid, thread_id),
                )
            else:
                conn.execute(
                    """
                    INSERT INTO zalo_conversations
                        (account_uid, thread_id, thread_type, display_name, avatar, phone, driver_id, member_count,
                         member_avatars, updated_at)
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?);
                    """,
                    (uid, thread_id, thread_type, display_name or thread_id, avatar, phone, driver_id, member_count,
                     member_avatars, now),
                )
            count += 1
    return count


def set_group_left(thread_id: str, left: bool) -> Optional[dict[str, Any]]:
    """Mark a group we left / were removed from (history kept), or one we are back in. None when unknown."""
    with _conn() as conn:
        cur = conn.execute(
            "UPDATE zalo_conversations SET left_at = ?, updated_at = ? WHERE account_uid = ? AND thread_id = ?;",
            (_now() if left else "", _now(), _active_uid(conn), thread_id),
        )
        if cur.rowcount == 0:
            return None
    return get_conversation(thread_id)


def mark_conversation_read(thread_id: str) -> Optional[dict[str, Any]]:
    with _conn() as conn:
        conn.execute(
            "UPDATE zalo_conversations SET unread_count = 0 WHERE account_uid = ? AND thread_id = ? AND unread_count > 0;",
            (_active_uid(conn), thread_id),
        )
    return get_conversation(thread_id)


def mark_conversation_unread(thread_id: str) -> Optional[dict[str, Any]]:
    """Flag a read chat as unread again (count 1, like Zalo's own "mark unread"); a chat already unread keeps its count."""
    with _conn() as conn:
        conn.execute(
            "UPDATE zalo_conversations SET unread_count = 1 WHERE account_uid = ? AND thread_id = ? AND unread_count = 0;",
            (_active_uid(conn), thread_id),
        )
    return get_conversation(thread_id)


def update_conversation(
    thread_id: str,
    *,
    needs_attention: Optional[bool] = None,
    driver_id: Optional[int] = None,
    unlink_driver: bool = False,
    display_name: Optional[str] = None,
    phone: Optional[str] = None,
    hidden: Optional[bool] = None,
) -> Optional[dict[str, Any]]:
    now = _now()
    with _conn() as conn:
        uid = _active_uid(conn)
        existing = _rows(conn, "SELECT thread_id FROM zalo_conversations WHERE account_uid = ? AND thread_id = ?;",
                         (uid, thread_id))
        if not existing:
            return None
        updates: list[str] = ["updated_at = ?"]
        params: list[Any] = [now]
        if needs_attention is not None:
            updates.append("needs_attention = ?")
            params.append(1 if needs_attention else 0)
        if driver_id is not None and not unlink_driver:
            ok = conn.execute(
                "SELECT 1 FROM fleet_drivers WHERE id = ? AND deleted_at IS NULL;", (driver_id,)
            ).fetchone()
            if not ok:
                raise ValueError("Không tìm thấy tài xế")
        if unlink_driver:
            updates.append("driver_id = NULL")
        elif driver_id is not None:
            updates.append("driver_id = ?")
            params.append(driver_id)
        if display_name is not None:
            updates.append("display_name = ?")
            params.append(display_name.strip())
        if phone is not None:
            updates.append("phone = ?")
            params.append(phone.strip())
        if hidden is not None:
            updates.append("hidden = ?")
            params.append(1 if hidden else 0)
            if hidden:
                # Nothing left to act on in a chat you set aside.
                updates.append("needs_attention = 0")
        params.extend([uid, thread_id])
        conn.execute(f"UPDATE zalo_conversations SET {', '.join(updates)} WHERE account_uid = ? AND thread_id = ?;",
                     tuple(params))
    return get_conversation(thread_id)


def _fill_missing_media(conn: sqlite3.Connection, msg_id: str, msg_type: str, content: str, media_url: str) -> bool:
    """A file sent from the app is recorded before Zalo has a link for it; its echo from the listener
    arrives with the same msg_id and the CDN link, so copy the link onto the existing row. True when it did."""
    if not msg_id or not media_url:
        return False
    return conn.execute(
        """
        UPDATE zalo_messages
        SET media_url = ?,
            msg_type = CASE WHEN ? IN ('image', 'file', 'voice') THEN ? ELSE msg_type END,
            content = CASE WHEN content = '' THEN ? ELSE content END
        WHERE account_uid = ? AND msg_id = ? AND media_url = '';
        """,
        (media_url, msg_type, msg_type, content or "", _active_uid(conn), msg_id),
    ).rowcount > 0


def _fill_checksum(conn: sqlite3.Connection, msg_id: str, checksum: str) -> bool:
    """An empty media_checksum takes the one the message arrives with again. True when it did."""
    if not msg_id or not checksum:
        return False
    return conn.execute(
        "UPDATE zalo_messages SET media_checksum = ? WHERE account_uid = ? AND msg_id = ? AND media_checksum = '';",
        (checksum, _active_uid(conn), msg_id),
    ).rowcount > 0


def _upgrade_duplicate(conn: sqlite3.Connection, msg_id: str, item: dict[str, Any]) -> bool:
    """A message that arrives again: a Zalo PC placeholder (status 'zalo_pc') takes the real message's fields.
    Returns True when a placeholder was upgraded."""
    uid = _active_uid(conn)
    direction = str(item.get("direction") or "in")
    status = str(item.get("status") or ("sent" if direction == "out" else "received"))
    media_url = str(item.get("media_url") or "")
    created_at = str(item.get("created_at") or "")
    if str(item.get("msg_type") or "text") == "text" and not str(item.get("content") or "").strip() and not media_url:
        # An empty text repeat (the phone sync of a recalled message has no text) must never wipe what was saved.
        return False
    return conn.execute(
        """
        UPDATE zalo_messages
        SET direction = ?, sender_id = ?, sender_name = ?, msg_type = ?, content = ?,
            media_url = CASE WHEN ? != '' THEN ? ELSE media_url END,
            created_at = CASE WHEN ? != '' THEN ? ELSE created_at END,
            status = ?
        WHERE account_uid = ? AND msg_id = ? AND status = 'zalo_pc';
        """,
        (
            direction, str(item.get("sender_id") or ""), str(item.get("sender_name") or ""),
            str(item.get("msg_type") or "text"), str(item.get("content") or ""),
            media_url, media_url, created_at, created_at, status, uid, msg_id,
        ),
    ).rowcount > 0


def _fill_meta(conn: sqlite3.Connection, msg_id: str, item: dict[str, Any]) -> bool:
    """Empty Zalo fields take the ones the message arrives with again: a message sent from the app is stored
    with only its msgId, and its echo from the listener brings cliMsgId, mentions and the quote. True when it did."""
    sets, params = [], []
    for col in _META_COLS:
        value = str(item.get(col) or "")
        if value:
            sets.append(f"{col} = CASE WHEN {col} = '' THEN ? ELSE {col} END")
            params.append(value)
    if not msg_id or not sets:
        return False
    where = " OR ".join(f"{c} = ''" for c in _META_COLS if str(item.get(c) or ""))
    return conn.execute(
        f"UPDATE zalo_messages SET {', '.join(sets)} WHERE account_uid = ? AND msg_id = ? AND ({where});",
        (*params, _active_uid(conn), msg_id),
    ).rowcount > 0


def _upgrade_card(conn: sqlite3.Connection, msg_id: str, item: dict[str, Any]) -> bool:
    """A contact card or location stored before cards were read (as a photo of the avatar, or as plain text)
    becomes the card when the message arrives again. True when it did."""
    msg_type = str(item.get("msg_type") or "")
    card_json = str(item.get("card_json") or "")
    if msg_type not in ("contact", "location") or not card_json:
        return False
    return conn.execute(
        """
        UPDATE zalo_messages SET msg_type = ?, content = ?, media_url = '', card_json = ?
        WHERE account_uid = ? AND msg_id = ? AND msg_type != ?;
        """,
        (msg_type, str(item.get("content") or ""), card_json, _active_uid(conn), msg_id, msg_type),
    ).rowcount > 0


def _merge_duplicate(conn: sqlite3.Connection, msg_id: str, item: dict[str, Any]) -> bool:
    """Everything a repeat of a known message can add: a placeholder upgrade, a missing media link, a missing
    checksum or Zalo fields. True when the chat should redraw (placeholder upgraded or media filled); a checksum or
    Zalo fields alone are silent."""
    upgraded = _upgrade_duplicate(conn, msg_id, item) or _upgrade_card(conn, msg_id, item)
    filled = _fill_missing_media(conn, msg_id, str(item.get("msg_type") or ""), str(item.get("content") or ""),
                                 str(item.get("media_url") or ""))
    _fill_checksum(conn, msg_id, str(item.get("media_checksum") or ""))
    _fill_meta(conn, msg_id, item)
    return upgraded or filled


def _preview(msg_type: str, content: str) -> str:
    text = (content or "").strip()
    label = {"contact": "[Danh thiếp]", "location": "[Vị trí]"}.get(msg_type)
    if label:
        return f"{label} {text}"[:140].strip()
    if text:
        return text[:140]
    return {"image": "[Hình ảnh]", "call": "[Cuộc gọi]", "contact": "[Danh thiếp]", "location": "[Vị trí]"}.get(
        msg_type, "[Tệp đính kèm]")


def record_message(
    *,
    thread_id: str,
    direction: str,
    content: str = "",
    msg_id: Optional[str] = None,
    thread_type: str = "user",
    display_name: str = "",
    avatar: str = "",
    phone: str = "",
    sender_id: str = "",
    sender_name: str = "",
    msg_type: str = "text",
    media_url: str = "",
    booking_no: str = "",
    status: str = "received",
    created_at: Optional[str] = None,
    is_history: bool = False,
    unread_after: str = "",
    media_checksum: str = "",
    cli_msg_id: str = "",
    zalo_msg_type: str = "",
    raw_meta: str = "",
    quote_json: str = "",
    mentions_json: str = "",
    call_json: str = "",
    card_json: str = "",
) -> dict[str, Any]:
    now = created_at or _now()
    meta = {"cli_msg_id": cli_msg_id, "zalo_msg_type": zalo_msg_type, "raw_meta": raw_meta, "quote_json": quote_json,
            "mentions_json": mentions_json, "call_json": call_json, "card_json": card_json}
    with _conn() as conn:
        uid = _active_uid(conn)
        if is_history and msg_id and cli_msg_id:
            # The phone sync stores a message without a global id under its cliMsgId: the same message, not a new one.
            known = conn.execute("SELECT 1 FROM zalo_messages WHERE account_uid = ? AND thread_id = ? AND msg_id = ?;",
                                 (uid, thread_id, cli_msg_id)).fetchone()
            msg_id = cli_msg_id if known else msg_id
        if msg_id:
            dup = _rows(conn, "SELECT * FROM zalo_messages WHERE account_uid = ? AND msg_id = ?;", (uid, msg_id))
            if dup:
                if _merge_duplicate(conn, msg_id, {
                    "direction": direction, "sender_id": sender_id, "sender_name": sender_name, "msg_type": msg_type,
                    "content": content, "media_url": media_url, "created_at": created_at or "",
                    "media_checksum": media_checksum, "status": status, **meta,
                }):
                    dup = _rows(conn, "SELECT * FROM zalo_messages WHERE account_uid = ? AND msg_id = ?;", (uid, msg_id))
                    # Not a new message, but the open chat should redraw it (placeholder upgraded / image now visible).
                    return {"message": dup[0], "duplicate": False, "updated": True, "conversation": get_conversation(thread_id)}
                dup = _rows(conn, "SELECT * FROM zalo_messages WHERE account_uid = ? AND msg_id = ?;", (uid, msg_id))
                return {"message": dup[0], "duplicate": True, "conversation": get_conversation(thread_id)}

        existing = _rows(conn, "SELECT * FROM zalo_conversations WHERE account_uid = ? AND thread_id = ?;", (uid, thread_id))
        driver_id = existing[0].get("driver_id") if existing else None
        if driver_id is None and phone:
            driver_id = _match_driver_id(conn, phone)

        preview = _preview(msg_type, content)

        # `unread_after`: the chat's last message time before this connection. An old message past it was missed while
        # disconnected, so it is unread; without it (a first import) old messages only fill the history.
        # The preview only ever moves forward.
        newest = not is_history or now >= (str(existing[0].get("last_message_at") or "") if existing else "")
        mark_unread = direction == "in" and (not is_history or bool(unread_after and now > unread_after))
        # An outgoing message names its sender (us), not the chat: never rename an existing chat from it.
        if direction == "out" and existing:
            display_name = ""

        if not existing:
            conn.execute(
                """
                INSERT INTO zalo_conversations
                    (account_uid, thread_id, thread_type, display_name, avatar, phone, driver_id,
                     unread_count, last_message_preview, last_message_at, last_direction, updated_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?);
                """,
                (
                    uid,
                    thread_id,
                    thread_type or "user",
                    display_name or sender_name or thread_id,
                    avatar,
                    phone,
                    driver_id,
                    1 if mark_unread else 0,
                    preview,
                    now,
                    direction,
                    now,
                ),
            )
        else:
            unread_delta = 1 if mark_unread else 0
            conn.execute(
                """
                UPDATE zalo_conversations
                SET display_name = COALESCE(NULLIF(?, ''), display_name),
                    avatar = COALESCE(NULLIF(?, ''), avatar),
                    phone = COALESCE(NULLIF(?, ''), phone),
                    driver_id = COALESCE(driver_id, ?),
                    unread_count = unread_count + ?,
                    last_message_preview = CASE WHEN ? THEN ? ELSE last_message_preview END,
                    last_message_at = CASE WHEN ? THEN ? ELSE last_message_at END,
                    last_direction = CASE WHEN ? THEN ? ELSE last_direction END,
                    updated_at = CASE WHEN ? THEN ? ELSE updated_at END
                WHERE account_uid = ? AND thread_id = ?;
                """,
                (
                    display_name,
                    avatar,
                    phone,
                    driver_id,
                    unread_delta,
                    newest, preview,
                    newest, now,
                    newest, direction,
                    newest, now,
                    uid,
                    thread_id,
                ),
            )

        try:
            cur = conn.execute(
                """
                INSERT INTO zalo_messages
                    (account_uid, msg_id, thread_id, direction, sender_id, sender_name, msg_type, content, media_url,
                     booking_no, status, created_at, media_checksum, cli_msg_id, zalo_msg_type, raw_meta, quote_json,
                     mentions_json, call_json, card_json)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?);
                """,
                (uid, msg_id, thread_id, direction, sender_id, sender_name, msg_type, content, media_url, booking_no,
                 status, now, media_checksum, *(meta[c] for c in _META_COLS)),
            )
            msg_row = _rows(conn, "SELECT * FROM zalo_messages WHERE id = ?;", (cur.lastrowid,))[0]
        except sqlite3.IntegrityError:
            dup_rows = _rows(conn, "SELECT * FROM zalo_messages WHERE account_uid = ? AND msg_id = ?;", (uid, msg_id))
            return {"message": dup_rows[0] if dup_rows else None, "duplicate": True, "conversation": get_conversation(thread_id)}
    return {"message": msg_row, "duplicate": False, "conversation": get_conversation(thread_id)}


def record_messages_batch(items: list[dict[str, Any]]) -> int:
    """Bulk insert historical messages (from phone sync or group history) in one transaction."""
    if not items:
        return 0
    now = _now()
    inserted = 0
    latest_by_thread: dict[str, tuple[str, str, str, str, str]] = {}

    with _conn() as conn:
        uid = _active_uid(conn)
        for item in items:
            thread_id = str(item.get("thread_id") or "").strip()
            if not thread_id:
                continue
            msg_id = item.get("msg_id")
            if msg_id:
                dup = conn.execute("SELECT 1 FROM zalo_messages WHERE account_uid = ? AND msg_id = ?;",
                                   (uid, str(msg_id))).fetchone()
                if dup:
                    _merge_duplicate(conn, str(msg_id), item)
                    continue

            direction = str(item.get("direction") or "in")
            thread_type = str(item.get("thread_type") or "user")
            display_name = str(item.get("display_name") or "").strip()
            sender_id = str(item.get("sender_id") or "")
            sender_name = str(item.get("sender_name") or "")
            msg_type = str(item.get("msg_type") or "text")
            content = str(item.get("content") or "")
            media_url = str(item.get("media_url") or "")
            created_at = str(item.get("created_at") or now)

            existing_conv = conn.execute(
                "SELECT last_message_at FROM zalo_conversations WHERE account_uid = ? AND thread_id = ?;", (uid, thread_id)
            ).fetchone()
            if not existing_conv:
                conn.execute(
                    """
                    INSERT INTO zalo_conversations
                        (account_uid, thread_id, thread_type, display_name, updated_at)
                    VALUES (?, ?, ?, ?, ?);
                    """,
                    (uid, thread_id, thread_type, display_name or sender_name or thread_id, now),
                )

            conn.execute(
                """
                INSERT INTO zalo_messages
                    (account_uid, msg_id, thread_id, direction, sender_id, sender_name, msg_type, content, media_url,
                     booking_no, status, created_at, media_checksum, cli_msg_id, zalo_msg_type, raw_meta, quote_json,
                     mentions_json, call_json, card_json)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, '', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?);
                """,
                (
                    uid,
                    str(msg_id) if msg_id else None,
                    thread_id,
                    direction,
                    sender_id,
                    sender_name,
                    msg_type,
                    content,
                    media_url,
                    "sent" if direction == "out" else "received",
                    created_at,
                    str(item.get("media_checksum") or ""),
                    *(str(item.get(c) or "") for c in _META_COLS),
                ),
            )
            inserted += 1

            preview = (_preview(msg_type, content) if msg_type in ("contact", "location") else
                       content.strip() or {"image": "[Hình ảnh]", "call": "[Cuộc gọi]"}.get(msg_type, "[Tin nhắn]"))
            prev_rec = latest_by_thread.get(thread_id)
            if not prev_rec or created_at >= prev_rec[0]:
                latest_by_thread[thread_id] = (created_at, preview[:140], direction, display_name, thread_type)

        for tid, (ts, preview, direction, dname, ttype) in latest_by_thread.items():
            conn.execute(
                """
                UPDATE zalo_conversations
                SET thread_type = COALESCE(NULLIF(?, ''), thread_type),
                    display_name = COALESCE(NULLIF(?, ''), display_name),
                    last_message_preview = CASE WHEN last_message_at = '' OR ? >= last_message_at THEN ? ELSE last_message_preview END,
                    last_direction = CASE WHEN last_message_at = '' OR ? >= last_message_at THEN ? ELSE last_direction END,
                    last_message_at = CASE WHEN last_message_at = '' OR ? >= last_message_at THEN ? ELSE last_message_at END,
                    updated_at = ?
                WHERE account_uid = ? AND thread_id = ?;
                """,
                (ttype, dname, ts, preview, ts, direction, ts, ts, now, uid, tid),
            )
    return inserted


def _reaction_counts(raw: str, icon: str) -> dict[str, int]:
    """One person's taps per icon. A row from before taps were counted has only its icon: one tap."""
    try:
        counts = json.loads(raw) if raw else None
    except ValueError:
        counts = None
    if not isinstance(counts, dict):
        return {icon: 1} if icon else {}
    return {str(k): int(v) for k, v in counts.items()}


def record_reactions(items: list[dict[str, Any]]) -> int:
    """Apply reaction events (live or the recent list Zalo sends on connect). Like Zalo, every tap adds one to that
    person's count for the icon and an empty icon clears all of theirs. Idempotent: an event at or before the last
    one applied to the row (by event id, by time when either side has none) is skipped."""
    now = _now()
    changed = 0
    with _conn() as conn:
        uid = _active_uid(conn)
        for item in items:
            msg_id = str(item.get("msg_id") or "").strip()
            sender_id = str(item.get("sender_id") or "").strip()
            if not msg_id or not sender_id:
                continue
            icon = str(item.get("icon") or "")
            ts = str(item.get("created_at") or now)
            event_id = str(item.get("event_id") or "").strip()
            if not event_id.isdecimal() or int(event_id) == 0:
                event_id = ""
            existing = conn.execute(
                "SELECT updated_at, icon, counts, last_event_id FROM zalo_reactions "
                "WHERE account_uid = ? AND msg_id = ? AND sender_id = ?;",
                (uid, msg_id, sender_id),
            ).fetchone()
            counts: dict[str, int] = {}
            last_event_id = ""
            if existing:
                last_ts, last_icon, raw, last_event_id = existing
                counts = _reaction_counts(raw, last_icon)
                if event_id and last_event_id:
                    if int(event_id) <= int(last_event_id):
                        continue
                elif last_ts > ts or (last_ts == ts and last_icon == icon):
                    continue
            had_any = bool(counts)
            if icon:
                counts[icon] = counts.get(icon, 0) + 1
            else:
                counts = {}
            # A cleared row stays (no icon, no counts), so a replay of the earlier taps does not bring them back.
            conn.execute(
                """
                INSERT INTO zalo_reactions
                    (account_uid, msg_id, thread_id, sender_id, sender_name, icon, updated_at, counts, last_event_id)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(account_uid, msg_id, sender_id) DO UPDATE SET
                    icon = excluded.icon,
                    sender_name = COALESCE(NULLIF(excluded.sender_name, ''), sender_name),
                    thread_id = COALESCE(NULLIF(excluded.thread_id, ''), thread_id),
                    updated_at = MAX(excluded.updated_at, updated_at),
                    counts = excluded.counts,
                    last_event_id = excluded.last_event_id;
                """,
                (uid, msg_id, str(item.get("thread_id") or ""), sender_id, str(item.get("sender_name") or ""), icon, ts,
                 json.dumps(counts), event_id or last_event_id),
            )
            if icon or had_any:
                changed += 1
    return changed


def _attach_reactions(conn: sqlite3.Connection, rows: list[dict[str, Any]]) -> None:
    """Add `reactions`: [{icon, count, mine, names, people}] to each message (count = taps), most used icon first.
    people = who tapped it: [{uid, name, avatar, count, mine}]."""
    ids = [r["msg_id"] for r in rows if r.get("msg_id")]
    for r in rows:
        r["reactions"] = []
    if not ids:
        return
    own_uid = _active_uid(conn)
    placeholders = ",".join("?" * len(ids))
    grouped: dict[str, dict[str, dict[str, Any]]] = {}
    found = conn.execute(
        f"SELECT msg_id, sender_id, sender_name, icon, counts FROM zalo_reactions "
        f"WHERE account_uid = ? AND msg_id IN ({placeholders}) ORDER BY updated_at;",
        (own_uid, *ids),
    ).fetchall()
    known_names, avatars = _people(conn, sorted({row[1] for row in found}))
    # Our own name and picture are kept with the account, not among the people we chat with
    own = conn.execute("SELECT display_name, avatar FROM zalo_accounts WHERE uid = ?;", (own_uid,)).fetchone()
    if own_uid and own:
        known_names[own_uid] = own[0] or known_names.get(own_uid, "")
        avatars[own_uid] = own[1] or avatars.get(own_uid, "")
    for msg_id, sender_id, sender_name, last_icon, raw in found:
        for icon, taps in _reaction_counts(raw, last_icon).items():
            entry = grouped.setdefault(msg_id, {}).setdefault(
                icon, {"icon": icon, "count": 0, "mine": False, "names": [], "people": []})
            entry["count"] += taps
            mine = bool(own_uid) and sender_id == own_uid
            entry["mine"] = entry["mine"] or mine
            if sender_name:
                entry["names"].append(sender_name)
            entry["people"].append({
                "uid": sender_id, "name": known_names.get(sender_id) or sender_name,
                "avatar": avatars.get(sender_id, ""), "count": taps, "mine": mine,
            })
    for r in rows:
        by_icon = grouped.get(r.get("msg_id") or "")
        if by_icon:
            r["reactions"] = sorted(by_icon.values(), key=lambda e: -e["count"])


def _attach_pinned(conn: sqlite3.Connection, rows: list[dict[str, Any]]) -> None:
    """Add `pinned`: whether the message is pinned in its chat (see pin_message)."""
    ids = [r["id"] for r in rows]
    pinned: set[int] = set()
    if ids:
        placeholders = ",".join("?" * len(ids))
        pinned = {row[0] for row in conn.execute(
            f"SELECT message_id FROM zalo_pinned_messages WHERE account_uid = ? AND message_id IN ({placeholders});",
            (_active_uid(conn), *ids),
        )}
    for r in rows:
        r["pinned"] = r["id"] in pinned


def _attach_senders(conn: sqlite3.Connection, rows: list[dict[str, Any]]) -> None:
    """Give each incoming message `sender_name` / `sender_avatar`. Messages synced from the phone arrive without a
    name, so it is looked up: the name Zalo sent with another message of that person, else their 1:1 chat (the
    linked driver's name first), else the name a group read receipt gave them."""
    for r in rows:
        r["sender_avatar"] = ""
    ids = sorted({r["sender_id"] for r in rows if r.get("direction") == "in" and r.get("sender_id")})
    if not ids:
        return
    names, avatars = _people(conn, ids)
    for r in rows:
        sid = r.get("sender_id") or ""
        if r.get("direction") != "in" or not sid:
            continue
        if not r.get("sender_name"):
            r["sender_name"] = names.get(sid, "")
        r["sender_avatar"] = avatars.get(sid, "")


def _people(conn: sqlite3.Connection, ids: list[str]) -> tuple[dict[str, str], dict[str, str]]:
    """Names and avatars of Zalo users by uid, from what the app has seen of them (see _attach_senders)."""
    if not ids:
        return {}, {}
    uid = _active_uid(conn)
    marks = ",".join("?" * len(ids))
    names: dict[str, str] = {}
    avatars: dict[str, str] = {}
    for sid, name in conn.execute(
        f"SELECT sender_id, sender_name FROM zalo_messages WHERE account_uid = ? AND sender_id IN ({marks}) "
        f"AND sender_name != '' ORDER BY created_at, id;",
        (uid, *ids),
    ):
        names[sid] = name  # the latest wins
    for tid, name, avatar in conn.execute(
        f"SELECT c.thread_id, COALESCE(NULLIF(d.name, ''), c.display_name), c.avatar FROM zalo_conversations c "
        f"LEFT JOIN fleet_drivers d ON d.id = c.driver_id AND d.deleted_at IS NULL "
        f"WHERE c.account_uid = ? AND c.thread_type = 'user' AND c.thread_id IN ({marks});",
        (uid, *ids),
    ):
        if name and name != tid:
            names.setdefault(tid, name)
        if avatar:
            avatars[tid] = avatar
    for rid, name in conn.execute(
        f"SELECT uid, name FROM zalo_receipts WHERE account_uid = ? AND name != '' AND uid IN ({marks});", (uid, *ids)
    ):
        names.setdefault(rid, name)
    for pid, name, avatar in conn.execute(
        f"SELECT uid, name, avatar FROM zalo_people WHERE account_uid = ? AND uid IN ({marks});", (uid, *ids)
    ):
        if name:
            names.setdefault(pid, name)
        if avatar:
            avatars.setdefault(pid, avatar)
    return names, avatars


def save_people(items: list[dict[str, Any]]) -> int:
    """Remember the name / avatar of Zalo users (a group's member list). A blank value keeps what was known."""
    now = _now()
    saved = 0
    with _conn() as conn:
        uid = _active_uid(conn)
        if not uid:
            return 0
        for item in items:
            pid = str(item.get("uid") or "").strip()
            name = str(item.get("name") or "").strip()
            avatar = str(item.get("avatar") or "").strip()
            if not pid or pid == uid or not (name or avatar):
                continue
            conn.execute(
                "INSERT INTO zalo_people (account_uid, uid, name, avatar, updated_at) VALUES (?, ?, ?, ?, ?) "
                "ON CONFLICT(account_uid, uid) DO UPDATE SET "
                "name = CASE WHEN excluded.name != '' THEN excluded.name ELSE name END, "
                "avatar = CASE WHEN excluded.avatar != '' THEN excluded.avatar ELSE avatar END, "
                "updated_at = excluded.updated_at;",
                (uid, pid, name, avatar, now),
            )
            saved += 1
    return saved


def _attach_quotes(conn: sqlite3.Connection, rows: list[dict[str, Any]]) -> None:
    """Give each reply `quote`: {ref_id, mine, sender_id, sender_name, text} — the quoted message found in the
    database (by msgId or cliMsgId) gives the row to jump to, whether it is ours, and a name / text Zalo left out.
    None when the message quotes nothing."""
    uid = _active_uid(conn)
    for r in rows:
        q = _json_or_empty(r.get("quote_json") or "")
        if not isinstance(q, dict) or not q:
            r["quote"] = None
            continue
        ids = _ids_of(q, "msg_id", "cli_msg_id")
        ref = None
        if ids:
            marks = ",".join("?" * len(ids))
            ref = conn.execute(
                f"SELECT id, direction, sender_id, sender_name, content FROM zalo_messages "
                f"WHERE account_uid = ? AND thread_id = ? AND (msg_id IN ({marks}) OR cli_msg_id IN ({marks})) LIMIT 1;",
                (uid, r["thread_id"], *ids, *ids),
            ).fetchone()
        sender_id = str(q.get("sender_id") or (ref[2] if ref else "") or "")
        r["quote"] = {
            "ref_id": ref[0] if ref else None,
            "mine": bool((ref and ref[1] == "out") or (uid and sender_id == uid)),
            "sender_id": sender_id,
            "sender_name": str(q.get("sender_name") or (ref[3] if ref else "") or ""),
            "text": str(q.get("text") or (ref[4] if ref else "") or ""),
        }


def list_messages(thread_id: str, limit: int = 50, before_id: Optional[int] = None) -> list[dict[str, Any]]:
    with _conn() as conn:
        uid = _active_uid(conn)
        if not uid:
            return []
        lim = max(1, min(limit, 200))
        anchor = None
        if before_id:
            anchor = conn.execute(
                "SELECT created_at, id FROM zalo_messages WHERE id = ? AND account_uid = ? AND thread_id = ?;",
                (before_id, uid, thread_id),
            ).fetchone()
        if anchor:
            # Page by the same (created_at, id) order the chat shows: phone-synced history is inserted after
            # newer live messages, so a plain `id < before_id` would skip or repeat messages.
            rows = _rows(
                conn,
                """
                SELECT * FROM zalo_messages
                WHERE account_uid = ? AND thread_id = ? AND (created_at < ? OR (created_at = ? AND id < ?))
                ORDER BY created_at DESC, id DESC LIMIT ?;
                """,
                (uid, thread_id, anchor[0], anchor[0], anchor[1], lim),
            )
        else:
            rows = _rows(
                conn,
                "SELECT * FROM zalo_messages WHERE account_uid = ? AND thread_id = ? "
                "ORDER BY created_at DESC, id DESC LIMIT ?;",
                (uid, thread_id, lim),
            )
        rows.reverse()
        _attach_reactions(conn, rows)
        _attach_senders(conn, rows)
        _attach_quotes(conn, rows)
        _attach_pinned(conn, rows)
        return rows


def message_neighborhood(thread_id: str, message_id: int, account_uid: str) -> list[dict[str, Any]]:
    with _conn() as conn:
        uid = _active_uid(conn)
        if not uid or uid != account_uid:
            return []
        anchor = conn.execute(
            "SELECT created_at FROM zalo_messages WHERE id = ? AND account_uid = ? AND thread_id = ?",
            (message_id, uid, thread_id),
        ).fetchone()
        if not anchor:
            return []
        before = _rows(conn, """
            SELECT * FROM zalo_messages WHERE account_uid = ? AND thread_id = ? AND (created_at, id) <= (?, ?)
            ORDER BY created_at DESC, id DESC LIMIT 50;
        """, (uid, thread_id, anchor[0], message_id))
        after = _rows(conn, """
            SELECT * FROM zalo_messages WHERE account_uid = ? AND thread_id = ? AND (created_at, id) > (?, ?)
            ORDER BY created_at, id LIMIT 25;
        """, (uid, thread_id, anchor[0], message_id))
        rows = list(reversed(before)) + after
        _attach_reactions(conn, rows)
        _attach_senders(conn, rows)
        _attach_quotes(conn, rows)
        _attach_pinned(conn, rows)
        return rows


_FOLD_EXTRA = str.maketrans({"đ": "d", "Đ": "d"})


def fold_text(text: Any) -> str:
    """Lower case without Vietnamese accents, so "Đã giao" is found by "da giao" (SQLite LIKE only folds ASCII)."""
    s = unicodedata.normalize("NFD", str(text or "").translate(_FOLD_EXTRA))
    return "".join(ch for ch in s if unicodedata.category(ch) != "Mn").lower()


SEARCH_TYPES = ("text", "image", "file", "voice", "sticker", "link", "contact", "location", "call")


def search_messages(
    q: str = "",
    thread_id: str = "",
    msg_type: str = "",
    recalled_only: bool = False,
    date_from: str = "",
    date_to: str = "",
    limit: int = 100,
    offset: int = 0,
) -> dict[str, Any]:
    """Every saved message of the active account, recalled ones included (marked by `recalled_at`), matching the
    words in `q` (in the text, file name, sender or chat name, accents and case ignored) and the filters.
    msg_type "link" is a shared web page (stored as a photo row whose link is not a Zalo file); "sticker" also
    covers stickers stored as text. Newest first."""
    lim = max(1, min(int(limit or 100), 500))
    with _conn() as conn:
        uid = _active_uid(conn)
        if not uid:
            return {"items": [], "total": 0}
        conn.create_function("vn_fold", 1, fold_text, deterministic=True)
        where = ["m.account_uid = ?"]
        params: list[Any] = [uid]
        if thread_id:
            where.append("m.thread_id = ?")
            params.append(thread_id)
        if recalled_only:
            where.append("m.recalled_at != ''")
        if date_from:
            where.append("m.created_at >= ?")
            params.append(date_from[:10])
        if date_to:
            where.append("m.created_at < date(?, '+1 day')")
            params.append(date_to[:10])
        zalo_file = ("(m.media_url LIKE '%.zdn.vn/%' OR m.media_url LIKE '%.zadn.vn/%' OR m.media_url LIKE '%.dlfl.vn/%'"
                     " OR m.media_url LIKE '%zaloapp.com/%')")
        sticker = "(m.content LIKE '[^%^]')"
        if msg_type == "link":
            where.append(f"m.msg_type = 'image' AND m.media_url LIKE 'http%' AND NOT {zalo_file}")
        elif msg_type == "image":
            where.append(f"m.msg_type = 'image' AND (m.media_url = '' OR {zalo_file})")
        elif msg_type == "sticker":
            where.append(f"(m.msg_type = 'sticker' OR {sticker})")
        elif msg_type == "voice":
            where.append("(m.msg_type = 'voice' OR (m.msg_type = 'file' AND m.content = '[Tin nhắn thoại]'))")
        elif msg_type == "text":
            where.append(f"m.msg_type IN ('text', 'other') AND NOT {sticker}")
        elif msg_type:
            where.append("m.msg_type = ?")
            params.append(msg_type)
        for word in fold_text(q).split():
            where.append("vn_fold(m.content || ' ' || m.sender_name || ' ' || COALESCE(c.display_name, '') "
                         "|| ' ' || m.media_url) LIKE ?")
            params.append(f"%{word}%")
        sql_from = (" FROM zalo_messages m LEFT JOIN zalo_conversations c "
                    "ON c.account_uid = m.account_uid AND c.thread_id = m.thread_id WHERE " + " AND ".join(where))
        total = conn.execute("SELECT COUNT(*)" + sql_from, params).fetchone()[0]
        rows = _rows(
            conn,
            "SELECT m.*, COALESCE(c.display_name, m.thread_id) AS conversation_name, "
            "COALESCE(c.thread_type, 'user') AS thread_type, COALESCE(c.avatar, '') AS conversation_avatar" + sql_from
            + " ORDER BY m.created_at DESC, m.id DESC LIMIT ? OFFSET ?;",
            (*params, lim, max(0, int(offset or 0))),
        )
        _attach_senders(conn, rows)
        own = conn.execute("SELECT avatar FROM zalo_sessions WHERE id = 1;").fetchone()
        own_avatar = (own[0] if own else "") or ""
        for r in rows:
            if r.get("direction") == "out":
                r["sender_avatar"] = own_avatar
            elif not r.get("sender_avatar") and r.get("thread_type") != "group":
                r["sender_avatar"] = r.get("conversation_avatar") or ""  # 1:1 chat: the other person
        return {"items": rows, "total": total}


def _ids_of(item: dict[str, Any], *keys: str) -> list[str]:
    """Usable Zalo ids from an event item ('' and '0' mean none)."""
    out = []
    for k in keys:
        v = item.get(k)
        vals = v if isinstance(v, list) else [v]
        for x in vals:
            x = str(x or "").strip()
            if x and x != "0" and x not in out:
                out.append(x)
    return out


def mark_recalled(items: list[dict[str, Any]]) -> set[str]:
    """Messages taken back on Zalo (by anyone). They keep their content and only get `recalled_at`; a recall seen
    again changes nothing. Returns the threads that changed."""
    now = _now()
    threads: set[str] = set()
    with _conn() as conn:
        uid = _active_uid(conn)
        for item in items:
            msg_ids = _ids_of(item, "msg_id")
            cli_ids = _ids_of(item, "cli_msg_id")
            if not msg_ids and not cli_ids:
                continue
            conds, params = [], []
            if msg_ids:
                conds.append(f"msg_id IN ({','.join('?' * len(msg_ids))})")
                params += msg_ids
            if cli_ids:
                conds.append(f"cli_msg_id IN ({','.join('?' * len(cli_ids))})")
                params += cli_ids
            where = f"account_uid = ? AND recalled_at = '' AND ({' OR '.join(conds)})"
            for (tid,) in conn.execute(f"SELECT thread_id FROM zalo_messages WHERE {where};", (uid, *params)).fetchall():
                threads.add(tid)
            conn.execute(f"UPDATE zalo_messages SET recalled_at = ? WHERE {where};", (now, uid, *params))
    return threads


def _find_message(conn: sqlite3.Connection, uid: str, thread_id: str, ids: list[str]) -> Optional[tuple]:
    """(id, created_at) of the message an event names by its msgId or cliMsgId."""
    if not ids:
        return None
    marks = ",".join("?" * len(ids))
    return conn.execute(
        f"SELECT id, created_at FROM zalo_messages WHERE account_uid = ? AND thread_id = ? "
        f"AND (msg_id IN ({marks}) OR cli_msg_id IN ({marks})) ORDER BY created_at DESC, id DESC LIMIT 1;",
        (uid, thread_id, *ids, *ids),
    ).fetchone()


def _position(conn: sqlite3.Connection, row_id: Optional[int]) -> Optional[tuple]:
    if not row_id:
        return None
    r = conn.execute("SELECT created_at, id FROM zalo_messages WHERE id = ?;", (row_id,)).fetchone()
    return (r[0], r[1]) if r else None


def record_receipts(items: list[dict[str, Any]]) -> int:
    """Delivered / seen reports: each person's receipt only moves forward to a later message. Our own account is
    never a reader. Returns how many receipts moved."""
    now = _now()
    changed = 0
    with _conn() as conn:
        uid = _active_uid(conn)
        for item in items:
            thread_id = str(item.get("thread_id") or "")
            reader = str(item.get("uid") or "")
            kind = str(item.get("kind") or "")
            if not thread_id or not reader or reader == uid or kind not in ("delivered", "seen"):
                continue
            found = _find_message(conn, uid, thread_id, _ids_of(item, "msg_ids"))
            if not found:
                continue
            target = (found[1], found[0])
            cols = ["delivered_id", "seen_id"] if kind == "seen" else ["delivered_id"]
            existing = conn.execute(
                "SELECT delivered_id, seen_id FROM zalo_receipts WHERE account_uid = ? AND thread_id = ? AND uid = ?;",
                (uid, thread_id, reader),
            ).fetchone()
            if not existing:
                conn.execute("INSERT INTO zalo_receipts (account_uid, thread_id, uid, name, updated_at) VALUES (?, ?, ?, ?, ?);",
                             (uid, thread_id, reader, str(item.get("name") or ""), now))
                existing = (None, None)
            moved = False
            for col in cols:
                current = _position(conn, existing[0] if col == "delivered_id" else existing[1])
                if current is None or target > current:
                    conn.execute(f"UPDATE zalo_receipts SET {col} = ?, updated_at = ? "
                                 f"WHERE account_uid = ? AND thread_id = ? AND uid = ?;",
                                 (found[0], now, uid, thread_id, reader))
                    moved = True
            if item.get("name"):
                conn.execute("UPDATE zalo_receipts SET name = ? WHERE account_uid = ? AND thread_id = ? AND uid = ?;",
                             (str(item["name"]), uid, thread_id, reader))
            changed += 1 if moved else 0
    return changed


def receipt_summary(thread_id: str) -> dict[str, Any]:
    """Where the last message we sent in a chat stands: 'sent', 'delivered' or 'seen' ('' when we sent none),
    with the names of the people who saw it (groups)."""
    with _conn() as conn:
        uid = _active_uid(conn)
        last = conn.execute(
            "SELECT id, created_at FROM zalo_messages WHERE account_uid = ? AND thread_id = ? AND direction = 'out' "
            "ORDER BY created_at DESC, id DESC LIMIT 1;",
            (uid, thread_id),
        ).fetchone()
        if not last:
            return {"last_out_id": None, "status": "", "seen_by": [], "seen_users": []}
        mark = (last[1], last[0])
        delivered = False
        seen: list[tuple[str, str]] = []
        for reader, name, d_id, s_id in conn.execute(
            "SELECT uid, name, delivered_id, seen_id FROM zalo_receipts WHERE account_uid = ? AND thread_id = ?;",
            (uid, thread_id),
        ).fetchall():
            if reader == uid:
                continue
            s_pos = _position(conn, s_id)
            if s_pos and s_pos >= mark:
                seen.append((reader, name))
                continue
            d_pos = _position(conn, d_id)
            if d_pos and d_pos >= mark:
                delivered = True
        status = "seen" if seen else "delivered" if delivered else "sent"
        # Receipts usually come without a name: look each reader up like a message sender.
        names, avatars = _people(conn, [r for r, _ in seen])
        users = [{"uid": r, "name": n or names.get(r, ""), "avatar": avatars.get(r, "")} for r, n in seen]
        return {
            "last_out_id": last[0],
            "status": status,
            "seen_by": [u["name"] or u["uid"] for u in users],
            "seen_users": users,
        }


def _json_or_empty(raw: str) -> Any:
    try:
        return json.loads(raw) if raw else {}
    except (TypeError, ValueError):
        return {}


def seen_target(thread_id: str) -> Optional[dict[str, Any]]:
    """The newest incoming message Zalo can be told we saw (it needs the fields the listener kept)."""
    with _conn() as conn:
        rows = _rows(
            conn,
            "SELECT msg_id, cli_msg_id, zalo_msg_type, raw_meta, thread_id FROM zalo_messages "
            "WHERE account_uid = ? AND thread_id = ? AND direction = 'in' AND raw_meta != '' AND cli_msg_id != '' "
            "ORDER BY created_at DESC, id DESC LIMIT 1;",
            (_active_uid(conn), thread_id),
        )
    if not rows:
        return None
    r = rows[0]
    r["raw_meta"] = _json_or_empty(r["raw_meta"])
    with _conn() as conn:
        conv = conn.execute("SELECT thread_type FROM zalo_conversations WHERE account_uid = ? AND thread_id = ?;",
                            (_active_uid(conn), thread_id)).fetchone()
    r["thread_type"] = conv[0] if conv else "user"
    return r


def message_ref(message_id: int) -> Optional[dict[str, Any]]:
    """What the bridge needs to act on a message on Zalo (reply, react, recall, forward)."""
    with _conn() as conn:
        rows = _rows(
            conn,
            "SELECT m.id, m.msg_id, m.cli_msg_id, m.zalo_msg_type, m.raw_meta, m.thread_id, m.direction, m.msg_type, "
            "m.content, m.media_url, m.sender_id, m.sender_name, m.created_at, m.recalled_at, "
            "COALESCE(c.thread_type, 'user') AS thread_type "
            "FROM zalo_messages m LEFT JOIN zalo_conversations c "
            "ON c.account_uid = m.account_uid AND c.thread_id = m.thread_id "
            "WHERE m.id = ? AND m.account_uid = ?;",
            (message_id, _active_uid(conn)),
        )
    if not rows:
        return None
    r = rows[0]
    r["raw_meta"] = _json_or_empty(r["raw_meta"])
    return r


def pin_message(message_id: int, on_zalo: bool = False) -> Optional[str]:
    """Pin a message of the active account to the top of its chat. Returns its thread_id, None = no such message."""
    with _conn() as conn:
        uid = _active_uid(conn)
        row = conn.execute(
            "SELECT thread_id FROM zalo_messages WHERE id = ? AND account_uid = ?;", (message_id, uid)
        ).fetchone() if uid else None
        if not row:
            return None
        conn.execute(
            "INSERT OR REPLACE INTO zalo_pinned_messages (account_uid, thread_id, message_id, pinned_at, on_zalo) "
            "VALUES (?, ?, ?, ?, ?);",
            (uid, row[0], message_id, _now(), 1 if on_zalo else 0),
        )
        return row[0]


def unpin_message(message_id: int) -> bool:
    with _conn() as conn:
        uid = _active_uid(conn)
        cur = conn.execute(
            "DELETE FROM zalo_pinned_messages WHERE account_uid = ? AND message_id = ?;", (uid, message_id)
        )
        return cur.rowcount > 0


def list_pinned(thread_id: str) -> list[dict[str, Any]]:
    """The chat's pinned messages, latest pin first, each with a one-line `preview`."""
    with _conn() as conn:
        uid = _active_uid(conn)
        if not uid:
            return []
        rows = _rows(
            conn,
            "SELECT m.id, m.thread_id, m.direction, m.sender_id, m.sender_name, m.msg_type, m.content, "
            "m.created_at, m.recalled_at, m.msg_id, m.cli_msg_id, p.pinned_at, p.on_zalo "
            "FROM zalo_pinned_messages p JOIN zalo_messages m ON m.id = p.message_id AND m.account_uid = p.account_uid "
            "WHERE p.account_uid = ? AND p.thread_id = ? ORDER BY p.pinned_at DESC, p.message_id DESC;",
            (uid, thread_id),
        )
        _attach_senders(conn, rows)
    for r in rows:
        r["preview"] = _preview(r["msg_type"], r["content"])
        r["on_zalo"] = bool(r["on_zalo"])
    return rows


def sync_zalo_pins(thread_id: str, items: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Match the chat's pins to what Zalo has pinned (items: [{msg_id, cli_msg_id}], latest first): pin the messages
    found here, and drop pins made on Zalo that are no longer there. Pins kept in the app only stay."""
    with _conn() as conn:
        uid = _active_uid(conn)
        if not uid:
            return []
        found: list[int] = []
        for it in items:
            ids = [str(it.get(k) or "") for k in ("msg_id", "cli_msg_id")]
            row = None
            if ids[0]:
                row = conn.execute("SELECT id FROM zalo_messages WHERE account_uid = ? AND thread_id = ? AND msg_id = ?;",
                                   (uid, thread_id, ids[0])).fetchone()
            if not row and ids[1]:
                row = conn.execute("SELECT id FROM zalo_messages WHERE account_uid = ? AND thread_id = ? "
                                   "AND cli_msg_id = ?;", (uid, thread_id, ids[1])).fetchone()
            if row and row[0] not in found:
                found.append(row[0])
        placeholders = ",".join("?" * len(found))
        conn.execute(
            "DELETE FROM zalo_pinned_messages WHERE account_uid = ? AND thread_id = ? AND on_zalo = 1"
            + (f" AND message_id NOT IN ({placeholders})" if found else "") + ";",
            (uid, thread_id, *found),
        )
        existing = {r[0]: r[1] for r in conn.execute(
            "SELECT message_id, pinned_at FROM zalo_pinned_messages WHERE account_uid = ? AND thread_id = ?;",
            (uid, thread_id))}
        now = _now()
        # Zalo lists the latest pin first; new ones get times that keep that order in the bar.
        for i, mid in enumerate(reversed(found)):
            if mid in existing:
                conn.execute("UPDATE zalo_pinned_messages SET on_zalo = 1 WHERE account_uid = ? AND message_id = ?;",
                             (uid, mid))
            else:
                conn.execute(
                    "INSERT INTO zalo_pinned_messages (account_uid, thread_id, message_id, pinned_at, on_zalo) "
                    "VALUES (?, ?, ?, ?, 1);", (uid, thread_id, mid, f"{now}.{i:03d}"))
    return list_pinned(thread_id)


def list_link_candidates() -> list[dict[str, Any]]:
    """Working drivers for the "Gắn với tài xế" picker, with the chat each is already linked to (if any)."""
    with _conn() as conn:
        rows = _rows(
            conn,
            """
            SELECT
                d.id, d.name, d.phone, d.status,
                v.plate AS vehicle_plate,
                (SELECT c.thread_id FROM zalo_conversations c
                 WHERE c.account_uid = :uid AND c.driver_id = d.id LIMIT 1) AS linked_thread_id,
                (SELECT c.display_name FROM zalo_conversations c
                 WHERE c.account_uid = :uid AND c.driver_id = d.id LIMIT 1) AS linked_name
            FROM fleet_drivers d
            LEFT JOIN fleet_assignments a ON a.driver_id = d.id AND a.ended_at IS NULL
            LEFT JOIN fleet_vehicles v ON v.id = a.vehicle_id AND v.deleted_at IS NULL
            WHERE d.deleted_at IS NULL AND d.status != 'left'
            ORDER BY d.name COLLATE NOCASE ASC;
            """,
            {"uid": _active_uid(conn)},
        )
        return rows


def list_unlinked_drivers() -> list[dict[str, Any]]:
    with _conn() as conn:
        uid = _active_uid(conn)
        if not uid:
            return []
        return _rows(
            conn,
            """
            SELECT
                d.id, d.name, d.phone, d.status,
                v.plate AS vehicle_plate
            FROM fleet_drivers d
            LEFT JOIN zalo_conversations c ON c.driver_id = d.id AND c.account_uid = :uid
            LEFT JOIN fleet_assignments a ON a.driver_id = d.id AND a.ended_at IS NULL
            LEFT JOIN fleet_vehicles v ON v.id = a.vehicle_id AND v.deleted_at IS NULL
            WHERE d.deleted_at IS NULL
              AND d.status != 'left'
              AND c.thread_id IS NULL
            ORDER BY d.name ASC;
            """,
            {"uid": uid},
        )


def _attach_labels(conn: sqlite3.Connection, uid: str, rows: list[dict[str, Any]]) -> None:
    """Give every conversation row its `label_ids` (in the labels' own order)."""
    for r in rows:
        r["label_ids"] = []
    if not rows or not uid:
        return
    by_thread = {r["thread_id"]: r for r in rows}
    for thread_id, label_id in conn.execute(
        """
        SELECT cl.thread_id, cl.label_id FROM zalo_conversation_labels cl
        JOIN zalo_labels l ON l.id = cl.label_id
        WHERE cl.account_uid = ?
        ORDER BY l.sort, l.id;
        """,
        (uid,),
    ):
        row = by_thread.get(thread_id)
        if row is not None:
            row["label_ids"].append(label_id)


def _clean_color(color: Optional[str]) -> str:
    return color if color in LABEL_COLORS else "slate"


def list_labels() -> list[dict[str, Any]]:
    with _conn() as conn:
        return _rows(conn, "SELECT id, name, color, sort FROM zalo_labels ORDER BY sort, id;")


def get_label(label_id: int) -> Optional[dict[str, Any]]:
    with _conn() as conn:
        rows = _rows(conn, "SELECT id, name, color, sort FROM zalo_labels WHERE id = ?;", (label_id,))
        return rows[0] if rows else None


def create_label(name: str, color: str = "slate") -> dict[str, Any]:
    with _conn() as conn:
        sort = conn.execute("SELECT COALESCE(MAX(sort), -1) + 1 FROM zalo_labels;").fetchone()[0]
        cur = conn.execute("INSERT INTO zalo_labels (name, color, sort, created_at) VALUES (?, ?, ?, ?);",
                           (name.strip(), _clean_color(color), sort, _now()))
        label_id = cur.lastrowid
    return get_label(label_id)  # type: ignore[return-value]


def update_label(label_id: int, *, name: Optional[str] = None, color: Optional[str] = None,
                 sort: Optional[int] = None) -> Optional[dict[str, Any]]:
    updates: list[str] = []
    params: list[Any] = []
    if name is not None:
        updates.append("name = ?")
        params.append(name.strip())
    if color is not None:
        updates.append("color = ?")
        params.append(_clean_color(color))
    if sort is not None:
        updates.append("sort = ?")
        params.append(sort)
    with _conn() as conn:
        if updates:
            conn.execute(f"UPDATE zalo_labels SET {', '.join(updates)} WHERE id = ?;", (*params, label_id))
    return get_label(label_id)


def delete_label(label_id: int) -> bool:
    with _conn() as conn:
        # Foreign keys cascade too; done here as well so it holds on a connection without them.
        conn.execute("DELETE FROM zalo_conversation_labels WHERE label_id = ?;", (label_id,))
        return conn.execute("DELETE FROM zalo_labels WHERE id = ?;", (label_id,)).rowcount > 0


def set_conversation_labels(thread_id: str, label_ids: list[int]) -> Optional[dict[str, Any]]:
    """Replace the chat's labels with exactly `label_ids` (unknown ids are ignored). None = no such chat."""
    with _conn() as conn:
        uid = _active_uid(conn)
        if not uid or not conn.execute(
            "SELECT 1 FROM zalo_conversations WHERE account_uid = ? AND thread_id = ?;", (uid, thread_id)
        ).fetchone():
            return None
        known = {row[0] for row in conn.execute("SELECT id FROM zalo_labels;")}
        conn.execute("DELETE FROM zalo_conversation_labels WHERE account_uid = ? AND thread_id = ?;", (uid, thread_id))
        for lid in dict.fromkeys(label_ids):
            if lid in known:
                conn.execute(
                    "INSERT INTO zalo_conversation_labels (account_uid, thread_id, label_id) VALUES (?, ?, ?);",
                    (uid, thread_id, lid),
                )
    return get_conversation(thread_id)


def list_templates() -> list[dict[str, Any]]:
    with _conn() as conn:
        return _rows(conn, "SELECT * FROM zalo_templates ORDER BY id ASC;")


def create_template(name: str, content: str, shortcut: str = "", category: str = "general") -> dict[str, Any]:
    now = _now()
    with _conn() as conn:
        cur = conn.execute(
            """
            INSERT INTO zalo_templates (name, shortcut, category, content, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?);
            """,
            (name.strip(), shortcut.strip(), category.strip() or "general", content, now, now),
        )
        return _rows(conn, "SELECT * FROM zalo_templates WHERE id = ?;", (cur.lastrowid,))[0]


def update_template(
    template_id: int,
    *,
    name: Optional[str] = None,
    shortcut: Optional[str] = None,
    category: Optional[str] = None,
    content: Optional[str] = None,
) -> Optional[dict[str, Any]]:
    now = _now()
    with _conn() as conn:
        existing = _rows(conn, "SELECT * FROM zalo_templates WHERE id = ?;", (template_id,))
        if not existing:
            return None
        cur = existing[0]
        conn.execute(
            """
            UPDATE zalo_templates
            SET name = ?, shortcut = ?, category = ?, content = ?, updated_at = ?
            WHERE id = ?;
            """,
            (
                name.strip() if name is not None else cur["name"],
                shortcut.strip() if shortcut is not None else cur["shortcut"],
                category.strip() if category is not None else cur["category"],
                content if content is not None else cur["content"],
                now,
                template_id,
            ),
        )
        return _rows(conn, "SELECT * FROM zalo_templates WHERE id = ?;", (template_id,))[0]


def delete_template(template_id: int) -> bool:
    with _conn() as conn:
        cur = conn.execute("DELETE FROM zalo_templates WHERE id = ?;", (template_id,))
        return cur.rowcount > 0
