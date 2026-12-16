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
from statistics import median
from typing import Any, Optional

from backend.app.core.timezone import now_vn_str
from backend.app.services.fuel_parser import clean_plate, looks_like_fuel_report, parse_fuel_message, parse_liters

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
    # The messages a row was read from (JSON list of zalo_messages ids): the proof the user opens in Zalo
    if "evidence" not in {r[1] for r in conn.execute("PRAGMA table_info(fuel_entries);")}:
        conn.execute("ALTER TABLE fuel_entries ADD COLUMN evidence TEXT NOT NULL DEFAULT '';")
    from backend.app.services.fuel_photos import create_photo_tables
    create_photo_tables(conn)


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
def _readable(msg: dict) -> bool:
    return msg.get("msg_type") in ("text", "image") and bool(str(msg.get("content") or "").strip())


def ingest_message(conn: sqlite3.Connection, msg: dict, history: bool = False) -> Optional[int]:
    """Reads one stored message once; returns the new row's id when it was a typed report. A photo goes to the
    photo reader (services/fuel_photos.py): its rows come later, once its run of photos is read."""
    from backend.app.services import fuel_photos
    message_id = int(msg["id"])
    if conn.execute("INSERT OR IGNORE INTO fuel_seen (message_id) VALUES (?);", (message_id,)).rowcount == 0:
        return None
    if fuel_photos.is_photo(msg):
        fuel_photos.enqueue(conn, msg, history=history)
        return None
    if not _readable(msg):
        return None
    text = str(msg["content"])
    parsed = parse_fuel_message(text)
    if not looks_like_fuel_report(parsed):
        return None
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
                      msg.get("created_at") or now_vn_str(), waiting_only=True)
    if not row:
        return None
    _join(conn, row, [int(msg["id"])], text[:2000], liters=parsed.get("liters"), odo=parsed.get("odo"),
          plate=parsed.get("plate"))
    return row["id"]


def on_message(msg: Optional[dict], conversation: Optional[dict]) -> None:
    """Called after a live message is stored. Never breaks message intake."""
    try:
        from backend.app.services import fuel_photos
        if not msg or not (_readable(msg) or fuel_photos.is_photo(msg)):
            return
        uid = (conversation or {}).get("account_uid") or msg.get("account_uid") or ""
        if not is_watched(uid, msg.get("thread_id") or ""):
            return
        with _conn() as conn:
            ingest_message(conn, msg)
        fuel_photos.kick()
    except Exception:
        logger.exception("Could not read a fuel report from a Zalo message")


