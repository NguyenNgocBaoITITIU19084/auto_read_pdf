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
- Urea (AdBlue, tab "Đổ urê") is reported the same way and uses the same code: `product` ("diesel" / "urea") says which
  log a row is in. The two never mix: matching, duplicate tickets, km and L/100km are worked out inside one product.
  A report that names urea goes to the urea log whatever the chat; one that names nothing goes to the log its chat is
  watched for (diesel when both). A photo of a pump or plate names nothing, so the user can move a row to the other log.
"""
import json
import logging
import re
import sqlite3
from datetime import date, datetime, timedelta
from statistics import median
from typing import Any, Optional

from backend.app.core.fuel_prices import cost_of, create_price_table, price_lookup
from backend.app.core.fuel_reconciliation import ISSUERS, ROLES, SLOTS, SLOT_OF, reconcile
from backend.app.services.fuel_photo_parser import ticket_key
from backend.app.core.timezone import VN_TZ, now_vn_str
from backend.app.services.fuel_parser import (clean_plate, fold, has_fuel_figures, looks_like_fuel_report,
                                               parse_fuel_message, parse_liters, product_text, split_products)
from backend.app.services.fuel_photos import REPORT_GAP_MINUTES

logger = logging.getLogger("backend.fuel")

KEY_WATCH = "fuel_watch_threads"
PRODUCTS = ("diesel", "urea")
WATCH_KEYS = {"diesel": KEY_WATCH, "urea": "urea_watch_threads"}
NAV_TAB = {"diesel": "fuel", "urea": "urea"}
PRODUCT_NAME = {"diesel": "đổ dầu", "urea": "đổ urê"}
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
    create_price_table(conn)
    cols = {r[1] for r in conn.execute("PRAGMA table_info(fuel_entries)")}
    for name, kind in (("deleted_at", "TEXT NOT NULL DEFAULT ''"), ("previous_status", "TEXT NOT NULL DEFAULT 'new'"),
                       ("manual_created_at", "TEXT NOT NULL DEFAULT ''"), ("group_id", "TEXT NOT NULL DEFAULT ''"),
                       ("reminded", "INTEGER NOT NULL DEFAULT 0"), ("review_notified", "INTEGER NOT NULL DEFAULT 0"),
                       # litres the ticket allowed, when they differ from what was pumped (`liters`): "phiếu 300 l,
                       # đổ 190 đầy". `liters` stays the litres pumped: totals and L/100km use it.
                       ("ticket_liters", "REAL"), ("full_tank", "INTEGER NOT NULL DEFAULT 0"),
                       ("product", "TEXT NOT NULL DEFAULT 'diesel'")):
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
def _watch_list(product: str = "diesel") -> list[dict]:
    from backend.app.core.database import get_system_setting
    try:
        items = json.loads(get_system_setting(WATCH_KEYS[product], "[]") or "[]")
    except ValueError:
        return []
    return [i for i in items if isinstance(i, dict) and i.get("thread_id")]


def _active_uid() -> str:
    from backend.app.core import zalo
    return zalo.active_uid() or ""


def watched_products(account_uid: str, thread_id: str) -> set[str]:
    return {p for p in PRODUCTS if any(i.get("account_uid", "") == (account_uid or "") and i["thread_id"] == thread_id
                                       for i in _watch_list(p))}


def is_watched(account_uid: str, thread_id: str) -> bool:
    return bool(watched_products(account_uid, thread_id))


def default_product(account_uid: str, thread_id: str) -> str:
    """The log of a report that does not say what was filled."""
    return "urea" if watched_products(account_uid, thread_id) == {"urea"} else "diesel"


def watched_threads(product: str = "diesel") -> list[dict]:
    """The active account's watched chats with their names."""
    uid = _active_uid()
    ids = [i["thread_id"] for i in _watch_list(product) if i.get("account_uid", "") == uid]
    if not ids:
        return []
    with _conn() as conn:
        rows = _rows(conn, f"SELECT thread_id, display_name, thread_type, avatar FROM zalo_conversations "
                           f"WHERE account_uid = ? AND thread_id IN ({','.join('?' * len(ids))});", (uid, *ids))
    known = {r["thread_id"]: r for r in rows}
    return [known.get(t) or {"thread_id": t, "display_name": "", "thread_type": "", "avatar": ""} for t in ids]


def _name_senders(photos: list[dict]) -> None:
    """`sender_name` as the chat shows it: a message synced from the phone comes without one, so it is looked up."""
    from backend.app.core import zalo
    if not photos:
        return
    with _conn() as conn:
        msgs = {m["id"]: m for m in _rows(conn, f"""
            SELECT m.id, m.direction, m.sender_id, m.sender_name FROM zalo_messages m
            WHERE m.id IN ({','.join('?' * len(photos))});""", tuple(p["id"] for p in photos))}
        zalo._attach_senders(conn, list(msgs.values()))
    for p in photos:
        m = msgs.get(p["id"], {})
        p["sender_name"] = "Bạn" if m.get("direction") == "out" else m.get("sender_name") or p["sender_name"]


# Photos never read are only reported this long: turning a chat on must not list months of old pictures.
UNSCANNED_DAYS = 7


def unscanned() -> list[dict]:
    """The active account's photos in group chats watched for fuel or urea now that are in no log and wait for the user,
    newest first: the ones that failed (until skipped in the fuel tab), and recent ones never read. Photos of people
    without a role in a group that has roles are not reports, so they are left out."""
    from backend.app.services import fuel_photos as fp
    uid = _active_uid()
    if not uid:
        return []
    threads = sorted({c["thread_id"] for p in PRODUCTS for c in watched_threads(p) if c["thread_type"] == "group"})
    failed = [dict(p, product=product, reason=p["error"] or "Không đọc được ảnh")
              for product in PRODUCTS for p in fp.unread_photos(product)
              if p["account_uid"] == uid and p["source_available"] and p["thread_id"] in threads]
    never = []
    if threads:
        since = (datetime.now(VN_TZ) - timedelta(days=UNSCANNED_DAYS)).strftime("%Y-%m-%d %H:%M:%S")
        with _conn() as conn:
            rows = _rows(conn, f"""
                SELECT m.id, m.account_uid, m.thread_id, m.sender_id, m.sender_name, m.direction, m.created_at,
                       COALESCE(NULLIF(c.display_name, ''), m.thread_id) AS thread_name
                FROM zalo_messages m
                LEFT JOIN zalo_conversations c ON c.account_uid = m.account_uid AND c.thread_id = m.thread_id
                LEFT JOIN fuel_photos p ON p.message_id = m.id
                LEFT JOIN fuel_seen s ON s.message_id = m.id
                WHERE m.account_uid = ? AND m.thread_id IN ({','.join('?' * len(threads))}) AND m.msg_type = 'image'
                  AND m.created_at >= ? AND m.recalled_at = '' AND p.message_id IS NULL AND COALESCE(s.purged, 0) = 0;
            """, (uid, *threads, since))
            for m in rows:
                group, role = assignment(conn, m)
                if (group and not role) or entry_for_message(conn, m["id"]):
                    continue
                never.append(dict(m, product=default_product(uid, m["thread_id"]), reason="Chưa được quét"))
    _name_senders(failed + never)
    keep = ("id", "thread_id", "thread_name", "sender_name", "created_at", "product", "reason")
    return sorted(({k: r[k] for k in keep} for r in failed + never), key=lambda r: (r["created_at"], r["id"]), reverse=True)


