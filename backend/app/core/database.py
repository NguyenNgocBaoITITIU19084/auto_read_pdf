import html
import json
import logging
import math
import os
import re
import sqlite3
import threading
from dataclasses import dataclass
from datetime import datetime, timedelta
from typing import Callable
from backend.app.core import config
from backend.app.core.timezone import VN_TZ, now_vn_str
from backend.app.services import change_detection as cd
from backend.app.services.eport_client import is_voyage_match
from backend.app.services.vessel_match import build_schedule_index, find_eport_cutoff, same_vessel_name, text_matches_schedule

logger = logging.getLogger("backend.database")


def get_db_path() -> str:
    return os.environ.get("DB_PATH", str(config.DATA_DIR / "booking_data.db"))


def _now_str() -> str:
    return now_vn_str()


class ManagedConnection(sqlite3.Connection):
    """sqlite3 connection whose context manager commits (or rolls back) AND closes.

    The stock ``with sqlite3.connect(...) as conn`` only commits/rolls back and leaves
    the connection open, which leaked one connection per DB call.
    """

    def __exit__(self, exc_type, exc_value, traceback):
        try:
            if exc_type is None:
                self.commit()
            else:
                self.rollback()
        finally:
            self.close()
        return False


_wal_initialized_paths: set[str] = set()
_wal_lock = threading.Lock()


def get_connection() -> ManagedConnection:
    db_path = get_db_path()
    db_dir = os.path.dirname(db_path)
    if db_dir and not os.path.exists(db_dir):
        os.makedirs(db_dir, exist_ok=True)
    conn = sqlite3.connect(db_path, timeout=5.0, check_same_thread=False, factory=ManagedConnection)
    conn.execute("PRAGMA busy_timeout = 5000;")
    conn.execute("PRAGMA foreign_keys = ON;")
    if db_path not in _wal_initialized_paths:
        # journal_mode=WAL is persistent in the database file, so it only needs to be set once.
        with _wal_lock:
            if db_path not in _wal_initialized_paths:
                try:
                    conn.execute("PRAGMA journal_mode = WAL;")
                    _wal_initialized_paths.add(db_path)
                except sqlite3.OperationalError as e:
                    logger.warning(f"Could not enable WAL journal mode: {e}")
    conn.execute("PRAGMA synchronous = NORMAL;")
    conn.create_function("sort_key", 1, _sort_key, deterministic=True)
    return conn


_SORT_DMY = re.compile(r"(\d{1,2})/(\d{1,2})/(\d{4})")
_SORT_YMD = re.compile(r"(\d{4})-(\d{2})-(\d{2})")
_SORT_TIME = re.compile(r"(?<![\d/])(\d{1,2}):(\d{2})(?::(\d{2}))?")
_SORT_NUMBER = re.compile(r"\s*(-?\d+(?:[.,]\d+)?)\s*[A-Za-z%°]*\s*")


def _sort_key(value) -> str:
    """Table sort value: dates ('19/10/2026 10:00', 'EST: 14:00 16/10/2026', '2026-10-15 08:50:56') by
    date and time, numbers ('18900 KGM', '-18') by value, anything else as upper-case text."""
    text = str(value or "").strip()
    date = _SORT_DMY.search(text)
    ymd = (date.group(3), date.group(2), date.group(1)) if date else None
    if not ymd and (iso := _SORT_YMD.search(text)):
        ymd = iso.groups()
    if ymd:
        t = _SORT_TIME.search(text)
        hms = (t.group(1), t.group(2), t.group(3) or "0") if t else ("0", "0", "0")
        return "1" + "".join(f"{int(v):02d}" for v in (*ymd, *hms))
    if number := _SORT_NUMBER.fullmatch(text):
        return f"0{float(number.group(1).replace(',', '.')) + 1e12:024.6f}"
    return "2" + text.upper()


def _clean_ids(ids) -> list[int]:
    seen = set()
    result = []
    for i in ids or []:
        try:
            v = int(i)
        except (TypeError, ValueError):
            continue
        if v not in seen:
            seen.add(v)
            result.append(v)
    return result


def _chunks(items: list, size: int = 500):
    for i in range(0, len(items), size):
        yield items[i:i + size]


PAGE_MAX_LIMIT = 5000
PAGE_DEFAULT_LIMIT = 50


def _page_bounds(limit, offset) -> tuple[int, int]:
    try:
        limit = int(limit) if limit is not None else PAGE_DEFAULT_LIMIT
    except (TypeError, ValueError):
        limit = PAGE_DEFAULT_LIMIT
    try:
        offset = int(offset) if offset is not None else 0
    except (TypeError, ValueError):
        offset = 0
    return max(1, min(limit, PAGE_MAX_LIMIT)), max(0, offset)


def _ensure_columns(conn: sqlite3.Connection, table: str, columns: list[tuple[str, str]]):
    existing = {row[1] for row in conn.execute(f"PRAGMA table_info({table});").fetchall()}
    for name, col_type in columns:
        if name not in existing:
            try:
                conn.execute(f"ALTER TABLE {table} ADD COLUMN {name} {col_type};")
            except sqlite3.OperationalError:
                pass


# ---------------------------------------------------------------------------
# Customs status / IMDG helpers (computed, not stored)
# ---------------------------------------------------------------------------
CUSTOMS_CLEARED = "Đã thông quan"
CUSTOMS_NOT_CLEARED = "Chưa thông quan"


def _yn_flag(value, allow_legacy_labels: bool = False) -> str:
    """Normalize ePort Y/N values ('Y', 'N', or display strings ending in '(Y)'/'(N)').

    With allow_legacy_labels, clearance labels like 'Đã duyệt' / 'Chưa duyệt' are accepted too.
    Mirrors CUST_Y_SQL / CUST_N_SQL below.
    """
    if value is None:
        return ""
    s = str(value).strip()
    up = s.upper()
    if up == "Y" or up.endswith("(Y)") or (allow_legacy_labels and "Đã duyệt" in s):
        return "Y"
    if up == "N" or up.endswith("(N)") or (allow_legacy_labels and "Chưa duyệt" in s):
        return "N"
    return ""


def compute_customs_status(cust, custom_clearance_status=None) -> str:
    """Customs status depends only on the 'Giám sát HQ' flag: Y = cleared, N = not cleared."""
    flag = _yn_flag(cust)
    if flag == "Y":
        return CUSTOMS_CLEARED
    if flag == "N":
        return CUSTOMS_NOT_CLEARED
    return ""


_CLR = "TRIM(COALESCE(custom_clearance_status, ''))"
_CUST = "TRIM(COALESCE(cust, ''))"
CLEARANCE_Y_SQL = f"(UPPER({_CLR}) = 'Y' OR UPPER({_CLR}) LIKE '%(Y)' OR {_CLR} LIKE '%Đã duyệt%')"
CLEARANCE_N_SQL = f"(UPPER({_CLR}) = 'N' OR UPPER({_CLR}) LIKE '%(N)' OR {_CLR} LIKE '%Chưa duyệt%')"
CUST_Y_SQL = f"(UPPER({_CUST}) = 'Y' OR UPPER({_CUST}) LIKE '%(Y)')"
CUST_N_SQL = f"(UPPER({_CUST}) = 'N' OR UPPER({_CUST}) LIKE '%(N)')"
CUSTOMS_STATUS_SQL = (
    f"(CASE WHEN {CUST_Y_SQL} THEN '{CUSTOMS_CLEARED}' "
    f"WHEN {CUST_N_SQL} THEN '{CUSTOMS_NOT_CLEARED}' ELSE '' END)"
)
# Not cleared = 'Giám sát HQ' flag is N
CUSTOMS_UNCLEARED_SQL = CUST_N_SQL

_HREF_RE = re.compile(r"""href\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))""", re.IGNORECASE)
_TAG_RE = re.compile(r"<[^>]*>")


def parse_haz(raw) -> tuple[str, str]:
    """Return (text, imdg_url) for an ePort HAZ value that may contain an HTML anchor."""
    if raw is None:
        return "", ""
    s = str(raw)
    if "<" not in s:
        return s.strip(), ""
    url = ""
    m = _HREF_RE.search(s)
    if m:
        url = html.unescape(next(g for g in m.groups() if g is not None)).strip()
    text = html.unescape(_TAG_RE.sub("", s)).strip()
    return text, url


def _enrich_container_row(row: dict) -> dict:
    row["customs_status"] = compute_customs_status(row.get("cust"), row.get("custom_clearance_status"))
    text, url = parse_haz(row.get("haz"))
    row["haz"] = text
    row["imdg_url"] = url
    from backend.app.services.port_gate_rules import container_gate_open_time
    row["gate_open_ts"] = container_gate_open_time(row.get("site_id"), row.get("vessel_cutoff"), row.get("iso"), row.get("temp"),
                                                   row.get("haz"))
    return row


# ---------------------------------------------------------------------------
# Default color rules
# ---------------------------------------------------------------------------
DEFAULT_COLOR_RULES = [
    # Port codes (Mã cảng)
    {"target_table": "all", "column_key": "site_id", "match_value": "CTL", "match_type": "exact", "preset_id": "blue", "is_enabled": 1},
    {"target_table": "all", "column_key": "site_id", "match_value": "TNT", "match_type": "exact", "preset_id": "emerald", "is_enabled": 1},
    {"target_table": "all", "column_key": "site_id", "match_value": "THP", "match_type": "exact", "preset_id": "amber", "is_enabled": 1},
    {"target_table": "all", "column_key": "site_id", "match_value": "GNL", "match_type": "exact", "preset_id": "purple", "is_enabled": 1},
    {"target_table": "all", "column_key": "site_id", "match_value": "CMS", "match_type": "exact", "preset_id": "teal", "is_enabled": 1},
    {"target_table": "all", "column_key": "site_id", "match_value": "IST", "match_type": "exact", "preset_id": "orange", "is_enabled": 1},
    # Status & Logistics codes
    {"target_table": "container", "column_key": "custom_clearance_status", "match_value": "Chưa duyệt (N)", "match_type": "exact", "preset_id": "rose", "is_enabled": 1},
    {"target_table": "container", "column_key": "custom_clearance_status", "match_value": "N", "match_type": "exact", "preset_id": "rose", "is_enabled": 1},
    {"target_table": "container", "column_key": "custom_clearance_status", "match_value": "Đã duyệt (Y)", "match_type": "exact", "preset_id": "emerald", "is_enabled": 1},
    {"target_table": "container", "column_key": "custom_clearance_status", "match_value": "Y", "match_type": "exact", "preset_id": "emerald", "is_enabled": 1},
    {"target_table": "container", "column_key": "customs_status", "match_value": CUSTOMS_CLEARED, "match_type": "exact", "preset_id": "emerald", "is_enabled": 1},
    {"target_table": "container", "column_key": "customs_status", "match_value": CUSTOMS_NOT_CLEARED, "match_type": "exact", "preset_id": "rose", "is_enabled": 1},
    {"target_table": "container", "column_key": "infras_fee_status", "match_value": "Chưa đóng (3)", "match_type": "exact", "preset_id": "amber", "is_enabled": 1},
    {"target_table": "container", "column_key": "infras_fee_status", "match_value": "3", "match_type": "exact", "preset_id": "amber", "is_enabled": 1},
    {"target_table": "container", "column_key": "fel", "match_value": "F", "match_type": "exact", "preset_id": "blue", "is_enabled": 1},
    {"target_table": "container", "column_key": "fel", "match_value": "E", "match_type": "exact", "preset_id": "slate", "is_enabled": 1},
    {"target_table": "container", "column_key": "vgm", "match_value": "Y", "match_type": "exact", "preset_id": "emerald", "is_enabled": 1},
    {"target_table": "container", "column_key": "event_type", "match_value": "UNLOAD", "match_type": "contains", "preset_id": "sky", "is_enabled": 1},
    {"target_table": "container", "column_key": "event_type", "match_value": "INGATE", "match_type": "contains", "preset_id": "emerald", "is_enabled": 1},
    {"target_table": "container", "column_key": "event_type", "match_value": "OUTGATE", "match_type": "contains", "preset_id": "amber", "is_enabled": 1},
    {"target_table": "container", "column_key": "event_type", "match_value": "STACK", "match_type": "contains", "preset_id": "purple", "is_enabled": 1},
    {"target_table": "container", "column_key": "event_type", "match_value": "LOAD", "match_type": "contains", "preset_id": "teal", "is_enabled": 1},
    # Shipping lines (Hãng tàu) — short codes match exactly so e.g. "ONE" never colours "PHONE"
    {"target_table": "booking", "column_key": "Carrier", "match_value": "DONGJIN", "match_type": "contains", "preset_id": "cyan", "is_enabled": 1},
    {"target_table": "booking", "column_key": "Carrier", "match_value": "CULINES", "match_type": "contains", "preset_id": "teal", "is_enabled": 1},
    {"target_table": "booking", "column_key": "Carrier", "match_value": "PIL", "match_type": "exact", "preset_id": "rose", "is_enabled": 1},
    {"target_table": "booking", "column_key": "Carrier", "match_value": "ONE", "match_type": "exact", "preset_id": "fuchsia", "is_enabled": 1},
    {"target_table": "booking", "column_key": "Carrier", "match_value": "SITC", "match_type": "contains", "preset_id": "amber", "is_enabled": 1},
    {"target_table": "booking", "column_key": "Carrier", "match_value": "COSCO", "match_type": "contains", "preset_id": "blue", "is_enabled": 1},
    {"target_table": "booking", "column_key": "Carrier", "match_value": "MAERSK", "match_type": "contains", "preset_id": "sky", "is_enabled": 1},
    {"target_table": "booking", "column_key": "Carrier", "match_value": "CMA", "match_type": "contains", "preset_id": "indigo", "is_enabled": 1},
    {"target_table": "booking", "column_key": "Carrier", "match_value": "EVERGREEN", "match_type": "contains", "preset_id": "emerald", "is_enabled": 1},
    {"target_table": "booking", "column_key": "Carrier", "match_value": "WAN HAI", "match_type": "contains", "preset_id": "orange", "is_enabled": 1},
    {"target_table": "booking", "column_key": "Carrier", "match_value": "HMM", "match_type": "exact", "preset_id": "violet", "is_enabled": 1},
    {"target_table": "booking", "column_key": "Carrier", "match_value": "MSC", "match_type": "exact", "preset_id": "yellow", "is_enabled": 1},
    {"target_table": "booking", "column_key": "Carrier", "match_value": "HAPAG", "match_type": "contains", "preset_id": "red", "is_enabled": 1},
    {"target_table": "booking", "column_key": "Carrier", "match_value": "YANG MING", "match_type": "contains", "preset_id": "lime", "is_enabled": 1},
    {"target_table": "booking", "column_key": "Carrier", "match_value": "OOCL", "match_type": "contains", "preset_id": "pink", "is_enabled": 1},
    {"target_table": "booking", "column_key": "Carrier", "match_value": "KMTC", "match_type": "contains", "preset_id": "green", "is_enabled": 1},
    {"target_table": "booking", "column_key": "Carrier", "match_value": "TS LINE", "match_type": "contains", "preset_id": "purple", "is_enabled": 1},
    {"target_table": "booking", "column_key": "Carrier", "match_value": "ZIM", "match_type": "exact", "preset_id": "stone", "is_enabled": 1},
    # 'contains' also colours bookings saved under the earlier names (SINOKOR, HEUNG-A)
    {"target_table": "booking", "column_key": "Carrier", "match_value": "NAMSUNG", "match_type": "contains", "preset_id": "navy", "is_enabled": 1},
    {"target_table": "booking", "column_key": "Carrier", "match_value": "SINOKOR", "match_type": "contains", "preset_id": "maroon", "is_enabled": 1},
    {"target_table": "booking", "column_key": "Carrier", "match_value": "HEUNG", "match_type": "contains", "preset_id": "forest", "is_enabled": 1},
    {"target_table": "booking", "column_key": "Carrier", "match_value": "INTERASIA", "match_type": "contains", "preset_id": "brown", "is_enabled": 1},
    {"target_table": "booking", "column_key": "Carrier", "match_value": "SWIRE", "match_type": "contains", "preset_id": "plum", "is_enabled": 1},
    {"target_table": "booking", "column_key": "Carrier", "match_value": "MATSON", "match_type": "contains", "preset_id": "magenta", "is_enabled": 1},
    {"target_table": "booking", "column_key": "Carrier", "match_value": "DJ SHIPPING", "match_type": "contains", "preset_id": "rust", "is_enabled": 1},
    {"target_table": "booking", "column_key": "Carrier", "match_value": "LEGEND", "match_type": "contains", "preset_id": "olive", "is_enabled": 1},
    {"target_table": "booking", "column_key": "Carrier", "match_value": "JINJIANG", "match_type": "contains", "preset_id": "jade", "is_enabled": 1},
    {"target_table": "booking", "column_key": "Carrier", "match_value": "TOPAZ", "match_type": "contains", "preset_id": "bronze", "is_enabled": 1},
    {"target_table": "booking", "column_key": "Carrier", "match_value": "SINOLINES", "match_type": "contains", "preset_id": "cobalt", "is_enabled": 1},
    {"target_table": "booking", "column_key": "Carrier", "match_value": "SAMUDERA", "match_type": "contains", "preset_id": "ocean", "is_enabled": 1},
    {"target_table": "booking", "column_key": "Carrier", "match_value": "RCL", "match_type": "exact", "preset_id": "charcoal", "is_enabled": 1},
]

COLOR_RULES_UNIQUE_INDEX = "ux_color_rules_rule"
WATCHLIST_SYNC_COLUMNS = [
    ("last_sync_at", "TEXT"),
    ("last_sync_status", "TEXT"),
    ("last_sync_message", "TEXT"),
]

_COLOR_RULE_INSERT_SQL = """
    INSERT OR IGNORE INTO color_rules (
        target_table, column_key, match_value, match_type,
        preset_id, custom_bg, custom_border, custom_text, is_enabled, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?);
"""


def _color_rule_key(data: dict) -> tuple[str, str, str, str]:
    return (
        data.get("target_table", "all") or "all",
        data.get("column_key", "all") or "all",
        str(data.get("match_value", "") if data.get("match_value") is not None else "").strip(),
        data.get("match_type", "exact") or "exact",
    )


def _color_rule_params(data: dict, created_at: str) -> tuple:
    is_enabled = data.get("is_enabled", True)
    return (
        *_color_rule_key(data),
        data.get("preset_id"),
        data.get("custom_bg"),
        data.get("custom_border"),
        data.get("custom_text"),
        1 if is_enabled else 0,
        created_at,
    )


def _dedupe_color_rules(conn: sqlite3.Connection) -> int:
    """One-time migration: remove duplicate color rules and add a UNIQUE index. Returns rows removed."""
    has_index = conn.execute(
        "SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = ?;", (COLOR_RULES_UNIQUE_INDEX,)
    ).fetchone()
    if has_index:
        return 0
    cur = conn.execute("""
        DELETE FROM color_rules WHERE id NOT IN (
            SELECT MAX(id) FROM color_rules
            GROUP BY target_table, column_key, match_value, match_type
        );
    """)
    removed = cur.rowcount if cur.rowcount and cur.rowcount > 0 else 0
    conn.execute(
        f"CREATE UNIQUE INDEX IF NOT EXISTS {COLOR_RULES_UNIQUE_INDEX} "
        f"ON color_rules(target_table, column_key, match_value, match_type);"
    )
    if removed:
        logger.info(f"[DB migration] Removed {removed} duplicate color rule row(s)")
    return removed


