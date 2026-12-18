"""Fuel log (sổ đổ dầu): one row per fill, read from the gate guard's Zalo reports or typed by hand.

- The user picks the Zalo chats to watch (kept in system_settings, per Zalo account). Every text or photo caption
  sent there is read by services/fuel_parser.py; a message that looks like a report becomes a row.
- Nothing is thrown away and nothing is final: what needs a look (a missing field, an unknown truck, ODO going
  backwards, a ticket number used twice, a recalled message, an odd consumption) is worked out each time the log is
  read, so an edit or a new truck in the fleet clears or raises the flags at once. The user confirms a row to say
  "checked", or dismisses it.
- Consumption uses the full-to-full method: km of a fill = its ODO - the truck's previous ODO, L/100km = its litres /
  those km * 100. The first fill of a truck has no interval.
- The log is fleet data: it is not split by Zalo account (rows remember the account and chat they came from).
"""
import json
import logging
import re
import sqlite3
from datetime import date, datetime, timedelta
from statistics import median
from typing import Any, Optional

from backend.app.core.fuel_reconciliation import ISSUERS, ROLES, SLOTS, SLOT_OF, reconcile
from backend.app.services.fuel_photo_parser import ticket_key
from backend.app.core.timezone import now_vn_str
from backend.app.services.fuel_parser import clean_plate, fold, looks_like_fuel_report, parse_fuel_message, parse_liters

logger = logging.getLogger("backend.fuel")

KEY_WATCH = "fuel_watch_threads"
STATUSES = ("new", "confirmed", "dismissed")
WARNINGS = ("missing_liters", "missing_ticket", "missing_plate", "missing_odo", "unknown_plate", "odo_backwards",
            "duplicate_ticket", "recalled", "unusual_consumption", "liters_mismatch", "odo_mismatch", "guard_late")
# The four photos a fill is proven by: the ticket (or the fuel app's form), the truck's plate, the pump display, the ODO
PROOF_SLOTS = ("ticket", "plate", "pump", "odo")
_SLOT_OF = {"ticket": "ticket", "form": "ticket", "plate": "plate", "pump": "pump", "odometer": "odo"}
# A ticket with no report from the guard after this many hours needs a look
GUARD_LATE_HOURS = 6
# Litres on the ticket vs the pump display, ODO typed on the form vs the dashboard: more apart than this is flagged
LITERS_TOLERANCE = 1.0
ODO_TOLERANCE = 50
# A fill whose L/100km strays this far from the truck's usual figure is flagged (needs 3 intervals to judge)
UNUSUAL_RATIO = 0.3
MAX_LITERS = 5000
MAX_ODO = 10_000_000


class FuelError(Exception):
    def __init__(self, message: str, status: int = 400):
        super().__init__(message)
        self.status = status


def _conn():
    from backend.app.core.database import get_connection
    return get_connection()


def create_fuel_tables(conn: sqlite3.Connection) -> None:
    conn.execute("""
        CREATE TABLE IF NOT EXISTS fuel_entries (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            message_id INTEGER UNIQUE,
            account_uid TEXT NOT NULL DEFAULT '',
            thread_id TEXT NOT NULL DEFAULT '',
            sender_name TEXT NOT NULL DEFAULT '',
            fuel_at TEXT NOT NULL,
            liters REAL,
            ticket_no TEXT NOT NULL DEFAULT '',
            plate TEXT NOT NULL DEFAULT '',
            odo INTEGER,
            raw_text TEXT NOT NULL DEFAULT '',
            note TEXT NOT NULL DEFAULT '',
            source TEXT NOT NULL DEFAULT 'zalo',
            status TEXT NOT NULL DEFAULT 'new',
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL
        );
    """)
    conn.execute("CREATE INDEX IF NOT EXISTS idx_fuel_entries_at ON fuel_entries(fuel_at);")
    # Every message already read (report or not), so a sweep never reads it twice
    conn.execute("CREATE TABLE IF NOT EXISTS fuel_seen (message_id INTEGER PRIMARY KEY);")
    if "purged" not in {r[1] for r in conn.execute("PRAGMA table_info(fuel_seen)")}:
        conn.execute("ALTER TABLE fuel_seen ADD COLUMN purged INTEGER NOT NULL DEFAULT 0")
    # The messages a row was read from (JSON list of zalo_messages ids): the proof the user opens in Zalo
    if "evidence" not in {r[1] for r in conn.execute("PRAGMA table_info(fuel_entries);")}:
        conn.execute("ALTER TABLE fuel_entries ADD COLUMN evidence TEXT NOT NULL DEFAULT '';")
    from backend.app.services.fuel_photos import create_photo_tables
    create_photo_tables(conn)
    conn.execute("""CREATE TABLE IF NOT EXISTS fuel_groups (
        account_uid TEXT, group_id TEXT, roles TEXT NOT NULL, PRIMARY KEY(account_uid, group_id))""")
    conn.execute("CREATE TABLE IF NOT EXISTS fuel_guard_reports (message_id INTEGER PRIMARY KEY, data TEXT NOT NULL)")
    cols = {r[1] for r in conn.execute("PRAGMA table_info(fuel_entries)")}
    for name, kind in (("deleted_at", "TEXT NOT NULL DEFAULT ''"), ("previous_status", "TEXT NOT NULL DEFAULT 'new'"),
                       ("manual_created_at", "TEXT NOT NULL DEFAULT ''"), ("group_id", "TEXT NOT NULL DEFAULT ''"),
                       ("reminded", "INTEGER NOT NULL DEFAULT 0"), ("review_notified", "INTEGER NOT NULL DEFAULT 0")):
        if name not in cols:
            conn.execute(f"ALTER TABLE fuel_entries ADD COLUMN {name} {kind}")
    # Give legacy dismissed rows a full recovery period from the upgrade.
    conn.execute("UPDATE fuel_entries SET deleted_at=? WHERE status='dismissed' AND deleted_at=''", (now_vn_str(),))
    conn.execute("CREATE INDEX IF NOT EXISTS idx_fuel_deleted ON fuel_entries(status, deleted_at)")
    conn.execute("CREATE INDEX IF NOT EXISTS idx_fuel_scoped ON fuel_entries(account_uid, group_id, fuel_at)")


def _rows(conn, sql: str, params: tuple = ()) -> list[dict]:
    cur = conn.execute(sql, params)
    cols = [c[0] for c in cur.description]
    return [dict(zip(cols, r)) for r in cur.fetchall()]


# ---------------------------------------------------------------------------
# Watched chats
# ---------------------------------------------------------------------------
def _watch_list() -> list[dict]:
    from backend.app.core.database import get_system_setting
    try:
        items = json.loads(get_system_setting(KEY_WATCH, "[]") or "[]")
    except ValueError:
        return []
    return [i for i in items if isinstance(i, dict) and i.get("thread_id")]


def _active_uid() -> str:
    from backend.app.core import zalo
    return zalo.active_uid() or ""


def is_watched(account_uid: str, thread_id: str) -> bool:
    return any(i.get("account_uid", "") == (account_uid or "") and i["thread_id"] == thread_id for i in _watch_list())


def watched_threads() -> list[dict]:
    """The active account's watched chats with their names."""
    uid = _active_uid()
    ids = [i["thread_id"] for i in _watch_list() if i.get("account_uid", "") == uid]
    if not ids:
        return []
    with _conn() as conn:
        rows = _rows(conn, f"SELECT thread_id, display_name, thread_type, avatar FROM zalo_conversations "
                           f"WHERE account_uid = ? AND thread_id IN ({','.join('?' * len(ids))});", (uid, *ids))
    known = {r["thread_id"]: r for r in rows}
    return [known.get(t) or {"thread_id": t, "display_name": "", "thread_type": "", "avatar": ""} for t in ids]


def set_watch(thread_id: str, watch: bool) -> dict:
    """Turning a chat on reads every message already stored for it, so the log starts with its history."""
    from backend.app.core.database import set_system_setting
    uid = _active_uid()
    items = [i for i in _watch_list() if not (i.get("account_uid", "") == uid and i["thread_id"] == thread_id)]
    if watch:
        items.append({"account_uid": uid, "thread_id": thread_id})
    set_system_setting(KEY_WATCH, json.dumps(items))
    added = scan_thread(uid, thread_id, reread=True) if watch else 0
    return {"thread_id": thread_id, "watch": watch, "added": added}


# ---------------------------------------------------------------------------
# Reading messages
# ---------------------------------------------------------------------------
def group_roles(group_id: str, roles: Optional[dict] = None) -> dict:
    uid = _active_uid()
    with _conn() as conn:
        if not conn.execute("SELECT 1 FROM zalo_conversations WHERE account_uid=? AND thread_id=? AND thread_type='group'",
                            (uid, group_id)).fetchone():
            raise FuelError("Không tìm thấy nhóm Zalo", 404)
        if roles is not None:
            if any(not sender.strip() or role not in ROLES for sender, role in roles.items()):
                raise FuelError("Thành viên hoặc vai trò không hợp lệ")
            conn.execute("INSERT OR REPLACE INTO fuel_groups VALUES (?, ?, ?)", (uid, group_id, json.dumps(roles)))
            # Classify existing drafts once. Later roster changes must not rewrite old evidence.
            for sender, role in roles.items():
                conn.execute("""UPDATE fuel_photos SET assigned_role=?, group_id=?
                    WHERE account_uid=? AND thread_id=? AND sender=? AND assigned_role=''
                    AND (entry_id IS NULL OR entry_id IN (SELECT id FROM fuel_entries WHERE status='new'))""",
                             (role, group_id, uid, group_id, sender))
                conn.execute("""UPDATE fuel_entries SET group_id=? WHERE group_id='' AND status='new'
                    AND id IN (SELECT entry_id FROM fuel_photos WHERE account_uid=? AND thread_id=? AND sender=?)""",
                             (group_id, uid, group_id, sender))
        saved = conn.execute("SELECT roles FROM fuel_groups WHERE account_uid=? AND group_id=?", (uid, group_id)).fetchone()
        members = _rows(conn, """SELECT sender_id AS uid, MAX(sender_name) AS name FROM zalo_messages
            WHERE account_uid=? AND thread_id=? AND sender_id!='' GROUP BY sender_id""", (uid, group_id))
    return {"members": members, "roles": json.loads(saved[0]) if saved else {}}