def set_watch(thread_id: str, watch: bool, product: str = "diesel") -> dict:
    """Turning a chat on reads every message already stored for it, so the log starts with its history."""
    from backend.app.core.database import set_system_setting
    uid = _active_uid()
    items = [i for i in _watch_list(product) if not (i.get("account_uid", "") == uid and i["thread_id"] == thread_id)]
    if watch:
        items.append({"account_uid": uid, "thread_id": thread_id})
    set_system_setting(WATCH_KEYS[product], json.dumps(items))
    added = scan_thread(uid, thread_id, reread=True, product=product) if watch else 0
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
        if len(issuers) > 1:
            # the same dispatcher in a diesel group and a urea group: this chat's log decides
            mine = watched_products(uid, thread)
            issuers = [(g, r) for g, r in issuers if not (theirs := watched_products(uid, g)) or theirs & mine]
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
        product = conn.execute("SELECT product FROM fuel_entries WHERE id=?", (entry_id,)).fetchone()[0]
        label = " · ".join(filter(None, [read.get("plate"), f'{read["liters"]:g} L' if read.get("liters") else "",
                                         p["sender_name"]]))
        db._insert_notification(conn, None, {
            "kind": "fuel_manual", "entity_key": str(entry_id), "title": f"Cần tạo phiếu trên app cũ · {label}",
            "new": label, "nav_tab": NAV_TAB[product], "nav_query": str(entry_id),
            "detail": {"photo_id": p["message_id"]},
        }, db.NOTIFY_SOURCE_AUTO, now_vn_str())
        return


def _reports(conn, ids=None, product="diesel"):
    """A line reporting both products keeps the urea figures under "urea"."""
    where = "" if ids is None else f"WHERE message_id IN ({','.join('?' * len(ids))})"
    found = {mid: json.loads(data) for mid, data in conn.execute(
        f"SELECT message_id, data FROM fuel_guard_reports {where}", tuple(ids or ()))}
    return {mid: d["urea"] if product == "urea" and "urea" in d else d for mid, d in found.items()}


# ---------------------------------------------------------------------------
# One report over several messages
# ---------------------------------------------------------------------------
# A report can come as several messages: photos split 2+2, 3+1 or 1+1+2, a line of text before, between or after them,
# a line cut in two by a bad network. The rule: messages of the SAME person in the SAME chat, each no more than
# REPORT_GAP_MINUTES after the one before, are one report, unless a figure says otherwise (another plate, another
# ticket code, other pumped litres, another ODO): then the later messages start the next fill.
def _sender_of(msg: dict) -> str:
    """The key fuel_photos uses for a sender: the Zalo id, else the name."""
    return msg.get("sender_id") or msg.get("sender_name") or ""


def _neighbours(conn, account_uid: str, thread_id: str, sender: str, ids: list[int]) -> tuple[list, list, list]:
    """(before, between, after): the same person's messages in this chat next to `ids` (not recalled), each no more
    than REPORT_GAP_MINUTES from the next. `before` is nearest first, `between` and `after` in send order."""
    if not sender or not ids:
        return [], [], []
    marks = ",".join("?" * len(ids))
    first, last = conn.execute(f"SELECT MIN(created_at), MAX(created_at) FROM zalo_messages WHERE id IN ({marks})",
                               tuple(ids)).fetchone()
    if not first:
        return [], [], []
    rows = [r for r in _rows(conn, """SELECT id, msg_type, content, created_at FROM zalo_messages
        WHERE account_uid = ? AND thread_id = ? AND COALESCE(NULLIF(sender_id, ''), sender_name) = ?
          AND created_at BETWEEN datetime(?, '-3 hours') AND datetime(?, '+3 hours') AND COALESCE(recalled_at, '') = ''
        ORDER BY created_at, id""", (account_uid, thread_id, sender, first, last)) if r["id"] not in ids]
    before = [r for r in rows if r["created_at"] < first][::-1]
    between = [r for r in rows if first <= r["created_at"] <= last]
    after = [r for r in rows if r["created_at"] > last]

    def chain(side: list, start: str) -> list:
        out, at = [], start
        for r in side:
            if abs(_gap_minutes(at, r["created_at"])) > REPORT_GAP_MINUTES:
                break
            out.append(r)
            at = r["created_at"]
        return out

    return chain(before, first), between, chain(after, last)


def _report_context(conn, account_uid: str, thread_id: str, sender: str, ids: list[int],
                    product: str = "diesel") -> tuple[list, list]:
    """(rows, fragments) of this person's report around `ids`:
    - rows: the unchecked rows the neighbouring messages already went into, nearest first (at most one on each side:
      a message in a row closes that side);
    - fragments: their lines of text with a figure of this product that are in no row yet, in send order. `text` is
      the part of the line about it."""
    before, between, after = _neighbours(conn, account_uid, thread_id, sender, ids)
    rows: list[dict] = []
    frags: list[dict] = []

    def look(r: dict) -> bool:
        """True when `r` is in a row (that side stops there)."""
        entry_id = entry_for_message(conn, r["id"], product) or entry_for_message(conn, r["id"])
        if entry_id:
            row = _rows(conn, "SELECT * FROM fuel_entries WHERE id = ?", (entry_id,))
            if row and row[0]["status"] == "new" and all(x["id"] != entry_id for x in rows):
                rows.append(row[0])
            return True
        text = product_text(r["content"] or "", product) if r["msg_type"] == "text" else ""
        if text and has_fuel_figures(parse_fuel_message(text)):
            frags.append(dict(r, text=text))
        return False

    for r in between:
        look(r)
    for side in (before, after):
        for r in side:
            if look(r):
                break
    frags.sort(key=lambda r: (r["created_at"], r["id"]))
    return rows, frags


def _row_actual(conn, row: dict) -> Optional[float]:
    """The litres a row says were pumped (pump display, a typed report), not the ticket's; None when not known."""
    ids = _evidence(row)
    pump = _proof(conn, ids).get("pump") or {}
    if pump.get("liters") is not None:
        return pump["liters"]
    typed = [r["liters"] for r in _reports(conn, ids, row["product"]).values() if r.get("liters") is not None]
    if typed:
        return typed[0]
    if row["source"] in ("zalo", "manual"):
        return row["liters"]
    return None


def _fits(conn, row: dict, fill: dict) -> bool:
    """`fill` can be more of the report in `row`: none of its figures says it is another fill, and it brings no photo
    of a kind the same person already sent for that row (a second pump display is the next truck, even with the same
    litres), unless it is the very same picture sent again."""
    if fill.get("product") and fill["product"] != row["product"]:
        return False
    slots = fill.get("slots") or set()
    if slots:
        digests = fill.get("digests") or set()
        for p in _photo_reads(conn, _evidence(row)).values():
            if p["slot"] in slots and p["sender"] == fill.get("sender") and not (p["digest"] and p["digest"] in digests):
                return False
    a, b = _plate_key(row["plate"]), _plate_key(fill.get("plate") or "")
    if a and b and a != b and not (b.isdigit() and a.endswith(b)) and not (a.isdigit() and b.endswith(a)):
        return False
    if ticket_key(row["ticket_no"]) and ticket_key(fill.get("ticket_no") or "") \
            and ticket_key(row["ticket_no"]) != ticket_key(fill["ticket_no"]):
        return False
    mine, theirs = _row_actual(conn, row), fill.get("actual_liters")
    if mine is not None and theirs is not None and abs(mine - theirs) > LITERS_TOLERANCE:
        return False
    if row["odo"] is not None and fill.get("odo") is not None and abs(row["odo"] - fill["odo"]) > ODO_TOLERANCE:
        return False
    if row["ticket_liters"] is not None and fill.get("ticket_liters") is not None \
            and abs(row["ticket_liters"] - fill["ticket_liters"]) > LITERS_TOLERANCE:
        return False
    return True


def _with_text(fill: dict, frags: list[dict]) -> tuple[dict, str]:
    """`fill` completed by the lines of text sent with it; returns it and those lines."""
    if not frags:
        return fill, ""
    text = "\n".join(str(r["content"] or "") for r in frags)
    parsed = parse_fuel_message("\n".join(r["text"] for r in frags))
    out = dict(fill, evidence=list(fill["evidence"]) + [r["id"] for r in frags if r["id"] not in fill["evidence"]])
    for key in ("plate", "ticket_no", "odo", "ticket_liters"):
        if out.get(key) in (None, "") and parsed.get(key) not in (None, ""):
            out[key] = parsed[key]
    if parsed.get("liters") is not None and out.get("actual_liters") is None:
        # typed litres are what was pumped: they win over a ticket's litres standing in for them
        if out.get("liters") is not None and out.get("ticket_liters") is None:
            out["ticket_liters"] = out["liters"]
        out["actual_liters"] = out["liters"] = parsed["liters"]
    out["full_tank"] = bool(out.get("full_tank") or parsed.get("full_tank"))
    return out, text