def init_db():
    removed_color_rules = 0
    with get_connection() as conn:
        # Create collections table
        conn.execute("""
            CREATE TABLE IF NOT EXISTS collections (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                name TEXT UNIQUE NOT NULL,
                created_at TEXT NOT NULL,
                settings TEXT
            );
        """)
        _ensure_columns(conn, "collections", [("settings", "TEXT")])

        # Create bookings table
        conn.execute("""
            CREATE TABLE IF NOT EXISTS bookings (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                collection_id INTEGER NOT NULL,
                pdf_name TEXT,
                booking_no TEXT,
                carrier TEXT,
                port_of_discharging TEXT,
                place_of_delivery TEXT,
                block_val TEXT,
                ts_port TEXT,
                equipment_type TEXT,
                qty TEXT,
                empty_pickup_cy TEXT,
                full_return_cy TEXT,
                cutoff_time TEXT,
                vessel TEXT,
                etd TEXT,
                FOREIGN KEY (collection_id) REFERENCES collections (id) ON DELETE CASCADE
            );
        """)
        _ensure_columns(conn, "bookings", [("carrier", "TEXT"), ("port_of_discharging", "TEXT"), ("note", "TEXT"), ("created_at", "TEXT"),
                                           ("eport_cutoff", "TEXT"), ("eport_cutoff_at", "TEXT"), ("status", "TEXT")])

        # Legacy vessel_schedules without collection_id are dropped and recreated
        vs_exists = conn.execute(
            "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'vessel_schedules';"
        ).fetchone()
        if vs_exists:
            vs_cols = {row[1] for row in conn.execute("PRAGMA table_info(vessel_schedules);").fetchall()}
            if "collection_id" not in vs_cols:
                conn.execute("DROP TABLE IF EXISTS vessel_schedules;")

        # Create vessel_schedules table
        conn.execute("""
            CREATE TABLE IF NOT EXISTS vessel_schedules (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                collection_id INTEGER NOT NULL,
                site_id TEXT,
                agent TEXT,
                vessel_name TEXT,
                in_out_voyage TEXT,
                actual_berth_time TEXT,
                actual_departure_time TEXT,
                closing_time TEXT,
                closing_time_icd TEXT,
                in_gate TEXT,
                open_ts TEXT,
                reefer_open_ts TEXT,
                oog_open_ts TEXT,
                haz_open_ts TEXT,
                remarks TEXT,
                queried_at TEXT,
                FOREIGN KEY (collection_id) REFERENCES collections (id) ON DELETE CASCADE,
                UNIQUE(collection_id, site_id, vessel_name, in_out_voyage) ON CONFLICT REPLACE
            );
        """)

        # Create vessel_watchlists table
        conn.execute("""
            CREATE TABLE IF NOT EXISTS vessel_watchlists (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                collection_id INTEGER NOT NULL,
                site_id TEXT NOT NULL,
                vessel_name TEXT NOT NULL,
                voyage TEXT NOT NULL,
                FOREIGN KEY (collection_id) REFERENCES collections (id) ON DELETE CASCADE,
                UNIQUE(collection_id, site_id, vessel_name, voyage) ON CONFLICT IGNORE
            );
        """)
        _ensure_columns(conn, "vessel_watchlists", WATCHLIST_SYNC_COLUMNS)

        # Create containers table
        conn.execute("""
            CREATE TABLE IF NOT EXISTS containers (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                collection_id INTEGER NOT NULL,
                site_id TEXT,
                containerno TEXT NOT NULL,
                event_time TEXT,
                event_type TEXT,
                in_yard TEXT,
                fel TEXT,
                iso TEXT,
                gross REAL,
                container_gross REAL,
                tare_wt REAL,
                manifest_wt REAL,
                gate_wt REAL,
                gate_gross_wt REAL,
                certified_weight REAL,
                vgm TEXT,
                category TEXT,
                cust TEXT,
                location TEXT,
                stack TEXT,
                temp TEXT,
                haz TEXT,
                load_to_vessel TEXT,
                pod_destination TEXT,
                truck_vessel TEXT,
                trans_in TEXT,
                trans_out TEXT,
                cont_in_ts TEXT,
                cont_out_ts TEXT,
                line_oper TEXT,
                im_exp TEXT,
                bill_book TEXT,
                cust_approval_date TEXT,
                note TEXT,
                item_seal_no TEXT,
                custom_clearance_status TEXT,
                infras_fee_status TEXT,
                item_key INTEGER,
                queried_at TEXT,
                FOREIGN KEY (collection_id) REFERENCES collections (id) ON DELETE CASCADE,
                UNIQUE(collection_id, containerno, event_time, event_type) ON CONFLICT REPLACE
            );
        """)
        _ensure_columns(conn, "containers", [
            ("vessel_cutoff", "TEXT"),
            ("in_yard", "TEXT"),
            ("stack", "TEXT"),
            ("temp", "TEXT"),
            ("haz", "TEXT"),
            ("load_to_vessel", "TEXT"),
            ("pod_destination", "TEXT"),
            ("cont_in_ts", "TEXT"),
            ("cont_out_ts", "TEXT"),
            ("gate_gross_wt", "REAL"),
            ("container_gross", "REAL"),
            ("manifest_wt", "REAL"),
            ("tare_wt", "REAL"),
            ("certified_weight", "REAL"),
            ("item_key", "INTEGER"),
        ])

        # Create container_watchlists table
        conn.execute("""
            CREATE TABLE IF NOT EXISTS container_watchlists (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                collection_id INTEGER NOT NULL,
                site_id TEXT NOT NULL,
                container_no TEXT NOT NULL,
                event_type TEXT DEFAULT '',
                FOREIGN KEY (collection_id) REFERENCES collections (id) ON DELETE CASCADE,
                UNIQUE(collection_id, site_id, container_no, event_type) ON CONFLICT IGNORE
            );
        """)
        _ensure_columns(conn, "container_watchlists", [("event_type", "TEXT DEFAULT ''"), *WATCHLIST_SYNC_COLUMNS])

        # Indexes for common lookups (watchlists are covered by their UNIQUE autoindexes,
        # whose leading column is collection_id)
        conn.execute("CREATE INDEX IF NOT EXISTS idx_bookings_collection ON bookings(collection_id);")
        _create_trash_tables(conn)
        conn.execute("CREATE INDEX IF NOT EXISTS idx_vessel_schedules_col_queried ON vessel_schedules(collection_id, queried_at);")
        conn.execute("CREATE INDEX IF NOT EXISTS idx_containers_col_queried ON containers(collection_id, queried_at);")
        conn.execute("CREATE INDEX IF NOT EXISTS idx_containers_col_event ON containers(collection_id, event_type);")

        # Excel export templates (per tab): ordered columns with their header, colour and fill
        conn.execute("""
            CREATE TABLE IF NOT EXISTS export_templates (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                tab TEXT NOT NULL,
                name TEXT NOT NULL,
                filename TEXT NOT NULL DEFAULT '',
                columns TEXT NOT NULL,
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL
            );
        """)

        # Reminders already sent (kept apart from notifications, which the user may clear)
        conn.execute("""
            CREATE TABLE IF NOT EXISTS booking_reminders (
                booking_id INTEGER NOT NULL,
                deadline TEXT NOT NULL,
                threshold INTEGER NOT NULL,
                sent_at TEXT NOT NULL,
                PRIMARY KEY (booking_id, deadline, threshold)
            );
        """)

        # Change notifications (see the "Change notifications" section)
        conn.execute("""
            CREATE TABLE IF NOT EXISTS notifications (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                collection_id INTEGER,
                kind TEXT NOT NULL,
                entity_key TEXT NOT NULL,
                title TEXT NOT NULL,
                old_value TEXT,
                new_value TEXT,
                detail TEXT,
                nav_tab TEXT,
                nav_query TEXT,
                source TEXT NOT NULL DEFAULT 'manual',
                created_at TEXT NOT NULL,
                read_at TEXT,
                os_notified_at TEXT,
                FOREIGN KEY (collection_id) REFERENCES collections (id) ON DELETE CASCADE
            );
        """)
        conn.execute("CREATE INDEX IF NOT EXISTS idx_notifications_created ON notifications(created_at);")

        # Create color_rules table
        conn.execute("""
            CREATE TABLE IF NOT EXISTS color_rules (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                target_table TEXT NOT NULL DEFAULT 'all',
                column_key TEXT NOT NULL DEFAULT 'all',
                match_value TEXT NOT NULL,
                match_type TEXT NOT NULL DEFAULT 'exact',
                preset_id TEXT,
                custom_bg TEXT,
                custom_border TEXT,
                custom_text TEXT,
                is_enabled INTEGER NOT NULL DEFAULT 1,
                created_at TEXT NOT NULL
            );
        """)
        removed_color_rules = _dedupe_color_rules(conn)

        # Seed default color rules if missing (same table/column/value counts as present)
        now_str = _now_str()
        for r in DEFAULT_COLOR_RULES:
            exists = conn.execute("""
                SELECT 1 FROM color_rules
                WHERE target_table = ? AND column_key = ? AND match_value = ? LIMIT 1;
            """, (r["target_table"], r["column_key"], r["match_value"])).fetchone()
            if not exists:
                conn.execute(_COLOR_RULE_INSERT_SQL, _color_rule_params(r, now_str))

        # PDFs the folder auto-import has handled, by content: a file is never read twice (see "Auto import")
        conn.execute("""
            CREATE TABLE IF NOT EXISTS auto_import_files (
                sha256 TEXT PRIMARY KEY,
                file_name TEXT NOT NULL,
                status TEXT NOT NULL,
                collection_id INTEGER,
                booking_id INTEGER,
                booking_no TEXT,
                message TEXT,
                processed_at TEXT NOT NULL
            );
        """)
        conn.execute("CREATE INDEX IF NOT EXISTS idx_auto_import_processed ON auto_import_files(processed_at);")

        # Trucks, drivers and who drives which truck (see backend/app/core/fleet.py)
        from backend.app.core.fleet import create_fleet_tables
        create_fleet_tables(conn)

        # Fuel log read from watched Zalo chats (backend/app/core/fuel.py)
        from backend.app.core.fuel import create_fuel_tables
        create_fuel_tables(conn)

        # Zalo messaging tables (conversations, messages, templates, session)
        from backend.app.core.zalo import create_zalo_tables
        create_zalo_tables(conn)

        # Gmail tables (accounts, cached threads/messages, attachments, templates)
        from backend.app.core.gmail import create_gmail_tables
        create_gmail_tables(conn)

        # Outlook / Microsoft 365 tables (accounts + tokens, pinned folders, PDF imports)
        from backend.app.core.outlook import create_outlook_tables
        create_outlook_tables(conn)

        # AI Chatbot sessions and message history
        from backend.app.core.chat import create_chat_tables
        create_chat_tables(conn)

        # Permanent archive of Zalo photos and files (services/zalo_archive.py)
        from backend.app.services.zalo_archive import create_archive_tables
        create_archive_tables(conn)

        # Zalo PC folder import jobs and items (services/zalo_pc_import.py)
        from backend.app.services.zalo_pc_import import create_import_tables
        create_import_tables(conn)

        # Create system_settings table
        conn.execute("""
            CREATE TABLE IF NOT EXISTS system_settings (
                key TEXT PRIMARY KEY,
                value TEXT NOT NULL,
                updated_at TEXT NOT NULL
            );
        """)

        from backend.app.core.zalo import clear_automatic_pending_marks
        clear_automatic_pending_marks(conn)
        # Manual edits of bookings read from a file (core/booking_edits.py); counting starts the first time this runs
        from backend.app.core.booking_edits import create_table as create_booking_edits
        create_booking_edits(conn)

        # Vessels looked up before this feature existed already know their cut-off: fill it in once at startup
        try:
            for (col_id,) in conn.execute("SELECT id FROM collections;").fetchall():
                _sync_booking_eport_cutoffs(conn, col_id)
        except Exception:
            logger.exception("Could not backfill bookings' ePort cut-off")

    # SP-ITC schedules stored before the gate-open rule (or before its hours were edited) get their times
    try:
        from backend.app.services.port_gate_rules import apply_gate_open_hours, reset_gate_open_hours_cache
        reset_gate_open_hours_cache()   # hours cached from another database (tests, a restore) are not this one's
        apply_gate_open_hours()
    except Exception:
        logger.exception("Could not recompute SP-ITC gate-open times")

    if removed_color_rules > 0:
        # VACUUM cannot run inside a transaction; reclaim the space freed by the dedupe.
        try:
            with get_connection() as conn:
                conn.execute("VACUUM;")
                conn.execute("PRAGMA wal_checkpoint(TRUNCATE);")
        except sqlite3.Error as e:
            logger.warning(f"[DB migration] VACUUM after color rule dedupe failed: {e}")


# ---------------------------------------------------------------------------
# Collections
# ---------------------------------------------------------------------------
def create_collection(name: str) -> int:
    with get_connection() as conn:
        cursor = conn.cursor()
        cursor.execute(
            "INSERT INTO collections (name, created_at) VALUES (?, ?);",
            (name, _now_str())
        )
        return cursor.lastrowid


def get_collections() -> list[dict]:
    with get_connection() as conn:
        conn.row_factory = sqlite3.Row
        cursor = conn.cursor()
        cursor.execute("SELECT * FROM collections ORDER BY name ASC;")
        return [dict(row) for row in cursor.fetchall()]


def get_collections_with_counts() -> list[dict]:
    with get_connection() as conn:
        return _select_dicts(conn, """
            SELECT c.*,
                (SELECT COUNT(*) FROM bookings b WHERE b.collection_id = c.id) AS booking_count,
                (SELECT COUNT(*) FROM vessel_schedules v WHERE v.collection_id = c.id) AS vessel_count,
                (SELECT COUNT(*) FROM containers t WHERE t.collection_id = c.id) AS container_count,
                (SELECT COUNT(*) FROM vessel_watchlists w WHERE w.collection_id = c.id)
                  + (SELECT COUNT(*) FROM container_watchlists cw WHERE cw.collection_id = c.id) AS watchlist_count
            FROM collections c ORDER BY c.name ASC;
        """)


def collection_name_taken(name: str, exclude_id: int | None = None) -> bool:
    with get_connection() as conn:
        return conn.execute(
            "SELECT 1 FROM collections WHERE LOWER(name) = LOWER(?) AND id != ? LIMIT 1;",
            (name, exclude_id if exclude_id is not None else -1)).fetchone() is not None


def rename_collection(col_id: int, name: str) -> bool:
    name = (name or "").strip()
    if not name:
        raise ValueError("Collection name cannot be empty")
    with get_connection() as conn:
        cur = conn.execute("UPDATE collections SET name = ? WHERE id = ?;", (name, col_id))
        return cur.rowcount > 0


def delete_collection(col_id: int):
    with get_connection() as conn:
        conn.execute("DELETE FROM collections WHERE id = ?;", (col_id,))


def update_collection_settings(col_id: int, settings_str: str):
    with get_connection() as conn:
        conn.execute("UPDATE collections SET settings = ? WHERE id = ?;", (settings_str, col_id))


# ---------------------------------------------------------------------------
# Bookings
# ---------------------------------------------------------------------------
# Booking workflow status, stored as a stable code (labels live in the frontend translations)
BOOKING_STATUSES = ("new", "dispatched", "stuffed", "gated_in", "done", "cancelled")
BOOKING_STATUS_DEFAULT = "new"
# Still being worked on: a passed cut-off is late, and ePort gate-ins can move them on to "gated_in"
_BOOKING_OPEN_STATUSES = ("new", "dispatched", "stuffed")
_BOOKING_CLOSED_STATUSES = ("done", "cancelled")
_STATUS_EXPR = f"COALESCE(NULLIF(TRIM(status), ''), '{BOOKING_STATUS_DEFAULT}')"


def _clean_status(value) -> str:
    v = str(value or "").strip().lower()
    return v if v in BOOKING_STATUSES else BOOKING_STATUS_DEFAULT


def _cutoff_deadline(text) -> datetime | None:
    """'19/10/2026 10:00' / '2026-10-19 10:00:00' -> aware datetime; a date without a time means the end of that day."""
    text = str(text or "").strip()
    date = _SORT_DMY.search(text)
    ymd = (date.group(3), date.group(2), date.group(1)) if date else None
    if not ymd and (iso := _SORT_YMD.search(text)):
        ymd = iso.groups()
    if not ymd:
        return None
    t = _SORT_TIME.search(text)
    hm = (int(t.group(1)), int(t.group(2))) if t else (23, 59)
    try:
        return datetime(int(ymd[0]), int(ymd[1]), int(ymd[2]), *hm, tzinfo=VN_TZ)
    except ValueError:
        return None


def _is_cutoff_overdue(row: dict, now: datetime | None = None) -> bool:
    """An open booking whose cut-off (ePort's when known, else its own) has passed."""
    if _clean_status(row.get("status")) not in _BOOKING_OPEN_STATUSES:
        return False
    deadline = _cutoff_deadline(row.get("eport_cutoff") or row.get("cutoff_time"))
    return deadline is not None and deadline < (now or datetime.now(VN_TZ))


_QTY_NUMBER = re.compile(r"\d+")


def _gated_in_sql(alias: str) -> str:
    """SQL test for a container event that is a full export container gated in at the port."""
    event = f"REPLACE(UPPER({alias}.event_type), ' ', '')"
    return (f"(UPPER(TRIM({alias}.fel)) = 'F' AND UPPER({alias}.im_exp) LIKE '%EXPORT%' "
            f"AND ({event} LIKE '%INGATE%' OR {event} LIKE '%GATEIN%'))")


def _sync_booking_gate_status(conn: sqlite3.Connection, col_id: int) -> int:
    """Move open bookings to "gated_in" once ePort shows all their containers gated in full for export.

    A container belongs to a booking when its BILL_BOOK is the booking number. Q'ty containers are needed
    (1 when Q'ty is not a number). Status only ever moves forward; done / cancelled bookings are left alone.
    Returns the number of bookings changed.
    """
    open_list = ",".join(f"'{s}'" for s in _BOOKING_OPEN_STATUSES)
    rows = conn.execute(f"""
        SELECT b.id, b.qty, COUNT(DISTINCT UPPER(TRIM(c.containerno)))
        FROM bookings b
        JOIN containers c ON c.collection_id = b.collection_id
            AND UPPER(TRIM(c.bill_book)) = UPPER(TRIM(b.booking_no))
        WHERE b.collection_id = ? AND TRIM(COALESCE(b.booking_no, '')) NOT IN ('', 'null')
            AND {_STATUS_EXPR} IN ({open_list})
            AND {_gated_in_sql("c")}
        GROUP BY b.id;
    """, (col_id,)).fetchall()
    changed = 0
    for booking_id, qty, gated in rows:
        m = _QTY_NUMBER.search(str(qty or ""))
        needed = max(int(m.group()), 1) if m else 1
        if gated >= needed:
            conn.execute("UPDATE bookings SET status = 'gated_in' WHERE id = ?;", (booking_id,))
            changed += 1
    if changed:
        logger.info(f"{changed} booking(s) of collection {col_id} moved to gated_in from ePort gate-ins")
    return changed


def set_booking_status(ids: list[int], status: str) -> int:
    if status not in BOOKING_STATUSES:
        raise ValueError(f"Invalid booking status: {status}")
    clean = _clean_ids(ids)
    changed = 0
    with get_connection() as conn:
        for chunk in _chunks(clean):
            placeholders = ",".join(["?"] * len(chunk))
            cur = conn.execute(f"UPDATE bookings SET status = ? WHERE id IN ({placeholders});", (status, *chunk))
            changed += max(cur.rowcount, 0)
    return changed


def _insert_booking_row(cursor: sqlite3.Cursor, col_id: int, data: dict) -> int:
    cursor.execute("""
        INSERT INTO bookings (
            collection_id, pdf_name, booking_no, carrier, port_of_discharging, place_of_delivery, block_val,
            ts_port, equipment_type, qty, empty_pickup_cy, full_return_cy,
            cutoff_time, vessel, etd, note, created_at, eport_cutoff, eport_cutoff_at, status
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?);
    """, (
        col_id,
        data.get("Tên file PDF", data.get("pdf_name", "")),
        data.get("Booking No", data.get("booking_no", "")),
        data.get("Carrier", data.get("carrier", "")),
        data.get("Port of Discharging", data.get("port_of_discharging", "")),
        data.get("Place of Delivery", data.get("place_of_delivery", "")),
        data.get("Block", data.get("block_val", "")),
        data.get("T/S Port", data.get("ts_port", "")),
        data.get("Equipment Type", data.get("equipment_type", "")),
        data.get("Q'ty", data.get("qty", "")),
        data.get("Empty Pick Up CY", data.get("empty_pickup_cy", "")),
        data.get("Full return CY", data.get("full_return_cy", "")),
        data.get("Port Cargo Cut-off", data.get("cutoff_time", "")),
        data.get("Vessel", data.get("vessel", "")),
        data.get("ETD", data.get("etd", "")),
        data.get("Ghi chú", data.get("note", "")) or "",
        # restored backups keep their original time; everything else is stamped now
        data.get("Thời gian thêm", data.get("created_at")) or _now_str(),
        # ePort cut-off is derived data; only restored backups carry it in (new bookings get it from _sync_...)
        data.get("Cut-off ePort", data.get("eport_cutoff")) or "",
        data.get("Cut-off ePort cập nhật", data.get("eport_cutoff_at")) or "",
        # restored backups keep their status; everything else starts as "new"
        _clean_status(data.get("Trạng thái", data.get("status"))),
    ))
    return cursor.lastrowid


def _sync_booking_eport_cutoffs(conn: sqlite3.Connection, col_id: int, booking_ids: list[int] | None = None) -> int:
    """Copy the ePort closing time ("Cắt máng") of each booking's vessel + voyage into bookings.eport_cutoff.

    The booking's own cut-off (cutoff_time) is never touched. A booking with no unambiguous match keeps
    whatever it had; callers that change the vessel clear the old value first.
    Returns the number of bookings changed.
    """
    schedules = _select_dicts(
        conn, "SELECT vessel_name, in_out_voyage, closing_time FROM vessel_schedules "
              "WHERE collection_id = ? AND COALESCE(closing_time, '') != '';", (col_id,))
    if not schedules:
        return 0
    index = build_schedule_index(schedules)
    if booking_ids is None:
        rows = conn.execute("SELECT id, vessel, eport_cutoff FROM bookings WHERE collection_id = ?;", (col_id,)).fetchall()
    else:
        rows = []
        for chunk in _chunks(_clean_ids(booking_ids)):
            placeholders = ",".join(["?"] * len(chunk))
            rows.extend(conn.execute(
                f"SELECT id, vessel, eport_cutoff FROM bookings WHERE collection_id = ? AND id IN ({placeholders});",
                (col_id, *chunk)).fetchall())
    now = _now_str()
    changed = 0
    for booking_id, vessel, current in rows:
        found = find_eport_cutoff(vessel, index)
        if found and found != (current or ""):
            conn.execute("UPDATE bookings SET eport_cutoff = ?, eport_cutoff_at = ? WHERE id = ?;", (found, now, booking_id))
            changed += 1
    return changed


# Goes up whenever bookings may have met new vessel schedules (a lookup, a sync, a move, a restore): open booking
# tables and booking details poll it (with the notifications) and reload, so a link shows without changing tabs
BOOKING_LINKS_SEQ_KEY = "booking_links_seq"


def _bump_booking_links_seq(conn: sqlite3.Connection) -> None:
    conn.execute("""
        INSERT INTO system_settings (key, value, updated_at) VALUES (?, '1', ?)
        ON CONFLICT(key) DO UPDATE SET value = CAST(CAST(value AS INTEGER) + 1 AS TEXT), updated_at = excluded.updated_at;
    """, (BOOKING_LINKS_SEQ_KEY, _now_str()))


def booking_links_seq() -> int:
    try:
        return int(get_system_setting(BOOKING_LINKS_SEQ_KEY, "0") or 0)
    except ValueError:
        return 0