def assignment(conn, msg):
    uid, thread = msg.get("account_uid", ""), msg["thread_id"]
    sender = uid if msg.get("direction") == "out" else msg.get("sender_id") or ""
    groups = conn.execute("SELECT group_id, roles FROM fuel_groups WHERE account_uid=?", (uid,)).fetchall()
    for group, roles in groups:
        if group == thread:
            return group, json.loads(roles).get(sender, "")
    if groups and conn.execute("SELECT 1 FROM zalo_conversations WHERE account_uid=? AND thread_id=? AND thread_type='user'",
                               (uid, thread)).fetchone():
        matches = [(group, json.loads(roles).get(sender or thread)) for group, roles in groups]
        issuers = [(group, role) for group, role in matches if role in ISSUERS]
        return issuers[0] if len(issuers) == 1 else (thread, "")
    return "", ""


def set_manual_created(entry_id: int, created: bool):
    with _conn() as conn:
        conn.execute("BEGIN IMMEDIATE")
        row = _rows(conn, "SELECT * FROM fuel_entries WHERE id=? AND status!='dismissed'", (entry_id,))
        if not row:
            raise FuelError("Không tìm thấy phiếu", 404)
        photos = _photo_reads(conn, _evidence(row[0]))
        if not any(p["role"] in ISSUERS and p["read"].get("app_kind") == "new" for p in photos.values()):
            raise FuelError("Chỉ áp dụng cho phiếu app mới")
        conn.execute("UPDATE fuel_entries SET manual_created_at=? WHERE id=?", (now_vn_str() if created else "", entry_id))
    return get_entry(entry_id)


def _remind(conn, entry_id, photos):
    from backend.app.core import database as db
    for p in photos:
        if p["role"] not in ISSUERS or p["read"].get("app_kind") != "new":
            continue
        if not conn.execute("UPDATE fuel_entries SET reminded=1 WHERE id=? AND reminded=0 AND manual_created_at=''",
                            (entry_id,)).rowcount or p["history"]:
            return
        read = p["read"]
        label = " · ".join(filter(None, [read.get("plate"), f'{read["liters"]:g} L' if read.get("liters") else "",
                                         p["sender_name"]]))
        db._insert_notification(conn, None, {
            "kind": "fuel_manual", "entity_key": str(entry_id), "title": f"Cần tạo phiếu trên app cũ · {label}",
            "new": label, "nav_tab": "fuel", "nav_query": str(entry_id),
            "detail": {"photo_id": p["message_id"]},
        }, db.NOTIFY_SOURCE_AUTO, now_vn_str())
        return


def _reports(conn, ids=None):
    where = "" if ids is None else f"WHERE message_id IN ({','.join('?' * len(ids))})"
    return {mid: json.loads(data) for mid, data in conn.execute(
        f"SELECT message_id, data FROM fuel_guard_reports {where}", tuple(ids or ()))}


def _save_scoped(conn, group, uid, thread, sender, fill, text, photos, role):
    """Match only within this group (including its issuers' watched DMs)."""
    ids, at = fill["evidence"], fill["fuel_at"]
    code, plate = ticket_key(fill["ticket_no"]), _plate_key(fill["plate"])
    # Reposts can have fresh Zalo IDs. An identical issuer screenshot belongs
    # to the same request even if it has no readable code or plate.
    if role in ISSUERS:
        for photo in photos:
            if not photo["digest"]:
                continue
            duplicate = conn.execute("""SELECT p.entry_id FROM fuel_photos p
                JOIN fuel_entries e ON e.id=p.entry_id WHERE p.account_uid=? AND p.group_id=?
                AND e.status!='dismissed' AND p.digest=? AND p.assigned_role IN ('manager','dispatcher')
                AND p.assembled=1 ORDER BY p.message_id DESC LIMIT 1""",
                (uid, group, photo["digest"])).fetchone()
            if duplicate:
                return _link_photo_batch(conn, duplicate[0], ids)
    candidates = _rows(conn, """SELECT * FROM fuel_entries WHERE account_uid=? AND group_id=?
        AND status!='dismissed' AND source='zalo_photo'
        AND fuel_at BETWEEN datetime(?, ?) AND datetime(?, ?)""",
        (uid, group, at, f"-{TICKET_JOIN_HOURS} hours", at, f"+{TICKET_JOIN_HOURS} hours"))
    exact, possible = [], []
    for row in candidates:
        if set(ids).intersection(_evidence(row)):
            return _link_photo_batch(conn, row["id"], ids)
        other_code = ticket_key(row["ticket_no"])
        other_plate = _plate_key(row["plate"])
        gap = abs(_gap_minutes(row["fuel_at"], at))
        if gap > TICKET_JOIN_HOURS * 60 or (plate and other_plate and plate != other_plate):
            continue
        if code and other_code:
            if code == other_code:
                exact.append(row)
            continue
        prior = _photo_reads(conn, _evidence(row))
        prior_guard = [p for p in prior.values() if p["role"] == "guard"]
        has_guard = bool(prior_guard or _reports(conn, _evidence(row)))
        if role == "guard" and has_guard and row["status"] == "new":
            # A late dashboard or pump has no ticket or plate. Only attach complementary
            # slots from the same sender, with one unambiguous open batch.
            previous = {p["slot"] for p in prior_guard}
            incoming = {p["slot"] for p in photos}
            if (gap <= 15 and previous.isdisjoint(incoming) and
                    all(p["sender"] == q["sender"] for p in prior_guard for q in photos)
                    and (previous or incoming)):
                possible.append(row)
            continue
        if not plate or plate != other_plate:
            continue
        if (role == "guard") == has_guard:
            continue
        if role in ISSUERS and any(p["role"] in ISSUERS for p in prior.values()):
            continue
        if row["liters"] and fill["liters"] and abs(row["liters"] - fill["liters"]) > LITERS_TOLERANCE:
            continue
        possible.append(row)
    hits = exact or possible
    now = now_vn_str()
    if len(hits) == 1:
        row = hits[0]
        entry_id = row["id"]
        _join(conn, row, ids, text, **{k: fill[k] for k in ("plate", "ticket_no", "liters", "odo")})
    else:
        entry_id = conn.execute("""INSERT INTO fuel_entries
            (message_id, account_uid, thread_id, group_id, sender_name, fuel_at, liters, ticket_no, plate, odo,
             raw_text, source, evidence, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,'zalo_photo',?,?,?)""",
            (fill["anchor"], uid, thread, group, sender, at, fill["liters"], fill["ticket_no"], fill["plate"],
             fill["odo"], text, json.dumps(ids), now, now)).lastrowid
    if role == "guard":
        conn.execute("UPDATE fuel_entries SET fuel_at=? WHERE id=? AND status='new'", (at, entry_id))
    _remind(conn, entry_id, photos)
    return _link_photo_batch(conn, entry_id, ids)


def _readable(msg: dict) -> bool:
    return msg.get("msg_type") in ("text", "image") and bool(str(msg.get("content") or "").strip())


def ingest_message(conn: sqlite3.Connection, msg: dict, history: bool = False) -> Optional[int]:
    """Reads one stored message once; returns the new row's id when it was a typed report. A photo goes to the
    photo reader (services/fuel_photos.py): its rows come later, once its run of photos is read."""
    from backend.app.services import fuel_photos
    message_id = int(msg["id"])
    if conn.execute("INSERT OR IGNORE INTO fuel_seen (message_id) VALUES (?);", (message_id,)).rowcount == 0:
        return None
    group, role = assignment(conn, msg)
    if group and not role:
        return None
    if fuel_photos.is_photo(msg):
        if role == "guard" and msg.get("content"):
            parsed = parse_fuel_message(msg["content"])
            if looks_like_fuel_report(parsed):
                conn.execute("INSERT OR REPLACE INTO fuel_guard_reports VALUES (?, ?)",
                             (message_id, json.dumps(dict(parsed, created_at=msg["created_at"]))))
        fuel_photos.enqueue(conn, msg, history=history)
        return None
    if not _readable(msg):
        return None
    text = str(msg["content"])
    parsed = parse_fuel_message(text)
    if not looks_like_fuel_report(parsed):
        return None
    if group:
        if role != "guard":
            return None
        at = msg.get("created_at") or now_vn_str()
        conn.execute("INSERT OR REPLACE INTO fuel_guard_reports VALUES (?, ?)",
                     (message_id, json.dumps(dict(parsed, created_at=at))))
        return _save_scoped(conn, group, msg["account_uid"], msg["thread_id"], msg.get("sender_name", ""),
                            dict(parsed, fuel_at=at, evidence=[message_id], anchor=message_id), text, [], role)
    if _join_typed(conn, msg, parsed, text):
        return None
    now = now_vn_str()
    cur = conn.execute(
        """
        INSERT OR IGNORE INTO fuel_entries (message_id, account_uid, thread_id, sender_name, fuel_at, liters, ticket_no,
            plate, odo, raw_text, source, status, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'zalo', 'new', ?, ?);
        """,
        (message_id, msg.get("account_uid") or "", msg.get("thread_id") or "", msg.get("sender_name") or "",
         msg.get("created_at") or now, parsed["liters"], parsed["ticket_no"], parsed["plate"], parsed["odo"],
         text[:2000], now, now),
    )
    return cur.lastrowid if cur.rowcount else None