def _fill_fields(fill: dict) -> dict:
    return {k: fill.get(k) for k in ("plate", "ticket_no", "liters", "odo", "ticket_liters", "full_tank")}


def _save_guard_reports(conn, frags: list[dict], product: str = "diesel") -> None:
    """A guard's lines of text that complete a report are part of the guard's figures (see reconcile)."""
    for r in frags:
        content = r["content"] or ""
        data = dict(parse_fuel_message(product_text(content, product) or content), created_at=r["created_at"])
        if product == "urea" and len(split_products(content)) > 1:
            saved = conn.execute("SELECT data FROM fuel_guard_reports WHERE message_id=?", (r["id"],)).fetchone()
            data = dict(json.loads(saved[0]) if saved else {"created_at": r["created_at"]}, urea=data)
        conn.execute("INSERT OR REPLACE INTO fuel_guard_reports VALUES (?, ?)", (r["id"], json.dumps(data)))


def _save_scoped(conn, group, uid, thread, sender, fill, text, photos, role, open_rows=()):
    """Match only within this group (including its issuers' watched DMs)."""
    ids, at = fill["evidence"], fill["fuel_at"]
    product = fill.get("product") or default_product(uid, thread)
    code, plate = ticket_key(fill["ticket_no"]), _plate_key(fill["plate"])
    # Reposts can have fresh Zalo IDs. An identical issuer screenshot belongs
    # to the same request even if it has no readable code or plate.
    if role in ISSUERS:
        for photo in photos:
            if not photo["digest"]:
                continue
            duplicate = conn.execute("""SELECT p.entry_id FROM fuel_photos p
                JOIN fuel_entries e ON e.id=p.entry_id WHERE p.account_uid=? AND p.group_id=?
                AND e.product=? AND e.status!='dismissed' AND p.digest=? AND p.assigned_role IN ('manager','dispatcher')
                AND p.assembled=1 ORDER BY p.message_id DESC LIMIT 1""",
                (uid, group, product, photo["digest"])).fetchone()
            if duplicate:
                return _link_photo_batch(conn, duplicate[0], ids)
    if role == "guard":
        # the rest of a report the guard sent in several goes
        for row in open_rows:
            if row["group_id"] == group and _fits(conn, row, fill):
                _join(conn, row, ids, text, actual_liters=fill.get("actual_liters"), **_fill_fields(fill))
                conn.execute("UPDATE fuel_entries SET fuel_at=? WHERE id=? AND status='new' AND fuel_at < ?",
                             (at, row["id"], at))
                _remind(conn, row["id"], photos)
                return _link_photo_batch(conn, row["id"], ids)
    candidates = _rows(conn, """SELECT * FROM fuel_entries WHERE account_uid=? AND group_id=? AND product=?
        AND status!='dismissed' AND source='zalo_photo'
        AND fuel_at BETWEEN datetime(?, ?) AND datetime(?, ?)""",
        (uid, group, product, at, f"-{TICKET_JOIN_HOURS} hours", at, f"+{TICKET_JOIN_HOURS} hours"))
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
        has_guard = bool(prior_guard or _reports(conn, _evidence(row), product))
        if role == "guard" and has_guard and row["status"] == "new":
            # A late dashboard or pump has no ticket or plate. Only attach complementary
            # slots from the same sender, with one unambiguous open batch.
            previous = {p["slot"] for p in prior_guard}
            incoming = {p["slot"] for p in photos}
            if (gap <= REPORT_GAP_MINUTES and previous.isdisjoint(incoming) and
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
        # the ticket's litres against the ticket's litres: the pump may read less when the tank is full
        if role == "guard":
            mine, theirs = fill.get("ticket_liters"), row["ticket_liters"] or row["liters"]
        else:
            mine, theirs = fill.get("ticket_liters") or fill["liters"], row["ticket_liters"]
        if mine and theirs and abs(mine - theirs) > LITERS_TOLERANCE:
            continue
        possible.append(row)
    hits = exact or possible
    now = now_vn_str()
    if len(hits) == 1:
        row = hits[0]
        entry_id = row["id"]
        _join(conn, row, ids, text, actual_liters=fill.get("actual_liters"), **_fill_fields(fill))
    else:
        entry_id = conn.execute("""INSERT INTO fuel_entries
            (message_id, account_uid, thread_id, group_id, sender_name, fuel_at, liters, ticket_no, plate, odo,
             raw_text, source, evidence, created_at, updated_at, ticket_liters, full_tank, product)
            VALUES (?,?,?,?,?,?,?,?,?,?,?,'zalo_photo',?,?,?,?,?,?)""",
            (fill["anchor"], uid, thread, group, sender, at, fill["liters"], fill["ticket_no"], fill["plate"],
             fill["odo"], text, json.dumps(ids), now, now, fill.get("ticket_liters"),
             int(bool(fill.get("full_tank"))), product)).lastrowid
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
            for product, text in split_products(msg["content"]).items():
                if looks_like_fuel_report(parse_fuel_message(text)):
                    _save_guard_reports(conn, [msg], product or "diesel")
        fuel_photos.enqueue(conn, msg, history=history)
        return None
    if not _readable(msg):
        return None
    if group and role != "guard":
        return None
    return _ingest_text(conn, msg, group, role)


def _ingest_text(conn, msg: dict, group: str, role: str, force: bool = False, product: str = "") -> Optional[int]:
    """Reads a typed line into the log(s) it is about (`product`: the log the user chose). Returns the first row it
    made or completed."""
    parts = split_products(msg.get("content") or "")
    if product:
        parts = {product: parts.get(product) or str(msg.get("content") or "")}
    if len(parts) > 1 and conn.execute("""
            SELECT COUNT(DISTINCT e.id) FROM fuel_entries e, json_each(
                CASE WHEN json_valid(e.evidence) THEN e.evidence ELSE '[]' END) j WHERE j.value = ?
            """, (int(msg["id"]),)).fetchone()[0] >= len(parts):
        return None          # both halves are in a row, whichever log the user moved them to
    made = [_ingest_part(conn, msg, group, role, force, p, text, len(parts) > 1) for p, text in parts.items()]
    return next((entry_id for entry_id in made if entry_id), None)


def _ingest_part(conn, msg: dict, group: str, role: str, force: bool, product: str, text: str,
                 mixed: bool) -> Optional[int]:
    """A typed line of a report. Returns the row it made or completed.
    - Lines the same person sent just before or after it (REPORT_GAP_MINUTES) that are in no row yet are read with it:
      "phiếu 300 l" + "đổ 190 đầy", or a report cut in two lines by the network.
    - A line next to a report already in the log (their photos or text, still unchecked) completes that row, unless
      a figure says it is another fill.
    - Otherwise a new row when the lines read as a report (`force`, the menu: when they give any figure).
    `product` '' = the line does not name one: with litres it is about the chat's usual product, without ("ODO 125430")
    it completes whichever report it follows. `mixed`: the line reports both products, this is one half of it."""
    message_id = int(msg["id"])
    if entry_for_message(conn, message_id, product if mixed else ""):
        return None
    own = parse_fuel_message(text)
    uid, thread = msg.get("account_uid") or "", msg.get("thread_id") or ""
    usual = default_product(uid, thread)
    if not product and own["liters"] is not None:
        product = usual
    open_rows, frags = _report_context(conn, uid, thread, _sender_of(msg), [message_id], product or usual)
    if not product and usual == "diesel" and not frags:
        # "ure 20 lít", then "xe 51C-123.45 ODO 125430"
        near = _report_context(conn, uid, thread, _sender_of(msg), [message_id], "urea")[1]
        if any("urea" in split_products(r["content"]) for r in near):
            product, frags = "urea", near
    lines = sorted(frags + [dict(msg, text=text)], key=lambda r: (r["created_at"] or "", int(r["id"])))
    combined = "\n".join(str(r["content"] or "") for r in lines)
    parsed = parse_fuel_message("\n".join(r["text"] for r in lines))
    if not (has_fuel_figures(own) or (frags and parsed["fields"] > parse_fuel_message(
            "\n".join(r["text"] for r in frags))["fields"])):
        return None          # chat ("ok", "anh ơi") never touches a row
    if product == "urea" and parsed["liters"] is not None:
        # "ure 20 lít" right after the same truck's diesel report: that report has the truck and the ODO
        same = next((r for r in open_rows if r["product"] != product and r["plate"]
                     and _plate_key(parsed["plate"]) in ("", _plate_key(r["plate"]))), None)
        if same:
            parsed["plate"] = parsed["plate"] or same["plate"]
            parsed["odo"] = parsed["odo"] if parsed["odo"] is not None else same["odo"]
            parsed["fields"] = sum(1 for k in ("liters", "ticket_no", "plate", "odo", "ticket_liters")
                                   if parsed[k] not in (None, ""))
    ids = [int(r["id"]) for r in lines]
    at = msg.get("created_at") or now_vn_str()
    fill = dict(parsed, actual_liters=parsed["liters"], fuel_at=at, evidence=ids, product=product,
                anchor=None if mixed and product == "urea" else message_id)      # message_id is unique per row
    if group:
        _save_guard_reports(conn, lines, product or usual)
    for row in open_rows:
        if (not group or row["group_id"] == group) and _fits(conn, row, fill):
            _join(conn, row, ids, combined[:2000], actual_liters=parsed["liters"], **_fill_fields(fill))
            return row["id"]
    if not (looks_like_fuel_report(parsed) or (force and parsed["fields"])):
        return None
    product = fill["product"] = product or usual
    if group:
        return _save_scoped(conn, group, uid, thread, msg.get("sender_name", ""), fill, combined, [], role)
    joined = _join_typed(conn, msg, parsed, combined, ids, product)
    if joined:
        return joined
    now = now_vn_str()
    cur = conn.execute(
        """
        INSERT OR IGNORE INTO fuel_entries (message_id, account_uid, thread_id, sender_name, fuel_at, liters, ticket_no,
            plate, odo, raw_text, source, status, evidence, ticket_liters, full_tank, created_at, updated_at, product)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'zalo', 'new', ?, ?, ?, ?, ?, ?);
        """,
        (fill["anchor"], uid, thread, msg.get("sender_name") or "", at, parsed["liters"], parsed["ticket_no"],
         parsed["plate"], parsed["odo"], combined[:2000], json.dumps(ids), parsed["ticket_liters"],
         int(parsed["full_tank"]), now, now, product),
    )
    return cur.lastrowid if cur.rowcount else None


def _join_typed(conn, msg: dict, parsed: dict, text: str, ids: Optional[list[int]] = None,
                product: str = "diesel") -> Optional[int]:
    """A typed report whose ticket is waiting for the guard completes that row; returns its id."""
    row = _ticket_row(conn, parsed.get("ticket_no") or "", parsed.get("plate") or "",
                      msg.get("created_at") or now_vn_str(), msg.get("account_uid") or "", waiting_only=True, product=product)
    if not row:
        return None
    _join(conn, row, ids or [int(msg["id"])], text[:2000], actual_liters=parsed.get("liters"), odo=parsed.get("odo"),
          plate=parsed.get("plate"), ticket_liters=parsed.get("ticket_liters"), full_tank=parsed.get("full_tank"))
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


def scan_thread(account_uid: str, thread_id: str, reread: bool = False, history: bool = True,
                product: str = "") -> int:
    """Returns how many messages went into the log (`product`: into that one).
    `reread` (the user's own action): messages read before that did not become a row are read again, so a reader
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
        made = [e for m in msgs if (e := ingest_message(conn, m, history=history))]
        added = sum(1 for e in made if not product or conn.execute(
            "SELECT 1 FROM fuel_entries WHERE id=? AND product=?", (e, product)).fetchone())
    from backend.app.services import fuel_photos
    fuel_photos.kick()
    return added


def sweep(reread: bool = False) -> int:
    """Reads what a history sync (or a missed live hook) stored in the watched chats; `reread` = the user's
    "read the chats again" button."""
    added = 0
    for uid, thread in dict.fromkeys((i.get("account_uid", ""), i["thread_id"]) for p in PRODUCTS for i in _watch_list(p)):
        try:
            # a history sync brings recent messages: their photos are read like live ones
            added += scan_thread(uid, thread, reread=reread, history=True)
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


def message_products(ids: list[int]) -> dict[int, str]:
    """message id -> the log its row is in (the diesel one for a line that reports both)."""
    if not ids:
        return {}
    marks = ",".join("?" * len(ids))
    with _conn() as conn:
        return dict(conn.execute(f"""
            SELECT CAST(j.value AS INTEGER), MIN(e.product) FROM fuel_entries e,
                json_each(CASE WHEN json_valid(e.evidence) THEN e.evidence ELSE '[]' END) j
            WHERE e.status!='dismissed' AND CAST(j.value AS INTEGER) IN ({marks}) GROUP BY 1""", ids))


def entry_for_message(conn, message_id: int, product: str = "") -> Optional[int]:
    """The row a message already belongs to (as its own message or as proof), if any (`product`: in that log)."""
    row = conn.execute("SELECT id FROM fuel_entries WHERE message_id = ? AND ? IN ('', product);",
                       (message_id, product)).fetchone()
    if row:
        return row[0]
    row = conn.execute("""SELECT p.entry_id FROM fuel_photos p LEFT JOIN fuel_entries e ON e.id = p.entry_id
                          WHERE p.message_id = ? AND p.entry_id IS NOT NULL AND ? IN ('', e.product);""",
                       (message_id, product)).fetchone()
    if row:
        return row[0]
    for r in conn.execute("SELECT id, evidence FROM fuel_entries WHERE evidence LIKE ? AND ? IN ('', product) "
                          "ORDER BY id;", (f"%{message_id}%", product)):
        try:
            if message_id in json.loads(r[1] or "[]"):
                return r[0]
        except ValueError:
            continue
    return None


def read_message(message_id: int, product: str = "") -> dict:
    """The "read into the fuel log" item of a message's menu, in any chat (watched or not), at any age.
    - text: read now; a row is made when it gives at least one figure (the warnings show what is missing).
    - photo: the run of photos the same person sent around it is read (OCR, then Gemini); rows come a little later.
    `product`: the log the user picked; '' = what the message says, else its chat's log.
    Returns {status: exists | added | nothing | reading, entry_id?, product?, photos?, parsed?}."""
    from backend.app.services import fuel_photos
    with _conn() as conn:
        msgs = _rows(conn, "SELECT * FROM zalo_messages WHERE id = ?;", (message_id,))
        if not msgs:
            raise FuelError("Không tìm thấy tin nhắn", 404)
        msg = msgs[0]
        existing = entry_for_message(conn, message_id)
        if existing:
            return {"status": "exists", "entry_id": existing, "product": _product_of(conn, existing)}
        group, role = assignment(conn, msg)
        if group and not role:
            raise FuelError("Hãy gán vai trò trong nhóm Zalo trước khi đọc tin này")
        if group and not fuel_photos.is_photo(msg):
            if role != "guard":
                return {"status": "nothing"}
            conn.execute("INSERT OR IGNORE INTO fuel_seen (message_id) VALUES (?);", (message_id,))
            entry_id = _ingest_text(conn, msg, group, role, product=product) if _readable(msg) else None
            return {"status": "added", "entry_id": entry_id, "product": _product_of(conn, entry_id)} if entry_id else {"status": "nothing"}
        if fuel_photos.is_photo(msg):
            run = fuel_photos.run_around(conn, msg)
            queued = 0
            for m in run:
                conn.execute("INSERT OR IGNORE INTO fuel_seen (message_id) VALUES (?);", (m["id"],))
                if fuel_photos.enqueue(conn, m) or fuel_photos.reset_for_reread(conn, m["id"]):
                    queued += 1
                if product:
                    conn.execute("UPDATE fuel_photos SET product=? WHERE message_id=? AND entry_id IS NULL", (product, m["id"]))
            conn.execute("UPDATE fuel_photos SET forced = 1 WHERE message_id = ?", (message_id,))
            result = {"status": "reading", "photos": len(run), "queued": queued,
                      "product": product or default_product(msg["account_uid"], msg["thread_id"])}
        else:
            text = str(msg.get("content") or "").strip()
            parsed = parse_fuel_message(text) if text else {"fields": 0}
            if not has_fuel_figures(parsed):
                return {"status": "nothing"}
            conn.execute("INSERT OR IGNORE INTO fuel_seen (message_id) VALUES (?);", (message_id,))
            entry_id = _ingest_text(conn, msg, "", "", force=True, product=product)
            if not entry_id:
                return {"status": "nothing"}
            saved = _product_of(conn, entry_id)
            parsed = parse_fuel_message(product_text(text, saved) or text)
            return {"status": "added", "entry_id": entry_id, "product": saved,
                    "parsed": {k: parsed[k] for k in ("liters", "ticket_no", "plate", "odo", "ticket_liters",
                                                      "full_tank")}}
    fuel_photos.kick()
    return result


def _product_of(conn, entry_id: int) -> str:
    return conn.execute("SELECT product FROM fuel_entries WHERE id=?", (entry_id,)).fetchone()[0]


# The dispatcher's ticket and the guard's report of the same fill meet on the ticket code, within this many hours
TICKET_JOIN_HOURS = 12


def _ticket_row(conn, ticket_no: str, plate: str, at: str, account_uid: str,
                waiting_only: bool = False, group_id: str = "", product: str = "diesel") -> Optional[dict]:
    """The row already holding this ticket (same code however typed, a plate that agrees, near in time), if any.
    `waiting_only`: only a row that has the ticket and nothing of the fill yet (a typed report joins those only, so
    the same ticket typed twice still shows as a duplicate)."""
    key = ticket_key(ticket_no)
    if not key:
        return None
    pk = _plate_key(plate)
    for r in _rows(conn, "SELECT * FROM fuel_entries WHERE account_uid = ? AND product = ? AND status != 'dismissed' "
                   "AND ticket_no != '' ORDER BY fuel_at, id;", (account_uid, product)):
        if r["group_id"] != group_id or ticket_key(r["ticket_no"]) != key:
            continue
        if waiting_only and (pk and r["plate"] and _plate_key(r["plate"]) != pk
                             or abs(_gap_minutes(r["fuel_at"], at)) > TICKET_JOIN_HOURS * 60):
            continue
        if waiting_only and _stage(_proof(conn, _evidence(r)), r) != "waiting":
            continue
        return r
    return None


def _waiting_for_plate(conn, plate: str, at: str, account_uid: str, product: str = "diesel") -> Optional[dict]:
    """A fill whose ticket code could not be read: the one ticket of the same truck still waiting for the guard, sent
    up to TICKET_JOIN_HOURS before (in any chat: the dispatcher may send it privately)."""
    key = _plate_key(plate)
    if not key:
        return None
    hits = [r for r in _rows(conn, "SELECT * FROM fuel_entries WHERE status = 'new' AND source = 'zalo_photo' AND product = ?;", (product,))
            if r["account_uid"] == account_uid and not r["group_id"] and _plate_key(r["plate"]) == key and 0 <= _gap_minutes(r["fuel_at"], at) <= TICKET_JOIN_HOURS * 60
            and _stage(_proof(conn, _evidence(r)), r) == "waiting"]
    return hits[0] if len(hits) == 1 else None


def _join(conn, row: dict, evidence: list[int], raw_text: str, actual_liters: Optional[float] = None,
          **fields: Any) -> None:
    """Adds the messages of the other half of a fill to a row: blanks are filled, nothing already read is overwritten.
    A later issuer image never changes approved figures or approval status.
    `actual_liters` (a pump display or typed litres) replaces litres that only came from the ticket; the ticket's
    figure is then kept as `ticket_liters`. `full_tank` is only ever set, never cleared."""
    old = _evidence(row)
    merged = old + [m for m in evidence if m not in old]
    sets: dict[str, Any] = {"evidence": json.dumps(merged), "updated_at": now_vn_str(), "status": "new"}
    if row["status"] == "confirmed":
        sets["status"] = "confirmed"
        fields, actual_liters = {}, None
    if fields.pop("full_tank", None) and not row.get("full_tank"):
        sets["full_tank"] = 1
    if actual_liters is not None and (row["liters"] is None or _row_actual(conn, row) is None):
        if row["liters"] is not None and row.get("ticket_liters") is None and fields.get("ticket_liters") is None \
                and abs(row["liters"] - actual_liters) > LITERS_TOLERANCE:
            sets["ticket_liters"] = row["liters"]
        sets["liters"] = actual_liters
        fields.pop("liters", None)
    for k, v in fields.items():
        if v not in (None, "") and row.get(k) in (None, "") and k not in sets:
            sets[k] = v
    sets["raw_text"] = ((row.get("raw_text") or "") + "\n" + raw_text).strip()[:4000]
    conn.execute(f"UPDATE fuel_entries SET {', '.join(f'{k} = ?' for k in sets)} WHERE id = ?;", (*sets.values(), row["id"]))


def _link_photo_batch(conn, entry_id: int, evidence: list[int]) -> int:
    conn.executemany("UPDATE fuel_photos SET assembled = 1, entry_id = ? WHERE message_id = ?",
                     [(entry_id, mid) for mid in evidence])
    return entry_id


def save_photo_fill(fill: dict, account_uid: str, thread_id: str, sender_name: str, raw_text: str,
                    sender: str = "") -> int:
    """A fill read from a run of photos. The same person's lines of text sent with them join it, and so does an
    unchecked row their messages just before or after already went into (one report sent in several goes, see
    _report_context). Else, if the same truck already has an unchecked photo row within the hour in this chat, the new
    photos complete it; else a new row."""
    now = now_vn_str()
    fill = dict(fill, actual_liters=fill.get("pump_liters"))
    photo_ids = list(fill["evidence"])
    with _conn() as conn:
        conn.execute("BEGIN IMMEDIATE")
        photos = _photo_reads(conn, photo_ids)
        # A user can skip/retry a photo while the worker is assembling its earlier snapshot.
        if any(p["status"] in ("skipped", "queued", "reading") for p in photos.values()):
            return 0
        fill.update(sender=sender, slots={p["slot"] for p in photos.values() if p["slot"]},
                    digests={p["digest"] for p in photos.values() if p["digest"]})
        usual = default_product(account_uid, thread_id)
        fill["product"] = _photo_product(conn, photos, usual)
        open_rows, frags = _report_context(conn, account_uid, thread_id, sender, photo_ids,
                                           fill["product"] or usual) if sender else ([], [])
        if fill["product"] != "urea" and usual == "diesel" and sender:
            # photos that name nothing, sent with "ure 20 lít": urea, unless they show other litres
            near = _report_context(conn, account_uid, thread_id, sender, photo_ids, "urea")[1]
            said = parse_fuel_message("\n".join(r["text"] for r in near))["liters"]
            if said is not None and any("urea" in split_products(r["content"]) for r in near) \
                    and (abs((fill["liters"] or 0) - said) <= LITERS_TOLERANCE or (fill["liters"] is None and not frags)):
                fill["product"], frags = "urea", near
        product = fill["product"] or usual
        fill, typed = _with_text(fill, frags)
        if typed:
            raw_text = raw_text + "\n" + typed
        evidence = list(fill["evidence"])
        anchor = photos.get(fill["anchor"], {})
        if anchor.get("group_id") and anchor.get("role"):
            fill["fuel_at"] = max(p["created_at"] for p in photos.values())
            if anchor["role"] == "guard":
                _save_guard_reports(conn, frags, product)
            elif frags:
                # an issuer's text is no report of the fill: only the photos go in
                fill = dict(fill, evidence=photo_ids)
                evidence = photo_ids
            return _save_scoped(conn, anchor["group_id"], account_uid, thread_id, sender_name, fill, raw_text,
                                photos.values(), anchor["role"], open_rows=open_rows)
        existing = entry_for_message(conn, fill["anchor"])
        if existing:
            row = _rows(conn, "SELECT * FROM fuel_entries WHERE id = ?", (existing,))[0]
            pending = [mid for mid in evidence if entry_for_message(conn, mid) in (None, existing)]
            if set(pending) - set(_evidence(row)):
                _join(conn, row, pending, raw_text, actual_liters=fill["actual_liters"], **_fill_fields(fill))
            return _link_photo_batch(conn, existing, pending)
        for row in open_rows:
            if not row["group_id"] and _fits(conn, row, fill):
                _join(conn, row, evidence, raw_text, actual_liters=fill["actual_liters"], **_fill_fields(fill))
                return _link_photo_batch(conn, row["id"], evidence)
        same = (_ticket_row(conn, fill["ticket_no"], fill["plate"], fill["fuel_at"], account_uid, product=product) if fill["ticket_no"]
                else _waiting_for_plate(conn, fill["plate"], fill["fuel_at"], account_uid, product))
        if same:
            # the dispatcher sent the ticket first (or the guard did): the other half of the same fill joins it
            _join(conn, same, evidence, raw_text, actual_liters=fill["actual_liters"], **_fill_fields(fill))
            conn.execute("UPDATE fuel_entries SET source = 'zalo_photo' WHERE id = ?", (same["id"],))
            return _link_photo_batch(conn, same["id"], evidence)
        key = _plate_key(fill["plate"])
        near = [r for r in _rows(conn, """
            SELECT * FROM fuel_entries WHERE source = 'zalo_photo' AND status = 'new' AND thread_id = ? AND account_uid = ? AND group_id = '' AND product = ?
        """, (thread_id, account_uid, product)) if key and _plate_key(r["plate"]) == key and abs(_gap_minutes(r["fuel_at"], fill["fuel_at"])) <= 60]
        near = [r for r in near if not (r["ticket_no"] and fill["ticket_no"])]
        if len(near) == 1:
            r = near[0]
            _join(conn, r, evidence, raw_text, actual_liters=fill["actual_liters"], **_fill_fields(fill))
            return _link_photo_batch(conn, r["id"], evidence)
        cur = conn.execute(
            """
            INSERT INTO fuel_entries (message_id, account_uid, thread_id, sender_name, fuel_at, liters, ticket_no,
                plate, odo, raw_text, source, status, evidence, ticket_liters, full_tank, created_at, updated_at, product)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'zalo_photo', 'new', ?, ?, ?, ?, ?, ?);
            """,
            (fill["anchor"], account_uid, thread_id, sender_name, fill["fuel_at"], fill["liters"], fill["ticket_no"] or "",
             fill["plate"] or "", fill["odo"], raw_text[:2000], json.dumps(evidence), fill.get("ticket_liters"),
             int(bool(fill.get("full_tank"))), now, now, product))
        return _link_photo_batch(conn, cur.lastrowid, evidence)


def _photo_product(conn, photos: dict[int, dict], usual: str) -> str:
    """What a run's photos were filled with: the log the user sent them to, else what is written on them or in their
    caption, else the chat's usual product; '' when they show no litres either (they complete the report they follow)."""
    picked = {p["product"] for p in photos.values() if p["product"]}
    if len(picked) == 1:
        return picked.pop()
    captions = conn.execute(f"SELECT content FROM zalo_messages WHERE id IN ({','.join('?' * len(photos))})", tuple(photos))
    if any(p["read"].get("product") == "urea" for p in photos.values()) \
            or any(set(split_products(c)) == {"urea"} for c, in captions):
        return "urea"
    return usual if any(p["read"].get("liters") is not None for p in photos.values()) else ""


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
    if row["status"] == "confirmed":
        return          # an approved fill only gains proof (attach_message): its figures stay as approved
    ids = _evidence(row)
    photos = list(_photo_reads(conn, ids).values())
    if any(p["status"] in ("queued", "reading") for p in photos):
        return
    rec = reconcile(photos, _plate_key, _reports(conn, ids, row["product"]).values(),
                    ticket=row["product"] != "urea")
    fills = assemble(photos)
    # Conflicting tickets need manual review. Never split a user's linked evidence here.
    fill = fills[0] if len(fills) == 1 else {}
    text = describe([(p["read"].get("kind"), p["read"]) for p in photos])
    messages = dict(conn.execute("SELECT id, content FROM zalo_messages WHERE id IN ("
                                 + ",".join("?" * len(ids)) + ")", ids))
    text = "\n".join([text, *(messages[mid] for mid in ids if messages.get(mid))])
    # A figure the photos do not give keeps the row's own (typed, or a photo attached by hand to a typed report).
    # Litres already set apart from the ticket's (full tank / "phiếu 300, đổ 190") change only for a pump display.
    pumped = rec["actual_liters"] or fill.get("pump_liters")
    kept_actual = row["ticket_liters"] is not None or bool(row["full_tank"])
    odo = rec["actual_odo"] if rec["actual_odo"] is not None else fill.get("odo")
    conn.execute("""UPDATE fuel_entries SET ticket_no=?, plate=?, liters=?, odo=?, fuel_at=?,
                    raw_text=?, updated_at=? WHERE id=?""",
                 (rec["actual_ticket"] or fill.get("ticket_no") or row["ticket_no"] or "",
                  rec["actual_plate"] or fill.get("plate") or row["plate"] or "",
                  pumped or (row["liters"] if kept_actual else fill.get("liters")) or row["liters"],
                  odo if odo is not None else row["odo"],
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
            target = _ticket_row(conn, target_code, "", row["fuel_at"], photo["account_uid"], group_id=row["group_id"], product=row["product"])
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
                target = _ticket_row(conn, code, "", row["fuel_at"], photo["account_uid"], group_id=row["group_id"], product=row["product"])
                if target:
                    raise FuelError("Mã phiếu đã tồn tại. Nhập mã vào ô Chuyển sang phiếu để gắn ảnh.")
                conn.execute("UPDATE fuel_entries SET ticket_no = ? WHERE id = ?", (code, entry_id))
            conn.execute("UPDATE fuel_entries SET status = 'new' WHERE id = ? AND status = 'confirmed'", (entry_id,))
        _remind(conn, reminder_entry, _photo_reads(conn, [message_id]).values())
    return evidence(entry_id)


def _attachable(msg: dict) -> bool:
    return msg.get("msg_type") == "image" or (msg.get("msg_type") == "text" and bool(str(msg.get("content") or "").strip()))


def attach_message(entry_id: int, message_id: int) -> dict:
    """The user adds a Zalo message (photo or text) in no row yet to this row by hand ("Gắn vào phiếu đổ dầu…").
    - A message already in another row is refused: moving a photo between rows is label_photo's attach_ticket.
    - A photo the automatic reader is still assembling into a row is refused too (it would end in two rows).
    - Photo: read (OCR, then Gemini) as proof of this row; finish_reread fills what the row lacks once it is read.
    - Text: read now and joined like a report line (_join, typed litres are the litres pumped).
    - An approved row only gains the proof: its figures and status stay (_join, finish_reread).
    Returns {status: attached | exists, entry_id, reading}."""
    from backend.app.services import fuel_photos
    with _conn() as conn:
        conn.execute("BEGIN IMMEDIATE")
        msgs = _rows(conn, "SELECT * FROM zalo_messages WHERE id = ?;", (message_id,))
        if not msgs:
            raise FuelError("Không tìm thấy tin nhắn", 404)
        rows = _rows(conn, "SELECT * FROM fuel_entries WHERE id = ?;", (entry_id,))
        if not rows or rows[0]["status"] == "dismissed":
            raise FuelError("Không tìm thấy phiếu đổ dầu", 404)
        msg, row = msgs[0], rows[0]
        if not _attachable(msg):
            raise FuelError("Chỉ gắn được ảnh hoặc tin chữ vào phiếu đổ dầu")
        if row["account_uid"] and msg["account_uid"] and row["account_uid"] != msg["account_uid"]:
            raise FuelError("Tin nhắn thuộc tài khoản Zalo khác với phiếu này")
        owner = entry_for_message(conn, message_id)
        if owner == entry_id:
            return {"status": "exists", "entry_id": entry_id, "reading": False}
        if owner:
            raise FuelError(f"Tin này đã thuộc phiếu #{owner}. Mở phiếu đó và dùng ô Chuyển sang phiếu để chuyển ảnh.", 409)
        photo = fuel_photos.is_photo(msg)
        if photo and conn.execute(
                "SELECT 1 FROM fuel_photos WHERE message_id=? AND assembled=0 AND status IN ('queued','reading','done')",
                (message_id,)).fetchone():
            raise FuelError("Ảnh đang được tự động ghép thành phiếu. Đợi vài phút rồi thử lại.", 409)
        conn.execute("INSERT OR IGNORE INTO fuel_seen (message_id) VALUES (?);", (message_id,))
        if photo:
            _join(conn, row, [message_id], "")
            fuel_photos.enqueue(conn, msg)
            conn.execute("""UPDATE fuel_photos SET entry_id=?, assembled=1, status='queued', error='', updated_at=?
                            WHERE message_id=?""", (entry_id, now_vn_str(), message_id))
        else:
            text = str(msg["content"]).strip()
            parsed = parse_fuel_message(product_text(text, row["product"]) or text)
            _join(conn, row, [message_id], text[:2000], actual_liters=parsed["liters"], **_fill_fields(parsed))
            group, role = assignment(conn, msg)
            if group and role == "guard" and looks_like_fuel_report(parsed):
                _save_guard_reports(conn, [msg], row["product"])
    if photo:
        fuel_photos.kick()
    return {"status": "attached", "entry_id": entry_id, "reading": photo}


ATTACH_WINDOW_HOURS = 6


def attach_candidates(entry_id: int) -> list[dict]:
    """Messages "Thêm ảnh từ chat" offers for this row: photos and texts in the chats its proof came from, sent up to
    ATTACH_WINDOW_HOURS around the fill, in no row yet. Nearest to the fill first."""
    with _conn() as conn:
        rows = _rows(conn, "SELECT * FROM fuel_entries WHERE id = ?;", (entry_id,))
        if not rows or rows[0]["status"] == "dismissed":
            raise FuelError("Không tìm thấy phiếu đổ dầu", 404)
        row = rows[0]
        ids = _evidence(row)
        chats = {(r["account_uid"], r["thread_id"]) for r in _rows(
            conn, f"SELECT account_uid, thread_id FROM zalo_messages WHERE id IN ({','.join('?' * len(ids))})",
            tuple(ids))} if ids else set()
        if row["thread_id"]:
            chats.add((row["account_uid"], row["thread_id"]))
        at = row["fuel_at"]
        found = []
        for uid, thread in chats:
            found += _rows(conn, """
                SELECT m.id, m.account_uid, m.thread_id, m.sender_name, m.direction, m.msg_type, m.content, m.media_url,
                       m.created_at, COALESCE(a.status, '') AS archive_status
                FROM zalo_messages m LEFT JOIN zalo_media_archive a ON a.message_id = m.id
                WHERE m.account_uid = ? AND m.thread_id = ? AND COALESCE(m.recalled_at, '') = ''
                  AND m.msg_type IN ('image', 'text')
                  AND m.created_at BETWEEN datetime(?, ?) AND datetime(?, ?)
                ORDER BY m.created_at, m.id;
            """, (uid, thread, at, f"-{ATTACH_WINDOW_HOURS} hours", at, f"+{ATTACH_WINDOW_HOURS} hours"))
        out = [m for m in found if _attachable(m) and not entry_for_message(conn, m["id"])]
    out.sort(key=lambda m: (abs(_gap_minutes(at, m["created_at"])), m["id"]))
    return out[:200]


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
    if "ticket_liters" in body or not partial:
        v = body.get("ticket_liters")
        if v in (None, ""):
            out["ticket_liters"] = None
        else:
            v = round(float(v), 2) if isinstance(v, (int, float)) else parse_liters(str(v).strip())
            if v is None or not 0 < v <= MAX_LITERS:
                raise FuelError(f"Số lít trên phiếu phải từ 0 đến {MAX_LITERS}")
            out["ticket_liters"] = v
    if "full_tank" in body or not partial:
        out["full_tank"] = int(bool(body.get("full_tank")))
    if "plate" in body or not partial:
        out["plate"] = clean_plate(body.get("plate") or "")[:20]
    if "ticket_no" in body or not partial:
        out["ticket_no"] = str(body.get("ticket_no") or "").strip().upper()[:40]
    if "note" in body or not partial:
        out["note"] = str(body.get("note") or "").strip()[:500]
    if body.get("product"):
        if body["product"] not in PRODUCTS:
            raise FuelError("Loại phiếu không hợp lệ")
        out["product"] = body["product"]
    return out


def create_entry(body: dict) -> dict:
    data = _clean(body, partial=False)
    now = now_vn_str()
    with _conn() as conn:
        cur = conn.execute(
            "INSERT INTO fuel_entries (fuel_at, liters, ticket_no, plate, odo, note, ticket_liters, full_tank, source, "
            "status, created_at, updated_at, product) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'manual', 'confirmed', ?, ?, ?);",
            (data["fuel_at"], data["liters"], data["ticket_no"], data["plate"], data["odo"], data["note"],
             data["ticket_liters"], data["full_tank"], now, now, data.get("product", "diesel")))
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
        if data.get("product"):
            # moved to the other log: its photos and alerts go with it
            conn.execute("UPDATE fuel_photos SET product=? WHERE entry_id=?", (data["product"], entry_id))
            conn.execute("UPDATE notifications SET nav_tab=? WHERE kind='fuel_manual' AND nav_query=?",
                         (NAV_TAB[data["product"]], str(entry_id)))
            _resolve_review(conn, entry_id)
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
    has_ticket = data.get("product", row["product"]) != "urea"      # urea is filled without a ticket
    result = reconcile(photos.values(), _plate_key, _reports(conn, _evidence(row), row["product"]).values(),
                       full_tank=bool(data.get("full_tank", row["full_tank"])), ticket=has_ticket)
    if result["state"] != "matched" or not result["guard_sent_at"]:
        raise FuelError(f"Cần đủ {4 if has_ticket else 3} ảnh Bảo vệ trong nhóm và số liệu hợp lệ trước khi duyệt")
    if not result["actual_plate"] or (has_ticket and not ticket_key(result["actual_ticket"])):
        raise FuelError("Thiếu biển số hoặc số phiếu Bảo vệ" if has_ticket else "Thiếu biển số")
    if not (0 < result["actual_liters"] <= MAX_LITERS and 0 <= result["actual_odo"] <= MAX_ODO):
        raise FuelError("Kiểm tra số lít và ODO")
    data.update(ticket_no=result["actual_ticket"] or row["ticket_no"], plate=result["actual_plate"], liters=result["actual_liters"],
                odo=result["actual_odo"], fuel_at=result["guard_sent_at"])


def _counts_as_fill(row: dict) -> bool:
    return row["status"] == "confirmed" and row["stage"] == "filled"


def get_entry(entry_id: int) -> dict:
    with _conn() as conn:
        found = conn.execute("SELECT product FROM fuel_entries WHERE id=?", (entry_id,)).fetchone()
    for row in _derived(found[0]) if found else ():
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


def _derived(product: str = "diesel") -> list[dict]:
    """Every row of one log, dismissed included, with the truck it belongs to, its interval and its warnings."""
    with _conn() as conn:
        rows = _rows(conn, """
            SELECT e.*, datetime(e.deleted_at, '+30 days') AS expires_at, COALESCE(m.recalled_at, '') AS recalled_at,
                   COALESCE(c.display_name, '') AS thread_name
            FROM fuel_entries e
            LEFT JOIN zalo_messages m ON m.id = COALESCE(e.message_id,
                CASE WHEN json_valid(e.evidence) THEN json_extract(e.evidence, '$[0]') END)
            LEFT JOIN zalo_conversations c ON c.account_uid = e.account_uid AND c.thread_id = e.thread_id
            WHERE e.product = ?
            ORDER BY e.fuel_at, e.id;
        """, (product,))
        match = _vehicle_matcher(conn)
        price_at = price_lookup(conn, product)
        reads = _photo_reads(conn)
        reports = _reports(conn, product=product)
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
            rec = reconcile(linked, _plate_key, [reports[m] for m in r["evidence"] if m in reports],
                            full_tank=bool(r["full_tank"]), ticket=product != "urea")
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
        if not r["ticket_no"] and product != "urea":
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
        # the ticket against what the gate saw. With a full tank the pump may read less than the ticket, never more.
        pf = r["proof"]
        rec = r.get("reconciliation", {})
        t_l, p_l = (pf.get("ticket") or {}).get("liters"), (pf.get("pump") or {}).get("liters")
        requested = rec.get("issued_liters")
        r["full_tank"] = bool(r["full_tank"] or rec.get("full_tank"))
        allowed = [v for v in (r["ticket_liters"], t_l, rec.get("ticket_liters"), requested) if v is not None]
        r["ticket_liters"] = allowed[0] if allowed else None
        pumped = p_l if p_l is not None else r["liters"]
        r["liters_diff"] = (round(pumped - r["ticket_liters"], 2)
                            if pumped is not None and r["ticket_liters"] is not None else None)
        if pumped is not None and any(pumped - v > LITERS_TOLERANCE or (v - pumped > LITERS_TOLERANCE and not r["full_tank"])
                                      for v in allowed):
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
        # cost in VND (core/fuel_prices.py): approved fills only, at the price of the day they were filled
        r.update(cost_of(r["liters"], price_at(r["fuel_at"])) if _counts_as_fill(r) else cost_of(None, None))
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
                 include_confirmed: bool = False, product: str = "diesel") -> dict:
    """view: all (not dismissed) / waiting (ticket sent, guard not reported) / review / confirmed / dismissed."""
    if view == "dismissed":
        purge_expired_trash()
    period = [r for r in _derived(product) if _in_range(r, date_from, date_to)]
    options = {
        "trucks": sorted({r["truck"] for r in period if r["truck"] and r["status"] != "dismissed"}, key=fold),
        "senders": sorted({name for r in period if r["status"] != "dismissed" for name in r["sender_names"]}, key=fold),
    }
    rows = _filter_entries(period, truck, sender, q, manual, role)
    counts = {k: sum(1 for r in rows if f(r)) for k, f in ENTRY_VIEWS.items()}
    # Only closed fills go into official totals.
    done = [r for r in rows if _counts_as_fill(r)]
    totals = {"fills": len(done), "liters": round(sum(r["liters"] or 0 for r in done), 2),
              "trucks": len({r["truck"] for r in done if r["truck"]}), **_cost_totals(done)}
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
    changes = [r for p in PRODUCTS for r in _derived(p) if bool(r["review_notified"]) != r["needs_review"]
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
                "title": f"Phiếu {PRODUCT_NAME[r['product']]} cần kiểm tra · {subject}", "new": reason,
                "nav_tab": NAV_TAB[r["product"]], "nav_query": str(entry_id),
                "detail": {"subject": subject, "warnings": r["warnings"]},
            }, db.NOTIFY_SOURCE_AUTO, stamp)
            added.append(conn.execute("SELECT last_insert_rowid()").fetchone()[0])
        if added:
            db._trim_notifications(conn, datetime.fromisoformat(stamp))
    return added