def _relink_collection(conn: sqlite3.Connection, col_id: int) -> None:
    """Bookings <-> the vessel schedules and containers of their collection, after rows arrived in bulk
    (a move / copy, a restored backup): the ePort cut-off of each booking's vessel + voyage, and "gated_in"."""
    _sync_booking_eport_cutoffs(conn, col_id)
    _sync_booking_gate_status(conn, col_id)
    _bump_booking_links_seq(conn)


def insert_booking(col_id: int, data: dict) -> int:
    with get_connection() as conn:
        booking_id = _insert_booking_row(conn.cursor(), col_id, data)
        # a vessel looked up earlier already knows its cut-off
        _sync_booking_eport_cutoffs(conn, col_id, [booking_id])
        # its containers may already have been looked up
        _sync_booking_gate_status(conn, col_id)
        return booking_id


BOOKING_FIELD_MAP = {
    "Tên file PDF": "pdf_name", "Booking No": "booking_no", "Carrier": "carrier",
    "Port of Discharging": "port_of_discharging", "Place of Delivery": "place_of_delivery", "Block": "block_val",
    "T/S Port": "ts_port", "Equipment Type": "equipment_type", "Q'ty": "qty", "Empty Pick Up CY": "empty_pickup_cy",
    "Full return CY": "full_return_cy", "Port Cargo Cut-off": "cutoff_time", "Vessel": "vessel", "ETD": "etd",
    "Ghi chú": "note",
}


def update_booking(booking_id: int, data: dict) -> dict | None:
    columns = set(BOOKING_FIELD_MAP.values())
    updates: dict[str, str] = {}
    for key, value in (data or {}).items():
        col = BOOKING_FIELD_MAP.get(key, key if key in columns else None)
        if col:
            updates[col] = "" if value is None else str(value)
    with get_connection() as conn:
        current = conn.execute("SELECT collection_id, vessel FROM bookings WHERE id = ?;", (booking_id,)).fetchone()
        if not current:
            return None
        if "vessel" in updates and (updates["vessel"] or "").strip() != (current[1] or "").strip():
            # another vessel: the old ePort cut-off no longer applies
            updates["eport_cutoff"] = ""
            updates["eport_cutoff_at"] = ""
        if updates:
            assignments = ", ".join(f"{c} = ?" for c in updates)
            conn.execute(f"UPDATE bookings SET {assignments} WHERE id = ?;", (*updates.values(), booking_id))
        if "vessel" in updates:
            _sync_booking_eport_cutoffs(conn, current[0], [booking_id])
        if "booking_no" in updates or "qty" in updates:
            # another booking number / container count: its containers may now be all gated in
            _sync_booking_gate_status(conn, current[0])
    rows = get_bookings_by_ids([booking_id])
    return rows[0] if rows else None


def find_duplicate_booking_ids(col_id: int, booking_no: str, exclude_id: int | None = None) -> list[int]:
    key = (booking_no or "").strip().upper()
    if not key:
        return []
    with get_connection() as conn:
        rows = conn.execute(
            "SELECT id FROM bookings WHERE collection_id = ? AND UPPER(TRIM(booking_no)) = ? AND id != ? ORDER BY id;",
            (col_id, key, exclude_id if exclude_id is not None else -1)).fetchall()
    return [r[0] for r in rows]


def get_booking_number_and_collection(booking_id: int) -> tuple[str, int] | None:
    """(booking_no, collection_id) of a booking, None when there is no such booking."""
    with get_connection() as conn:
        row = conn.execute("SELECT booking_no, collection_id FROM bookings WHERE id = ?;", (booking_id,)).fetchone()
    return (_s(row[0]), row[1]) if row else None


def get_booking_collection_id(booking_id: int) -> int | None:
    with get_connection() as conn:
        row = conn.execute("SELECT collection_id FROM bookings WHERE id = ?;", (booking_id,)).fetchone()
    return row[0] if row else None


BOOKING_SEARCH_COLUMNS = {
    "pdf_name", "booking_no", "carrier", "port_of_discharging", "place_of_delivery", "block_val",
    "ts_port", "equipment_type", "qty", "empty_pickup_cy", "full_return_cy", "cutoff_time", "vessel", "etd", "note"
}
_BOOKING_ALL_FIELDS = ("pdf_name", "booking_no", "carrier", "port_of_discharging", "place_of_delivery", "block_val",
                       "ts_port", "equipment_type", "empty_pickup_cy", "full_return_cy", "vessel", "etd", "note")


def _booking_where(col_id: int, search_query: str = None, search_field: str = None,
                   carriers: list[str] = None, statuses: list[str] = None,
                   hide_closed: bool = False, return_cys: list[str] = None) -> tuple[str, list]:
    where = "collection_id = ?"
    params: list = [col_id]
    # '' picks bookings without a carrier / return CY
    for col, values in (("carrier", carriers), ("full_return_cy", return_cys)):
        extra, extra_params = _values_filter(col, values)
        where += extra
        params.extend(extra_params)
    if statuses:
        where += f" AND {_STATUS_EXPR} IN ({','.join('?' * len(statuses))})"
        params.extend(statuses)
    if hide_closed and not statuses:  # statuses picked in the column filter win over the toolbar toggle
        where += f" AND {_STATUS_EXPR} NOT IN ({','.join('?' * len(_BOOKING_CLOSED_STATUSES))})"
        params.extend(_BOOKING_CLOSED_STATUSES)
    # Each word on its own, in any of the columns: "SKY RAINBOW" also finds "SKY  RAINBOW", "SKYRAINBOW" and a
    # booking whose vessel is "SKY RAINBOW" but whose PDF name holds the voyage
    fields = ((search_field,) if search_field and search_field != "all" and search_field in BOOKING_SEARCH_COLUMNS
              else _BOOKING_ALL_FIELDS)
    for word in (search_query or "").split():
        where += " AND (" + " OR ".join(f"{c} LIKE ?" for c in fields) + ")"
        params.extend([f"%{word}%"] * len(fields))
    return where, params


def _fallback_carrier(row: dict) -> str:
    carrier_val = row.get("carrier")
    if carrier_val and carrier_val != "null":
        return carrier_val
    b_no = row.get("booking_no", "") or ""
    upper_check = f"{b_no} {row.get('vessel', '') or ''} {row.get('pdf_name', '') or ''}".upper()
    if "DJ SHIPPING" in upper_check or b_no.startswith("DJL"):
        return "DJ SHIPPING"
    if "TOPAZ" in upper_check:
        return "TOPAZ MARINE"
    if "JINJIANG" in upper_check or b_no.startswith("JJMS"):
        return "JINJIANG"
    if "SINOLINES" in upper_check or b_no.startswith("SNLG"):
        return "SINOLINES"
    if "DONGJIN" in upper_check or "DJSC" in upper_check or b_no.startswith("DJ"):
        return "DONGJIN"
    if "PIL" in upper_check or b_no.startswith("SGN6") or "KOTA" in upper_check:
        return "PIL"
    if "ONE" in upper_check or b_no.startswith("ONEY"):
        return "ONE"
    if "SITC" in upper_check:
        return "SITC"
    if "COSCO" in upper_check:
        return "COSCO"
    return "Khác"


def _booking_row_to_api(row: dict) -> dict:
    return {
        "id": row["id"],
        "Tên file PDF": row["pdf_name"],
        "Booking No": row["booking_no"],
        "Carrier": _fallback_carrier(row),
        "Port of Discharging": row["port_of_discharging"],
        "Place of Delivery": row["place_of_delivery"],
        "Block": row["block_val"],
        "T/S Port": row["ts_port"],
        "Equipment Type": row["equipment_type"],
        "Q'ty": row["qty"],
        "Empty Pick Up CY": row["empty_pickup_cy"],
        "Full return CY": row["full_return_cy"],
        "Port Cargo Cut-off": row["cutoff_time"],
        "Vessel": row["vessel"],
        "ETD": row["etd"],
        "Ghi chú": row.get("note") or "",
        "Thời gian thêm": row.get("created_at") or "",
        "Cut-off ePort": row.get("eport_cutoff") or "",
        "Cut-off ePort cập nhật": row.get("eport_cutoff_at") or "",
        "Trạng thái": _clean_status(row.get("status")),
        "Trễ cut-off": _is_cutoff_overdue(row),
    }


# Newest bookings first in every list the UI shows
_BOOKING_ORDER = "ORDER BY id DESC"


# The cut-off a booking is planned by: ePort's closing time when known, else the booking's own
_DEADLINE_EXPR = ("CASE WHEN TRIM(COALESCE(eport_cutoff, '')) NOT IN ('', 'null') "
                  "THEN eport_cutoff ELSE cutoff_time END")


# Table column (API key) -> stored column
_BOOKING_SORT_COLUMNS = {
    "Tên file PDF": "pdf_name", "Booking No": "booking_no", "Carrier": "carrier",
    "Port of Discharging": "port_of_discharging", "Place of Delivery": "place_of_delivery", "Block": "block_val",
    "T/S Port": "ts_port", "Equipment Type": "equipment_type", "Q'ty": "qty", "Empty Pick Up CY": "empty_pickup_cy",
    "Full return CY": "full_return_cy", "Vessel": "vessel", "ETD": "etd",
    "Ghi chú": "note", "Thời gian thêm": "created_at",
    # sorts by the cut-off the cell shows (ePort's time when known)
    "Port Cargo Cut-off": f"({_DEADLINE_EXPR})",
}


def _sort_order(col: str, sort_dir: str = None, tiebreak: str = "id DESC") -> str:
    """ORDER BY a stored column via sort_key(); blank / 'null' values stay last in both directions."""
    direction = "DESC" if (sort_dir or "").lower() == "desc" else "ASC"
    blank = f"({col} IS NULL OR TRIM({col}) IN ('', 'null'))"
    return f"ORDER BY {blank}, sort_key({col}) {direction}, {tiebreak}"


def _blank_as_empty(col: str) -> str:
    return f"COALESCE(NULLIF(TRIM({col}), 'null'), '')"


def _values_filter(col: str, values: list[str] = None) -> tuple[str, list]:
    """' AND col IN (...)' for a column filter ('' picks blank / 'null' values)."""
    if not values:
        return "", []
    return f" AND {_blank_as_empty(col)} IN ({','.join('?' * len(values))})", list(values)


def _value_counts(table: str, col: str, col_id: int) -> list[dict]:
    """Distinct values of a column in a collection with their row counts ('' = blank), for a column filter."""
    expr = _blank_as_empty(col)
    with get_connection() as conn:
        rows = conn.execute(f"SELECT {expr} AS v, COUNT(*) FROM {table} WHERE collection_id = ? GROUP BY v ORDER BY v;",
                            (col_id,)).fetchall()
    return [{"carrier": v, "count": n} for v, n in rows]


def _booking_order(sort_by: str = None, sort_dir: str = None) -> str:
    """ORDER BY for a table column; blank / 'null' values stay last in both directions."""
    if sort_by == "Trạng thái":
        # workflow order, not alphabetical
        rank = " ".join(f"WHEN '{s}' THEN {i}" for i, s in enumerate(BOOKING_STATUSES))
        direction = "DESC" if (sort_dir or "").lower() == "desc" else "ASC"
        return f"ORDER BY CASE {_STATUS_EXPR} {rank} END {direction}, id DESC"
    if sort_by not in _BOOKING_SORT_COLUMNS:
        return _BOOKING_ORDER
    return _sort_order(_BOOKING_SORT_COLUMNS[sort_by], sort_dir)


def get_bookings(col_id: int, search_query: str = None, search_field: str = None, newest_first: bool = True) -> list[dict]:
    where, params = _booking_where(col_id, search_query, search_field)
    order = _BOOKING_ORDER if newest_first else "ORDER BY id ASC"
    with get_connection() as conn:
        rows = _select_dicts(conn, f"SELECT * FROM bookings WHERE {where} {order};", tuple(params))
    return [_booking_row_to_api(r) for r in rows]


def get_bookings_page(col_id: int, limit: int = PAGE_DEFAULT_LIMIT, offset: int = 0,
                      search_query: str = None, search_field: str = None,
                      sort_by: str = None, sort_dir: str = None, carriers: list[str] = None,
                      statuses: list[str] = None, hide_closed: bool = False, return_cys: list[str] = None) -> dict:
    limit, offset = _page_bounds(limit, offset)
    where, params = _booking_where(col_id, search_query, search_field, carriers, statuses, hide_closed, return_cys)
    order = _booking_order(sort_by, sort_dir)
    with get_connection() as conn:
        total = conn.execute(f"SELECT COUNT(*) FROM bookings WHERE {where};", tuple(params)).fetchone()[0]
        rows = _select_dicts(conn, f"SELECT * FROM bookings WHERE {where} {order} LIMIT ? OFFSET ?;",
                             (*params, limit, offset))
        # How many done / cancelled bookings the toggle leaves out (the toolbar shows it, a search says so too)
        hidden_closed = 0
        if hide_closed and not statuses:
            all_where, all_params = _booking_where(col_id, search_query, search_field, carriers, statuses, False,
                                                   return_cys)
            hidden_closed = conn.execute(f"SELECT COUNT(*) FROM bookings WHERE {all_where};",
                                         tuple(all_params)).fetchone()[0] - total
    return {"items": [_booking_row_to_api(r) for r in rows], "total": total, "hidden_closed": hidden_closed}


def get_booking_ids(col_id: int, search_query: str = None, search_field: str = None,
                    sort_by: str = None, sort_dir: str = None, carriers: list[str] = None,
                    statuses: list[str] = None, hide_closed: bool = False, return_cys: list[str] = None) -> list[int]:
    where, params = _booking_where(col_id, search_query, search_field, carriers, statuses, hide_closed, return_cys)
    order = _booking_order(sort_by, sort_dir)
    with get_connection() as conn:
        return [r[0] for r in conn.execute(f"SELECT id FROM bookings WHERE {where} {order};",
                                           tuple(params)).fetchall()]


def get_booking_carriers(col_id: int) -> list[dict]:
    """Carriers of a collection with their booking counts ('' = no carrier), for the column filter."""
    return _value_counts("bookings", "carrier", col_id)


def get_booking_return_cys(col_id: int) -> list[dict]:
    """Full-return CYs of a collection with their booking counts ('' = none), for the column filter."""
    return _value_counts("bookings", "full_return_cy", col_id)


def _calendar_day_key(day: str) -> str:
    """'2026-10-19' -> the sort_key() prefix of that date ('120261019')."""
    return "1" + datetime.strptime(day, "%Y-%m-%d").strftime("%Y%m%d")


def get_bookings_calendar(col_id: int, date_from: str, date_to: str, search_query: str = None,
                          search_field: str = None, carriers: list[str] = None, statuses: list[str] = None,
                          hide_closed: bool = False, return_cys: list[str] = None) -> dict:
    """Bookings whose cut-off falls between two days (inclusive, 'YYYY-MM-DD'), earliest first, with the same
    filters as the table. Each item carries "Hạn cut-off" ('YYYY-MM-DD HH:MM') and "Cut-off cả ngày" (no time
    given: due by the end of the day). `undated` counts the matching bookings that have no readable cut-off."""
    where, params = _booking_where(col_id, search_query, search_field, carriers, statuses, hide_closed, return_cys)
    day = f"substr(sort_key({_DEADLINE_EXPR}), 1, 9)"
    with get_connection() as conn:
        rows = _select_dicts(
            conn, f"SELECT * FROM bookings WHERE {where} AND {day} BETWEEN ? AND ? "
                  f"ORDER BY sort_key({_DEADLINE_EXPR}), id;",
            (*params, _calendar_day_key(date_from), _calendar_day_key(date_to)))
        undated = conn.execute(
            f"SELECT COUNT(*) FROM bookings WHERE {where} AND sort_key({_DEADLINE_EXPR}) NOT LIKE '1%';",
            tuple(params)).fetchone()[0]
    items = []
    for r in rows:
        text = r.get("eport_cutoff") or r.get("cutoff_time")
        deadline = _cutoff_deadline(text)
        if deadline is None:
            continue
        item = _booking_row_to_api(r)
        item["Hạn cut-off"] = deadline.strftime("%Y-%m-%d %H:%M")
        item["Cut-off cả ngày"] = not _SORT_TIME.search(str(text or ""))
        items.append(item)
    # date-only cut-offs count as 23:59: keep the list in deadline order
    items.sort(key=lambda i: (i["Hạn cut-off"], -i["id"]))
    return {"items": items, "undated": undated}


def get_booking_status_counts(col_id: int) -> list[dict]:
    """Statuses used in a collection with their booking counts, in workflow order, for the column filter."""
    with get_connection() as conn:
        counts = dict(conn.execute(f"SELECT {_STATUS_EXPR} AS s, COUNT(*) FROM bookings WHERE collection_id = ? GROUP BY s;",
                                   (col_id,)).fetchall())
    return [{"status": s, "count": counts[s]} for s in BOOKING_STATUSES if counts.get(s)]


def get_bookings_by_ids(ids: list[int]) -> list[dict]:
    clean = _clean_ids(ids)
    rows = []
    with get_connection() as conn:
        for chunk in _chunks(clean):
            placeholders = ",".join(["?"] * len(chunk))
            rows.extend(_select_dicts(conn, f"SELECT * FROM bookings WHERE id IN ({placeholders});", tuple(chunk)))
    rows.sort(key=lambda r: r["id"], reverse=True)
    return [_booking_row_to_api(r) for r in rows]


TRASH_KEEP_DAYS = 30
BOOKING_TRASH_KEEP_DAYS = TRASH_KEEP_DAYS


@dataclass(frozen=True)
class _TrashKind:
    table: str
    trash: str
    label: str
    to_api: Callable[[dict], dict]
    # the table's UNIQUE ... ON CONFLICT REPLACE key: a restore must never replace a live row through it
    unique: tuple[str, ...] = ()


# Deleted rows wait in <kind>_trash (raw row as JSON, original id) for TRASH_KEEP_DAYS before being purged
_TRASH_KINDS = {
    "booking": _TrashKind("bookings", "booking_trash", "booking", _booking_row_to_api),
    "vessel": _TrashKind("vessel_schedules", "vessel_trash", "vessel schedule", dict,
                         ("collection_id", "site_id", "vessel_name", "in_out_voyage")),
    "container": _TrashKind("containers", "container_trash", "container", _enrich_container_row,
                            ("collection_id", "containerno", "event_time", "event_type")),
}


def _create_trash_tables(conn: sqlite3.Connection):
    for k in _TRASH_KINDS.values():
        conn.execute(f"""
            CREATE TABLE IF NOT EXISTS {k.trash} (
                id INTEGER PRIMARY KEY,
                collection_id INTEGER NOT NULL,
                data TEXT NOT NULL,
                deleted_at TEXT NOT NULL,
                FOREIGN KEY (collection_id) REFERENCES collections (id) ON DELETE CASCADE
            );
        """)
        conn.execute(f"CREATE INDEX IF NOT EXISTS idx_{k.trash}_col_deleted ON {k.trash}(collection_id, deleted_at);")
        _purge_trash(conn, k)


def _trash_cutoff() -> str:
    return (datetime.now(VN_TZ) - timedelta(days=TRASH_KEEP_DAYS)).strftime("%Y-%m-%d %H:%M:%S")


def _purge_trash(conn: sqlite3.Connection, k: _TrashKind) -> int:
    cur = conn.execute(f"DELETE FROM {k.trash} WHERE deleted_at < ?;", (_trash_cutoff(),))
    return max(cur.rowcount, 0)


def purge_expired_trash() -> int:
    """Permanently delete bookings, vessel schedules, containers, trucks and drivers in the trash longer than
    TRASH_KEEP_DAYS."""
    total = 0
    with get_connection() as conn:
        for k in _TRASH_KINDS.values():
            removed = _purge_trash(conn, k)
            if removed:
                logger.info(f"Purged {removed} {k.label}(s) from the trash after {TRASH_KEEP_DAYS} days")
            total += removed
    try:
        from backend.app.core.fleet import purge_expired_trash as purge_fleet_trash
        total += purge_fleet_trash()
    except Exception:
        logger.exception("Could not purge the fleet trash")
    try:
        from backend.app.core.fuel import purge_expired_trash as purge_fuel_trash
        total += purge_fuel_trash()
    except Exception:
        logger.exception("Could not purge the fuel trash")
    return total


purge_expired_booking_trash = purge_expired_trash


def _move_to_trash(conn: sqlite3.Connection, kind: str, where: str, params: tuple) -> int:
    """Move the matching rows into the kind's trash table (same transaction) instead of losing them."""
    k = _TRASH_KINDS[kind]
    rows = _select_dicts(conn, f"SELECT * FROM {k.table} WHERE {where};", params)
    if not rows:
        return 0
    now = _now_str()
    conn.executemany(
        f"INSERT OR REPLACE INTO {k.trash} (id, collection_id, data, deleted_at) VALUES (?, ?, ?, ?);",
        [(r["id"], r["collection_id"], json.dumps(r, ensure_ascii=False), now) for r in rows])
    cur = conn.execute(f"DELETE FROM {k.table} WHERE {where};", params)
    return max(cur.rowcount, 0)


def _trash_by_ids(kind: str, ids: list[int]) -> int:
    clean = _clean_ids(ids)
    if not clean:
        return 0
    deleted = 0
    with get_connection() as conn:
        for chunk in _chunks(clean):
            placeholders = ",".join(["?"] * len(chunk))
            deleted += _move_to_trash(conn, kind, f"id IN ({placeholders})", tuple(chunk))
    return deleted


def _trash_collection(kind: str, col_id: int) -> int:
    with get_connection() as conn:
        return _move_to_trash(conn, kind, "collection_id = ?", (col_id,))


_TRASH_ORDER = "ORDER BY deleted_at DESC, id DESC"