def _join_typed(conn, msg: dict, parsed: dict, text: str) -> Optional[int]:
    """A typed report whose ticket is waiting for the guard completes that row; returns its id."""
    row = _ticket_row(conn, parsed.get("ticket_no") or "", parsed.get("plate") or "",
                      msg.get("created_at") or now_vn_str(), msg.get("account_uid") or "", waiting_only=True)
    if not row:
        return None
    _join(conn, row, [int(msg["id"])], text[:2000], liters=parsed.get("liters"), odo=parsed.get("odo"),
          plate=parsed.get("plate"))
    return row["id"]


def on_message(msg: Optional[dict], conversation: Optional[dict], history: bool = False) -> None:
    """Called after a live message is stored. Never breaks message intake."""
    try:
        from backend.app.services import fuel_photos
        if not msg or not (_readable(msg) or fuel_photos.is_photo(msg)):
            return
        uid = (conversation or {}).get("account_uid") or msg.get("account_uid") or ""
        if not is_watched(uid, msg.get("thread_id") or ""):
            return
        with _conn() as conn:
            ingest_message(conn, dict(msg, account_uid=uid), history=history)
        fuel_photos.kick()
    except Exception:
        logger.exception("Could not read a fuel report from a Zalo message")


def scan_thread(account_uid: str, thread_id: str, reread: bool = False, history: bool = True) -> int:
    """`reread` (the user's own action): messages read before that did not become a row are read again, so a reader
    fixed for a new way of typing picks up what it missed. A row once made (dismissed too) is never made again."""
    with _conn() as conn:
        if reread:
            conn.execute("""
                DELETE FROM fuel_seen WHERE purged=0 AND message_id NOT IN (
                    SELECT j.value FROM fuel_entries e, json_each(
                        CASE WHEN json_valid(e.evidence) THEN e.evidence ELSE '[]' END) j
                    WHERE e.status='dismissed'
                ) AND message_id IN (
                    SELECT m.id FROM zalo_messages m LEFT JOIN fuel_entries e ON e.message_id = m.id
                    LEFT JOIN fuel_photos p ON p.message_id = m.id
                    WHERE m.account_uid = ? AND m.thread_id = ? AND e.id IS NULL AND p.message_id IS NULL);
            """, (account_uid, thread_id))
        msgs = _rows(conn, """
            SELECT m.id, m.account_uid, m.thread_id, m.sender_id, m.sender_name, m.msg_type, m.content, m.media_url,
                   m.msg_id, m.direction, m.created_at
            FROM zalo_messages m LEFT JOIN fuel_seen s ON s.message_id = m.id
            WHERE m.account_uid = ? AND m.thread_id = ? AND s.message_id IS NULL
            ORDER BY m.created_at, m.id;
        """, (account_uid, thread_id))
        added = sum(1 for m in msgs if ingest_message(conn, m, history=history))
    from backend.app.services import fuel_photos
    fuel_photos.kick()
    return added


def sweep(reread: bool = False) -> int:
    """Reads what a history sync (or a missed live hook) stored in the watched chats; `reread` = the user's
    "read the chats again" button."""
    added = 0
    for item in _watch_list():
        try:
            # a history sync brings recent messages: their photos are read like live ones
            added += scan_thread(item.get("account_uid", ""), item["thread_id"], reread=reread, history=True)
        except Exception:
            logger.exception("Fuel sweep failed for a chat")
    return added


def message_statuses(ids: list[int]) -> dict[int, str]:
    """Resolve a page at once. A queued photo is not proof of a logged fill."""
    if not ids:
        return {}
    marks = ",".join("?" * len(ids))
    with _conn() as conn:
        statuses = {mid: "reading" for mid, in conn.execute(f"""
            SELECT message_id FROM fuel_photos WHERE message_id IN ({marks})
            AND assembled=0 AND (status IN ('queued','reading','done') OR forced=1)
        """, ids)}
        rows = conn.execute(f"""
            SELECT message_id FROM fuel_entries WHERE status!='dismissed' AND message_id IN ({marks})
            UNION ALL
            SELECT p.message_id FROM fuel_photos p JOIN fuel_entries e ON e.id=p.entry_id
            WHERE e.status!='dismissed' AND p.message_id IN ({marks})
            UNION ALL
            SELECT CAST(j.value AS INTEGER) FROM fuel_entries e,
                json_each(CASE WHEN json_valid(e.evidence) THEN e.evidence ELSE '[]' END) j
            WHERE e.status!='dismissed' AND CAST(j.value AS INTEGER) IN ({marks})
        """, ids * 3)
        statuses.update((mid, "added") for mid, in rows)
        return statuses


def entry_for_message(conn, message_id: int) -> Optional[int]:
    """The row a message already belongs to (as its own message or as proof), if any."""
    row = conn.execute("SELECT id FROM fuel_entries WHERE message_id = ?;", (message_id,)).fetchone()
    if row:
        return row[0]
    row = conn.execute("SELECT entry_id FROM fuel_photos WHERE message_id = ? AND entry_id IS NOT NULL;",
                       (message_id,)).fetchone()
    if row:
        return row[0]
    for r in conn.execute("SELECT id, evidence FROM fuel_entries WHERE evidence LIKE ?;", (f"%{message_id}%",)):
        try:
            if message_id in json.loads(r[1] or "[]"):
                return r[0]
        except ValueError:
            continue
    return None


def read_message(message_id: int) -> dict:
    """The "read into the fuel log" item of a message's menu, in any chat (watched or not), at any age.
    - text: read now; a row is made when it gives at least one figure (the warnings show what is missing).
    - photo: the run of photos the same person sent around it is read (OCR, then Gemini); rows come a little later.
    Returns {status: exists | added | nothing | reading, entry_id?, photos?, parsed?}."""
    from backend.app.services import fuel_photos
    with _conn() as conn:
        msgs = _rows(conn, "SELECT * FROM zalo_messages WHERE id = ?;", (message_id,))
        if not msgs:
            raise FuelError("Không tìm thấy tin nhắn", 404)
        msg = msgs[0]
        existing = entry_for_message(conn, message_id)
        if existing:
            return {"status": "exists", "entry_id": existing}
        group, role = assignment(conn, msg)
        if group and not role:
            raise FuelError("Hãy gán vai trò trong nhóm Zalo trước khi đọc tin này")
        if group and not fuel_photos.is_photo(msg):
            conn.execute("DELETE FROM fuel_seen WHERE message_id=?", (message_id,))
            entry_id = ingest_message(conn, msg)
            return {"status": "added", "entry_id": entry_id} if entry_id else {"status": "nothing"}
        if fuel_photos.is_photo(msg):
            run = fuel_photos.run_around(conn, msg)
            queued = 0
            for m in run:
                conn.execute("INSERT OR IGNORE INTO fuel_seen (message_id) VALUES (?);", (m["id"],))
                if fuel_photos.enqueue(conn, m) or fuel_photos.reset_for_reread(conn, m["id"]):
                    queued += 1
            conn.execute("UPDATE fuel_photos SET forced = 1 WHERE message_id = ?", (message_id,))
            result = {"status": "reading", "photos": len(run), "queued": queued}
        else:
            text = str(msg.get("content") or "").strip()
            parsed = parse_fuel_message(text) if text else {"fields": 0}
            if not parsed.get("fields"):
                return {"status": "nothing"}
            conn.execute("INSERT OR IGNORE INTO fuel_seen (message_id) VALUES (?);", (message_id,))
            joined = _join_typed(conn, msg, parsed, text)
            if joined:
                return {"status": "added", "entry_id": joined,
                        "parsed": {k: parsed[k] for k in ("liters", "ticket_no", "plate", "odo")}}
            now = now_vn_str()
            cur = conn.execute(
                """
                INSERT INTO fuel_entries (message_id, account_uid, thread_id, sender_name, fuel_at, liters, ticket_no,
                    plate, odo, raw_text, source, status, created_at, updated_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'zalo', 'new', ?, ?);
                """,
                (message_id, msg.get("account_uid") or "", msg.get("thread_id") or "", msg.get("sender_name") or "",
                 msg.get("created_at") or now, parsed["liters"], parsed["ticket_no"], parsed["plate"], parsed["odo"],
                 text[:2000], now, now),
            )
            return {"status": "added", "entry_id": cur.lastrowid,
                    "parsed": {k: parsed[k] for k in ("liters", "ticket_no", "plate", "odo")}}
    fuel_photos.kick()
    return result