def scan_thread(account_uid: str, thread_id: str, reread: bool = False, history: bool = True) -> int:
    """`reread` (the user's own action): messages read before that did not become a row are read again, so a reader
    fixed for a new way of typing picks up what it missed. A row once made (dismissed too) is never made again."""
    with _conn() as conn:
        if reread:
            conn.execute("""
                DELETE FROM fuel_seen WHERE message_id IN (
                    SELECT m.id FROM zalo_messages m LEFT JOIN fuel_entries e ON e.message_id = m.id
                    LEFT JOIN fuel_photos p ON p.message_id = m.id
                    WHERE m.account_uid = ? AND m.thread_id = ? AND e.id IS NULL AND p.message_id IS NULL);
            """, (account_uid, thread_id))
        msgs = _rows(conn, """
            SELECT m.id, m.account_uid, m.thread_id, m.sender_id, m.sender_name, m.msg_type, m.content, m.media_url,
                   m.created_at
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
        if fuel_photos.is_photo(msg):
            run = fuel_photos.run_around(conn, msg)
            queued = 0
            for m in run:
                conn.execute("INSERT OR IGNORE INTO fuel_seen (message_id) VALUES (?);", (m["id"],))
                if fuel_photos.enqueue(conn, m) or fuel_photos.reset_for_reread(conn, m["id"]):
                    queued += 1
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


def _ticket_row(conn, ticket_no: str, plate: str, at: str, waiting_only: bool = False) -> Optional[dict]:
    """The row already holding this ticket (same code however typed, a plate that agrees, near in time), if any.
    `waiting_only`: only a row that has the ticket and nothing of the fill yet (a typed report joins those only, so
    the same ticket typed twice still shows as a duplicate)."""
    from backend.app.services.fuel_photo_parser import ticket_key
    key = ticket_key(ticket_no)
    if not key:
        return None
    pk = _plate_key(plate)
    for r in _rows(conn, "SELECT * FROM fuel_entries WHERE status != 'dismissed' AND ticket_no != '' ORDER BY fuel_at;"):
        if ticket_key(r["ticket_no"]) != key:
            continue
        if pk and r["plate"] and _plate_key(r["plate"]) != pk:
            continue
        if abs(_gap_minutes(r["fuel_at"], at)) > TICKET_JOIN_HOURS * 60:
            continue
        if waiting_only and _stage(_proof(conn, _evidence(r)), r) != "waiting":
            continue
        return r
    return None


def _waiting_for_plate(conn, plate: str, at: str) -> Optional[dict]:
    """A fill whose ticket code could not be read: the one ticket of the same truck still waiting for the guard, sent
    up to TICKET_JOIN_HOURS before (in any chat: the dispatcher may send it privately)."""
    key = _plate_key(plate)
    if not key:
        return None
    hits = [r for r in _rows(conn, "SELECT * FROM fuel_entries WHERE status = 'new' AND source = 'zalo_photo';")
            if _plate_key(r["plate"]) == key and 0 <= _gap_minutes(r["fuel_at"], at) <= TICKET_JOIN_HOURS * 60
            and _stage(_proof(conn, _evidence(r)), r) == "waiting"]
    return hits[0] if len(hits) == 1 else None


def _join(conn, row: dict, evidence: list[int], raw_text: str, **fields: Any) -> None:
    """Adds the messages of the other half of a fill to a row: blanks are filled, nothing already read is overwritten.
    A row already checked goes back to "to check", since there is new proof to look at."""
    old = _evidence(row)
    merged = old + [m for m in evidence if m not in old]
    sets = {"evidence": json.dumps(merged), "updated_at": now_vn_str(), "status": "new"}
    for k, v in fields.items():
        if v not in (None, "") and row.get(k) in (None, ""):
            sets[k] = v
    sets["raw_text"] = ((row.get("raw_text") or "") + "\n" + raw_text).strip()[:4000]
    conn.execute(f"UPDATE fuel_entries SET {', '.join(f'{k} = ?' for k in sets)} WHERE id = ?;", (*sets.values(), row["id"]))


def save_photo_fill(fill: dict, account_uid: str, thread_id: str, sender_name: str, raw_text: str) -> int:
    """A fill read from a run of photos. If the same truck already has an unchecked photo row within the hour in this
    chat (the run went on after it was saved), the new photos complete it; else a new row."""
    now = now_vn_str()
    evidence = list(fill["evidence"])
    with _conn() as conn:
        same = (_ticket_row(conn, fill["ticket_no"], fill["plate"], fill["fuel_at"]) if fill["ticket_no"]
                else _waiting_for_plate(conn, fill["plate"], fill["fuel_at"]))
        if same:
            # the dispatcher sent the ticket first (or the guard did): the other half of the same fill joins it
            _join(conn, same, evidence, raw_text, liters=fill["liters"], odo=fill["odo"], plate=fill["plate"],
                  ticket_no=fill["ticket_no"])
            return same["id"]
        key = _plate_key(fill["plate"])
        near = [r for r in _rows(conn, """
            SELECT * FROM fuel_entries WHERE source = 'zalo_photo' AND status = 'new' AND thread_id = ? AND account_uid = ?
        """, (thread_id, account_uid)) if key and _plate_key(r["plate"]) == key and abs(_gap_minutes(r["fuel_at"], fill["fuel_at"])) <= 60]
        if near:
            r = near[0]
            old = _evidence(r)
            merged = old + [m for m in evidence if m not in old]
            conn.execute(
                "UPDATE fuel_entries SET liters = COALESCE(liters, ?), ticket_no = CASE WHEN ticket_no = '' THEN ? ELSE ticket_no END, "
                "odo = COALESCE(odo, ?), evidence = ?, raw_text = raw_text || char(10) || ?, updated_at = ? WHERE id = ?;",
                (fill["liters"], fill["ticket_no"] or "", fill["odo"], json.dumps(merged), raw_text, now, r["id"]))
            return r["id"]
        cur = conn.execute(
            """
            INSERT OR IGNORE INTO fuel_entries (message_id, account_uid, thread_id, sender_name, fuel_at, liters, ticket_no,
                plate, odo, raw_text, source, status, evidence, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'zalo_photo', 'new', ?, ?, ?);
            """,
            (fill["anchor"], account_uid, thread_id, sender_name, fill["fuel_at"], fill["liters"], fill["ticket_no"] or "",
             fill["plate"] or "", fill["odo"], raw_text[:2000], json.dumps(evidence), now, now))
        if cur.rowcount:
            return cur.lastrowid
        return conn.execute("SELECT id FROM fuel_entries WHERE message_id = ?;", (fill["anchor"],)).fetchone()[0]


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


def evidence(entry_id: int) -> list[dict]:
    """The messages a row was read from, oldest first, with what was read from each photo."""
    with _conn() as conn:
        row = _rows(conn, "SELECT * FROM fuel_entries WHERE id = ?;", (entry_id,))
        if not row:
            raise FuelError("Không tìm thấy dòng đổ dầu", 404)
        ids = _evidence(row[0])
        if not ids:
            return []
        marks = ",".join("?" * len(ids))
        msgs = _rows(conn, f"""
            SELECT m.id, m.account_uid, m.thread_id, m.sender_name, m.msg_type, m.content, m.media_url, m.created_at,
                   m.recalled_at, COALESCE(a.status, '') AS archive_status, COALESCE(p.status, '') AS photo_status,
                   COALESCE(p.engine, '') AS engine, COALESCE(p.read_json, '') AS read_json, COALESCE(p.error, '') AS error
            FROM zalo_messages m
            LEFT JOIN zalo_media_archive a ON a.message_id = m.id
            LEFT JOIN fuel_photos p ON p.message_id = m.id
            WHERE m.id IN ({marks}) ORDER BY m.created_at, m.id;
        """, tuple(ids))
    from backend.app.services.fuel_photo_parser import KIND_LABELS
    for m in msgs:
        try:
            read = json.loads(m.pop("read_json") or "{}")
        except ValueError:
            read = {}
        m["read"] = read
        m["kind_label"] = KIND_LABELS.get(read.get("kind"), "") if m["msg_type"] == "image" else "Tin nhắn"
    return msgs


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
        SELECT p.message_id, p.read_json, m.media_url, COALESCE(a.status, '') AS archive_status
        FROM fuel_photos p LEFT JOIN zalo_messages m ON m.id = p.message_id
        LEFT JOIN zalo_media_archive a ON a.message_id = p.message_id {where};
    """, params):
        try:
            read = json.loads(r["read_json"] or "{}")
        except ValueError:
            read = {}
        out[r["message_id"]] = {"read": read, "media_url": r["media_url"] or "", "archive_status": r["archive_status"]}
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