def work_counts(product: str = "diesel") -> dict:
    """Tickets still open in one log, whatever their date: waiting for the guard, to approve, to check."""
    rows = _derived(product)
    return {key: sum(1 for r in rows if ENTRY_VIEWS[key](r)) for key in ("waiting", "pending", "review")}


def review_count(product: str = "diesel") -> int:
    return sum(1 for r in _derived(product) if r["needs_review"] or (r["status"] == "new" and r["stage"] == "filled"))


def stats(date_from: str = "", date_to: str = "", truck: str = "", sender: str = "", q: str = "", manual: str = "", role: str = "",
          product: str = "diesel") -> dict:
    """Per truck and month: fills, litres, km run and L/100km (litres of the fills that have an interval / their km),
    plus one total line per truck for the whole range."""
    all_rows = _derived(product)
    rows = _filter_entries([r for r in all_rows if _counts_as_fill(r) and _in_range(r, date_from, date_to)], truck, sender, q, manual, role)

    return _summarize_fills(all_rows, rows)


COSTS = ("cost_net", "cost_vat", "cost_total")


def _cost_totals(rows: list[dict]) -> dict:
    """Sums of the fills' rounded costs; None when no fill has a price. `unpriced`: fills with litres but no price."""
    priced = [r for r in rows if r.get("cost_total") is not None]
    out = {k: sum(r[k] for r in priced) if priced else None for k in COSTS}
    out["unpriced"] = sum(1 for r in rows if r.get("cost_total") is None and r.get("liters") is not None)
    return out