# The dispatcher's ticket and the guard's report of the same fill meet on the ticket code, within this many hours
TICKET_JOIN_HOURS = 12


def _ticket_row(conn, ticket_no: str, plate: str, at: str, account_uid: str,
                waiting_only: bool = False, group_id: str = "") -> Optional[dict]:
    """The row already holding this ticket (same code however typed, a plate that agrees, near in time), if any.
    `waiting_only`: only a row that has the ticket and nothing of the fill yet (a typed report joins those only, so
    the same ticket typed twice still shows as a duplicate)."""
    key = ticket_key(ticket_no)
    if not key:
        return None
    pk = _plate_key(plate)
    for r in _rows(conn, "SELECT * FROM fuel_entries WHERE account_uid = ? AND status != 'dismissed' "
                   "AND ticket_no != '' ORDER BY fuel_at, id;", (account_uid,)):
        if r["group_id"] != group_id or ticket_key(r["ticket_no"]) != key:
            continue
        if waiting_only and (pk and r["plate"] and _plate_key(r["plate"]) != pk
                             or abs(_gap_minutes(r["fuel_at"], at)) > TICKET_JOIN_HOURS * 60):
            continue
        if waiting_only and _stage(_proof(conn, _evidence(r)), r) != "waiting":
            continue
        return r
    return None


def _waiting_for_plate(conn, plate: str, at: str, account_uid: str) -> Optional[dict]:
    """A fill whose ticket code could not be read: the one ticket of the same truck still waiting for the guard, sent
    up to TICKET_JOIN_HOURS before (in any chat: the dispatcher may send it privately)."""
    key = _plate_key(plate)
    if not key:
        return None
    hits = [r for r in _rows(conn, "SELECT * FROM fuel_entries WHERE status = 'new' AND source = 'zalo_photo';")
            if r["account_uid"] == account_uid and not r["group_id"] and _plate_key(r["plate"]) == key and 0 <= _gap_minutes(r["fuel_at"], at) <= TICKET_JOIN_HOURS * 60
            and _stage(_proof(conn, _evidence(r)), r) == "waiting"]
    return hits[0] if len(hits) == 1 else None


def _join(conn, row: dict, evidence: list[int], raw_text: str, **fields: Any) -> None:
    """Adds the messages of the other half of a fill to a row: blanks are filled, nothing already read is overwritten.
    A later issuer image never changes approved figures or approval status."""
    old = _evidence(row)
    merged = old + [m for m in evidence if m not in old]
    sets = {"evidence": json.dumps(merged), "updated_at": now_vn_str(), "status": "new"}
    if row["status"] == "confirmed":
        sets["status"] = "confirmed"
        fields = {}
    for k, v in fields.items():
        if v not in (None, "") and row.get(k) in (None, ""):
            sets[k] = v
    sets["raw_text"] = ((row.get("raw_text") or "") + "\n" + raw_text).strip()[:4000]
    conn.execute(f"UPDATE fuel_entries SET {', '.join(f'{k} = ?' for k in sets)} WHERE id = ?;", (*sets.values(), row["id"]))


def _link_photo_batch(conn, entry_id: int, evidence: list[int]) -> int:
    conn.executemany("UPDATE fuel_photos SET assembled = 1, entry_id = ? WHERE message_id = ?",
                     [(entry_id, mid) for mid in evidence])
    return entry_id


def save_photo_fill(fill: dict, account_uid: str, thread_id: str, sender_name: str, raw_text: str) -> int:
    """A fill read from a run of photos. If the same truck already has an unchecked photo row within the hour in this
    chat (the run went on after it was saved), the new photos complete it; else a new row."""
    now = now_vn_str()
    evidence = list(fill["evidence"])
    with _conn() as conn:
        conn.execute("BEGIN IMMEDIATE")
        photos = _photo_reads(conn, evidence)
        # A user can skip/retry a photo while the worker is assembling its earlier snapshot.
        if any(p["status"] in ("skipped", "queued", "reading") for p in photos.values()):
            return 0
        anchor = photos.get(fill["anchor"], {})
        if anchor.get("group_id") and anchor.get("role"):
            fill["fuel_at"] = max(p["created_at"] for p in photos.values())
            return _save_scoped(conn, anchor["group_id"], account_uid, thread_id, sender_name, fill, raw_text,
                                photos.values(), anchor["role"])
        existing = entry_for_message(conn, fill["anchor"])
        if existing:
            row = _rows(conn, "SELECT * FROM fuel_entries WHERE id = ?", (existing,))[0]
            pending = [mid for mid in evidence if entry_for_message(conn, mid) in (None, existing)]
            if set(pending) - set(_evidence(row)):
                _join(conn, row, pending, raw_text, liters=fill["liters"], odo=fill["odo"], plate=fill["plate"],
                      ticket_no=fill["ticket_no"])
            return _link_photo_batch(conn, existing, pending)
        same = (_ticket_row(conn, fill["ticket_no"], fill["plate"], fill["fuel_at"], account_uid) if fill["ticket_no"]
                else _waiting_for_plate(conn, fill["plate"], fill["fuel_at"], account_uid))
        if same:
            # the dispatcher sent the ticket first (or the guard did): the other half of the same fill joins it
            _join(conn, same, evidence, raw_text, liters=fill["liters"], odo=fill["odo"], plate=fill["plate"],
                  ticket_no=fill["ticket_no"])
            conn.execute("UPDATE fuel_entries SET source = 'zalo_photo' WHERE id = ?", (same["id"],))
            return _link_photo_batch(conn, same["id"], evidence)
        key = _plate_key(fill["plate"])
        near = [r for r in _rows(conn, """
            SELECT * FROM fuel_entries WHERE source = 'zalo_photo' AND status = 'new' AND thread_id = ? AND account_uid = ? AND group_id = ''
        """, (thread_id, account_uid)) if key and _plate_key(r["plate"]) == key and abs(_gap_minutes(r["fuel_at"], fill["fuel_at"])) <= 60]
        near = [r for r in near if not (r["ticket_no"] and fill["ticket_no"])]
        if len(near) == 1:
            r = near[0]
            old = _evidence(r)
            merged = old + [m for m in evidence if m not in old]
            conn.execute(
                "UPDATE fuel_entries SET liters = COALESCE(liters, ?), ticket_no = CASE WHEN ticket_no = '' THEN ? ELSE ticket_no END, "
                "odo = COALESCE(odo, ?), evidence = ?, raw_text = raw_text || char(10) || ?, updated_at = ? WHERE id = ?;",
                (fill["liters"], fill["ticket_no"] or "", fill["odo"], json.dumps(merged), raw_text, now, r["id"]))
            return _link_photo_batch(conn, r["id"], evidence)
        cur = conn.execute(
            """
            INSERT INTO fuel_entries (message_id, account_uid, thread_id, sender_name, fuel_at, liters, ticket_no,
                plate, odo, raw_text, source, status, evidence, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'zalo_photo', 'new', ?, ?, ?);
            """,
            (fill["anchor"], account_uid, thread_id, sender_name, fill["fuel_at"], fill["liters"], fill["ticket_no"] or "",
             fill["plate"] or "", fill["odo"], raw_text[:2000], json.dumps(evidence), now, now))
        return _link_photo_batch(conn, cur.lastrowid, evidence)


def _gap_minutes(a: str, b: str) -> float:
    from datetime import datetime
    try:
        return (datetime.strptime(b[:19], "%Y-%m-%d %H:%M:%S") - datetime.strptime(a[:19], "%Y-%m-%d %H:%M:%S")).total_seconds() / 60
    except ValueError:
        return 1e9


def _evidence(row: dict) -> list[int]:
    try:
        ids = json.loads(row.get("evidence") or "[]")
    except ValueError:
        ids = []
    ids = [int(i) for i in ids if isinstance(i, int) or str(i).isdigit()]
    if not ids and row.get("message_id"):
        ids = [int(row["message_id"])]
    return ids


def finish_reread(conn, entry_id: int) -> None:
    """Refresh the stored matching keys after the last linked image finishes."""
    from backend.app.services.fuel_photo_parser import assemble, describe
    row = _rows(conn, "SELECT * FROM fuel_entries WHERE id=?", (entry_id,))[0]
    ids = _evidence(row)
    photos = list(_photo_reads(conn, ids).values())
    if any(p["status"] in ("queued", "reading") for p in photos):
        return
    rec = reconcile(photos, _plate_key, _reports(conn, ids).values())
    fills = assemble(photos)
    # Conflicting tickets need manual review. Never split a user's linked evidence here.
    fill = fills[0] if len(fills) == 1 else {}
    text = describe([(p["read"].get("kind"), p["read"]) for p in photos])
    messages = dict(conn.execute("SELECT id, content FROM zalo_messages WHERE id IN ("
                                 + ",".join("?" * len(ids)) + ")", ids))
    text = "\n".join([text, *(messages[mid] for mid in ids if messages.get(mid))])
    conn.execute("""UPDATE fuel_entries SET ticket_no=?, plate=?, liters=?, odo=?, fuel_at=?,
                    raw_text=?, updated_at=? WHERE id=?""",
                 (rec["actual_ticket"] or fill.get("ticket_no") or "",
                  rec["actual_plate"] or fill.get("plate") or "",
                  rec["actual_liters"] or fill.get("liters"),
                  rec["actual_odo"] if rec["actual_odo"] is not None else fill.get("odo"),
                  rec["guard_sent_at"] or row["fuel_at"], text[:4000], now_vn_str(), entry_id))


