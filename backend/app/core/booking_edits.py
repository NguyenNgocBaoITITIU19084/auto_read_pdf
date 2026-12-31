"""Manual edits ("sửa tay") of bookings read from a file, counted per carrier and field.

- Only edits the user saves from the booking form (PUT /bookings/{id}) are logged, never automatic updates (ePort
  cut-off, gate-in status, imports overwriting a booking).
- Only bookings read from a file (they have a file name) count, and only bookings added since counting began
  (`booking_edits_since`): both sides of "edited / read" cover the same bookings.
- A field is logged only when its value really changed; the form may send every field. Note, status and ePort
  fields are not reading results and are left out.
- An edit is not always a misread: a carrier changing the vessel or the cut-off is an edit too. The UI calls them
  "sửa tay".
- Corrections made in the review window before a booking is first saved are not seen here.
"""
import sqlite3
from typing import Optional

from backend.app.core.timezone import now_vn_str

# What the readers fill in (API names), in the order the stats show them
READ_FIELDS = ("Booking No", "Carrier", "Vessel", "ETD", "Port Cargo Cut-off", "Port of Discharging",
               "Place of Delivery", "T/S Port", "Block", "Equipment Type", "Q'ty", "Empty Pick Up CY", "Full return CY")
SINCE_KEY = "booking_edits_since"


def create_table(conn: sqlite3.Connection) -> None:
    conn.execute("""CREATE TABLE IF NOT EXISTS booking_edits (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        booking_id INTEGER NOT NULL,
        collection_id INTEGER,
        carrier TEXT NOT NULL DEFAULT '',
        field TEXT NOT NULL,
        old_value TEXT NOT NULL DEFAULT '',
        new_value TEXT NOT NULL DEFAULT '',
        edited_at TEXT NOT NULL)""")
    conn.execute("CREATE INDEX IF NOT EXISTS idx_booking_edits_booking ON booking_edits(booking_id)")
    now = now_vn_str()
    conn.execute("INSERT OR IGNORE INTO system_settings (key, value, updated_at) VALUES (?, ?, ?)", (SINCE_KEY, now, now))


def _norm(v) -> str:
    s = "" if v is None else str(v).strip()
    return "" if s.lower() == "null" else " ".join(s.split())


def changed_fields(before: dict, data: dict) -> list[tuple[str, str, str]]:
    """(field, old, new) for the read fields the save really changed."""
    out = []
    for field in READ_FIELDS:
        if field in data and _norm(before.get(field)) != _norm(data[field]):
            out.append((field, _norm(before.get(field)), _norm(data[field])))
    return out


def record(before: dict, data: dict, collection_id: Optional[int]) -> int:
    """Logs the fields a user save changed on a booking read from a file. Returns how many were logged."""
    if not _norm(before.get("Tên file PDF")):
        return 0
    changes = changed_fields(before, data)
    if not changes:
        return 0
    from backend.app.core.database import get_connection
    now = now_vn_str()
    with get_connection() as conn:
        conn.executemany(
            "INSERT INTO booking_edits (booking_id, collection_id, carrier, field, old_value, new_value, edited_at) "
            "VALUES (?, ?, ?, ?, ?, ?, ?)",
            [(before["id"], collection_id, _norm(before.get("Carrier")), f, o, n, now) for f, o, n in changes])
    return len(changes)


def stats(collection_id: Optional[int] = None) -> dict:
    """Per carrier: bookings read from a file since counting began, how many had any field edited, and how many had
    each field edited (each booking and field counted once). Carrier = the booking's carrier now (after any fix)."""
    from backend.app.core.database import get_connection, get_system_setting
    since = get_system_setting(SINCE_KEY, "") or now_vn_str()
    where, params = "COALESCE(b.pdf_name, '') != '' AND COALESCE(b.created_at, '') >= ?", [since]
    if collection_id is not None:
        where += " AND b.collection_id = ?"
        params.append(collection_id)
    with get_connection() as conn:
        read = dict(conn.execute(
            f"SELECT COALESCE(NULLIF(TRIM(b.carrier), ''), '') AS c, COUNT(*) FROM bookings b WHERE {where} GROUP BY c",
            params).fetchall())
        rows = conn.execute(
            f"""SELECT COALESCE(NULLIF(TRIM(b.carrier), ''), ''), e.field, COUNT(DISTINCT e.booking_id) FROM booking_edits e
                JOIN bookings b ON b.id = e.booking_id WHERE {where} GROUP BY 1, 2""", params).fetchall()
        edited = dict(conn.execute(
            f"""SELECT COALESCE(NULLIF(TRIM(b.carrier), ''), ''), COUNT(DISTINCT e.booking_id) FROM booking_edits e
                JOIN bookings b ON b.id = e.booking_id WHERE {where} GROUP BY 1""", params).fetchall())
        edited_total = conn.execute(
            f"SELECT COUNT(DISTINCT e.booking_id) FROM booking_edits e JOIN bookings b ON b.id = e.booking_id WHERE {where}",
            params).fetchone()[0]
    per: dict[str, dict] = {}
    for carrier in {*read, *edited}:
        per[carrier] = {"carrier": carrier, "read": read.get(carrier, 0), "edited": edited.get(carrier, 0), "fields": {}}
    totals: dict[str, int] = {}
    for carrier, field, n in rows:
        per[carrier]["fields"][field] = n
        totals[field] = totals.get(field, 0) + n
    carriers = sorted(per.values(), key=lambda c: (-c["edited"], -c["read"], c["carrier"]))
    return {
        "since": since, "read": sum(read.values()), "edited": edited_total,
        "fields": [{"field": f, "bookings": totals[f]} for f in READ_FIELDS if totals.get(f)],
        "carriers": carriers,
    }