def get_trash_page(kind: str, col_id: int, limit: int = PAGE_DEFAULT_LIMIT, offset: int = 0) -> dict:
    """One page of a collection's trashed rows, most recently deleted first, with when they will be purged."""
    k = _TRASH_KINDS[kind]
    limit, offset = _page_bounds(limit, offset)
    with get_connection() as conn:
        _purge_trash(conn, k)
        total = conn.execute(f"SELECT COUNT(*) FROM {k.trash} WHERE collection_id = ?;", (col_id,)).fetchone()[0]
        rows = _select_dicts(conn, f"SELECT id, data, deleted_at FROM {k.trash} WHERE collection_id = ? "
                                   f"{_TRASH_ORDER} LIMIT ? OFFSET ?;", (col_id, limit, offset))
    now = datetime.now(VN_TZ)
    items = []
    for r in rows:
        try:
            item = k.to_api({**json.loads(r["data"]), "id": r["id"]})
        except (ValueError, KeyError, TypeError):
            logger.warning(f"Unreadable trashed {k.label} id={r['id']}")
            continue
        try:
            deleted = datetime.strptime(r["deleted_at"], "%Y-%m-%d %H:%M:%S").replace(tzinfo=VN_TZ)
            purge_at = deleted + timedelta(days=TRASH_KEEP_DAYS)
            days_left = max(0, math.ceil((purge_at - now).total_seconds() / 86400))
        except ValueError:
            purge_at, days_left = None, TRASH_KEEP_DAYS
        item["deleted_at"] = r["deleted_at"]
        item["purge_at"] = purge_at.strftime("%Y-%m-%d %H:%M:%S") if purge_at else ""
        item["days_left"] = days_left
        items.append(item)
    return {"items": items, "total": total}


def get_trash_ids(kind: str, col_id: int) -> list[int]:
    k = _TRASH_KINDS[kind]
    with get_connection() as conn:
        _purge_trash(conn, k)
        return [r[0] for r in conn.execute(f"SELECT id FROM {k.trash} WHERE collection_id = ? {_TRASH_ORDER};",
                                           (col_id,)).fetchall()]


def count_trash(kind: str, col_id: int) -> int:
    with get_connection() as conn:
        return conn.execute(f"SELECT COUNT(*) FROM {_TRASH_KINDS[kind].trash} WHERE collection_id = ? AND deleted_at >= ?;",
                            (col_id, _trash_cutoff())).fetchone()[0]


def delete_trashed(kind: str, ids: list[int]) -> int:
    """Permanently delete rows from the trash without waiting for TRASH_KEEP_DAYS."""
    return _delete_by_ids(_TRASH_KINDS[kind].trash, ids)


def restore_trashed(kind: str, ids: list[int]) -> dict:
    """Put trashed rows back where they were (same id, collection, queried / added time, note).

    A vessel schedule or container event that was looked up again while its old copy sat in the trash is
    newer than that copy: the live row is kept and the trashed copy dropped ("superseded")."""
    k = _TRASH_KINDS[kind]
    clean = _clean_ids(ids)
    restored = superseded = 0
    if not clean:
        return {"restored": 0, "superseded": 0}
    collections: set[int] = set()
    with get_connection() as conn:
        columns = {row[1] for row in conn.execute(f"PRAGMA table_info({k.table});").fetchall()}
        for chunk in _chunks(clean):
            placeholders = ",".join(["?"] * len(chunk))
            # newest deletion first: of two trashed copies of one vessel/voyage, the later one wins
            rows = _select_dicts(conn, f"SELECT id, collection_id, data FROM {k.trash} WHERE id IN ({placeholders}) "
                                       f"{_TRASH_ORDER};", tuple(chunk))
            for r in rows:
                try:
                    data = json.loads(r["data"])
                except ValueError:
                    logger.warning(f"Unreadable trashed {k.label} id={r['id']}, left in the trash")
                    continue
                data = {c: v for c, v in data.items() if c in columns}
                data["collection_id"] = r["collection_id"]
                data["id"] = r["id"]
                conn.execute(f"DELETE FROM {k.trash} WHERE id = ?;", (r["id"],))
                if k.unique and conn.execute(
                        f"SELECT 1 FROM {k.table} WHERE {' AND '.join(f'{c} IS ?' for c in k.unique)};",
                        tuple(data.get(c) for c in k.unique)).fetchone():
                    superseded += 1
                    continue
                if conn.execute(f"SELECT 1 FROM {k.table} WHERE id = ?;", (r["id"],)).fetchone():
                    data.pop("id")  # ids are never reused, but never overwrite a live row either
                cols = list(data)
                conn.execute(f"INSERT INTO {k.table} ({', '.join(cols)}) VALUES ({', '.join('?' * len(cols))});",
                             tuple(data[c] for c in cols))
                collections.add(r["collection_id"])
                restored += 1
        if kind in ("booking", "vessel"):
            for col_id in collections:
                # bookings take their cut-off from the collection's vessel schedules
                _sync_booking_eport_cutoffs(conn, col_id)
    return {"restored": restored, "superseded": superseded}


def delete_booking(booking_id: int):
    _trash_by_ids("booking", [booking_id])


def delete_bookings_batch(booking_ids: list[int]) -> int:
    return _trash_by_ids("booking", booking_ids)


def clear_bookings(col_id: int) -> int:
    return _trash_collection("booking", col_id)


def get_booking_trash(col_id: int, limit: int = PAGE_DEFAULT_LIMIT, offset: int = 0) -> dict:
    return get_trash_page("booking", col_id, limit, offset)


def get_booking_trash_ids(col_id: int) -> list[int]:
    return get_trash_ids("booking", col_id)


def delete_trashed_bookings(booking_ids: list[int]) -> int:
    return delete_trashed("booking", booking_ids)


def count_booking_trash(col_id: int) -> int:
    return count_trash("booking", col_id)


def restore_bookings(booking_ids: list[int]) -> int:
    return restore_trashed("booking", booking_ids)["restored"]


# ---------------------------------------------------------------------------
# Backup / restore
# ---------------------------------------------------------------------------
def _strip_keys(rows: list[dict], keys=("id", "collection_id")) -> list[dict]:
    for r in rows:
        for k in keys:
            r.pop(k, None)
    return rows


def _select_dicts(conn: sqlite3.Connection, sql: str, params: tuple = ()) -> list[dict]:
    conn.row_factory = sqlite3.Row
    return [dict(row) for row in conn.execute(sql, params).fetchall()]


def export_backup_data() -> dict:
    collections = get_collections()
    backup_data = []

    for col in collections:
        # oldest first so a restore re-inserts them in their original order
        bookings = _strip_keys(get_bookings(col["id"], newest_first=False))
        with get_connection() as conn:
            vessels = _strip_keys(_select_dicts(
                conn, "SELECT * FROM vessel_schedules WHERE collection_id = ? ORDER BY queried_at DESC, id ASC;", (col["id"],)))
            # Raw container rows (haz keeps its original HTML so the IMDG link survives a restore)
            containers = _strip_keys(_select_dicts(
                conn, "SELECT * FROM containers WHERE collection_id = ? ORDER BY queried_at DESC, id ASC;", (col["id"],)))
            v_watchlists = _strip_keys(_select_dicts(
                conn, "SELECT * FROM vessel_watchlists WHERE collection_id = ? ORDER BY id ASC;", (col["id"],)))
            c_watchlists = _strip_keys(_select_dicts(
                conn, "SELECT * FROM container_watchlists WHERE collection_id = ? ORDER BY id ASC;", (col["id"],)))

        backup_data.append({
            "name": col["name"],
            "created_at": col["created_at"],
            "settings": col.get("settings"),
            "bookings": bookings,
            "vessel_schedules": vessels,
            "containers": containers,
            "vessel_watchlists": v_watchlists,
            "container_watchlists": c_watchlists
        })

    color_rules = _strip_keys(get_color_rules(), keys=("id",))

    return {
        "collections": backup_data,
        "color_rules": color_rules
    }


RESTORE_MODES = ("merge", "replace")


def _insert_collection_unique(cursor: sqlite3.Cursor, name: str, created_at: str, settings) -> int:
    base_name = (name or "").strip() or "Imported Collection"
    candidate = base_name
    exists = cursor.execute("SELECT 1 FROM collections WHERE name = ?;", (candidate,)).fetchone()
    if exists:
        suffix = datetime.now(VN_TZ).strftime("%Y%m%d%H%M%S")
        candidate = f"{base_name}_imported_{suffix}"
        n = 2
        while cursor.execute("SELECT 1 FROM collections WHERE name = ?;", (candidate,)).fetchone():
            candidate = f"{base_name}_imported_{suffix}_{n}"
            n += 1
    cursor.execute(
        "INSERT INTO collections (name, created_at, settings) VALUES (?, ?, ?);",
        (candidate, created_at, settings)
    )
    return cursor.lastrowid


def _merge_collection(cursor: sqlite3.Cursor, name: str, created_at: str, settings) -> int:
    base_name = (name or "").strip() or "Imported Collection"
    row = cursor.execute("SELECT id FROM collections WHERE name = ?;", (base_name,)).fetchone()
    if not row:
        return _insert_collection_unique(cursor, base_name, created_at, settings)
    if settings is not None:
        cursor.execute("UPDATE collections SET settings = ? WHERE id = ?;", (settings, row[0]))
    return row[0]


def import_backup_data(backup_data: dict, mode: str = "merge"):
    """
    mode="merge": same-name collections are merged; on conflicts the backup row wins.
    mode="replace": all collections (with their rows) and color rules are deleted first.
    System settings are never touched. Runs in ONE transaction.
    """
    if mode not in RESTORE_MODES:
        raise ValueError(f"Invalid restore mode: {mode}")
    if not isinstance(backup_data, dict) or "collections" not in backup_data:
        raise ValueError("Invalid backup format")
    collections = backup_data.get("collections") or []
    if not isinstance(collections, list):
        raise ValueError("Invalid backup format")
    color_rules = backup_data.get("color_rules")
    has_rules = isinstance(color_rules, list) and bool(color_rules)

    now_str = _now_str()
    # Everything runs in ONE transaction: either the whole backup is restored or nothing is.
    restored_cols: list[int] = []
    with get_connection() as conn:
        cursor = conn.cursor()
        if mode == "replace":
            cursor.execute("DELETE FROM collections;")  # ON DELETE CASCADE removes rows + watchlists
            if has_rules:
                cursor.execute("DELETE FROM color_rules;")

        for col_data in collections:
            if not isinstance(col_data, dict):
                continue
            created_at = col_data.get("created_at") or now_str
            col_id = _merge_collection(cursor, col_data.get("name"), created_at, col_data.get("settings"))
            restored_cols.append(col_id)

            for b in col_data.get("bookings") or []:
                booking_no = (b.get("Booking No", b.get("booking_no")) or "").strip()
                pdf_name = b.get("Tên file PDF", b.get("pdf_name")) or ""
                if booking_no:
                    cursor.execute(
                        "DELETE FROM bookings WHERE collection_id = ? AND booking_no = ? AND COALESCE(pdf_name, '') = ?;",
                        (col_id, booking_no, pdf_name))
                _insert_booking_row(cursor, col_id, b)

            vessels = col_data.get("vessel_schedules") or []
            if vessels:
                _insert_vessel_rows(cursor, col_id, vessels, now_str, preserve_queried_at=True)

            containers = col_data.get("containers") or []
            if containers:
                _insert_container_rows(cursor, col_id, containers, now_str, preserve_queried_at=True)

            v_items = [
                ((vw.get("site_id") or "").strip(), (vw.get("vessel_name") or "").strip(), (vw.get("voyage") or "").strip())
                for vw in (col_data.get("vessel_watchlists") or []) if isinstance(vw, dict)
            ]
            cursor.executemany("""
                INSERT OR IGNORE INTO vessel_watchlists (collection_id, site_id, vessel_name, voyage)
                VALUES (?, ?, ?, ?);
            """, [(col_id, *it) for it in v_items if it[1]])

            c_items = [
                ((cw.get("site_id") or "").strip().upper(), (cw.get("container_no") or "").strip().upper(),
                 (cw.get("event_type") or "").strip().upper())
                for cw in (col_data.get("container_watchlists") or []) if isinstance(cw, dict)
            ]
            cursor.executemany("""
                INSERT OR IGNORE INTO container_watchlists (collection_id, site_id, container_no, event_type)
                VALUES (?, ?, ?, ?);
            """, [(col_id, *it) for it in c_items if it[1]])

        if has_rules:
            # Old backups may contain duplicates: the last occurrence wins (matches the UI, which
            # applies the newest rule), then INSERT OR IGNORE can't keep a stale earlier copy
            latest = {}
            for cr in color_rules:
                if isinstance(cr, dict) and cr.get("match_value") not in (None, ""):
                    key = _color_rule_key(cr)
                    latest.pop(key, None)
                    latest[key] = cr
            if mode == "merge":
                cursor.executemany(
                    "DELETE FROM color_rules WHERE target_table = ? AND column_key = ? AND match_value = ? AND match_type = ?;",
                    list(latest.keys()))
            cursor.executemany(_COLOR_RULE_INSERT_SQL, [
                _color_rule_params(cr, cr.get("created_at") or now_str) for cr in latest.values()
            ])

        # Restored bookings meet the restored vessel schedules / containers (and those already in a merged collection)
        for col_id in dict.fromkeys(restored_cols):
            _relink_collection(conn, col_id)


# ---------------------------------------------------------------------------
# Vessel schedules
# ---------------------------------------------------------------------------
def _insert_vessel_rows(cursor: sqlite3.Cursor, col_id: int, schedules: list[dict], queried_at: str,
                        preserve_queried_at: bool = False) -> list[int]:
    inserted_ids = []
    for s in schedules:
        row_queried_at = (s.get("queried_at") or queried_at) if preserve_queried_at else queried_at
        cursor.execute("""
            INSERT OR REPLACE INTO vessel_schedules (
                collection_id, site_id, agent, vessel_name, in_out_voyage, actual_berth_time,
                actual_departure_time, closing_time, closing_time_icd, in_gate,
                open_ts, reefer_open_ts, oog_open_ts, haz_open_ts, remarks, queried_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?);
        """, (
            col_id,
            s.get("SITE_ID", s.get("site_id", "")),
            s.get("AGENT", s.get("agent", "")),
            s.get("VESSELNAME", s.get("vessel_name", "")),
            s.get("IN_OUT_VOYAGE", s.get("in_out_voyage", "")),
            s.get("ACTUAL_BERTH_TIME", s.get("actual_berth_time", "")),
            s.get("ACTUAL_DEPATURE_TIME", s.get("actual_departure_time", "")),
            s.get("CLOSING_TIME", s.get("closing_time", "")),
            s.get("CLOSING_TIME_ICD", s.get("closing_time_icd", "")),
            s.get("IN_GATE", s.get("in_gate", "")),
            s.get("OPEN_TS", s.get("open_ts", "")),
            s.get("REEFER_OPEN_TS", s.get("reefer_open_ts", "")),
            s.get("OOG_OPEN_TS", s.get("oog_open_ts", "")),
            s.get("HAZ_OPEN_TS", s.get("haz_open_ts", "")),
            s.get("REMARKS", s.get("remarks", "")),
            row_queried_at
        ))
        if cursor.lastrowid:
            inserted_ids.append(cursor.lastrowid)
    return inserted_ids


def insert_vessel_schedules(col_id: int, schedules: list[dict], source: str = "manual") -> list[int]:
    """Stores ePort schedules. `source` ("manual" | "auto_sync") only labels the change notifications."""
    enabled = get_notification_settings()["kinds"]
    with get_connection() as conn:
        # compare with what is stored BEFORE INSERT OR REPLACE overwrites it
        changes = _safely(_detect_vessel_changes, conn, col_id, schedules, enabled)
        ids = _insert_vessel_rows(conn.cursor(), col_id, schedules, _now_str())
        # every live ePort lookup / resync / auto-sync ends here: refresh the bookings' cut-off from it
        _sync_booking_eport_cutoffs(conn, col_id)
        _bump_booking_links_seq(conn)
        _safely(_record_notifications, conn, col_id, changes or [], source)
        return ids


_VESSEL_ORDER = "ORDER BY queried_at DESC, id ASC"
VESSEL_SEARCH_COLUMNS = {
    "site_id", "agent", "vessel_name", "in_out_voyage", "actual_berth_time",
    "actual_departure_time", "closing_time", "closing_time_icd", "in_gate",
    "open_ts", "reefer_open_ts", "oog_open_ts", "haz_open_ts", "remarks", "queried_at"
}


def _vessel_where(col_id: int, search_query: str = None, search_field: str = None) -> tuple[str, list]:
    where = "collection_id = ?"
    params: list = [col_id]
    if search_query:
        q = f"%{search_query}%"
        if search_field and search_field != "all" and search_field in VESSEL_SEARCH_COLUMNS:
            where += f" AND {search_field} LIKE ?"
            params.append(q)
        else:
            where += (" AND (site_id LIKE ? OR agent LIKE ? OR vessel_name LIKE ? OR in_out_voyage LIKE ? "
                      "OR remarks LIKE ? OR closing_time LIKE ? OR in_gate LIKE ?)")
            params.extend([q] * 7)
    return where, params


def get_vessel_schedules(col_id: int, search_query: str = None, search_field: str = None) -> list[dict]:
    where, params = _vessel_where(col_id, search_query, search_field)
    with get_connection() as conn:
        return _select_dicts(conn, f"SELECT * FROM vessel_schedules WHERE {where} {_VESSEL_ORDER};", tuple(params))


def _vessel_order(sort_by: str = None, sort_dir: str = None) -> str:
    if sort_by not in VESSEL_SEARCH_COLUMNS:
        return _VESSEL_ORDER
    return _sort_order(sort_by, sort_dir, "queried_at DESC, id ASC")


def get_vessel_schedules_page(col_id: int, limit: int = PAGE_DEFAULT_LIMIT, offset: int = 0,
                              search_query: str = None, search_field: str = None,
                              sort_by: str = None, sort_dir: str = None) -> dict:
    limit, offset = _page_bounds(limit, offset)
    where, params = _vessel_where(col_id, search_query, search_field)
    order = _vessel_order(sort_by, sort_dir)
    with get_connection() as conn:
        total = conn.execute(f"SELECT COUNT(*) FROM vessel_schedules WHERE {where};", tuple(params)).fetchone()[0]
        items = _select_dicts(
            conn, f"SELECT * FROM vessel_schedules WHERE {where} {order} LIMIT ? OFFSET ?;",
            (*params, limit, offset))
    return {"items": items, "total": total}


CLOSING_SOON_HOURS = 24


def get_vessel_calendar(col_id: int, date_from: str, date_to: str, search_query: str = None,
                        search_field: str = None, now: datetime | None = None) -> dict:
    """Vessel schedules whose closing time (cắt máng) falls between two days (inclusive, 'YYYY-MM-DD'),
    earliest first. Each item adds "calendar_deadline" ('YYYY-MM-DD HH:MM'), "closing_estimated" (ePort's
    time is still an estimate), "closing_state" ('closed' | 'soon' | 'open'), and the collection's bookings
    on that vessel + voyage: "booking_count" and "booking_open_count" (not gated in / done / cancelled yet).
    `undated` counts the matching schedules without a readable closing time."""
    where, params = _vessel_where(col_id, search_query, search_field)
    day = "substr(sort_key(closing_time), 1, 9)"
    with get_connection() as conn:
        rows = _select_dicts(
            conn, f"SELECT * FROM vessel_schedules WHERE {where} AND {day} BETWEEN ? AND ? "
                  f"ORDER BY sort_key(closing_time), id;",
            (*params, _calendar_day_key(date_from), _calendar_day_key(date_to)))
        undated = conn.execute(
            f"SELECT COUNT(*) FROM vessel_schedules WHERE {where} AND sort_key(closing_time) NOT LIKE '1%';",
            tuple(params)).fetchone()[0]
        bookings = conn.execute(
            f"SELECT vessel, {_STATUS_EXPR} FROM bookings WHERE collection_id = ? "
            "AND TRIM(COALESCE(vessel, '')) NOT IN ('', 'null');", (col_id,)).fetchall() if rows else []
    now = now or datetime.now(VN_TZ)
    items = []
    for r in rows:
        deadline = _cutoff_deadline(r.get("closing_time"))
        if deadline is None:
            continue
        hours_left = (deadline - now).total_seconds() / 3600
        mine = [status for vessel, status in bookings if text_matches_schedule(vessel, r)]
        items.append({
            **r,
            "calendar_deadline": deadline.strftime("%Y-%m-%d %H:%M"),
            "closing_estimated": "EST" in str(r.get("closing_time") or "").upper(),
            "closing_state": "closed" if hours_left < 0 else "soon" if hours_left <= CLOSING_SOON_HOURS else "open",
            "booking_count": len(mine),
            "booking_open_count": sum(1 for status in mine if status in _BOOKING_OPEN_STATUSES),
        })
    return {"items": items, "undated": undated}