def purge_expired_trash() -> int:
    """Remove only fuel-owned data. Keep seen IDs so a scan cannot recreate expired tickets."""
    with _conn() as conn:
        conn.execute("BEGIN IMMEDIATE")
        expired = _rows(conn, """SELECT * FROM fuel_entries WHERE status='dismissed'
                         AND deleted_at!='' AND deleted_at <= datetime(?, '-30 days')""", (now_vn_str(),))
        for row in expired:
            entry_id = row["id"]
            ids = set(_evidence(row))
            ids.update(mid for mid, in conn.execute("SELECT message_id FROM fuel_photos WHERE entry_id=?", (entry_id,)))
            conn.execute("DELETE FROM fuel_entries WHERE id=?", (entry_id,))
            conn.execute("DELETE FROM notifications WHERE kind IN ('fuel_manual','fuel_review') AND nav_query=?", (str(entry_id),))
            conn.execute("DELETE FROM fuel_photos WHERE entry_id=?", (entry_id,))
            owned = [(mid,) for mid in ids if not entry_for_message(conn, mid)]
            for table in ("fuel_photo_files", "fuel_photo_labels", "fuel_guard_reports"):
                conn.executemany(f"DELETE FROM {table} WHERE message_id=?", owned)
            conn.executemany("INSERT OR REPLACE INTO fuel_seen(message_id,purged) VALUES (?,1)", owned)
        return len(expired)


def reread_entry(entry_id: int) -> dict:
    """Rereading a trashed ticket restores it for review with the same evidence."""
    purge_expired_trash()
    from backend.app.services import fuel_photos
    with _conn() as conn:
        conn.execute("BEGIN IMMEDIATE")
        rows = _rows(conn, "SELECT * FROM fuel_entries WHERE id=?", (entry_id,))
        if not rows:
            raise FuelError("Không tìm thấy phiếu", 404)
        row = rows[0]
        if row["source"] == "manual":
            raise FuelError("Phiếu nhập tay không có nguồn Zalo")
        ids = _evidence(row)
        photos = _photo_reads(conn, ids)
        if any(p["status"] in ("queued", "reading") for p in photos.values()):
            raise FuelError("Đang đọc ảnh của phiếu này", 409)
        if not photos:
            raise FuelError("Phiếu chưa có ảnh để đọc lại")
        conn.execute("UPDATE fuel_entries SET status='new', deleted_at='', updated_at=? WHERE id=?", (now_vn_str(), entry_id))
        conn.executemany("""UPDATE fuel_photos SET status='queued', error='', updated_at=?
                            WHERE message_id=? AND entry_id=?""",
                         [(now_vn_str(), mid, entry_id) for mid in photos])
    fuel_photos.kick()
    return {"photos": len(photos)}


def evidence(entry_id: int) -> list[dict]:
    with _conn() as conn:
        rows = _rows(conn, "SELECT * FROM fuel_entries WHERE id = ?;", (entry_id,))
        if not rows:
            raise FuelError("Không tìm thấy dòng đổ dầu", 404)
        ids = _evidence(rows[0])
        photos = _photo_reads(conn, ids)
        messages = []
        if ids:
            marks = ",".join("?" * len(ids))
            messages = _rows(conn, f"SELECT * FROM zalo_messages WHERE id IN ({marks})", tuple(ids))
    from backend.app.services.fuel_photo_parser import KIND_LABELS
    by_id = {m["id"]: m for m in messages}
    result = []
    for mid in ids:
        m, p = by_id.get(mid, {}), photos.get(mid, {})
        if not m and not p:
            continue
        result.append({
            "id": mid, "zalo_message_id": m.get("msg_id") or p.get("zalo_message_id", ""), "account_uid": m.get("account_uid", p.get("account_uid", "")),
            "thread_id": m.get("thread_id", p.get("thread_id", "")),
            "thread_name": p.get("thread_name", ""), "sender_name": m.get("sender_name", p.get("sender_name", "")),
            "msg_type": m.get("msg_type", "image"), "content": m.get("content", ""),
            "media_url": p.get("media_url", ""), "created_at": m.get("created_at", p.get("created_at", "")),
            "recalled_at": m.get("recalled_at", ""), "archive_status": p.get("archive_status", ""),
            "photo_status": p.get("status", ""), "engine": p.get("engine", ""), "error": p.get("error", ""),
            "read": p.get("read", {}), "role": "" if p.get("role") == "driver" else p.get("role", ""), "slot": p.get("slot", ""),
            "saved": p.get("saved", False), "source_available": bool(m),
            "kind_label": KIND_LABELS.get(p.get("read", {}).get("kind"), "Ảnh") if p else "Tin nhắn",
        })
    return sorted(result, key=lambda m: (m["created_at"], m["id"]))


def label_photo(entry_id: int, message_id: int, body: dict) -> list[dict]:
    role, slot = body["role"], body["slot"]
    if role not in ROLES or slot not in SLOTS[role]:
        raise FuelError("Vai trò hoặc loại ảnh không hợp lệ")
    fields = {k: v for k, v in body.get("fields", {}).items() if v is not None}
    from backend.app.services import fuel_photos
    with _conn() as conn:
        belongs = entry_for_message(conn, message_id) == entry_id
    if belongs and not fuel_photos.saved_photo(message_id):
        fuel_photos.archive_existing_photo(message_id)
    with _conn() as conn:
        conn.execute("BEGIN IMMEDIATE")
        rows = _rows(conn, "SELECT * FROM fuel_entries WHERE id = ?", (entry_id,))
        photos = _photo_reads(conn, [message_id])
        if not rows or rows[0]["status"] == "dismissed" or message_id not in _evidence(rows[0]) or message_id not in photos:
            raise FuelError("Không tìm thấy ảnh trong hồ sơ", 404)
        row, photo = rows[0], photos[message_id]
        conn.execute("INSERT OR REPLACE INTO fuel_photo_labels VALUES (?, ?, ?, ?);",
                     (message_id, role, slot, json.dumps(fields, ensure_ascii=False)))
        if body.get("remember") and photo["sender"]:
            conn.execute("""UPDATE fuel_photos SET assigned_role=? WHERE sender=? AND account_uid=? AND thread_id=?
                         AND entry_id=? AND assigned_role=''""",
                         (role, photo["sender"], photo["account_uid"], photo["thread_id"], entry_id))
        reminder_entry = entry_id
        target_code = body.get("attach_ticket", "").strip()
        if target_code and ticket_key(target_code) != ticket_key(row["ticket_no"]):
            target = _ticket_row(conn, target_code, "", row["fuel_at"], photo["account_uid"], group_id=row["group_id"])
            if not target:
                raise FuelError("Không tìm thấy mã phiếu đích trong tài khoản Zalo này", 404)
            reminder_entry = target["id"]
            if role in ISSUERS and fields.get("app_kind", photo["read"].get("app_kind")) == "new":
                conn.execute("""UPDATE fuel_entries SET reminded=MAX(reminded, ?),
                    manual_created_at=MAX(manual_created_at, ?) WHERE id=?""",
                    (row["reminded"], row["manual_created_at"], reminder_entry))
                conn.execute("UPDATE fuel_entries SET manual_created_at='', reminded=0 WHERE id=?", (entry_id,))
                conn.execute("UPDATE notifications SET nav_query=? WHERE kind='fuel_manual' AND nav_query=?",
                             (str(reminder_entry), str(entry_id)))
            remaining = [mid for mid in _evidence(row) if mid != message_id]
            conn.execute("UPDATE fuel_entries SET message_id = NULL WHERE id = ? AND message_id = ?", (entry_id, message_id))
            _join(conn, target, [message_id], "")
            conn.execute("UPDATE fuel_entries SET source = 'zalo_photo' WHERE id = ?", (target["id"],))
            conn.execute("UPDATE fuel_photos SET entry_id = ? WHERE message_id = ?", (target["id"], message_id))
            conn.execute("UPDATE fuel_entries SET evidence = ?, message_id = ?, status = ?, deleted_at=? WHERE id = ?;",
                         (json.dumps(remaining), remaining[0] if remaining else None,
                          "new" if remaining else "dismissed", "" if remaining else now_vn_str(), entry_id))
        else:
            if not row["ticket_no"] and slot == "ticket" and fields.get("ticket_no"):
                code = fields["ticket_no"]
                target = _ticket_row(conn, code, "", row["fuel_at"], photo["account_uid"], group_id=row["group_id"])
                if target:
                    raise FuelError("Mã phiếu đã tồn tại. Nhập mã vào ô Chuyển sang phiếu để gắn ảnh.")
                conn.execute("UPDATE fuel_entries SET ticket_no = ? WHERE id = ?", (code, entry_id))
            conn.execute("UPDATE fuel_entries SET status = 'new' WHERE id = ? AND status = 'confirmed'", (entry_id,))
        _remind(conn, reminder_entry, _photo_reads(conn, [message_id]).values())
    return evidence(entry_id)