def update_entry(entry_id: int, body: dict) -> dict:
    data = _clean(body, partial=True)
    if not data:
        return get_entry(entry_id)
    # a fixed row counts as checked
    data["status"] = "confirmed"
    data["updated_at"] = now_vn_str()
    with _conn() as conn:
        cur = conn.execute(f"UPDATE fuel_entries SET {', '.join(f'{k} = ?' for k in data)} WHERE id = ?;",
                           (*data.values(), entry_id))
        if cur.rowcount == 0:
            raise FuelError("Không tìm thấy dòng đổ dầu", 404)
    return get_entry(entry_id)


def set_status(entry_id: int, status: str) -> dict:
    if status not in STATUSES:
        raise FuelError("Trạng thái không hợp lệ")
    with _conn() as conn:
        cur = conn.execute("UPDATE fuel_entries SET status = ?, updated_at = ? WHERE id = ?;",
                           (status, now_vn_str(), entry_id))
        if cur.rowcount == 0:
            raise FuelError("Không tìm thấy dòng đổ dầu", 404)
    return get_entry(entry_id)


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
            SELECT e.*, COALESCE(m.recalled_at, '') AS recalled_at,
                   COALESCE(c.display_name, '') AS thread_name
            FROM fuel_entries e
            LEFT JOIN zalo_messages m ON m.id = e.message_id
            LEFT JOIN zalo_conversations c ON c.account_uid = e.account_uid AND c.thread_id = e.thread_id
            ORDER BY e.fuel_at, e.id;
        """)
        match = _vehicle_matcher(conn)
        reads = _photo_reads(conn)

    from backend.app.services.fuel_photo_parser import ticket_key
    now = now_vn_str()
    tickets: dict[str, int] = {}
    for r in rows:
        r["evidence"] = _evidence(r)
        r["proof"] = _proof_of(reads, r["evidence"])
        r["stage"] = _stage(r["proof"], r)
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

    # interval per truck, in time order, over the rows that count
    last_odo: dict[str, int] = {}
    per_truck: dict[str, list[dict]] = {}
    for r in rows:
        if r["status"] == "dismissed" or r["odo"] is None or not r["truck"]:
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
        if t_l is not None and p_l is not None and abs(t_l - p_l) > LITERS_TOLERANCE:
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
        r["needs_review"] = r["status"] == "new" and bool(w) and (r["stage"] == "filled" or "guard_late" in w)
    return rows


def _in_range(r: dict, date_from: str, date_to: str) -> bool:
    day = r["fuel_at"][:10]
    return (not date_from or day >= date_from) and (not date_to or day <= date_to)


def list_entries(date_from: str = "", date_to: str = "", view: str = "all") -> dict:
    """view: all (not dismissed) / waiting (ticket sent, guard not reported) / review / confirmed / dismissed."""
    rows = [r for r in _derived() if _in_range(r, date_from, date_to)]
    tests = {
        "all": lambda r: r["status"] != "dismissed",
        "waiting": lambda r: r["status"] != "dismissed" and r["stage"] == "waiting",
        "review": lambda r: r["needs_review"],
        "confirmed": lambda r: r["status"] == "confirmed",
        "dismissed": lambda r: r["status"] == "dismissed",
    }
    counts = {k: sum(1 for r in rows if f(r)) for k, f in tests.items()}
    # the fills of the period: what is filled (not a ticket still waiting), dismissed ones left out
    done = [r for r in rows if r["status"] != "dismissed" and r["stage"] == "filled"]
    totals = {"fills": len(done), "liters": round(sum(r["liters"] or 0 for r in done), 2),
              "trucks": len({r["truck"] for r in done if r["truck"]})}
    rows = [r for r in rows if tests.get(view, tests["all"])(r)]
    rows.sort(key=lambda r: (r["fuel_at"], r["id"]), reverse=True)
    return {"items": rows, "counts": counts, "totals": totals}


def review_count() -> int:
    return sum(1 for r in _derived() if r["needs_review"])


def stats(date_from: str = "", date_to: str = "") -> dict:
    """Per truck and month: fills, litres, km run and L/100km (litres of the fills that have an interval / their km),
    plus one total line per truck for the whole range."""
    rows = [r for r in _derived() if r["status"] != "dismissed" and _in_range(r, date_from, date_to)]

    def bucket() -> dict:
        return {"fills": 0, "liters": 0.0, "km": 0, "liters_measured": 0.0, "odo_min": None, "odo_max": None}

    months: dict[tuple[str, str], dict] = {}
    totals: dict[str, dict] = {}
    for r in rows:
        truck = r["truck"] or "(không rõ xe)"
        for b in (months.setdefault((truck, r["fuel_at"][:7]), bucket()), totals.setdefault(truck, bucket())):
            b["fills"] += 1
            b["liters"] += r["liters"] or 0
            if r["interval_km"]:
                b["km"] += r["interval_km"]
                b["liters_measured"] += r["liters"] or 0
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