def get_booking_links(booking_id: int) -> dict | None:
    """The ePort vessel schedules and containers of one booking, or None when there is no such booking.

    "vessels": the collection's schedules naming the booking's vessel + voyage (same strict match as the
    ePort cut-off; one per port site). "containers": one row per container whose BILL_BOOK is the booking
    number, its latest event first, with "gated_in" when any of its events is the export gate-in that moves
    the booking to "gated_in". "gated_in" / "qty": how many are gated in, out of the booking's Q'ty.
    """
    with get_connection() as conn:
        found = _select_dicts(conn, "SELECT collection_id, booking_no, vessel, qty FROM bookings WHERE id = ?;",
                              (booking_id,))
        if not found:
            return None
        b = found[0]
        col_id, booking_no, vessel = b["collection_id"], _s(b.get("booking_no")), _s(b.get("vessel"))
        vessels = []
        if vessel and vessel.lower() != "null":
            schedules = _select_dicts(conn, "SELECT * FROM vessel_schedules WHERE collection_id = ? "
                                            "ORDER BY site_id, id;", (col_id,))
            vessels = [s for s in schedules if text_matches_schedule(vessel, s)]
        events = []
        if booking_no and booking_no.lower() != "null":
            events = _select_dicts(
                conn, f"SELECT c.*, {_gated_in_sql('c')} AS gate_event FROM containers c "
                      "WHERE c.collection_id = ? AND UPPER(TRIM(c.bill_book)) = UPPER(?) "
                      "ORDER BY sort_key(c.event_time) DESC, c.id DESC;", (col_id, booking_no))
    containers: dict[str, dict] = {}
    for e in events:
        gated = bool(e.pop("gate_event"))
        latest = containers.get(e["containerno"])
        if latest is None:
            containers[e["containerno"]] = {**_enrich_container_row(e), "gated_in": gated}
        elif gated:
            latest["gated_in"] = True
    rows = sorted(containers.values(), key=lambda c: c["containerno"])
    m = _QTY_NUMBER.search(_s(b.get("qty")))
    return {
        "vessels": [{**s, "closing_estimated": "EST" in str(s.get("closing_time") or "").upper()} for s in vessels],
        "containers": rows,
        "gated_in": sum(1 for c in rows if c["gated_in"]),
        "qty": int(m.group()) if m else None,
    }


def get_vessel_schedule_ids(col_id: int, search_query: str = None, search_field: str = None,
                            sort_by: str = None, sort_dir: str = None) -> list[int]:
    where, params = _vessel_where(col_id, search_query, search_field)
    with get_connection() as conn:
        return [r[0] for r in conn.execute(
            f"SELECT id FROM vessel_schedules WHERE {where} {_vessel_order(sort_by, sort_dir)};",
            tuple(params)).fetchall()]


def get_vessel_schedules_by_ids(ids: list[int]) -> list[dict]:
    clean = _clean_ids(ids)
    if not clean:
        return []
    rows = []
    with get_connection() as conn:
        for chunk in _chunks(clean):
            placeholders = ",".join(["?"] * len(chunk))
            rows.extend(_select_dicts(conn, f"SELECT * FROM vessel_schedules WHERE id IN ({placeholders});", tuple(chunk)))
    rows.sort(key=lambda r: (r.get("queried_at") or "", -r["id"]), reverse=True)
    return rows


def delete_vessel_schedule(schedule_id: int):
    _trash_by_ids("vessel", [schedule_id])


def delete_vessel_schedules_batch(schedule_ids: list[int]) -> int:
    return _trash_by_ids("vessel", schedule_ids)


def clear_vessel_schedules(col_id: int) -> int:
    return _trash_collection("vessel", col_id)


# ---------------------------------------------------------------------------
# Vessel watchlists
# ---------------------------------------------------------------------------
def get_watchlist(col_id: int) -> list[dict]:
    with get_connection() as conn:
        return _select_dicts(conn, "SELECT * FROM vessel_watchlists WHERE collection_id = ? ORDER BY id ASC;", (col_id,))


def get_all_watchlists() -> list[dict]:
    with get_connection() as conn:
        return _select_dicts(conn, "SELECT * FROM vessel_watchlists ORDER BY id ASC;")


def add_to_watchlist(col_id: int, site_id: str, vessel_name: str, voyage: str):
    with get_connection() as conn:
        conn.execute("""
            INSERT OR IGNORE INTO vessel_watchlists (collection_id, site_id, vessel_name, voyage)
            VALUES (?, ?, ?, ?);
        """, (col_id, (site_id or "").strip(), (vessel_name or "").strip(), (voyage or "").strip()))


def add_vessel_watchlist_batch(col_id: int, items: list[dict]) -> int:
    rows = []
    for it in items or []:
        if not isinstance(it, dict):
            continue
        vessel_name = (it.get("vessel_name") or "").strip()
        if not vessel_name:
            continue
        rows.append((col_id, (it.get("site_id") or "").strip(), vessel_name, (it.get("voyage") or "").strip()))
    if not rows:
        return 0
    with get_connection() as conn:
        before = conn.total_changes
        conn.executemany("""
            INSERT OR IGNORE INTO vessel_watchlists (collection_id, site_id, vessel_name, voyage)
            VALUES (?, ?, ?, ?);
        """, rows)
        return conn.total_changes - before


def remove_from_watchlist(watchlist_id: int):
    with get_connection() as conn:
        conn.execute("DELETE FROM vessel_watchlists WHERE id = ?;", (watchlist_id,))


def remove_vessel_watchlist_batch(watchlist_ids: list[int]) -> int:
    return _delete_by_ids("vessel_watchlists", watchlist_ids)


def _delete_by_ids(table: str, ids: list[int]) -> int:
    clean = _clean_ids(ids)
    if not clean:
        return 0
    deleted = 0
    with get_connection() as conn:
        for chunk in _chunks(clean):
            placeholders = ",".join(["?"] * len(chunk))
            cur = conn.execute(f"DELETE FROM {table} WHERE id IN ({placeholders});", tuple(chunk))
            deleted += max(cur.rowcount, 0)
    return deleted


_WATCHLIST_TABLES = {"vessel": "vessel_watchlists", "container": "container_watchlists"}
_SYNC_STATUSES = {"ok", "not_found", "error"}


def update_watchlist_sync_status(kind: str, watchlist_id: int, status: str, message: str = "") -> None:
    table = _WATCHLIST_TABLES.get(kind)
    if not table:
        raise ValueError(f"Invalid watchlist kind: {kind}")
    if status not in _SYNC_STATUSES:
        raise ValueError(f"Invalid sync status: {status}")
    with get_connection() as conn:
        conn.execute(
            f"UPDATE {table} SET last_sync_at = ?, last_sync_status = ?, last_sync_message = ? WHERE id = ?;",
            (_now_str(), status, (message or "")[:1000], watchlist_id)
        )


# ---------------------------------------------------------------------------
# Containers
# ---------------------------------------------------------------------------
def _s(val, default=""):
    if val is None:
        return default
    return str(val).strip()


def _f(val, default=0.0):
    if val is None or val == "" or val == "null":
        return default
    try:
        return float(val)
    except (ValueError, TypeError):
        return default


def _i(val, default=None):
    if val is None or val == "" or val == "null":
        return default
    try:
        return int(val)
    except (ValueError, TypeError):
        return default


def _insert_container_rows(cursor: sqlite3.Cursor, col_id: int, containers: list[dict], queried_at: str,
                           preserve_queried_at: bool = False) -> list[int]:
    inserted_ids = []
    for c in containers:
        site_val = _s(c.get("SITE", c.get("site_id", ""))).upper()
        cont_val = _s(c.get("CONTAINERNO", c.get("containerno", ""))).upper()
        if not cont_val:
            continue
        row_queried_at = (c.get("queried_at") or queried_at) if preserve_queried_at else queried_at
        bill_book = _s(c.get("BILL_BOOK", c.get("bill_book", "")))
        if not bill_book:
            # A port answering without the booking number (SP-ITC's container search) must not wipe the one this
            # same event row already has (from SP-ITC's booking search): it is what links it to the booking
            kept = cursor.execute(
                "SELECT bill_book FROM containers WHERE collection_id = ? AND containerno = ? AND event_time = ? "
                "AND event_type = ? AND TRIM(COALESCE(bill_book, '')) != '' LIMIT 1;",
                (col_id, cont_val, _s(c.get("EVENT_TIME", c.get("event_time", ""))),
                 _s(c.get("EVENT_TYPE", c.get("event_type", ""))))).fetchone()
            if kept:
                bill_book = kept[0]
        vessel_cutoff = _s(c.get("VESSEL_CUTOFF", c.get("vessel_cutoff", "")))
        if not vessel_cutoff and _s(c.get("LOAD_TO_VESSEL", c.get("load_to_vessel", ""))):
            # SP-ITC's schedule could not be read this time: keep the cut-off found for the same vessel before
            kept = cursor.execute(
                "SELECT vessel_cutoff FROM containers WHERE collection_id = ? AND containerno = ? AND load_to_vessel = ? "
                "AND TRIM(COALESCE(vessel_cutoff, '')) != '' ORDER BY queried_at DESC LIMIT 1;",
                (col_id, cont_val, _s(c.get("LOAD_TO_VESSEL", c.get("load_to_vessel", ""))))).fetchone()
            if kept:
                vessel_cutoff = kept[0]

        cursor.execute("""
            INSERT OR REPLACE INTO containers (
                collection_id, site_id, containerno, event_time, event_type, in_yard, fel, iso,
                gross, container_gross, tare_wt, manifest_wt, gate_wt, gate_gross_wt, certified_weight,
                vgm, category, cust, location, stack, temp, haz, load_to_vessel, pod_destination,
                truck_vessel, trans_in, trans_out, cont_in_ts, cont_out_ts, line_oper, im_exp,
                bill_book, cust_approval_date, note, item_seal_no, custom_clearance_status,
                infras_fee_status, item_key, queried_at, vessel_cutoff
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?);
        """, (
            col_id,
            site_val,
            cont_val,
            _s(c.get("EVENT_TIME", c.get("event_time", ""))),
            _s(c.get("EVENT_TYPE", c.get("event_type", ""))),
            _s(c.get("IN_YARD", c.get("in_yard", ""))),
            _s(c.get("FEL", c.get("fel", ""))),
            _s(c.get("ISO", c.get("iso", ""))),
            _f(c.get("GROSS", c.get("gross", 0.0))),
            _f(c.get("CONTAINER_GROSS", c.get("container_gross", 0.0))),
            _f(c.get("TARE_WT", c.get("tare_wt", 0.0))),
            _f(c.get("MANIFEST_WT", c.get("manifest_wt", 0.0))),
            _f(c.get("GATE_WT", c.get("gate_wt", 0.0))),
            _f(c.get("GATE_GROSS_WT", c.get("gate_gross_wt", 0.0))),
            _f(c.get("CERTIFIED_WEIGHT", c.get("certified_weight", 0.0))),
            _s(c.get("VGM", c.get("vgm", ""))),
            _s(c.get("CATEGORY", c.get("category", ""))),
            _s(c.get("CUST", c.get("cust", ""))),
            _s(c.get("LOCATION", c.get("location", ""))),
            _s(c.get("STACK", c.get("stack", ""))),
            _s(c.get("TEMP", c.get("temp", ""))),
            _s(c.get("HAZ", c.get("haz", ""))),
            _s(c.get("LOAD_TO_VESSEL", c.get("load_to_vessel", ""))),
            _s(c.get("POD_DESTINATION", c.get("pod_destination", ""))),
            _s(c.get("TRUCK_VESSEL", c.get("truck_vessel", ""))),
            _s(c.get("TRANS_IN", c.get("trans_in", ""))),
            _s(c.get("TRANS_OUT", c.get("trans_out", ""))),
            _s(c.get("CONT_IN_TS", c.get("cont_in_ts", ""))),
            _s(c.get("CONT_OUT_TS", c.get("cont_out_ts", ""))),
            _s(c.get("LINE_OPER", c.get("line_oper", ""))),
            _s(c.get("IM_EXP", c.get("im_exp", ""))),
            bill_book,
            _s(c.get("CUST_APPROVAL_DATE", c.get("cust_approval_date", ""))),
            _s(c.get("NOTE", c.get("note", ""))),
            _s(c.get("ITEM_SEAL_NO", c.get("item_seal_no", ""))),
            _s(c.get("CUSTOM_CLEARANCE_STATUS", c.get("custom_clearance_status", ""))),
            _s(c.get("INFRAS_FEE_STATUS", c.get("infras_fee_status", ""))),
            _i(c.get("ITEM_KEY", c.get("item_key", None))),
            row_queried_at,
            vessel_cutoff,
        ))
        if cursor.lastrowid:
            inserted_ids.append(cursor.lastrowid)
    return inserted_ids


def insert_containers(col_id: int, containers: list[dict], source: str = "manual") -> list[int]:
    """Stores ePort container events. `source` ("manual" | "auto_sync") only labels the change notifications."""
    enabled = get_notification_settings()["kinds"]
    with get_connection() as conn:
        changes = _safely(_detect_container_changes, conn, col_id, containers, enabled)
        ids = _insert_container_rows(conn.cursor(), col_id, containers, _now_str())
        _safely(_record_notifications, conn, col_id, changes or [], source)
        _safely(_sync_booking_gate_status, conn, col_id)
        # open booking screens show the containers of their booking (and "gated_in") without changing tabs
        _bump_booking_links_seq(conn)
        return ids


CONTAINER_SEARCH_COLUMNS = {
    "site_id", "containerno", "event_time", "event_type", "in_yard", "fel", "iso", "gross",
    "container_gross", "tare_wt", "manifest_wt", "gate_wt", "gate_gross_wt", "certified_weight",
    "vgm", "category", "cust", "location", "stack", "temp", "haz", "load_to_vessel", "pod_destination",
    "truck_vessel", "trans_in", "trans_out", "cont_in_ts", "cont_out_ts", "line_oper", "im_exp",
    "bill_book", "cust_approval_date", "note", "item_seal_no", "custom_clearance_status",
    "infras_fee_status", "item_key", "queried_at", "customs_status", "vessel_cutoff"
}


_CONTAINER_ORDER = "ORDER BY queried_at DESC, id ASC"


def _container_where(col_id: int, search_query: str = None, search_field: str = None,
                     event_type: str = None, line_opers: list[str] = None) -> tuple[str, list]:
    where, params = _values_filter("line_oper", line_opers)
    where = "collection_id = ?" + where
    params: list = [col_id, *params]
    if search_query:
        q = f"%{search_query}%"
        if search_field and search_field != "all" and search_field in CONTAINER_SEARCH_COLUMNS:
            expr = CUSTOMS_STATUS_SQL if search_field == "customs_status" else search_field
            where += f" AND {expr} LIKE ?"
            params.append(q)
        else:
            where += f""" AND (
                site_id LIKE ? OR containerno LIKE ? OR event_type LIKE ? OR
                location LIKE ? OR truck_vessel LIKE ? OR line_oper LIKE ? OR
                im_exp LIKE ? OR bill_book LIKE ? OR note LIKE ? OR item_seal_no LIKE ? OR
                custom_clearance_status LIKE ? OR infras_fee_status LIKE ? OR pod_destination LIKE ? OR
                {CUSTOMS_STATUS_SQL} LIKE ?
            )"""
            params.extend([q] * 14)
    ev = (event_type or "").strip().upper()
    if ev and ev != "ALL":
        where += " AND UPPER(TRIM(COALESCE(event_type, ''))) = ?"
        params.append(ev)
    return where, params


def get_containers(col_id: int, search_query: str = None, search_field: str = None) -> list[dict]:
    where, params = _container_where(col_id, search_query, search_field)
    with get_connection() as conn:
        rows = _select_dicts(conn, f"SELECT * FROM containers WHERE {where} {_CONTAINER_ORDER};", tuple(params))
    return [_enrich_container_row(r) for r in rows]


def _container_order(sort_by: str = None, sort_dir: str = None) -> str:
    if sort_by == "gate_open_ts":   # computed when shown: it follows the cut-off it is worked out from
        sort_by = "vessel_cutoff"
    if sort_by not in CONTAINER_SEARCH_COLUMNS:
        return _CONTAINER_ORDER
    col = CUSTOMS_STATUS_SQL if sort_by == "customs_status" else sort_by
    return _sort_order(col, sort_dir, "queried_at DESC, id ASC")


def get_containers_page(col_id: int, limit: int = PAGE_DEFAULT_LIMIT, offset: int = 0, search_query: str = None,
                        search_field: str = None, event_type: str = None,
                        sort_by: str = None, sort_dir: str = None, line_opers: list[str] = None) -> dict:
    limit, offset = _page_bounds(limit, offset)
    # event type counts follow every other filter, so the event tabs show what each would list
    base_where, base_params = _container_where(col_id, search_query, search_field, None, line_opers)
    where, params = _container_where(col_id, search_query, search_field, event_type, line_opers)
    with get_connection() as conn:
        total = conn.execute(f"SELECT COUNT(*) FROM containers WHERE {where};", tuple(params)).fetchone()[0]
        counts = {
            ev: n for ev, n in conn.execute(
                f"SELECT UPPER(TRIM(COALESCE(event_type, ''))) AS ev, COUNT(*) FROM containers "
                f"WHERE {base_where} GROUP BY ev;", tuple(base_params)
            ).fetchall()
        }
        rows = _select_dicts(
            conn, f"SELECT * FROM containers WHERE {where} {_container_order(sort_by, sort_dir)} LIMIT ? OFFSET ?;",
            (*params, limit, offset))
    return {"items": [_enrich_container_row(r) for r in rows], "total": total, "event_type_counts": counts}


def get_container_ids(col_id: int, search_query: str = None, search_field: str = None,
                      event_type: str = None, sort_by: str = None, sort_dir: str = None,
                      line_opers: list[str] = None) -> list[int]:
    where, params = _container_where(col_id, search_query, search_field, event_type, line_opers)
    with get_connection() as conn:
        return [r[0] for r in conn.execute(
            f"SELECT id FROM containers WHERE {where} {_container_order(sort_by, sort_dir)};",
            tuple(params)).fetchall()]


def get_container_line_opers(col_id: int) -> list[dict]:
    """Line operators of a collection's containers with their counts, for the column filter."""
    return _value_counts("containers", "line_oper", col_id)


def get_containers_by_ids(ids: list[int]) -> list[dict]:
    clean = _clean_ids(ids)
    if not clean:
        return []
    rows = []
    with get_connection() as conn:
        for chunk in _chunks(clean):
            placeholders = ",".join(["?"] * len(chunk))
            rows.extend(_select_dicts(conn, f"SELECT * FROM containers WHERE id IN ({placeholders});", tuple(chunk)))
    rows.sort(key=lambda r: (r.get("queried_at") or "", -r["id"]), reverse=True)
    return [_enrich_container_row(r) for r in rows]


def delete_container(cont_id: int):
    _trash_by_ids("container", [cont_id])


def delete_containers_batch(cont_ids: list[int]) -> int:
    return _trash_by_ids("container", cont_ids)


def clear_containers(col_id: int) -> int:
    return _trash_collection("container", col_id)


# ---------------------------------------------------------------------------
# Container watchlists
# ---------------------------------------------------------------------------
def get_container_watchlist(col_id: int) -> list[dict]:
    with get_connection() as conn:
        return _select_dicts(conn, "SELECT * FROM container_watchlists WHERE collection_id = ? ORDER BY id ASC;", (col_id,))


def get_all_container_watchlists() -> list[dict]:
    with get_connection() as conn:
        return _select_dicts(conn, "SELECT * FROM container_watchlists ORDER BY id ASC;")


def add_to_container_watchlist(col_id: int, site_id: str, container_no: str, event_type: str = ""):
    with get_connection() as conn:
        conn.execute("""
            INSERT OR IGNORE INTO container_watchlists (collection_id, site_id, container_no, event_type)
            VALUES (?, ?, ?, ?);
        """, (
            col_id,
            (site_id or "").strip().upper(),
            (container_no or "").strip().upper(),
            (event_type or "").strip().upper()
        ))


def add_container_watchlist_batch(col_id: int, items: list[dict]) -> int:
    rows = []
    for it in items or []:
        if not isinstance(it, dict):
            continue
        container_no = (it.get("container_no") or "").strip().upper()
        if not container_no:
            continue
        rows.append((
            col_id,
            (it.get("site_id") or "").strip().upper(),
            container_no,
            (it.get("event_type") or "").strip().upper()
        ))
    if not rows:
        return 0
    with get_connection() as conn:
        before = conn.total_changes
        conn.executemany("""
            INSERT OR IGNORE INTO container_watchlists (collection_id, site_id, container_no, event_type)
            VALUES (?, ?, ?, ?);
        """, rows)
        return conn.total_changes - before


def remove_from_container_watchlist(watchlist_id: int):
    with get_connection() as conn:
        conn.execute("DELETE FROM container_watchlists WHERE id = ?;", (watchlist_id,))


def remove_container_watchlist_batch(watchlist_ids: list[int]) -> int:
    return _delete_by_ids("container_watchlists", watchlist_ids)


# ---------------------------------------------------------------------------
# Move / copy between collections
# ---------------------------------------------------------------------------
_ENTITY_TABLES = {"bookings": "bookings", "vessels": "vessel_schedules", "containers": "containers"}


def move_items_to_collection(entity: str, ids: list[int], target_col_id: int, copy: bool = False) -> int:
    table = _ENTITY_TABLES.get(entity)
    if not table:
        raise ValueError(f"Invalid entity: {entity}")
    clean = _clean_ids(ids)
    if not clean:
        return 0
    total = 0
    with get_connection() as conn:
        if not conn.execute("SELECT 1 FROM collections WHERE id = ?;", (target_col_id,)).fetchone():
            raise ValueError(f"Target collection {target_col_id} not found")
        cols = [row[1] for row in conn.execute(f"PRAGMA table_info({table});").fetchall()
                if row[1] not in ("id", "collection_id")]
        col_sql = ", ".join(cols)
        for chunk in _chunks(clean):
            placeholders = ",".join(["?"] * len(chunk))
            if copy:
                cur = conn.execute(f"""
                    INSERT INTO {table} (collection_id, {col_sql})
                    SELECT ?, {col_sql} FROM {table}
                    WHERE id IN ({placeholders}) AND collection_id != ?
                    ORDER BY id ASC;
                """, (target_col_id, *chunk, target_col_id))
            else:
                # vessel_schedules/containers UNIQUE ... ON CONFLICT REPLACE: a moved row replaces
                # an identical row already present in the target collection.
                cur = conn.execute(
                    f"UPDATE {table} SET collection_id = ? WHERE id IN ({placeholders}) AND collection_id != ?;",
                    (target_col_id, *chunk, target_col_id)
                )
            total += max(cur.rowcount, 0)
        # Arriving bookings meet the target's vessel schedules / containers, and arriving schedules /
        # containers meet its bookings (the source keeps what it had: a booking keeps its last known cut-off)
        if total:
            _relink_collection(conn, target_col_id)
    return total