# ---------------------------------------------------------------------------
# Proof of a row: which of the four photos it has, and what stage the fill is at
# ---------------------------------------------------------------------------
def _photo_reads(conn, ids: Optional[list[int]] = None) -> dict[int, dict]:
    """message id -> {kind, read, media_url, archive_status} for read photos (all of them, or these ids)."""
    where, params = "", ()
    if ids is not None:
        if not ids:
            return {}
        where, params = f"WHERE p.message_id IN ({','.join('?' * len(ids))})", tuple(ids)
    out = {}
    for r in _rows(conn, f"""
        SELECT p.*, m.media_url, COALESCE(a.status, '') AS archive_status,
               COALESCE(NULLIF(p.thread_type, ''), c.thread_type, '') AS source_thread_type,
               COALESCE(NULLIF(p.thread_name, ''), c.display_name, '') AS source_thread_name,
               COALESCE(l.role, NULLIF(p.assigned_role, ''), roles.role, '') AS role, COALESCE(l.slot, '') AS slot,
               COALESCE(l.fields, '{{}}') AS corrections, f.message_id IS NOT NULL AS saved
        FROM fuel_photos p LEFT JOIN zalo_messages m ON m.id = p.message_id
        LEFT JOIN zalo_conversations c ON c.account_uid = p.account_uid AND c.thread_id = p.thread_id
        LEFT JOIN zalo_media_archive a ON a.message_id = p.message_id
        LEFT JOIN fuel_photo_labels l ON l.message_id = p.message_id
        LEFT JOIN fuel_photo_roles roles ON roles.account_uid = p.account_uid AND roles.sender = p.sender
        LEFT JOIN fuel_photo_files f ON f.message_id = p.message_id {where};
    """, params):
        try:
            read = json.loads(r["read_json"] or "{}")
            read.update(json.loads(r["corrections"]))
        except ValueError:
            read = {}
        r["read"] = read
        r["thread_type"] = r.pop("source_thread_type")
        r["thread_name"] = r.pop("source_thread_name")
        r["slot"] = r["slot"] or SLOT_OF.get(read.get("kind"), "")
        r["media_url"] = r["media_url"] or ""
        out[r["message_id"]] = r
    return out


def _proof_of(reads: dict[int, dict], ids: list[int]) -> dict:
    """slot -> {message_id, media_url, archive_status, plate, liters, ticket_no, odo}, plus 'text' -> message id when a
    typed message is part of the row. The first photo of each slot (send order) stands for it."""
    proof: dict[str, Any] = {}
    for mid in ids:
        p = reads.get(mid)
        if p is None:
            proof.setdefault("text", mid)
            continue
        slot = _SLOT_OF.get(p["read"].get("kind") or "")
        if slot and slot not in proof:
            r = p["read"]
            proof[slot] = {"message_id": mid, "media_url": p["media_url"], "archive_status": p["archive_status"],
                           "kind": r.get("kind"), "plate": r.get("plate") or "", "liters": r.get("liters"),
                           "ticket_no": r.get("ticket_no") or "", "odo": r.get("odo")}
    return proof


def _proof(conn, ids: list[int]) -> dict:
    return _proof_of(_photo_reads(conn, ids), ids)


def _stage(proof: dict, row: dict) -> str:
    """'waiting': the ticket is there (sent by the dispatcher) but nothing from the gate yet (plate, pump or a typed
    report); 'filled' otherwise. A typed or hand-made row is a report of a fill in itself."""
    if row.get("source") != "zalo_photo":
        return "filled"
    if any(k in proof for k in ("plate", "pump", "text")):
        return "filled"
    return "waiting" if "ticket" in proof else "filled"


# ---------------------------------------------------------------------------
# Rows typed or fixed by hand
# ---------------------------------------------------------------------------
def _clean(body: dict, partial: bool) -> dict:
    out: dict[str, Any] = {}
    if "fuel_at" in body or not partial:
        at = str(body.get("fuel_at") or "").strip().replace("T", " ")
        if not re.fullmatch(r"\d{4}-\d{2}-\d{2}( \d{2}:\d{2}(:\d{2})?)?", at):
            raise FuelError("Ngày giờ đổ dầu không hợp lệ")
        if len(at) == 10:
            at += " 00:00:00"
        elif len(at) == 16:
            at += ":00"
        out["fuel_at"] = at
    if "liters" in body or not partial:
        v = body.get("liters")
        if v in (None, ""):
            out["liters"] = None
        else:
            v = round(float(v), 2) if isinstance(v, (int, float)) else parse_liters(str(v).strip())
            if v is None:
                raise FuelError("Số lít không hợp lệ")
            if not 0 < v <= MAX_LITERS:
                raise FuelError(f"Số lít phải từ 0 đến {MAX_LITERS}")
            out["liters"] = v
    if "odo" in body or not partial:
        v = body.get("odo")
        if v in (None, ""):
            out["odo"] = None
        else:
            try:
                v = int(str(v).replace(".", "").replace(",", "").replace(" ", ""))
            except ValueError:
                raise FuelError("Số ODO không hợp lệ")
            if not 0 <= v <= MAX_ODO:
                raise FuelError("Số ODO không hợp lệ")
            out["odo"] = v
    if "plate" in body or not partial:
        out["plate"] = clean_plate(body.get("plate") or "")[:20]
    if "ticket_no" in body or not partial:
        out["ticket_no"] = str(body.get("ticket_no") or "").strip().upper()[:40]
    if "note" in body or not partial:
        out["note"] = str(body.get("note") or "").strip()[:500]
    return out


def create_entry(body: dict) -> dict:
    data = _clean(body, partial=False)
    now = now_vn_str()
    with _conn() as conn:
        cur = conn.execute(
            "INSERT INTO fuel_entries (fuel_at, liters, ticket_no, plate, odo, note, source, status, created_at, updated_at) "
            "VALUES (?, ?, ?, ?, ?, ?, 'manual', 'confirmed', ?, ?);",
            (data["fuel_at"], data["liters"], data["ticket_no"], data["plate"], data["odo"], data["note"], now, now))
        new_id = cur.lastrowid
    return get_entry(new_id)


def update_entry(entry_id: int, body: dict, approve: bool = False) -> dict:
    data = _clean(body, partial=True)
    if not data:
        return get_entry(entry_id)
    data["updated_at"] = now_vn_str()
    with _conn() as conn:
        conn.execute("BEGIN IMMEDIATE")
        if approve:
            _confirm_figures(conn, entry_id, data)
        data["status"] = "confirmed" if approve else "new"
        if approve:
            _resolve_review(conn, entry_id)
        cur = conn.execute(f"UPDATE fuel_entries SET {', '.join(f'{k} = ?' for k in data)} WHERE id = ? AND status!='dismissed';",
                           (*data.values(), entry_id))
        if cur.rowcount == 0:
            raise FuelError("Không tìm thấy dòng đổ dầu", 404)
    return get_entry(entry_id)


def set_status(entry_id: int, status: str) -> dict:
    if status not in STATUSES:
        raise FuelError("Trạng thái không hợp lệ")
    with _conn() as conn:
        conn.execute("BEGIN IMMEDIATE")
        now = now_vn_str()
        current = conn.execute("""SELECT status, previous_status, deleted_at,
                                  deleted_at <= datetime(?, '-30 days') FROM fuel_entries WHERE id=?""",
                               (now, entry_id)).fetchone()
        if not current:
            raise FuelError("Không tìm thấy phiếu", 404)
        figures = {"status": status, "updated_at": now}
        if current[0] == "dismissed":
            if current[2] and current[3]:
                raise FuelError("Phiếu đã hết hạn khôi phục", 410)
            if status != "new":
                raise FuelError("Phiếu đã nằm trong thùng rác", 409)
            figures.update(status=current[1], deleted_at="")
        elif status == "dismissed":
            if conn.execute("SELECT 1 FROM fuel_photos WHERE entry_id=? AND status IN ('queued','reading')",
                            (entry_id,)).fetchone():
                raise FuelError("Đang đọc ảnh của phiếu này", 409)
            figures.update(previous_status=current[0], deleted_at=now)
        if status == "confirmed":
            _confirm_figures(conn, entry_id, figures)
        if status in ("confirmed", "dismissed"):
            _resolve_review(conn, entry_id)
        cur = conn.execute(f"UPDATE fuel_entries SET {', '.join(f'{key} = ?' for key in figures)} WHERE id = ?;",
                           (*figures.values(), entry_id))
        if cur.rowcount == 0:
            raise FuelError("Không tìm thấy dòng đổ dầu", 404)
    return get_entry(entry_id)


def _confirm_figures(conn, entry_id: int, data: dict) -> None:
    rows = _rows(conn, "SELECT * FROM fuel_entries WHERE id = ?", (entry_id,))
    if not rows:
        raise FuelError("Không tìm thấy dòng đổ dầu", 404)
    row = rows[0]
    if row["source"] != "zalo_photo":
        return
    photos = _photo_reads(conn, _evidence(row))
    result = reconcile(photos.values(), _plate_key, _reports(conn, _evidence(row)).values())
    if result["state"] != "matched" or not result["guard_sent_at"]:
        raise FuelError("Cần đủ 4 ảnh Bảo vệ trong nhóm và số liệu hợp lệ trước khi duyệt")
    if not result["actual_plate"] or not ticket_key(result["actual_ticket"]):
        raise FuelError("Thiếu biển số hoặc số phiếu Bảo vệ")
    if not (0 < result["actual_liters"] <= MAX_LITERS and 0 <= result["actual_odo"] <= MAX_ODO):
        raise FuelError("Kiểm tra số lít và ODO")
    data.update(ticket_no=result["actual_ticket"], plate=result["actual_plate"], liters=result["actual_liters"],
                odo=result["actual_odo"], fuel_at=result["guard_sent_at"])