def _summarize_fills(all_rows: list[dict], rows: list[dict]) -> dict:
    def bucket() -> dict:
        return {"fills": 0, "liters": 0.0, "km": 0, "liters_measured": 0.0, "odo_min": None, "odo_max": None,
                "cost_net": None, "cost_vat": None, "cost_total": None, "unpriced": 0,
                # đ/km: the cost (with VAT) of the fills that have both an interval and a price, over those km
                "cost_measured": 0, "km_costed": 0}

    def add_cost(b: dict, r: dict) -> None:
        if r.get("cost_total") is None:
            b["unpriced"] += r.get("liters") is not None
            return
        for k in COSTS:
            b[k] = (b[k] or 0) + r[k]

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
            add_cost(b, r)
            if by_id.get(r["id"]) and r["liters"] is not None:
                b["km"] += by_id[r["id"]]
                b["liters_measured"] += r["liters"]
                if r.get("cost_total") is not None:
                    b["km_costed"] += by_id[r["id"]]
                    b["cost_measured"] += r["cost_total"]
            if r["odo"] is not None:
                b["odo_min"] = r["odo"] if b["odo_min"] is None else min(b["odo_min"], r["odo"])
                b["odo_max"] = r["odo"] if b["odo_max"] is None else max(b["odo_max"], r["odo"])

    def out(truck: str, b: dict, month: str = "") -> dict:
        return {
            "truck": truck, "month": month, "fills": b["fills"], "liters": round(b["liters"], 2), "km": b["km"],
            "l_per_100km": round(b["liters_measured"] / b["km"] * 100, 2) if b["km"] else None,
            "odo_min": b["odo_min"], "odo_max": b["odo_max"],
            **{k: b[k] for k in (*COSTS, "unpriced")},
            "cost_per_km": round(b["cost_measured"] / b["km_costed"]) if b["km_costed"] else None,
        }

    by_month = [out(t, b, m) for (t, m), b in sorted(months.items())]
    by_truck = [out(t, b) for t, b in sorted(totals.items())]
    all_b = bucket()
    for b in totals.values():
        all_b["fills"] += b["fills"]
        all_b["liters"] += b["liters"]
        all_b["km"] += b["km"]
        all_b["liters_measured"] += b["liters_measured"]
        all_b["unpriced"] += b["unpriced"]
        all_b["cost_measured"] += b["cost_measured"]
        all_b["km_costed"] += b["km_costed"]
        for k in COSTS:
            if b[k] is not None:
                all_b[k] = (all_b[k] or 0) + b[k]
    total = out("", all_b)
    total.pop("odo_min"), total.pop("odo_max")
    return {"by_month": by_month, "by_truck": by_truck, "total": total}


def dashboard_summary(today: date, product: str = "diesel") -> dict:
    """One fleet-wide snapshot for both rolling windows, using the fuel log's approval and ODO rules."""
    all_rows = _derived(product)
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