# ---------------------------------------------------------------------------
# Change notifications
# ---------------------------------------------------------------------------
NOTIFY_SOURCE_AUTO = "auto_sync"
NOTIFY_SOURCE_MANUAL = "manual"
NOTIFY_DEDUPE_HOURS = 24
NOTIFY_KEEP_DAYS = 30
NOTIFY_KEEP_MAX = 500
NOTIFY_OS_MAX_AGE_HOURS = 1
_CONTAINER_KINDS = {cd.CONTAINER_CUSTOMS, cd.CONTAINER_INGATE, cd.CONTAINER_OUTGATE}
_VESSEL_KINDS = {k for _, k, _ in cd.VESSEL_FIELDS}


def _safely(fn, *args):
    """Change detection is a side effect: it must never stop the data itself from being saved."""
    try:
        return fn(*args)
    except Exception:
        logger.exception(f"{getattr(fn, '__name__', 'notification step')} failed")
        return None


BRIEF_TIME_DEFAULT = "07:30"
_HHMM = re.compile(r"^([01]?\d|2[0-3]):([0-5]\d)$")


def _load_kind_list(key: str):
    raw = get_system_setting(key, "")
    if not raw:
        return None
    try:
        parsed = json.loads(raw)
    except (TypeError, ValueError):
        return None
    return parsed if isinstance(parsed, list) else None


def get_notification_settings() -> dict:
    """{"kinds": set of enabled kinds (default: all), "os_enabled": bool, "brief_time": "HH:MM"}

    A kind the user has never been offered (added after their settings were saved) is on."""
    kinds = set(cd.ALL_KINDS)
    saved = _load_kind_list("notify_kinds")
    if saved is not None:
        known = set(_load_kind_list("notify_kinds_known") or cd.LEGACY_KINDS)
        kinds = {k for k in cd.ALL_KINDS if k in saved or k not in known}
    brief = get_system_setting("notify_brief_time", BRIEF_TIME_DEFAULT)
    return {"kinds": kinds, "os_enabled": get_system_setting("notify_os", "1") != "0",
            "brief_time": brief if _HHMM.match(brief or "") else BRIEF_TIME_DEFAULT}


def set_notification_settings(kinds, os_enabled: bool, brief_time: str | None = None) -> dict:
    """`brief_time` None keeps the current one."""
    clean = [k for k in cd.ALL_KINDS if k in set(kinds or [])]
    set_system_setting("notify_kinds", json.dumps(clean))
    set_system_setting("notify_kinds_known", json.dumps(list(cd.ALL_KINDS)))
    set_system_setting("notify_os", "1" if os_enabled else "0")
    if brief_time is not None:
        m = _HHMM.match(brief_time.strip())
        if not m:
            raise ValueError(f"Invalid brief time: {brief_time}")
        set_system_setting("notify_brief_time", f"{int(m.group(1)):02d}:{m.group(2)}")
    return get_notification_settings()


def _vessel_row_from_api(s: dict) -> dict:
    """The stored columns of an incoming schedule, read exactly the way _insert_vessel_rows writes them."""
    def g(upper, lower):
        return s.get(upper, s.get(lower, ""))
    return {
        "site_id": g("SITE_ID", "site_id"), "vessel_name": g("VESSELNAME", "vessel_name"),
        "in_out_voyage": g("IN_OUT_VOYAGE", "in_out_voyage"),
        "actual_berth_time": g("ACTUAL_BERTH_TIME", "actual_berth_time"),
        "actual_departure_time": g("ACTUAL_DEPATURE_TIME", "actual_departure_time"),
        "closing_time": g("CLOSING_TIME", "closing_time"), "closing_time_icd": g("CLOSING_TIME_ICD", "closing_time_icd"),
        "open_ts": g("OPEN_TS", "open_ts"),
    }


def _detect_vessel_changes(conn: sqlite3.Connection, col_id: int, schedules: list[dict], enabled) -> list[dict]:
    if not (set(enabled) & _VESSEL_KINDS) or not schedules:
        return []
    watch = _select_dicts(conn, "SELECT vessel_name, voyage FROM vessel_watchlists WHERE collection_id = ?;", (col_id,))
    bookings = conn.execute(
        "SELECT booking_no, vessel FROM bookings WHERE collection_id = ? AND COALESCE(vessel, '') != '';", (col_id,)).fetchall()
    out: list[dict] = []
    for s in schedules:
        new = _vessel_row_from_api(s)
        old_rows = _select_dicts(
            conn, "SELECT * FROM vessel_schedules WHERE collection_id = ? AND site_id = ? AND vessel_name = ? AND in_out_voyage = ?;",
            (col_id, new["site_id"], new["vessel_name"], new["in_out_voyage"]))
        if not old_rows:
            continue  # first time this vessel/voyage is seen here
        changes = cd.vessel_time_changes(old_rows[0], new, enabled)
        if not changes:
            continue
        watched = any(
            same_vessel_name(w["vessel_name"], new["vessel_name"])
            and (not (w.get("voyage") or "").strip() or is_voyage_match(w["voyage"], new["in_out_voyage"] or ""))
            for w in watch)
        affected = [b[0] for b in bookings if text_matches_schedule(b[1], new)]
        if not watched and not affected:
            continue  # neither on the watchlist nor used by any booking
        label = f"{new['vessel_name']} {new['in_out_voyage']}".strip()
        # one notification for the vessel, listing every time that changed in this lookup
        out.append({
            "kind": cd.VESSEL_SCHEDULE, "entity_key": f"{new['site_id']}|{new['vessel_name']}|{new['in_out_voyage']}",
            "changes": changes, "title": f"{label} đã đổi",
            "nav_tab": "vessel", "nav_query": new["vessel_name"],
            "detail": {"site_id": new["site_id"], "vessel": new["vessel_name"], "voyage": new["in_out_voyage"],
                       "bookings": affected[:8]},
        })
    return out


def _recent_vessel_changes(conn: sqlite3.Connection, col_id, entity_key: str, since: str) -> set[tuple[str, str]]:
    """(kind, new value) of the vessel times already reported for this vessel since `since`,
    from grouped notifications and from the one-row-per-change ones written before them."""
    seen = set()
    for kind, new_value, detail in conn.execute(
            "SELECT kind, new_value, detail FROM notifications WHERE collection_id IS ? AND entity_key = ? AND created_at >= ?;",
            (col_id, entity_key, since)).fetchall():
        if kind == cd.VESSEL_SCHEDULE:
            try:
                seen.update((c["kind"], c["new"]) for c in json.loads(detail or "{}").get("changes") or [])
            except (TypeError, ValueError, KeyError, AttributeError):
                continue
        elif kind in _VESSEL_KINDS:
            seen.add((kind, new_value))
    return seen


def _detect_container_changes(conn: sqlite3.Connection, col_id: int, containers: list[dict], enabled) -> list[dict]:
    if not (set(enabled) & _CONTAINER_KINDS) or not containers:
        return []
    # A container is followed if it is on the watchlist at all, whatever event type the watch was created for
    watched = {(w["container_no"] or "").strip().upper()
               for w in _select_dicts(conn, "SELECT container_no FROM container_watchlists WHERE collection_id = ?;", (col_id,))}
    if not watched:
        return []

    incoming: dict[str, list[dict]] = {}
    for c in containers:
        cont = _s(c.get("CONTAINERNO", c.get("containerno", ""))).upper()
        if cont in watched:
            incoming.setdefault(cont, []).append({
                "event_time": _s(c.get("EVENT_TIME", c.get("event_time", ""))),
                "event_type": _s(c.get("EVENT_TYPE", c.get("event_type", ""))),
                "cust": _s(c.get("CUST", c.get("cust", ""))),
                "custom_clearance_status": _s(c.get("CUSTOM_CLEARANCE_STATUS", c.get("custom_clearance_status", ""))),
                "site_id": _s(c.get("SITE", c.get("site_id", ""))).upper(),
            })
    if not incoming:
        return []
    existing: dict[str, list[dict]] = {}
    for chunk in _chunks(list(incoming)):
        placeholders = ",".join(["?"] * len(chunk))
        for r in _select_dicts(
                conn, "SELECT containerno, event_time, event_type, cust, custom_clearance_status FROM containers "
                      f"WHERE collection_id = ? AND containerno IN ({placeholders});", (col_id, *chunk)):
            existing.setdefault(r["containerno"], []).append(r)

    def status_of(row):
        return compute_customs_status(row.get("cust"), row.get("custom_clearance_status"))

    out: list[dict] = []
    for cont, rows in incoming.items():
        changes = cd.container_changes(existing.get(cont, []), rows, enabled, status_of,
                                       CUSTOMS_CLEARED, CUSTOMS_NOT_CLEARED)
        site = rows[0]["site_id"]
        for ch in changes:
            if ch["kind"] == cd.CONTAINER_CUSTOMS:
                title = f"Cont {cont} đã thông quan"
            elif ch["kind"] == cd.CONTAINER_INGATE:
                title = f"Cont {cont} đã INGATE"
            else:
                title = f"Cont {cont} đã OUTGATE"
            out.append({
                "kind": ch["kind"], "entity_key": f"{site}|{cont}", "old": ch["old"], "new": ch["new"], "title": title,
                "nav_tab": "container", "nav_query": cont,
                "detail": {"site_id": site, "container": cont, "event_type": ch.get("event_type", "")},
            })
    return out


def _insert_notification(conn: sqlite3.Connection, col_id, ch: dict, source: str, stamp: str) -> None:
    conn.execute(
        "INSERT INTO notifications (collection_id, kind, entity_key, title, old_value, new_value, detail, nav_tab, nav_query, "
        "source, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?);",
        (col_id, ch["kind"], ch["entity_key"], ch["title"], ch.get("old", ""), ch["new"],
         json.dumps(ch.get("detail") or {}, ensure_ascii=False), ch.get("nav_tab"), ch.get("nav_query"),
         source if source in (NOTIFY_SOURCE_AUTO, NOTIFY_SOURCE_MANUAL) else NOTIFY_SOURCE_MANUAL, stamp))


def _record_notifications(conn: sqlite3.Connection, col_id: int, changes: list[dict], source: str, now: datetime | None = None) -> int:
    """Stores the detected changes. An identical change (same collection, kind, entity and new value) seen again within
    NOTIFY_DEDUPE_HOURS is dropped, so ePort flip-flopping or repeated lookups don't repeat the alert."""
    if not changes:
        return 0
    now = now or datetime.now(VN_TZ).replace(tzinfo=None)
    stamp = now.strftime("%Y-%m-%d %H:%M:%S")
    since = (now - timedelta(hours=NOTIFY_DEDUPE_HOURS)).strftime("%Y-%m-%d %H:%M:%S")
    added, seen = 0, set()
    for ch in changes:
        if ch["kind"] == cd.VESSEL_SCHEDULE:
            # drop the times already reported for this vessel (flip-flops, repeated lookups); keep the rest together
            reported = _recent_vessel_changes(conn, col_id, ch["entity_key"], since)
            fresh = [c for c in ch["changes"] if (c["kind"], c["new"]) not in reported
                     and (c["kind"], ch["entity_key"], c["new"]) not in seen]
            if not fresh:
                continue
            seen.update((c["kind"], ch["entity_key"], c["new"]) for c in fresh)
            ch = {**ch, "old": "", "new": cd.change_lines(fresh), "detail": {**(ch.get("detail") or {}), "changes": fresh}}
            _insert_notification(conn, col_id, ch, source, stamp)
            added += 1
            continue
        ident = (ch["kind"], ch["entity_key"], ch["new"])
        if ident in seen:
            continue
        seen.add(ident)
        if conn.execute("SELECT 1 FROM notifications WHERE collection_id = ? AND kind = ? AND entity_key = ? AND new_value = ? "
                        "AND created_at >= ? LIMIT 1;", (col_id, ch["kind"], ch["entity_key"], ch["new"], since)).fetchone():
            continue
        _insert_notification(conn, col_id, ch, source, stamp)
        added += 1
    if added:
        _trim_notifications(conn, now)
    return added


def _trim_notifications(conn: sqlite3.Connection, now: datetime) -> None:
    """Keep NOTIFY_KEEP_DAYS days and at most NOTIFY_KEEP_MAX notifications (`now` naive VN time)."""
    old = (now - timedelta(days=NOTIFY_KEEP_DAYS)).strftime("%Y-%m-%d %H:%M:%S")
    conn.execute("DELETE FROM notifications WHERE created_at < ?;", (old,))
    conn.execute("DELETE FROM notifications WHERE id NOT IN (SELECT id FROM notifications ORDER BY id DESC LIMIT ?);",
                 (NOTIFY_KEEP_MAX,))


# ---------------------------------------------------------------------------
# Excel export templates
# ---------------------------------------------------------------------------
# Each table keeps its own saved export templates (the fleet tabs have six tables)
EXPORT_TABS = ("booking", "vessel", "container", "fleet_vehicle", "fleet_truck", "fleet_driver", "fleet_history", "fleet_trailer",
               "fleet_hitch", "fuel_log", "fuel_stats", "urea_log", "urea_stats")
EXPORT_NAME_MAX = 80


def _clean_export_columns(columns) -> list[dict]:
    """Ordered [{key, header, color, fill}]: fill "header" unless "column", keys unique. An unreadable colour is an
    error (ValueError), not dropped."""
    from backend.app.services.exporter import EXPORT_FILLS, normalize_export_color
    out, seen = [], set()
    for c in columns or []:
        if not isinstance(c, dict):
            continue
        key = str(c.get("key") or "").strip()
        if not key or key in seen:
            continue
        seen.add(key)
        raw_color = c.get("color")
        color = normalize_export_color(raw_color)
        if raw_color not in (None, "") and color is None:
            # never drop a colour silently: the user would see their change vanish after saving
            raise ValueError(f"Màu không hợp lệ ở cột \"{key}\": {raw_color}")
        fill = c.get("fill") if c.get("fill") in EXPORT_FILLS else "header"
        out.append({"key": key, "header": str(c.get("header") or "").strip()[:120], "color": color, "fill": fill})
    return out


def _export_template_to_api(row: dict) -> dict:
    try:
        columns = json.loads(row["columns"] or "[]")
    except (TypeError, ValueError):
        columns = []
    return {"id": row["id"], "tab": row["tab"], "name": row["name"], "filename": row["filename"] or "",
            "columns": columns, "created_at": row["created_at"], "updated_at": row["updated_at"]}


def _check_export_template(conn: sqlite3.Connection, tab: str, name: str, columns, exclude_id: int | None) -> tuple[str, list]:
    if tab not in EXPORT_TABS:
        raise ValueError("Tab không hợp lệ")
    name = " ".join(str(name or "").split())[:EXPORT_NAME_MAX]
    if not name:
        raise ValueError("Cần đặt tên cho mẫu xuất")
    clean = _clean_export_columns(columns)
    if not clean:
        raise ValueError("Mẫu xuất cần ít nhất một cột")
    # compared in Python: SQLite's LOWER() leaves Vietnamese letters as they are
    others = conn.execute("SELECT name FROM export_templates WHERE tab = ? AND id != ?;",
                          (tab, exclude_id if exclude_id is not None else -1)).fetchall()
    if any((n or "").casefold() == name.casefold() for (n,) in others):
        raise ValueError(f"Đã có mẫu xuất tên \"{name}\"")
    return name, clean


def list_export_templates(tab: str) -> list[dict]:
    with get_connection() as conn:
        rows = _select_dicts(conn, "SELECT * FROM export_templates WHERE tab = ? ORDER BY id;", (tab,))
    rows.sort(key=lambda r: ((r["name"] or "").casefold(), r["id"]))
    return [_export_template_to_api(r) for r in rows]


def create_export_template(tab: str, name: str, columns, filename: str = "") -> dict:
    now = _now_str()
    with get_connection() as conn:
        name, clean = _check_export_template(conn, tab, name, columns, None)
        cur = conn.execute(
            "INSERT INTO export_templates (tab, name, filename, columns, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?);",
            (tab, name, str(filename or "").strip()[:200], json.dumps(clean, ensure_ascii=False), now, now))
        row = _select_dicts(conn, "SELECT * FROM export_templates WHERE id = ?;", (cur.lastrowid,))[0]
    return _export_template_to_api(row)


def update_export_template(template_id: int, name: str, columns, filename: str = "") -> dict | None:
    with get_connection() as conn:
        current = conn.execute("SELECT tab FROM export_templates WHERE id = ?;", (template_id,)).fetchone()
        if not current:
            return None
        name, clean = _check_export_template(conn, current[0], name, columns, template_id)
        conn.execute("UPDATE export_templates SET name = ?, filename = ?, columns = ?, updated_at = ? WHERE id = ?;",
                     (name, str(filename or "").strip()[:200], json.dumps(clean, ensure_ascii=False), _now_str(),
                      template_id))
        row = _select_dicts(conn, "SELECT * FROM export_templates WHERE id = ?;", (template_id,))[0]
    return _export_template_to_api(row)


def delete_export_template(template_id: int) -> bool:
    with get_connection() as conn:
        cur = conn.execute("DELETE FROM export_templates WHERE id = ?;", (template_id,))
        return cur.rowcount > 0


# ---------------------------------------------------------------------------
# Reminders: cut-off coming up, morning brief
# ---------------------------------------------------------------------------
CUTOFF_REMINDER_HOURS = (24, 6, 2)
BRIEF_WINDOW_HOURS = 5  # a brief missed while the app was closed still goes out this long after its time
BRIEF_LIST_LIMIT = 10