def _counts_as_fill(row: dict) -> bool:
    return row["status"] == "confirmed" and row["stage"] == "filled"


def get_entry(entry_id: int) -> dict:
    for row in _derived():
        if row["id"] == entry_id:
            return row
    raise FuelError("Không tìm thấy dòng đổ dầu", 404)


# ---------------------------------------------------------------------------
# The log with what is worked out from it
# ---------------------------------------------------------------------------
def _plate_key(plate: str) -> str:
    from backend.app.core.fleet import plate_key
    return plate_key(plate)


def _vehicle_matcher(conn) -> Any:
    vehicles = _rows(conn, "SELECT id, plate, plate_key, COALESCE(category, 'tractor') AS category FROM fleet_vehicles;")
    by_key = {v["plate_key"]: v for v in vehicles}

    def match(plate: str) -> Optional[dict]:
        key = _plate_key(plate)
        if not key:
            return None
        if key in by_key:
            return by_key[key]
        digits = re.sub(r"\D", "", key)
        # "12345" typed alone: the one truck whose plate ends with those digits
        if len(digits) >= 4 and digits == key:
            hits = [v for v in vehicles if re.sub(r"\D", "", v["plate_key"]).endswith(digits)]
            if len(hits) == 1:
                return hits[0]
        return None

    return match


def _derived() -> list[dict]:
    """Every row, dismissed included, with the truck it belongs to, its interval and its warnings."""
    with _conn() as conn:
        rows = _rows(conn, """
            SELECT e.*, datetime(e.deleted_at, '+30 days') AS expires_at, COALESCE(m.recalled_at, '') AS recalled_at,
                   COALESCE(c.display_name, '') AS thread_name
            FROM fuel_entries e
            LEFT JOIN zalo_messages m ON m.id = e.message_id
            LEFT JOIN zalo_conversations c ON c.account_uid = e.account_uid AND c.thread_id = e.thread_id
            ORDER BY e.fuel_at, e.id;
        """)
        match = _vehicle_matcher(conn)
        reads = _photo_reads(conn)
        reports = _reports(conn)
        senders = dict(conn.execute(
            "SELECT id, sender_name FROM zalo_messages WHERE id IN "
            "(SELECT CAST(j.value AS INTEGER) FROM fuel_entries e, json_each("
            "CASE WHEN json_valid(e.evidence) THEN e.evidence ELSE '[]' END) j)"
        ).fetchall())

    now = now_vn_str()
    tickets: dict[str, int] = {}
    for r in rows:
        r["evidence"] = _evidence(r)
        names = [r["sender_name"], *(senders.get(mid) or reads.get(mid, {}).get("sender_name", "")
                                      for mid in r["evidence"])]
        r["sender_names"] = list(dict.fromkeys(name.strip() for name in names if name.strip()))
        r["proof"] = _proof_of(reads, r["evidence"])
        r["stage"] = _stage(r["proof"], r)
        if r["source"] == "zalo_photo":
            linked = [reads[mid] for mid in r["evidence"] if mid in reads]
            r["has_photos"] = bool(linked)
            rec = reconcile(linked, _plate_key, [reports[m] for m in r["evidence"] if m in reports])
            r["reconciliation"] = rec
            if r["status"] == "confirmed":
                r["stage"] = "filled"
                rec.update(actual_liters=r["liters"], actual_odo=r["odo"])
                if rec["guard_sent_at"]:
                    r["fuel_at"] = rec["guard_sent_at"]
            elif rec["guard_sent_at"]:
                r["stage"] = "filled"
                r["fuel_at"] = rec["guard_sent_at"]
                for field in ("liters", "odo", "plate", "ticket_no"):
                    key = "actual_ticket" if field == "ticket_no" else "actual_" + field
                    if rec[key] is not None:
                        r[field] = rec[key]
        v = match(r["plate"]) if r["plate"] else None
        r["vehicle_id"] = v["id"] if v else None
        r["vehicle_plate"] = v["plate"] if v else ""
        r["vehicle_category"] = v["category"] if v else ""
        r["truck"] = v["plate"] if v else r["plate"]
        r["interval_km"] = None
        r["l_per_100km"] = None
        r["prev_odo"] = None
        if r["status"] != "dismissed" and r["ticket_no"]:
            tk = ticket_key(r["ticket_no"])
            tickets[tk] = tickets.get(tk, 0) + 1

    rows.sort(key=lambda r: (r["fuel_at"], r["id"]))
    # interval per truck, in time order, over the rows that count
    last_odo: dict[str, int] = {}
    per_truck: dict[str, list[dict]] = {}
    for r in rows:
        if (not _counts_as_fill(r)
                or r["odo"] is None or not r["truck"]):
            continue
        key = str(r["vehicle_id"]) if r["vehicle_id"] else "p:" + _plate_key(r["plate"])
        prev = last_odo.get(key)
        if prev is not None:
            r["prev_odo"] = prev
            km = r["odo"] - prev
            if km > 0:
                r["interval_km"] = km
                if r["liters"]:
                    r["l_per_100km"] = round(r["liters"] / km * 100, 2)
                    per_truck.setdefault(key, []).append(r)
        if prev is None or r["odo"] > prev:
            last_odo[key] = r["odo"]

    usual = {k: median(x["l_per_100km"] for x in v) for k, v in per_truck.items() if len(v) >= 3}

    for r in rows:
        w = []
        if r["liters"] is None:
            w.append("missing_liters")
        if not r["ticket_no"]:
            w.append("missing_ticket")
        if not r["plate"]:
            w.append("missing_plate")
        elif r["vehicle_id"] is None:
            w.append("unknown_plate")
        if r["odo"] is None:
            w.append("missing_odo")
        elif r["prev_odo"] is not None and r["odo"] <= r["prev_odo"]:
            w.append("odo_backwards")
        if r["ticket_no"] and r["status"] != "dismissed" and tickets.get(ticket_key(r["ticket_no"]), 0) > 1:
            w.append("duplicate_ticket")
        if r["recalled_at"]:
            w.append("recalled")
        key = str(r["vehicle_id"]) if r["vehicle_id"] else "p:" + _plate_key(r["plate"])
        if r["l_per_100km"] is not None and key in usual and usual[key] > 0:
            if abs(r["l_per_100km"] - usual[key]) / usual[key] > UNUSUAL_RATIO:
                w.append("unusual_consumption")
        # the ticket against what the gate saw
        pf = r["proof"]
        t_l, p_l = (pf.get("ticket") or {}).get("liters"), (pf.get("pump") or {}).get("liters")
        requested = r.get("reconciliation", {}).get("issued_liters")
        if p_l is not None and any(v is not None and abs(v - p_l) > LITERS_TOLERANCE for v in (t_l, requested)):
            w.append("liters_mismatch")
        t_o, d_o = (pf.get("ticket") or {}).get("odo"), (pf.get("odo") or {}).get("odo")
        if t_o is not None and d_o is not None and abs(t_o - d_o) > ODO_TOLERANCE:
            w.append("odo_mismatch")
        if r["stage"] == "waiting":
            # not reported yet: what is missing is expected, only a long wait is worth a look
            w = [x for x in w if not x.startswith("missing_")]
            if _gap_minutes(r["fuel_at"], now) > GUARD_LATE_HOURS * 60:
                w.append("guard_late")
        r["warnings"] = w
        match = r.get("reconciliation")
        warning_needs_review = bool(w) and (r["stage"] == "filled" or "guard_late" in w)
        evidence_needs_review = match and match["state"] == "review" and (
            r["stage"] != "waiting" or match["issues"] != ["unassigned"]
        )
        r["needs_review"] = r["status"] == "new" and bool(warning_needs_review or evidence_needs_review)
    return rows


def _in_range(r: dict, date_from: str, date_to: str) -> bool:
    day = r["fuel_at"][:10]
    return (not date_from or day >= date_from) and (not date_to or day <= date_to)


def _filter_entries(rows: list[dict], truck: str, sender: str, q: str, manual: str, role: str) -> list[dict]:
    truck_key = _plate_key(truck)
    sender_key = fold(sender.strip())
    words = fold(q).split()
    matches = []
    for row in rows:
        rec = row.get("reconciliation", {})
        if role and not rec.get("counts", {}).get(role):
            continue
        if manual and (rec.get("app_kind") != "new" or bool(row["manual_created_at"]) != (manual == "done")):
            continue
        plates = {value for raw in (row["truck"], row["plate"]) if (value := _plate_key(raw))}
        if truck_key and truck_key not in plates:
            continue
        if sender_key and all(fold(name) != sender_key for name in row["sender_names"]):
            continue
        if words:
            haystack = fold(" ".join(str(value or "") for value in (
                row["truck"], row["plate"], row["ticket_no"], row["thread_name"], *row["sender_names"],
                row["note"], row["raw_text"], row["fuel_at"],
            )))
            codes = plates | {ticket_key(row["ticket_no"])}
            if not all(word in haystack or (
                any(char.isdigit() for char in word) and any(ticket_key(word) in code for code in codes)
            ) for word in words):
                continue
        matches.append(row)
    return matches


