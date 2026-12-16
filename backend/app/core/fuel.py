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
            "duplicate_ticket", "recalled", "unusual_consumption")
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


def save_photo_fill(fill: dict, account_uid: str, thread_id: str, sender_name: str, raw_text: str) -> int:
    """A fill read from a run of photos. If the same truck already has an unchecked photo row within the hour in this
    chat (the run went on after it was saved), the new photos complete it; else a new row."""
    now = now_vn_str()
    evidence = list(fill["evidence"])
    with _conn() as conn:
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
    vehicles = _rows(conn, "SELECT id, plate, plate_key FROM fleet_vehicles;")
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

    tickets: dict[str, int] = {}
    for r in rows:
        r["evidence"] = _evidence(r)
        v = match(r["plate"]) if r["plate"] else None
        r["vehicle_id"] = v["id"] if v else None
        r["vehicle_plate"] = v["plate"] if v else ""
        r["truck"] = v["plate"] if v else r["plate"]
        r["interval_km"] = None
        r["l_per_100km"] = None
        r["prev_odo"] = None
        if r["status"] != "dismissed" and r["ticket_no"]:
            tickets[r["ticket_no"]] = tickets.get(r["ticket_no"], 0) + 1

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
        if r["ticket_no"] and r["status"] != "dismissed" and tickets.get(r["ticket_no"], 0) > 1:
            w.append("duplicate_ticket")
        if r["recalled_at"]:
            w.append("recalled")
        key = str(r["vehicle_id"]) if r["vehicle_id"] else "p:" + _plate_key(r["plate"])
        if r["l_per_100km"] is not None and key in usual and usual[key] > 0:
            if abs(r["l_per_100km"] - usual[key]) / usual[key] > UNUSUAL_RATIO:
                w.append("unusual_consumption")
        r["warnings"] = w
        r["needs_review"] = r["status"] == "new" and bool(w)
    return rows


def _in_range(r: dict, date_from: str, date_to: str) -> bool:
    day = r["fuel_at"][:10]
    return (not date_from or day >= date_from) and (not date_to or day <= date_to)


def list_entries(date_from: str = "", date_to: str = "", view: str = "all") -> dict:
    """view: all (not dismissed) / review / dismissed."""
    rows = [r for r in _derived() if _in_range(r, date_from, date_to)]
    counts = {
        "all": sum(1 for r in rows if r["status"] != "dismissed"),
        "review": sum(1 for r in rows if r["needs_review"]),
        "dismissed": sum(1 for r in rows if r["status"] == "dismissed"),
    }
    if view == "review":
        rows = [r for r in rows if r["needs_review"]]
    elif view == "dismissed":
        rows = [r for r in rows if r["status"] == "dismissed"]
    else:
        rows = [r for r in rows if r["status"] != "dismissed"]
    rows.sort(key=lambda r: (r["fuel_at"], r["id"]), reverse=True)
    return {"items": rows, "counts": counts}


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