def _left_text(delta: timedelta) -> str:
    minutes = max(0, int(delta.total_seconds() // 60))
    if minutes < 60:
        return f"{minutes} phút"
    hours, rest = divmod(minutes, 60)
    return f"{hours} giờ {rest} phút" if rest and hours < 6 else f"{hours} giờ"


def _open_bookings_with_deadline(conn: sqlite3.Connection, col_ids: list[int] | None = None) -> list[dict]:
    """Open bookings (new / dispatched / stuffed) with their cut-off as an aware datetime under "deadline"."""
    open_list = ",".join(f"'{s}'" for s in _BOOKING_OPEN_STATUSES)
    where = f"{_STATUS_EXPR} IN ({open_list})"
    params: tuple = ()
    if col_ids is not None:
        clean = _clean_ids(col_ids) or [-1]
        where += f" AND collection_id IN ({','.join('?' * len(clean))})"
        params = tuple(clean)
    rows = _select_dicts(conn, f"SELECT * FROM bookings WHERE {where} ORDER BY id;", params)
    out = []
    for r in rows:
        deadline = _cutoff_deadline(r.get("eport_cutoff") or r.get("cutoff_time"))
        if deadline is not None:
            out.append({**r, "deadline": deadline})
    return out


def scan_cutoff_reminders(now: datetime | None = None, col_ids: list[int] | None = None) -> int:
    """Remind of open bookings whose cut-off is 24h / 6h / 2h away. Only the tightest threshold crossed is sent
    (a booking first seen 1h before its cut-off gets the 2h reminder only), once per booking, cut-off time and
    threshold — a new ePort cut-off re-arms them. Bookings of one vessel crossing together share one notification.
    Overdue bookings are left to the late flag. Returns the number of notifications created."""
    if cd.BOOKING_CUTOFF not in get_notification_settings()["kinds"]:
        return 0
    now = now or datetime.now(VN_TZ)
    stamp_now = now.astimezone(VN_TZ).replace(tzinfo=None)
    groups: dict[tuple, list[dict]] = {}
    with get_connection() as conn:
        for b in _open_bookings_with_deadline(conn, col_ids):
            left = b["deadline"] - now
            if left.total_seconds() <= 0:
                continue
            hours = left.total_seconds() / 3600
            crossed = [t for t in CUTOFF_REMINDER_HOURS if hours <= t]
            if not crossed:
                continue
            threshold = min(crossed)
            deadline_key = b["deadline"].strftime("%Y-%m-%d %H:%M")
            if conn.execute("SELECT 1 FROM booking_reminders WHERE booking_id = ? AND deadline = ? AND threshold = ?;",
                            (b["id"], deadline_key, threshold)).fetchone():
                continue
            vessel = " ".join(str(b.get("vessel") or "").upper().split())
            groups.setdefault((b["collection_id"], deadline_key, threshold, vessel), []).append(b)

        stamp = stamp_now.strftime("%Y-%m-%d %H:%M:%S")
        created = 0
        for (col_id, deadline_key, threshold, vessel), items in groups.items():
            deadline = items[0]["deadline"]
            nos = [str(b.get("booking_no") or "").strip() or f"#{b['id']}" for b in items]
            subject = nos[0] if len(nos) == 1 else f"{len(nos)} booking"
            _insert_notification(conn, col_id, {
                "kind": cd.BOOKING_CUTOFF,
                "entity_key": f"cutoff|{col_id}|{deadline_key}|{threshold}|{items[0]['id']}",
                "title": f"Cut-off còn {threshold} giờ: {subject}",
                "old": "",
                "new": f"Cut-off {deadline.strftime('%d/%m/%Y %H:%M')} · còn {_left_text(deadline - now)}",
                "nav_tab": "booking",
                "nav_query": nos[0] if len(nos) == 1 else (vessel or None),
                "detail": {"hours": threshold, "cutoff": deadline.strftime("%d/%m/%Y %H:%M"), "booking_no": subject,
                           "bookings": nos, "vessel_name": vessel, "count": len(nos)},
            }, NOTIFY_SOURCE_AUTO, stamp)
            conn.executemany(
                "INSERT OR IGNORE INTO booking_reminders (booking_id, deadline, threshold, sent_at) VALUES (?, ?, ?, ?);",
                [(b["id"], deadline_key, threshold, stamp) for b in items])
            created += 1
        # reminders of cut-offs long gone are no longer needed to hold anything back
        conn.execute("DELETE FROM booking_reminders WHERE deadline < ?;",
                     ((now - timedelta(days=2)).strftime("%Y-%m-%d %H:%M"),))
        if created:
            _trim_notifications(conn, stamp_now)
    if created:
        logger.info(f"Sent {created} cut-off reminder(s)")
    return created


def _brief_extras() -> dict:
    """The rest of the day's work for the brief: open fuel / urea tickets and Zalo chats waiting. Each part is read on
    its own, so one failing leaves the brief and the other part as they are."""
    out: dict = {"fuel": {}, "zalo": None}
    try:
        from backend.app.core import fuel
        out["fuel"] = {p: fuel.work_counts(p) for p in fuel.PRODUCTS}
    except Exception as e:
        logger.error(f"Morning brief: fuel counts failed: {e}", exc_info=True)
    try:
        from backend.app.core import zalo
        session = zalo.get_session()
        if session.get("status") == "connected" and session.get("uid"):
            counts = zalo.list_conversations(limit=1)["counts"]
            out["zalo"] = {"pending": int(counts.get("pending", 0)), "unread": int(counts.get("unread", 0))}
    except Exception as e:
        logger.error(f"Morning brief: Zalo counts failed: {e}", exc_info=True)
    return out


def maybe_send_morning_brief(now: datetime | None = None, col_ids: list[int] | None = None) -> bool:
    """Once a day, from the brief time (default 07:30) for BRIEF_WINDOW_HOURS: today's open cut-offs, the late ones,
    tomorrow's and the vessels closing today, over every collection (broken down per collection when several have
    work). Returns True when a brief was created."""
    settings = get_notification_settings()
    if cd.MORNING_BRIEF not in settings["kinds"]:
        return False
    now = (now or datetime.now(VN_TZ)).astimezone(VN_TZ)
    hh, mm = (int(x) for x in settings["brief_time"].split(":"))
    start = now.replace(hour=hh, minute=mm, second=0, microsecond=0)
    if not (start <= now < start + timedelta(hours=BRIEF_WINDOW_HOURS)):
        return False
    today = now.date()
    if get_system_setting("notify_last_brief_date", "") == today.isoformat():
        return False
    tomorrow = today + timedelta(days=1)

    with get_connection() as conn:
        bookings = _open_bookings_with_deadline(conn, col_ids)
        names = {c_id: name for c_id, name in conn.execute("SELECT id, name FROM collections;").fetchall()}
        vwhere, vparams = "", ()
        if col_ids is not None:
            clean = _clean_ids(col_ids) or [-1]
            vwhere, vparams = f" AND collection_id IN ({','.join('?' * len(clean))})", tuple(clean)
        vessels = conn.execute(
            f"SELECT DISTINCT vessel_name, in_out_voyage, closing_time FROM vessel_schedules "
            f"WHERE COALESCE(closing_time, '') != ''{vwhere};", vparams).fetchall()

    todays = sorted((b for b in bookings if b["deadline"].date() == today), key=lambda b: b["deadline"])
    late = [b for b in bookings if b["deadline"] < now]
    tomorrows = [b for b in bookings if b["deadline"].date() == tomorrow]
    closing_today = {(v[0], v[1]) for v in vessels if (d := _cutoff_deadline(v[2])) and d.date() == today}

    per_col: dict[int, dict] = {}
    for key, group in (("today", todays), ("late", late), ("tomorrow", tomorrows)):
        for b in group:
            per_col.setdefault(b["collection_id"], {"name": names.get(b["collection_id"], ""), "today": 0, "late": 0,
                                                    "tomorrow": 0})[key] += 1
    summary = (f"{len(todays)} cut-off hôm nay · {len(late)} trễ · {len(tomorrows)} ngày mai · "
               f"{len(closing_today)} tàu cắt máng hôm nay")
    extras = _brief_extras()
    for product, word in (("diesel", "dầu"), ("urea", "urê")):
        c = extras["fuel"].get(product)
        if c and (open_ := c["waiting"] + c["pending"] + c["review"]):
            summary += f" · {open_} phiếu {word} đang chờ"
    if extras["zalo"] and extras["zalo"]["pending"]:
        summary += f" · {extras['zalo']['pending']} chat Zalo chờ xử lý"
    detail = {
        "date": today.strftime("%d/%m/%Y"), "today": len(todays), "late": len(late), "tomorrow": len(tomorrows),
        "vessels_today": len(closing_today),
        "items": [{"booking_no": b.get("booking_no") or "", "time": b["deadline"].strftime("%H:%M"),
                   "vessel": b.get("vessel") or "", "collection": names.get(b["collection_id"], "")}
                  for b in todays[:BRIEF_LIST_LIMIT]],
        "collections": list(per_col.values()) if len(per_col) > 1 else [],
        # open fuel / urea tickets ({product: {waiting, pending, review}}) and Zalo chats (None: not connected)
        **extras,
    }
    stamp_now = now.replace(tzinfo=None)
    with get_connection() as conn:
        _insert_notification(conn, None, {
            "kind": cd.MORNING_BRIEF, "entity_key": f"brief|{today.isoformat()}",
            "title": f"Bản tin sáng {today.strftime('%d/%m')}", "old": "", "new": summary,
            "nav_tab": "booking", "nav_query": None, "detail": detail,
        }, NOTIFY_SOURCE_AUTO, stamp_now.strftime("%Y-%m-%d %H:%M:%S"))
        _trim_notifications(conn, stamp_now)
    set_system_setting("notify_last_brief_date", today.isoformat())
    logger.info(f"Morning brief sent: {summary}")
    return True


def get_booking_tasks(col_id: int | None = None, now: datetime | None = None) -> dict:
    """Work list of open bookings (new / dispatched / stuffed: not gated in yet) by their cut-off, ePort's when known:
    `late` (cut-off passed, oldest first, however long ago: a booking still open then usually just needs its status
    updated), `today` (still ahead today) and `tomorrow`, each sorted by cut-off. Days are VN days. One collection,
    or every collection (each row names its own) when `col_id` is None. Each item is the booking as the API shows it
    plus "Hạn cut-off" ('dd/mm/YYYY HH:MM'), "Cut-off cả ngày" (no time given: due by the end of the day),
    "Bộ sưu tập" and "collection_id"."""
    now = (now or datetime.now(VN_TZ)).astimezone(VN_TZ)
    today = now.date()
    tomorrow = today + timedelta(days=1)
    with get_connection() as conn:
        rows = _open_bookings_with_deadline(conn, None if col_id is None else [col_id])
        names = {c_id: name for c_id, name in conn.execute("SELECT id, name FROM collections;").fetchall()}
    groups: dict[str, list] = {"late": [], "today": [], "tomorrow": []}
    for r in sorted(rows, key=lambda r: (r["deadline"], r["id"])):
        deadline = r["deadline"]
        key = ("late" if deadline < now else "today" if deadline.date() == today
               else "tomorrow" if deadline.date() == tomorrow else None)
        if key is None:
            continue
        item = _booking_row_to_api(r)
        item["Hạn cut-off"] = deadline.strftime("%d/%m/%Y %H:%M")
        item["Cut-off cả ngày"] = not _SORT_TIME.search(str(r.get("eport_cutoff") or r.get("cutoff_time") or ""))
        item["Bộ sưu tập"] = names.get(r["collection_id"], "")
        item["collection_id"] = r["collection_id"]
        groups[key].append(item)
    return {"date": today.strftime("%d/%m/%Y"), "tomorrow_date": tomorrow.strftime("%d/%m/%Y"),
            "generated_at": now.strftime("%d/%m/%Y %H:%M"), **groups}


def search_booking_tasks(query: str, limit: int = 12) -> list[dict]:
    """Bookings of every collection whose booking no, vessel or carrier contains `query`, shaped like the items of
    get_booking_tasks (with "Hạn cut-off", "Bộ sưu tập", "collection_id"), for filling a Zalo message template.
    Open bookings come first, then the newest. "Hạn cut-off" is '' when the booking has no readable cut-off."""
    q = " ".join(str(query or "").split()).upper()
    if not q:
        return []
    like = f"%{q}%"
    open_list = ",".join(f"'{s}'" for s in _BOOKING_OPEN_STATUSES)
    with get_connection() as conn:
        rows = _select_dicts(
            conn,
            f"""SELECT * FROM bookings
                WHERE UPPER(COALESCE(booking_no, '')) LIKE ? OR UPPER(COALESCE(vessel, '')) LIKE ?
                   OR UPPER(COALESCE(carrier, '')) LIKE ?
                ORDER BY CASE WHEN {_STATUS_EXPR} IN ({open_list}) THEN 0 ELSE 1 END,
                         CASE WHEN UPPER(COALESCE(booking_no, '')) LIKE ? THEN 0 ELSE 1 END, id DESC
                LIMIT ?;""",
            (like, like, like, f"{q}%", max(1, min(int(limit), 50))),
        )
        names = {c_id: name for c_id, name in conn.execute("SELECT id, name FROM collections;").fetchall()}
    out = []
    for r in rows:
        deadline = _cutoff_deadline(r.get("eport_cutoff") or r.get("cutoff_time"))
        item = _booking_row_to_api(r)
        item["Hạn cut-off"] = deadline.strftime("%d/%m/%Y %H:%M") if deadline else ""
        item["Cut-off cả ngày"] = bool(deadline) and not _SORT_TIME.search(
            str(r.get("eport_cutoff") or r.get("cutoff_time") or ""))
        item["Bộ sưu tập"] = names.get(r["collection_id"], "")
        item["collection_id"] = r["collection_id"]
        out.append(item)
    return out


def run_reminders(now: datetime | None = None) -> dict:
    """The periodic reminder pass: cut-off reminders, the morning brief when it is due, the fleet's paper lock (expired
    papers make a truck / trailer "Không sẵn sàng"), then fleet document expiry."""
    from backend.app.core.fleet import enforce_papers, scan_expiry_reminders
    result = {"cutoff": scan_cutoff_reminders(now), "brief": maybe_send_morning_brief(now)}
    try:
        result["paper_lock"] = enforce_papers(now.astimezone(VN_TZ).date() if now else None)
    except Exception:
        logger.exception("Fleet paper lock failed")
        result["paper_lock"] = 0
    try:
        result["fleet"] = scan_expiry_reminders(now)
    except Exception:
        logger.exception("Fleet expiry reminders failed")
        result["fleet"] = 0
    return result


def record_test_notification() -> dict:
    """A sample notification that travels the real path (bell, toast, desktop popup) so the user can see them work
    without waiting for ePort to change something. Never deduplicated: every press creates a new one."""
    now = datetime.now(VN_TZ).replace(tzinfo=None)
    stamp = now.strftime("%H:%M:%S")
    with get_connection() as conn:
        _record_notifications(conn, None, [{
            "kind": "test", "entity_key": f"test|{now.isoformat()}", "old": "", "new": stamp,
            "title": "Thông báo thử", "nav_tab": None, "nav_query": None, "detail": {"test": True},
        }], NOTIFY_SOURCE_AUTO, now=now)
    return list_notifications(1)["items"][0]


def _notification_to_api(row: dict) -> dict:
    try:
        detail = json.loads(row.get("detail") or "{}")
    except (TypeError, ValueError):
        detail = {}
    return {
        "id": row["id"], "collection_id": row["collection_id"], "kind": row["kind"], "title": row["title"],
        "old_value": row.get("old_value") or "", "new_value": row.get("new_value") or "", "detail": detail,
        "nav_tab": row.get("nav_tab"), "nav_query": row.get("nav_query"), "source": row["source"],
        "created_at": row["created_at"], "read": bool(row.get("read_at")),
    }


def list_notifications(limit: int = 50, unread_only: bool = False) -> dict:
    limit = max(1, min(int(limit or 50), NOTIFY_KEEP_MAX))
    where = "WHERE read_at IS NULL" if unread_only else ""
    with get_connection() as conn:
        rows = _select_dicts(conn, f"SELECT * FROM notifications {where} ORDER BY id DESC LIMIT ?;", (limit,))
        unread = conn.execute("SELECT COUNT(*) FROM notifications WHERE read_at IS NULL;").fetchone()[0]
    return {"items": [_notification_to_api(r) for r in rows], "unread": unread}


def get_notification_bookings(notification_id: int) -> list[dict] | None:
    """Open bookings (not done / cancelled) of the notification's own collection that sail on the vessel/voyage a
    schedule-change notification is about, for the message sent on to the team. They are matched again now, so the
    list is complete (the stored detail keeps 8 numbers) and follows bookings added or closed since.
    None when there is no such notification; [] for other kinds."""
    with get_connection() as conn:
        rows = _select_dicts(conn, "SELECT * FROM notifications WHERE id = ?;", (notification_id,))
        if not rows:
            return None
        note = rows[0]
        if note["kind"] != cd.VESSEL_SCHEDULE and note["kind"] not in _VESSEL_KINDS:
            return []
        try:
            detail = json.loads(note.get("detail") or "{}")
        except (TypeError, ValueError):
            detail = {}
        # One-row-per-change notifications from before kept the vessel only in their key: 'CTL|HMM HOPE|062E-062E'
        key = (note.get("entity_key") or "").split("|")
        schedule = {
            "vessel_name": detail.get("vessel") or (key[1] if len(key) == 3 else ""),
            "in_out_voyage": detail.get("voyage") or (key[2] if len(key) == 3 else ""),
        }
        if not schedule["vessel_name"] or note["collection_id"] is None:
            return []
        candidates = _select_dicts(
            conn, f"SELECT * FROM bookings WHERE collection_id = ? AND COALESCE(vessel, '') != '' "
                  f"AND {_STATUS_EXPR} NOT IN ({','.join('?' * len(_BOOKING_CLOSED_STATUSES))}) "
                  f"ORDER BY sort_key(COALESCE(NULLIF(eport_cutoff, ''), cutoff_time)), id;",
            (note["collection_id"], *_BOOKING_CLOSED_STATUSES))
    return [_booking_row_to_api(b) for b in candidates if text_matches_schedule(b["vessel"], schedule)]


def mark_notifications_read(ids: list[int] | None = None) -> int:
    """Marks the given notifications (or all when ids is None) as read; returns how many changed."""
    with get_connection() as conn:
        if ids is None:
            cur = conn.execute("UPDATE notifications SET read_at = ? WHERE read_at IS NULL;", (_now_str(),))
        else:
            clean = _clean_ids(ids)
            if not clean:
                return 0
            cur = conn.execute(
                f"UPDATE notifications SET read_at = ? WHERE read_at IS NULL AND id IN ({','.join('?' * len(clean))});",
                (_now_str(), *clean))
        return max(cur.rowcount, 0)


def clear_notifications(read_only: bool = True) -> int:
    with get_connection() as conn:
        cur = conn.execute("DELETE FROM notifications WHERE read_at IS NOT NULL;" if read_only else "DELETE FROM notifications;")
        return max(cur.rowcount, 0)


def _summarize_for_os(rows: list[dict]) -> dict:
    """One desktop popup for a whole sync cycle."""
    if len(rows) == 1:
        r = rows[0]
        if r["kind"] == "test":
            return {"title": r["title"], "body": "Nếu bạn thấy popup này, thông báo hệ thống đang hoạt động.",
                    "count": 1, "nav_tab": None, "nav_query": None, "notification_id": r["id"]}
        body = f"{r['old_value']} → {r['new_value']}" if r.get("old_value") else r["new_value"]
        bookings = r["detail"].get("bookings") or []
        if bookings:
            body += " · " + ", ".join(bookings[:3])
        return {"title": r["title"], "body": body, "count": 1, "nav_tab": r["nav_tab"], "nav_query": r["nav_query"],
                "notification_id": r["id"]}
    urea = [r["nav_tab"] == "urea" for r in rows if r["kind"] == "fuel_review"]
    fluid = "đổ urê" if urea and all(urea) else "đổ dầu, urê" if any(urea) else "đổ dầu"
    counts: dict[str, int] = {}
    for r in rows:
        counts[r["kind"]] = counts.get(r["kind"], 0) + 1
    words = {
        cd.CONTAINER_CUSTOMS: "cont thông quan", cd.CONTAINER_INGATE: "cont INGATE", cd.CONTAINER_OUTGATE: "cont OUTGATE",
        cd.VESSEL_CLOSING: "tàu đổi hạn đóng máng", cd.VESSEL_CLOSING_ICD: "tàu đổi giờ đóng ICD",
        cd.VESSEL_OPEN_GATE: "tàu đổi giờ mở cổng hạ", cd.VESSEL_ETA: "tàu đổi ETA", cd.VESSEL_ETD: "tàu đổi ETD",
        cd.VESSEL_SCHEDULE: "tàu đổi lịch",
        cd.BOOKING_CUTOFF: "nhắc cut-off", cd.MORNING_BRIEF: "bản tin sáng", "fuel_manual": "phiếu cần tạo trên app cũ",
        "fuel_review": f"phiếu {fluid} cần kiểm tra",
    }
    body = " · ".join(f"{counts[k]} {words.get(k, k)}" for k in (cd.VESSEL_SCHEDULE, *cd.ALL_KINDS, "fuel_manual", "fuel_review") if k in counts)
    if len(counts) == 1 and "fuel_review" in counts:
        return {"title": body, "body": f"Mở sổ {fluid} để kiểm tra", "count": len(rows),
                "nav_tab": rows[0]["nav_tab"], "nav_query": "review", "notification_id": None}
    first = rows[0]
    only_reminders = all(r["kind"] in cd.REMINDER_KINDS for r in rows)
    return {"title": f"{len(rows)} {'nhắc việc' if only_reminders else 'thay đổi mới'}", "body": body, "count": len(rows),
            "nav_tab": first["nav_tab"], "nav_query": first["nav_query"], "notification_id": first["id"]}


def claim_os_notifications() -> dict:
    """Atomically takes every not-yet-shown background (auto-sync) notification for a desktop popup.

    Returns {"items": [...], "summary": {...} | None}. Rows are marked as taken even when desktop popups are turned
    off, so switching them on later does not replay old changes. A change the user already read is not popped up.
    """
    os_enabled = get_notification_settings()["os_enabled"]
    fresh_since = (datetime.now(VN_TZ).replace(tzinfo=None) - timedelta(hours=NOTIFY_OS_MAX_AGE_HOURS)).strftime("%Y-%m-%d %H:%M:%S")
    with get_connection() as conn:
        conn.execute("BEGIN IMMEDIATE;")
        rows = _select_dicts(
            conn, "SELECT * FROM notifications WHERE source = ? AND os_notified_at IS NULL ORDER BY id ASC;",
            (NOTIFY_SOURCE_AUTO,))
        if rows:
            conn.execute(f"UPDATE notifications SET os_notified_at = ? WHERE id IN ({','.join('?' * len(rows))});",
                         (_now_str(), *[r["id"] for r in rows]))
    # Anything older was found while the app was closed: it is in the bell, but a popup for it now would be stale
    items = [_notification_to_api(r) for r in rows if not r.get("read_at") and r["created_at"] >= fresh_since]
    if not os_enabled or not items:
        return {"items": [], "summary": None}
    return {"items": items, "summary": _summarize_for_os(items)}


# ---------------------------------------------------------------------------
# Color rules
# ---------------------------------------------------------------------------
def get_color_rules(target_table: str = None) -> list[dict]:
    with get_connection() as conn:
        if target_table and target_table != "all":
            rows = _select_dicts(conn, "SELECT * FROM color_rules WHERE target_table = ? OR target_table = 'all' ORDER BY id ASC;", (target_table,))
        else:
            rows = _select_dicts(conn, "SELECT * FROM color_rules ORDER BY id ASC;")
    for d in rows:
        d["is_enabled"] = bool(d.get("is_enabled", 1))
    return rows


def create_color_rule(data: dict) -> int:
    """Insert a rule; if an identical (table, column, value, match_type) rule exists, return its id."""
    with get_connection() as conn:
        cursor = conn.cursor()
        cursor.execute(_COLOR_RULE_INSERT_SQL, _color_rule_params(data, _now_str()))
        if cursor.rowcount and cursor.rowcount > 0:
            return cursor.lastrowid
        row = cursor.execute("""
            SELECT id FROM color_rules
            WHERE target_table = ? AND column_key = ? AND match_value = ? AND match_type = ?;
        """, _color_rule_key(data)).fetchone()
        return row[0] if row else 0


def update_color_rule(rule_id: int, data: dict) -> bool:
    fields = []
    params = []

    for k in ["target_table", "column_key", "match_value", "match_type", "preset_id", "custom_bg", "custom_border", "custom_text"]:
        if k in data and data[k] is not None:
            fields.append(f"{k} = ?")
            params.append(data[k])

    if "is_enabled" in data and data["is_enabled"] is not None:
        fields.append("is_enabled = ?")
        params.append(1 if data["is_enabled"] else 0)

    if not fields:
        return False

    params.append(rule_id)
    with get_connection() as conn:
        cursor = conn.cursor()
        cursor.execute(f"UPDATE color_rules SET {', '.join(fields)} WHERE id = ?;", tuple(params))
        return cursor.rowcount > 0


def delete_color_rule(rule_id: int) -> bool:
    with get_connection() as conn:
        cursor = conn.cursor()
        cursor.execute("DELETE FROM color_rules WHERE id = ?;", (rule_id,))
        return cursor.rowcount > 0


def reset_color_rules_to_default() -> list[dict]:
    now_str = _now_str()
    with get_connection() as conn:
        conn.execute("DELETE FROM color_rules;")
        conn.executemany(_COLOR_RULE_INSERT_SQL, [_color_rule_params(r, now_str) for r in DEFAULT_COLOR_RULES])
    return get_color_rules()


# ---------------------------------------------------------------------------
# Dashboard
# ---------------------------------------------------------------------------
def _calculate_teus(qty_str: str, equip_str: str) -> int:
    """Helper to estimate TEUs from quantity and equipment type strings."""
    if not qty_str and not equip_str:
        return 1
    total = 0
    # Search for patterns like '2x40HC', '1 x 20GP', '3*45'
    matches = re.findall(r'(\d+)\s*[*xX]\s*(\d{2})', qty_str or "")
    if matches:
        for count_s, size_s in matches:
            count = int(count_s)
            multiplier = 2 if int(size_s) >= 40 else 1
            total += count * multiplier
        return total if total > 0 else 1

    # Check numeric quantity with equipment type
    digits = re.findall(r'\d+', qty_str or "")
    count = int(digits[0]) if digits else 1
    multiplier = 2 if (equip_str and ("40" in equip_str or "45" in equip_str)) else 1
    return count * multiplier


# Carriers spell the same equipment many ways ("40HC", "40'HC", "40' HI-CUBE", "40'DRY HC"...).
_EQ_ISO_RE = re.compile(r"^([24L])([0-9])([GRUPTV])[0-9]$")
_EQ_SIZE_RE = re.compile(r"(?<!\d)(20|40|45)(?!\d)")
_EQ_ISO_SIZE = {"2": "20", "4": "40", "L": "45"}
_EQ_ISO_KIND = {"G": "GP", "V": "GP", "R": "RF", "U": "OT", "P": "FR", "T": "TK"}


def normalize_equipment_type(value) -> str:
    """Canonical container type code (20GP / 40HC / 40RH / 20OT...) for grouping; unknown text is kept (uppercased)."""
    text = " ".join(str(value or "").upper().split())
    if not text:
        return ""
    compact = re.sub(r"[\s'’\"`-]", "", text)
    iso = _EQ_ISO_RE.match(compact)
    if iso:
        size, height, kind = _EQ_ISO_SIZE[iso.group(1)], iso.group(2), _EQ_ISO_KIND[iso.group(3)]
        high_cube = height in "56"
        if kind == "GP":
            return f"{size}HC" if high_cube else f"{size}GP"
        if kind == "RF":
            return f"{size}RH" if high_cube else f"{size}RF"
        return f"{size}{kind}"

    sizes = set(_EQ_SIZE_RE.findall(text))
    if len(sizes) != 1:
        return text
    size = sizes.pop()
    tokens = set(re.findall(r"[A-Z]+", _EQ_SIZE_RE.sub(" ", text)))
    joined = "".join(re.findall(r"[A-Z]+", _EQ_SIZE_RE.sub(" ", text)))
    high_cube = bool(tokens & {"HC", "HQ", "HCUBE", "HICUBE", "HIGHCUBE", "RH"}) or any(
        p in joined for p in ("HICUBE", "HIGHCUBE"))
    if tokens & {"RF", "RH", "RE", "REF", "REEFER", "RFR"} or "REEFER" in joined:
        return f"{size}RH" if high_cube else f"{size}RF"
    if tokens & {"OT", "OPENTOP"} or "OPENTOP" in joined:
        return f"{size}OT"
    if tokens & {"FR", "FLAT", "FLATRACK"} or "FLATRACK" in joined:
        return f"{size}FR"
    if tokens & {"TK", "TANK"}:
        return f"{size}TK"
    if high_cube:
        return f"{size}HC"
    generic = {"GP", "DV", "DC", "DRY", "VAN", "STD", "ST", "STANDARD", "GENERAL", "PURPOSE", "FT", "FEET", "X", "FCL"}
    if tokens <= generic:
        return f"{size}GP"
    return text


# Cut-off / berthing alerts only cover this many days ahead of "now" (VN time).
ALERT_WINDOW_DAYS = 7
ALERT_LIST_LIMIT = 10

# Date formats seen in bookings / vessel schedules (regexes: strptime with fallbacks is ~30x slower)
_ALERT_DMY_RE = re.compile(r"^(\d{1,2})/(\d{1,2})/(\d{4})(?: (\d{1,2}):(\d{2})(?::(\d{2}))?)?$")
_ALERT_ISO_RE = re.compile(r"^(\d{4})-(\d{1,2})-(\d{1,2})(?:[ T](\d{1,2}):(\d{2})(?::(\d{2}))?)?$")
_ALERT_HM_DMY_RE = re.compile(r"^(\d{1,2}):(\d{2}) (\d{1,2})/(\d{1,2})/(\d{4})$")

# Dashboard-local, cheaper forms of CUST_N_SQL / CUST_Y_SQL: the LIKE prefilter is implied by the
# exact expression (a trimmed 'N' or a '...(N)' value always contains an n), so results are identical
# while most rows ('' / 'Y') skip the UPPER/TRIM/COALESCE work.
_DASH_CUST_N_SQL = f"(cust LIKE '%n%' AND {CUST_N_SQL})"
_DASH_CUST_Y_SQL = f"(cust LIKE '%y%' AND {CUST_Y_SQL})"


def _parse_alert_datetime(value) -> datetime | None:
    """Parse the date formats seen in bookings/vessel schedules; date-only values mean end of day."""
    text = " ".join(str(value or "").split())
    if not text:
        return None
    try:
        m = _ALERT_DMY_RE.match(text)
        if m:
            d, mo, y, h, mi, _ = m.groups()
            return datetime(int(y), int(mo), int(d), int(h), int(mi)) if h else datetime(int(y), int(mo), int(d), 23, 59)
        m = _ALERT_ISO_RE.match(text)
        if m:
            y, mo, d, h, mi, _ = m.groups()
            return datetime(int(y), int(mo), int(d), int(h), int(mi)) if h else datetime(int(y), int(mo), int(d), 23, 59)
        m = _ALERT_HM_DMY_RE.match(text)
        if m:
            h, mi, d, mo, y = m.groups()
            return datetime(int(y), int(mo), int(d), int(h), int(mi))
    except ValueError:  # e.g. 30/02/2026 or 25:00
        return None
    return None


def _upcoming(rows: list[dict], time_key: str, dedupe_key, now: datetime) -> tuple[list[dict], int]:
    """Rows whose `time_key` falls in [now, now + ALERT_WINDOW_DAYS], soonest first, one per dedupe key."""
    end = now + timedelta(days=ALERT_WINDOW_DAYS)
    dated = []
    for r in rows:
        dt = _parse_alert_datetime(r.get(time_key))
        if dt is not None and now <= dt <= end:
            dated.append((dt, r))
    dated.sort(key=lambda x: (x[0], x[1]["id"]))
    seen, out = set(), []
    for dt, r in dated:
        key = dedupe_key(r)
        if key in seen:
            continue
        seen.add(key)
        out.append({**r, "alert_at": dt.strftime("%Y-%m-%dT%H:%M")})
    return out[:ALERT_LIST_LIMIT], len(out)


def get_dashboard_summary(collection_id: int = None, now: datetime | None = None) -> dict:
    now_str = _now_str()
    # Naive VN wall-clock time, comparable with the naive datetimes parsed from the data
    now = now or datetime.now(VN_TZ).replace(tzinfo=None)
    with get_connection() as conn:
        conn.row_factory = sqlite3.Row
        cursor = conn.cursor()

        # Scope information
        scope_info = {"collection_id": collection_id, "collection_name": "Tất cả bộ sưu tập"}
        if collection_id is not None:
            cursor.execute("SELECT id, name FROM collections WHERE id = ?;", (collection_id,))
            col_row = cursor.fetchone()
            if col_row:
                scope_info = {"collection_id": col_row["id"], "collection_name": col_row["name"]}

        where_clause = "WHERE collection_id = ?" if collection_id is not None else ""
        params = (collection_id,) if collection_id is not None else ()
        and_or_where = "AND" if where_clause else "WHERE"

        # 1. Booking KPIs
        cursor.execute(f"SELECT qty, equipment_type FROM bookings {where_clause};", params)
        booking_rows = cursor.fetchall()
        total_bookings = len(booking_rows)
        total_estimated_teus = sum(_calculate_teus(b["qty"], b["equipment_type"]) for b in booking_rows)

        # 2. Container KPIs (customs uses the merged customs_status logic)
        cursor.execute(f"""
            SELECT
                COUNT(*) as total_containers,
                SUM(CASE WHEN {_DASH_CUST_N_SQL} THEN 1 ELSE 0 END) as customs_uncleared,
                SUM(CASE WHEN {_DASH_CUST_Y_SQL} THEN 1 ELSE 0 END) as customs_cleared,
                SUM(CASE WHEN infras_fee_status LIKE '%Chưa%' OR infras_fee_status = '3' THEN 1 ELSE 0 END) as infras_unpaid,
                SUM(CASE WHEN infras_fee_status LIKE '%Đã%' OR infras_fee_status = '1' OR infras_fee_status = '2' THEN 1 ELSE 0 END) as infras_paid,
                SUM(CASE WHEN in_yard = 'Y' OR in_yard = '1' OR in_yard LIKE '%in%' THEN 1 ELSE 0 END) as containers_in_yard,
                SUM(CASE WHEN in_yard = 'N' OR in_yard = '0' OR in_yard LIKE '%out%' THEN 1 ELSE 0 END) as containers_out_yard,
                SUM(CASE WHEN {_DASH_CUST_N_SQL}
                          OR COALESCE(infras_fee_status, '') LIKE '%Chưa%' OR COALESCE(infras_fee_status, '') = '3'
                    THEN 1 ELSE 0 END) as attention_containers
            FROM containers {where_clause};
        """, params)
        cont_kpi = cursor.fetchone()

        def _kpi(name):
            return (cont_kpi[name] or 0) if cont_kpi else 0

        total_containers = _kpi("total_containers")
        customs_uncleared = _kpi("customs_uncleared")
        customs_cleared = _kpi("customs_cleared")
        infras_unpaid = _kpi("infras_unpaid")
        infras_paid = _kpi("infras_paid")
        containers_in_yard = _kpi("containers_in_yard")
        containers_out_yard = _kpi("containers_out_yard")

        # 3. Vessel KPIs
        cursor.execute(f"SELECT COUNT(*) FROM vessel_schedules {where_clause};", params)
        total_vessels = cursor.fetchone()[0]

        cursor.execute(f"SELECT COUNT(*) FROM vessel_watchlists {where_clause};", params)
        watchlist_vessels = cursor.fetchone()[0]

        cursor.execute(f"SELECT COUNT(*) FROM container_watchlists {where_clause};", params)
        watchlist_containers = cursor.fetchone()[0]

        # 4. Critical Alerts
        # Dates are stored as display strings in several formats, so ordering/windowing is done in
        # Python on parsed datetimes (SQL string order would sort by day-of-month).
        cursor.execute(f"""
            SELECT id, booking_no, carrier, cutoff_time, eport_cutoff, vessel, port_of_discharging
            FROM bookings
            {where_clause} {and_or_where} (COALESCE(cutoff_time, '') != '' OR COALESCE(eport_cutoff, '') != '')
        """, params)
        cutoff_rows = []
        for r in cursor.fetchall():
            row = dict(r)
            eport = (row.pop("eport_cutoff") or "").strip()
            original = row.get("cutoff_time") or ""
            row["cutoff_source"] = "booking"
            row["original_cutoff"] = None
            if eport:
                # ePort's closing time supersedes the booking's; keep the original for comparison
                row["cutoff_time"] = eport
                row["cutoff_source"] = "eport"
                if original.strip() and _parse_alert_datetime(original) != _parse_alert_datetime(eport):
                    row["original_cutoff"] = original
            cutoff_rows.append(row)
        critical_cutoffs, total_cutoffs = _upcoming(
            cutoff_rows, "cutoff_time",
            lambda r: (r.get("booking_no") or "").strip().upper() or f"#{r['id']}", now)

        # Uncleared containers (customs not cleared / under supervision, or infras fee unpaid)
        cursor.execute(f"""
            SELECT id, site_id, containerno, event_time, event_type, in_yard, cust,
                   custom_clearance_status, infras_fee_status, fel, iso, location
            FROM containers
            {where_clause} {and_or_where}
                ({_DASH_CUST_N_SQL}
                 OR COALESCE(infras_fee_status, '') LIKE '%Chưa%' OR COALESCE(infras_fee_status, '') = '3')
            ORDER BY event_time DESC, id DESC
            LIMIT {ALERT_LIST_LIMIT};
        """, params)
        uncleared_containers = []
        for r in cursor.fetchall():
            d = dict(r)
            d["customs_status"] = compute_customs_status(d.get("cust"), d.get("custom_clearance_status"))
            uncleared_containers.append(d)

        # Upcoming vessel berthing
        cursor.execute(f"""
            SELECT id, site_id, vessel_name, in_out_voyage, actual_berth_time, actual_departure_time, closing_time
            FROM vessel_schedules
            {where_clause} {and_or_where}
                (actual_berth_time IS NOT NULL AND actual_berth_time != '')
        """, params)
        upcoming_vessels, total_vessels_alert = _upcoming(
            [dict(r) for r in cursor.fetchall()], "actual_berth_time",
            lambda r: ((r.get("vessel_name") or "").strip().upper(), (r.get("in_out_voyage") or "").strip().upper(),
                       (r.get("site_id") or "").strip().upper()), now)

        def _distribution(rows):
            total = sum(r["count"] for r in rows) if rows else 1
            return [
                {"name": r["name"], "count": r["count"], "percentage": round((r["count"] / total) * 100, 1)}
                for r in rows
            ]

        # 5. Visual Distributions
        cursor.execute(f"""
            SELECT carrier as name, COUNT(*) as count
            FROM bookings
            {where_clause} {and_or_where} carrier IS NOT NULL AND TRIM(carrier) != ''
            GROUP BY carrier
            ORDER BY count DESC
            LIMIT 8;
        """, params)
        carrier_dist = _distribution(cursor.fetchall())

        cursor.execute(f"""
            SELECT site_id as name, COUNT(*) as count FROM (
                SELECT site_id FROM containers {where_clause}
                UNION ALL
                SELECT site_id FROM vessel_schedules {where_clause}
            )
            WHERE name IS NOT NULL AND TRIM(name) != ''
            GROUP BY name
            ORDER BY count DESC
            LIMIT 8;
        """, (*params, *params) if params else ())
        site_dist = _distribution(cursor.fetchall())

        # Grouped by canonical type so spelling variants of one type count together
        eq_counts: dict[str, int] = {}
        for b in booking_rows:
            eq_name = normalize_equipment_type(b["equipment_type"])
            if eq_name:
                eq_counts[eq_name] = eq_counts.get(eq_name, 0) + 1
        eq_rows = sorted(eq_counts.items(), key=lambda kv: (-kv[1], kv[0]))[:8]
        eq_dist = _distribution([{"name": name, "count": count} for name, count in eq_rows])

        cursor.execute(f"""
            SELECT event_type as name, COUNT(*) as count
            FROM containers
            {where_clause} {and_or_where} event_type IS NOT NULL AND TRIM(event_type) != ''
            GROUP BY event_type
            ORDER BY count DESC
            LIMIT 8;
        """, params)
        ev_dist = _distribution(cursor.fetchall())

        return {
            "updated_at": now_str,
            "scope": scope_info,
            "kpis": {
                "total_bookings": total_bookings,
                "total_estimated_teus": total_estimated_teus,
                "customs_uncleared": customs_uncleared,
                "customs_cleared": customs_cleared,
                "infras_unpaid": infras_unpaid,
                "infras_paid": infras_paid,
                "containers_in_yard": containers_in_yard,
                "containers_out_yard": containers_out_yard,
                "total_vessels": total_vessels,
                "watchlist_vessels": watchlist_vessels,
                "total_containers": total_containers,
                "watchlist_containers": watchlist_containers
            },
            "alerts": {
                "critical_cutoffs": critical_cutoffs,
                "uncleared_containers": uncleared_containers,
                "upcoming_vessels": upcoming_vessels,
                "totals": {
                    "critical_cutoffs": total_cutoffs,
                    "uncleared_containers": _kpi("attention_containers"),
                    "upcoming_vessels": total_vessels_alert,
                },
                "window_days": ALERT_WINDOW_DAYS,
            },
            "distributions": {
                "carriers": carrier_dist,
                "sites": site_dist,
                "equipment_types": eq_dist,
                "container_events": ev_dist
            }
        }


# ---------------------------------------------------------------------------
# Auto import (PDFs dropped into a watched folder)
# ---------------------------------------------------------------------------
AUTO_IMPORT_IMPORTED = "imported"
AUTO_IMPORT_DUPLICATE = "duplicate"
AUTO_IMPORT_NO_DATA = "no_data"
AUTO_IMPORT_ERROR = "error"
# Already in the folder when it was chosen: remembered so it is never imported, and not listed in the history
AUTO_IMPORT_BASELINE = "baseline"
AUTO_IMPORT_STATUSES = (AUTO_IMPORT_IMPORTED, AUTO_IMPORT_DUPLICATE, AUTO_IMPORT_NO_DATA, AUTO_IMPORT_ERROR,
                        AUTO_IMPORT_BASELINE)
# Files listed per category in one notification; the rest are counted
AUTO_IMPORT_NOTIFY_LIST_MAX = 20


def auto_import_known_hashes(hashes) -> set[str]:
    clean = [h for h in hashes or [] if h]
    found: set[str] = set()
    with get_connection() as conn:
        for chunk in _chunks(clean):
            rows = conn.execute(f"SELECT sha256 FROM auto_import_files WHERE sha256 IN ({','.join('?' * len(chunk))});",
                                tuple(chunk)).fetchall()
            found.update(r[0] for r in rows)
    return found


def record_auto_import_file(sha256: str, file_name: str, status: str, collection_id: int | None = None,
                            booking_id: int | None = None, booking_no: str = "", message: str = "") -> bool:
    """Remembers a handled file; the first outcome stays (False when this content was already recorded)."""
    if status not in AUTO_IMPORT_STATUSES:
        raise ValueError(f"Unknown auto-import status: {status}")
    with get_connection() as conn:
        cur = conn.execute(
            "INSERT OR IGNORE INTO auto_import_files (sha256, file_name, status, collection_id, booking_id, booking_no, "
            "message, processed_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?);",
            (sha256, file_name, status, collection_id, booking_id, booking_no or "", message or "", _now_str()))
        return cur.rowcount > 0


def list_auto_import_files(limit: int = 30) -> list[dict]:
    """Newest first, without the files that were only remembered as already being in the folder."""
    limit = max(1, min(int(limit or 30), 500))
    with get_connection() as conn:
        return _select_dicts(conn, "SELECT sha256, file_name, status, collection_id, booking_id, booking_no, message, "
                                   "processed_at FROM auto_import_files WHERE status != ? "
                                   "ORDER BY processed_at DESC, rowid DESC LIMIT ?;", (AUTO_IMPORT_BASELINE, limit))


def forget_auto_import_file(sha256: str) -> bool:
    """Lets that file be read again on the next scan (after the reason it was skipped has been dealt with)."""
    with get_connection() as conn:
        return conn.execute("DELETE FROM auto_import_files WHERE sha256 = ?;", (sha256,)).rowcount > 0


def collection_exists(col_id) -> bool:
    try:
        col_id = int(col_id)
    except (TypeError, ValueError):
        return False
    with get_connection() as conn:
        return conn.execute("SELECT 1 FROM collections WHERE id = ?;", (col_id,)).fetchone() is not None


def record_auto_import_notification(col_id: int, imported: list[dict], skipped: list[dict]) -> bool:
    """One notification per scan: the bookings added and the files that need a hand (each {file, booking_no, status,
    message}). Nothing when both are empty or the kind is switched off."""
    if not imported and not skipped:
        return False
    if cd.BOOKING_AUTO_IMPORT not in get_notification_settings()["kinds"]:
        return False
    now = datetime.now(VN_TZ).replace(tzinfo=None)
    stamp = now.strftime("%Y-%m-%d %H:%M:%S")
    if imported:
        title = f"Tự nhập {len(imported)} booking từ thư mục"
        if skipped:
            title += f", {len(skipped)} file cần xem lại"
    else:
        title = f"{len(skipped)} file PDF cần xem lại"
    lines = [f"{i.get('booking_no') or '—'} · {i['file']}" for i in imported[:AUTO_IMPORT_NOTIFY_LIST_MAX]]
    lines += [f"{s['file']}: {s.get('message') or s['status']}" for s in skipped[:AUTO_IMPORT_NOTIFY_LIST_MAX]]
    nos = [i["booking_no"] for i in imported + skipped if i.get("booking_no")]
    with get_connection() as conn:
        _insert_notification(conn, col_id, {
            "kind": cd.BOOKING_AUTO_IMPORT,
            "entity_key": f"auto_import|{col_id}|{now.isoformat()}",
            "title": title,
            "old": "",
            "new": "\n".join(lines),
            "nav_tab": "booking",
            "nav_query": nos[0] if len(set(nos)) == 1 else None,
            "detail": {"count": len(imported), "skipped_count": len(skipped),
                       "imported": imported[:AUTO_IMPORT_NOTIFY_LIST_MAX], "skipped": skipped[:AUTO_IMPORT_NOTIFY_LIST_MAX]},
        }, NOTIFY_SOURCE_AUTO, stamp)
        _trim_notifications(conn, now)
    return True


# ---------------------------------------------------------------------------
# System settings
# ---------------------------------------------------------------------------
def get_system_setting(key: str, default: str = "") -> str:
    with get_connection() as conn:
        row = conn.execute("SELECT value FROM system_settings WHERE key = ?;", (key,)).fetchone()
        return row[0] if row else default


def set_system_setting(key: str, value: str):
    with get_connection() as conn:
        conn.execute("""
            INSERT INTO system_settings (key, value, updated_at)
            VALUES (?, ?, ?)
            ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at;
        """, (key, value, _now_str()))


def get_all_system_settings() -> dict:
    with get_connection() as conn:
        return {r[0]: r[1] for r in conn.execute("SELECT key, value FROM system_settings;").fetchall()}