ENTRY_VIEWS = {
    "all": lambda r: r["status"] != "dismissed",
    "waiting": lambda r: r["status"] == "new" and (r["stage"] == "waiting" or r.get("reconciliation", {}).get("state") == "waiting"),
    "pending": lambda r: r["status"] == "new" and r["stage"] == "filled" and not r["needs_review"]
                         and r.get("reconciliation", {}).get("state", "matched") == "matched",
    "review": lambda r: r["needs_review"],
    "confirmed": lambda r: r["status"] == "confirmed" and _counts_as_fill(r),
    "dismissed": lambda r: r["status"] == "dismissed",
}


def list_entries(date_from: str = "", date_to: str = "", view: str = "all",
                 truck: str = "", sender: str = "", q: str = "", manual: str = "", role: str = "",
                 include_confirmed: bool = False) -> dict:
    """view: all (not dismissed) / waiting (ticket sent, guard not reported) / review / confirmed / dismissed."""
    if view == "dismissed":
        purge_expired_trash()
    period = [r for r in _derived() if _in_range(r, date_from, date_to)]
    options = {
        "trucks": sorted({r["truck"] for r in period if r["truck"] and r["status"] != "dismissed"}, key=fold),
        "senders": sorted({name for r in period if r["status"] != "dismissed" for name in r["sender_names"]}, key=fold),
    }
    rows = _filter_entries(period, truck, sender, q, manual, role)
    counts = {k: sum(1 for r in rows if f(r)) for k, f in ENTRY_VIEWS.items()}
    # Only closed fills go into official totals.
    done = [r for r in rows if _counts_as_fill(r)]
    totals = {"fills": len(done), "liters": round(sum(r["liters"] or 0 for r in done), 2),
              "trucks": len({r["truck"] for r in done if r["truck"]})}
    # The statistics detail needs approved fills even when the log shows a different status.
    # Reuse the same filtered snapshot instead of deriving every entry again on tab switches.
    extra = {"confirmed_items": done} if include_confirmed and view not in ("all", "confirmed") else {}
    rows = [r for r in rows if ENTRY_VIEWS.get(view, ENTRY_VIEWS["all"])(r)]
    rows.sort(key=lambda r: (r["fuel_at"], r["id"]), reverse=True)
    return {"items": rows, "counts": counts, "totals": totals, "filter_options": options, **extra}


def _resolve_review(conn, entry_id: int) -> None:
    conn.execute("UPDATE fuel_entries SET review_notified=0 WHERE id=?", (entry_id,))
    conn.execute("""UPDATE notifications SET read_at=? WHERE kind='fuel_review'
                    AND nav_query=? AND read_at IS NULL""", (now_vn_str(), str(entry_id)))


def notify_reviews() -> list[int]:
    """Both desktop and browser pollers can discover a transition. Claim it once per ticket."""
    from backend.app.core import database as db
    with _conn() as conn:
        if not conn.execute("SELECT 1 FROM fuel_entries WHERE status='new' OR review_notified=1 LIMIT 1").fetchone():
            return []
    changes = [r for r in _derived() if bool(r["review_notified"]) != r["needs_review"]
               and "reading" not in r.get("reconciliation", {}).get("issues", [])]
    if not changes:
        return []
    added = []
    stamp = now_vn_str()
    with _conn() as conn:
        conn.execute("BEGIN IMMEDIATE")
        for r in changes:
            entry_id = r["id"]
            if not conn.execute("""UPDATE fuel_entries SET review_notified=?
                    WHERE id=? AND review_notified=? AND status=? AND updated_at=?""",
                    (int(r["needs_review"]), entry_id, r["review_notified"], r["status"], r["updated_at"])).rowcount:
                continue
            if not r["needs_review"]:
                _resolve_review(conn, entry_id)
                continue
            subject = " · ".join(filter(None, [r["truck"], r["ticket_no"]])) or f"#{entry_id}"
            reason = next((text for code, text in (
                ("duplicate_ticket", "Số phiếu bị trùng"), ("recalled", "Tin nhắn đã bị thu hồi"),
                ("guard_late", "Quá 6 giờ bảo vệ chưa báo đổ"), ("liters_mismatch", "Số lít không khớp"),
                ("odo_mismatch", "ODO không khớp"), ("odo_backwards", "ODO không tăng"),
                ("unknown_plate", "Xe không có trong đội xe"), ("unusual_consumption", "Tiêu hao bất thường"),
                ("missing_ticket", "Thiếu số phiếu"), ("missing_plate", "Thiếu số xe"),
                ("missing_liters", "Thiếu số lít"), ("missing_odo", "Thiếu ODO"),
            ) if code in r["warnings"]), "Cần đối chiếu chứng từ")
            db._insert_notification(conn, None, {
                "kind": "fuel_review", "entity_key": str(entry_id),
                "title": f"Phiếu đổ dầu cần kiểm tra · {subject}", "new": reason,
                "nav_tab": "fuel", "nav_query": str(entry_id),
                "detail": {"subject": subject, "warnings": r["warnings"]},
            }, db.NOTIFY_SOURCE_AUTO, stamp)
            added.append(conn.execute("SELECT last_insert_rowid()").fetchone()[0])
        if added:
            db._trim_notifications(conn, datetime.fromisoformat(stamp))
    return added


def review_count() -> int:
    return sum(1 for r in _derived() if r["needs_review"] or (r["status"] == "new" and r["stage"] == "filled"))


def stats(date_from: str = "", date_to: str = "", truck: str = "", sender: str = "", q: str = "", manual: str = "", role: str = "") -> dict:
    """Per truck and month: fills, litres, km run and L/100km (litres of the fills that have an interval / their km),
    plus one total line per truck for the whole range."""
    all_rows = _derived()
    rows = _filter_entries([r for r in all_rows if _counts_as_fill(r) and _in_range(r, date_from, date_to)], truck, sender, q, manual, role)

    return _summarize_fills(all_rows, rows)


def _summarize_fills(all_rows: list[dict], rows: list[dict]) -> dict:
    def bucket() -> dict:
        return {"fills": 0, "liters": 0.0, "km": 0, "liters_measured": 0.0, "odo_min": None, "odo_max": None}

    months: dict[tuple[str, str], dict] = {}
    totals: dict[str, dict] = {}
    previous: dict[str, int] = {}
    by_id: dict[int, int] = {}
    for r in all_rows:
        if _counts_as_fill(r) and r["truck"] and r["odo"] is not None:
            last = previous.get(r["truck"])
            km = r["odo"] - last if last is not None and r["odo"] > last else 0
            previous[r["truck"]] = max(last if last is not None else r["odo"], r["odo"])
            by_id[r["id"]] = km
    for r in rows:
        truck = r["truck"] or "(không rõ xe)"
        for b in (months.setdefault((truck, r["fuel_at"][:7]), bucket()), totals.setdefault(truck, bucket())):
            b["fills"] += 1
            b["liters"] += r["liters"] or 0
            if by_id.get(r["id"]) and r["liters"] is not None:
                b["km"] += by_id[r["id"]]
                b["liters_measured"] += r["liters"]
            if r["odo"] is not None:
                b["odo_min"] = r["odo"] if b["odo_min"] is None else min(b["odo_min"], r["odo"])
                b["odo_max"] = r["odo"] if b["odo_max"] is None else max(b["odo_max"], r["odo"])

    def out(truck: str, b: dict, month: str = "") -> dict:
        return {
            "truck": truck, "month": month, "fills": b["fills"], "liters": round(b["liters"], 2), "km": b["km"],
            "l_per_100km": round(b["liters_measured"] / b["km"] * 100, 2) if b["km"] else None,
            "odo_min": b["odo_min"], "odo_max": b["odo_max"],
        }

    by_month = [out(t, b, m) for (t, m), b in sorted(months.items())]
    by_truck = [out(t, b) for t, b in sorted(totals.items())]
    all_b = bucket()
    for b in totals.values():
        all_b["fills"] += b["fills"]
        all_b["liters"] += b["liters"]
        all_b["km"] += b["km"]
        all_b["liters_measured"] += b["liters_measured"]
    total = out("", all_b)
    total.pop("odo_min"), total.pop("odo_max")
    return {"by_month": by_month, "by_truck": by_truck, "total": total}


def dashboard_summary(today: date) -> dict:
    """One fleet-wide snapshot for both rolling windows, using the fuel log's approval and ODO rules."""
    all_rows = _derived()
    start = today - timedelta(days=29)
    recent = [r for r in all_rows if _in_range(r, start.isoformat(), today.isoformat())]

    def window(days: int) -> dict:
        dates = [(today - timedelta(days=i)).isoformat() for i in reversed(range(days))]
        period = [r for r in recent if r["fuel_at"][:10] >= dates[0]]
        approved = [r for r in period if _counts_as_fill(r)]
        stats = _summarize_fills(all_rows, approved)
        daily = {d: {"date": d, "liters": 0.0, "fills": 0} for d in dates}
        for row in approved:
            day = daily[row["fuel_at"][:10]]
            day["liters"] += row["liters"] or 0
            day["fills"] += 1
        for day in daily.values():
            day["liters"] = round(day["liters"], 2)
        trucks = sorted((r for r in stats["by_truck"] if r["truck"] != "(không rõ xe)"),
                        key=lambda r: (-r["liters"], r["truck"]))
        return {
            "total": stats["total"], "daily": list(daily.values()), "top_trucks": trucks[:3],
            "counts": {key: sum(1 for r in period if ENTRY_VIEWS[key](r))
                       for key in ("waiting", "pending", "review")},
        }

    return {"week": window(7), "month": window(30)}
