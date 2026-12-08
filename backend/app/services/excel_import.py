"""Excel import for the data tabs: read an .xlsx, match its headers to the tab's columns, read every cell the way the
app stores it, and then either preview (nothing is written) or commit.

A commit writes row by row through the same functions the forms use (normalize_manual_booking / insert_booking,
fleet.create_* / update_*, insert_vessel_schedules, insert_containers), so their rules apply as they are: unique
plates (the trash included), papers already expired make a truck "not ready", a tractor's trailer plate hitches it,
port data replaces a vessel / container row with the same key. A row that fails is reported, and the others still go in.

Spec: docs/superpowers/plans/2026-12-08-excel-import.md"""
import io
import logging
import re
import unicodedata
from dataclasses import dataclass
from datetime import date, datetime, time

from backend.app.services.excel_import_specs import SPECS, IMPORT_TABS, PORT_NAMES, Col

logger = logging.getLogger("backend.services.excel_import")

MAX_ROWS = 5000
MAX_BYTES = 5 * 1024 * 1024
HEADER_SCAN_ROWS = 10
MODES = ("skip", "update", "overwrite")
_BLANKS = {"", "null", "none", "-", "n/a"}


class ImportFileError(ValueError):
    """The whole file cannot be imported (not an .xlsx, no header row, a required column missing)."""


class CellError(ValueError):
    """One cell cannot be read; it fails its row."""


# --- text helpers ------------------------------------------------------------------------------------------------
def fold(text) -> str:
    """Header / label comparison form: no accents, lower case, words separated by one space."""
    s = unicodedata.normalize("NFD", str(text or "")).replace("đ", "d").replace("Đ", "D")
    s = "".join(ch for ch in s if unicodedata.category(ch) != "Mn").lower()
    return " ".join(re.sub(r"[^0-9a-z]+", " ", s).split())


def _plain(value) -> str:
    """A cell as text: numbers without a trailing '.0', blanks (and the export's "null") as ''."""
    if value is None:
        return ""
    if isinstance(value, bool):
        return "1" if value else "0"
    if isinstance(value, float) and value.is_integer():
        value = int(value)
    if isinstance(value, datetime):
        return value.strftime("%Y-%m-%d %H:%M:%S") if value.time() != time(0) else value.strftime("%Y-%m-%d")
    if isinstance(value, date):
        return value.strftime("%Y-%m-%d")
    text = " ".join(str(value).replace(" ", " ").split())
    return "" if text.lower() in _BLANKS else text


_DMY = re.compile(r"^(\d{1,2})[/.\-](\d{1,2})[/.\-](\d{4})(?:[ T](\d{1,2}):(\d{2})(?::(\d{2}))?)?$")
_YMD = re.compile(r"^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{2}):(\d{2})(?::(\d{2}))?)?$")


def _parse_text_date(text: str) -> datetime | None:
    for rx, order in ((_DMY, (2, 1, 0)), (_YMD, (0, 1, 2))):
        m = rx.match(text)
        if m:
            g = m.groups()
            try:
                return datetime(int(g[order[0]]), int(g[order[1]]), int(g[order[2]]),
                                int(g[3] or 0), int(g[4] or 0), int(g[5] or 0))
            except ValueError:
                return None
    return None


def _as_datetime(value) -> datetime | None:
    if isinstance(value, datetime):
        return value
    if isinstance(value, date):
        return datetime(value.year, value.month, value.day)
    return None


def _number(text: str) -> float:
    """'12.5', '12,5', '12.345,6', '1,234.5' and '12 345' as numbers."""
    s = text.replace(" ", "")
    if "," in s and "." in s:
        s = s.replace(".", "").replace(",", ".") if s.rfind(",") > s.rfind(".") else s.replace(",", "")
    elif "," in s:
        s = s.replace(",", ".") if s.count(",") == 1 and len(s.split(",")[1]) != 3 else s.replace(",", "")
    return float(s)


_PORT_LOOKUP = {fold(code): code for code in PORT_NAMES}
_PORT_LOOKUP.update({fold(name): code for code, names in PORT_NAMES.items() for name in names})


def normalize_cell(col: Col, value):
    """The value `col` stores for this cell. Raises CellError when it cannot be read."""
    kind = col.kind
    moment = _as_datetime(value)
    text = _plain(value)
    if not text:
        return ""
    if kind == "date_dmy":            # booking: DD/MM/YYYY [HH:mm]
        if moment:
            return moment.strftime("%d/%m/%Y %H:%M" if moment.time() != time(0) else "%d/%m/%Y")
        return text
    if kind == "date_iso":            # fleet: YYYY-MM-DD
        moment = moment or _parse_text_date(text)
        if not moment:
            raise CellError(f"{col.labels[0]}: ngày không hợp lệ ({text}), nhập dạng DD/MM/YYYY")
        return moment.strftime("%Y-%m-%d")
    if kind == "vessel_time":         # ePort schedule: HH:MM DD/MM/YYYY
        return moment.strftime("%H:%M %d/%m/%Y") if moment else text
    if kind == "stamp":               # ePort container event: YYYY-MM-DD HH:MM:SS
        moment = moment or (_parse_text_date(text) if _DMY.match(text) else None)
        return moment.strftime("%Y-%m-%d %H:%M:%S") if moment else text
    if kind == "phone":
        digits = re.sub(r"\D", "", text)
        if isinstance(value, (int, float)) and len(digits) == 9:
            return "0" + digits       # Excel dropped the leading 0
        return text
    if kind == "id_number":
        if isinstance(value, (int, float)) and len(text) == 11:
            return text.zfill(12)     # CCCD has 12 digits, the first a 0
        return text
    if kind in ("upper", "plate"):
        return text.upper()
    if kind == "container":
        return re.sub(r"[\s.\-_/]+", "", text).upper()
    if kind == "int":
        if isinstance(value, float) and not value.is_integer():
            raise CellError(f"{col.labels[0]}: cần số nguyên ({value})")
        return text
    if kind == "weight":
        try:
            return float(value) if isinstance(value, (int, float)) else _number(text)
        except ValueError:
            raise CellError(f"{col.labels[0]}: không phải số ({text})")
    if kind == "port":
        m = re.search(r"\(([A-Za-z]{3})\)\s*$", text)
        code = m.group(1).upper() if m else _PORT_LOOKUP.get(fold(text), text.upper())
        return code
    if kind == "status":
        wanted = fold(text)
        for code, labels in col.statuses.items():
            if wanted == fold(code) or wanted in (fold(label) for label in labels):
                return code
        allowed = ", ".join(labels[0] for labels in col.statuses.values())
        raise CellError(f"{col.labels[0]}: \"{text}\" không hợp lệ (chọn một trong: {allowed})")
    return text


# --- workbook --------------------------------------------------------------------------------------------------
def _alias_map(tab: str) -> tuple[dict[str, str], set[str]]:
    """folded header -> column key, and the folded headers known but not imported."""
    cols, ignored, _ = SPECS[tab]
    aliases: dict[str, str] = {}
    for col in cols:
        for name in (col.key, *col.labels):
            aliases.setdefault(fold(name), col.key)
    try:
        from backend.app.core.database import list_export_templates
        keys = {c.key for c in cols}
        for template in list_export_templates(tab):
            for c in template.get("columns") or []:
                if c.get("key") in keys and c.get("header"):
                    aliases.setdefault(fold(c["header"]), c["key"])
    except Exception:  # templates only add aliases; never fail an import over them
        logger.warning("Export templates unavailable for import header matching", exc_info=True)
    skip = {fold(name) for name in ignored} - set(aliases)
    return aliases, skip


def read_workbook(content: bytes, sheet: str | None = None) -> tuple[list[str], str, list]:
    """(sheet names, chosen sheet, its rows as tuples of cell values)."""
    if not content:
        raise ImportFileError("File rỗng")
    if content[:4] == b"\xd0\xcf\x11\xe0":
        raise ImportFileError("File .xls (Excel 97-2003) không đọc được: hãy mở bằng Excel và lưu lại dạng .xlsx")
    if content[:2] != b"PK":
        raise ImportFileError("Không phải file Excel .xlsx")
    from openpyxl import load_workbook
    try:
        wb = load_workbook(io.BytesIO(content), read_only=True, data_only=True)
    except Exception as e:
        raise ImportFileError(f"Không đọc được file Excel: {e}")
    try:
        names = list(wb.sheetnames)
        if sheet and sheet not in names:
            raise ImportFileError(f"Không có sheet \"{sheet}\" trong file")
        ws = wb[sheet] if sheet else wb.worksheets[0]
        rows = []
        for values in ws.iter_rows(values_only=True):
            rows.append(tuple(values))
            if len(rows) > MAX_ROWS + HEADER_SCAN_ROWS + 1:
                break
        return names, ws.title, rows
    finally:
        wb.close()


@dataclass
class Parsed:
    sheets: list[str]
    sheet: str
    header_row: int                    # 1-based Excel row of the headers
    columns: list[dict]                # [{header, key | None, status: matched|ignored|unknown|duplicate}]
    rows: list[tuple[int, dict, list[str]]]   # (Excel row no, {key: value}, cell errors)
    warnings: list[str]


def parse(tab: str, content: bytes, sheet: str | None = None) -> Parsed:
    if tab not in SPECS:
        raise ImportFileError("Tab không hỗ trợ nhập Excel")
    cols, _, _ = SPECS[tab]
    by_key = {c.key: c for c in cols}
    names, title, raw = read_workbook(content, sheet)
    aliases, skip = _alias_map(tab)

    # the header row: the first of the top rows that names the most known columns (a report title may sit above it)
    best, header_idx = 0, None
    for idx, values in enumerate(raw[:HEADER_SCAN_ROWS]):
        found = len({aliases[f] for f in (fold(_plain(v)) for v in values) if f in aliases})
        if found > best:
            best, header_idx = found, idx
    if header_idx is None:
        raise ImportFileError("Không tìm thấy dòng tiêu đề: tải file mẫu để xem tên cột cần có")

    columns, positions, warnings = [], {}, []
    for pos, value in enumerate(raw[header_idx]):
        header = _plain(value)
        if not header:
            continue
        key = aliases.get(fold(header))
        if key and key in positions.values():
            columns.append({"header": header, "key": None, "status": "duplicate"})
            warnings.append(f"Cột \"{header}\" trùng với một cột khác, đã bỏ qua")
        elif key:
            positions[pos] = key
            columns.append({"header": header, "key": key, "status": "matched"})
        elif fold(header) in skip:
            columns.append({"header": header, "key": None, "status": "ignored"})
        else:
            columns.append({"header": header, "key": None, "status": "unknown"})
            warnings.append(f"Cột \"{header}\" không có trong tab này, đã bỏ qua")

    missing = [c.labels[0] for c in cols if c.required and c.key not in positions.values()]
    if tab == "booking" and not {"Booking No", "Vessel"} & set(positions.values()):
        missing.append("Số Booking hoặc Tên tàu")
    if missing:
        raise ImportFileError("File thiếu cột bắt buộc: " + ", ".join(missing))

    rows = []
    for offset, values in enumerate(raw[header_idx + 1:]):
        if not any(_plain(v) for v in values):
            continue
        if len(rows) >= MAX_ROWS:
            raise ImportFileError(f"File có quá {MAX_ROWS} dòng: hãy chia nhỏ file")
        data, errors = {}, []
        for pos, key in positions.items():
            try:
                data[key] = normalize_cell(by_key[key], values[pos] if pos < len(values) else None)
            except CellError as e:
                data[key] = _plain(values[pos])
                errors.append(str(e))
        rows.append((header_idx + offset + 2, data, errors))
    return Parsed(names, title, header_idx + 1, columns, rows, warnings)


# --- importers -------------------------------------------------------------------------------------------------
class RowError(Exception):
    pass


class Importer:
    """One tab. `find` gives the stored record a row matches (or None); `check` lists what is wrong with the row;
    `write_all` writes the planned rows and answers {row_no: error} for the ones that failed."""
    needs_collection = False

    def __init__(self, tab: str, collection_id: int | None):
        self.tab = tab
        self.cols = {c.key: c for c in SPECS[tab][0]}
        self.collection_id = collection_id

    def payload(self, data: dict) -> dict:
        return {self.cols[k].target: v for k, v in data.items() if k in self.cols}

    def dup_key(self, payload: dict):
        return None

    def find(self, payload: dict):
        return None

    def check(self, payload: dict, existing) -> tuple[list[str], list[str]]:
        return [], []

    def write_all(self, planned: list[tuple[int, dict, object]]) -> dict[int, str]:
        failed = {}
        for row_no, payload, existing in planned:
            try:
                self.write(payload, existing)
            except Exception as e:  # FleetError / ValueError: the form's own message
                failed[row_no] = str(e) or e.__class__.__name__
        return failed

    def write(self, payload: dict, existing) -> None:
        raise NotImplementedError


class BookingImporter(Importer):
    needs_collection = True

    def payload(self, data):
        return dict(data)  # normalize_manual_booking takes the export keys

    def dup_key(self, p):
        return re.sub(r"\s+", "", str(p.get("Booking No") or "")).upper() or None

    def find(self, p):
        from backend.app.core.database import find_duplicate_booking_ids
        no = str(p.get("Booking No") or "").strip()
        ids = find_duplicate_booking_ids(self.collection_id, no) if no else []
        return ids[-1] if ids else None

    def check(self, p, existing):
        from backend.app.services.booking_validation import normalize_manual_booking
        _, errors = normalize_manual_booking(p, require_identity=existing is None)
        return errors, []

    def write(self, p, existing):
        from backend.app.core import database as db
        from backend.app.services.booking_validation import normalize_manual_booking
        data, errors = normalize_manual_booking(p, require_identity=existing is None)
        if errors:
            raise RowError("; ".join(errors))
        if existing is None:
            db.insert_booking(self.collection_id, data)
            return
        status = data.pop("Trạng thái", "")
        db.update_booking(existing, data)
        if status:
            db.set_booking_status([existing], status)


class _PortRowImporter(Importer):
    """Vessel schedules and container events: rows keyed like the port's own, stored through the port lookup's insert
    (so cut-offs, gate-in statuses and change notifications follow). A row is written whole: "update" keeps the
    stored value of a blank cell."""
    needs_collection = True
    table = ""
    key_fields: tuple[str, ...] = ()

    def dup_key(self, p):
        return tuple(str(p.get(f) or "").upper() for f in self.key_fields)

    def find(self, p):
        from backend.app.core.database import get_connection, _select_dicts
        where = " AND ".join(f"UPPER(COALESCE({f}, '')) = ?" for f in self.key_fields)
        with get_connection() as conn:
            rows = _select_dicts(conn, f"SELECT * FROM {self.table} WHERE collection_id = ? AND {where} LIMIT 1;",
                                 (self.collection_id, *self.dup_key(p)))
        return rows[0] if rows else None

    def merged(self, p, existing, mode):
        if existing is None:
            return {f: "" for f in self.cols} | p
        # the whole stored row (INSERT OR REPLACE rewrites it): columns the file cannot hold, like ePort's item_key, stay
        stored = {k: v for k, v in existing.items() if k not in ("id", "collection_id", "queried_at")}
        # overwrite: every column of the file, blanks included; update: only the filled cells
        return stored | (p if mode == "overwrite" else {k: v for k, v in p.items() if v not in ("", None)})

    def write_all(self, planned):
        rows = [p for _, p, _ in planned]
        if not rows:
            return {}
        try:
            self.insert(rows)  # one batch: one change check, one cut-off / gate-in refresh
        except Exception as e:
            logger.exception(f"Excel import of {self.table} failed")
            return {row_no: f"Không ghi được: {e}" for row_no, _, _ in planned}
        return {}


class VesselImporter(_PortRowImporter):
    table = "vessel_schedules"
    key_fields = ("site_id", "vessel_name", "in_out_voyage")

    def check(self, p, existing):
        errors = [f"Thiếu {self.cols[f].labels[0]}" for f in self.key_fields if not p.get(f)]
        warnings = [] if not p.get("site_id") or p["site_id"] in PORT_NAMES else [f"Mã cảng lạ: {p['site_id']}"]
        return errors, warnings

    def insert(self, rows):
        from backend.app.core.database import insert_vessel_schedules
        insert_vessel_schedules(self.collection_id, rows, source="manual")


def iso6346_ok(number: str) -> bool:
    """Owner code, category, 6 digits and the check digit (ISO 6346)."""
    if not re.match(r"^[A-Z]{3}[UJZ]\d{7}$", number):
        return False
    values, v = {}, 10
    for ch in "ABCDEFGHIJKLMNOPQRSTUVWXYZ":
        if v % 11 == 0:
            v += 1
        values[ch] = v
        v += 1
    total = sum((values[c] if c.isalpha() else int(c)) * 2 ** i for i, c in enumerate(number[:10]))
    return total % 11 % 10 == int(number[10])


class ContainerImporter(_PortRowImporter):
    table = "containers"
    key_fields = ("containerno", "event_time", "event_type")

    def check(self, p, existing):
        if not p.get("containerno"):
            return ["Thiếu Số Container"], []
        warnings = [] if iso6346_ok(p["containerno"]) else [f"Số container {p['containerno']} sai định dạng / số kiểm tra"]
        return [], warnings

    def insert(self, rows):
        from backend.app.core.database import insert_containers
        insert_containers(self.collection_id, rows, source="manual")


class VehicleImporter(Importer):
    def __init__(self, tab, collection_id):
        super().__init__(tab, collection_id)
        self.category = "truck" if tab == "fleet_truck" else "tractor"

    def dup_key(self, p):
        from backend.app.core.fleet import plate_key
        return plate_key(p.get("plate")) or None

    def find(self, p):
        from backend.app.core import fleet
        key = fleet.plate_key(p.get("plate"))
        if not key:
            return None
        with fleet._conn() as conn:
            row = conn.execute("SELECT id, plate, category, deleted_at FROM fleet_vehicles WHERE plate_key = ?;",
                               (key,)).fetchone()
        if not row:
            return None
        if row[3]:
            raise RowError(f"Biển số {row[1]} đang nằm trong thùng rác: hãy khôi phục xe đó hoặc xóa hẳn")
        if row[2] != self.category:
            other = "Xe tải" if row[2] == "truck" else "Đầu kéo"
            raise RowError(f"Biển số {row[1]} là {other.lower()}: hãy nhập ở tab {other}")
        return row[0]

    def check(self, p, existing):
        from backend.app.core import fleet
        try:
            fleet._clean_vehicle(p, partial=existing is not None)
        except fleet.FleetError as e:
            return [str(e)], []
        return [], []

    def write(self, p, existing):
        from backend.app.core import fleet
        if existing is None:
            fleet.create_vehicle({**p, "category": self.category})
        else:
            fleet.update_vehicle(existing, p)


class DriverImporter(Importer):
    def dup_key(self, p):
        from backend.app.core.fleet import phone_key, id_number_key
        return phone_key(p.get("phone")) or id_number_key(p.get("id_number")) or None

    def find(self, p):
        from backend.app.core import fleet
        phone, card = fleet.phone_key(p.get("phone")), fleet.id_number_key(p.get("id_number"))
        if not phone and not card:
            return None
        with fleet._conn() as conn:
            rows = conn.execute("SELECT id, phone, id_number, name FROM fleet_drivers WHERE deleted_at IS NULL;").fetchall()
        by_phone = next((r for r in rows if phone and fleet.phone_key(r[1]) == phone), None)
        if by_phone:
            return by_phone[0]
        by_card = next((r for r in rows if card and fleet.id_number_key(r[2]) == card), None)
        if not by_card:
            return None
        if phone and fleet.phone_key(by_card[1]):
            # a new phone with someone else's CCCD: two people or a typo, never silently the same driver
            raise RowError(f"CCCD {p.get('id_number')} đã thuộc về tài xế {by_card[3]} (SĐT {by_card[1]}): "
                           "kiểm tra lại SĐT hoặc CCCD")
        return by_card[0]

    def check(self, p, existing):
        from backend.app.core import fleet
        try:
            fleet._clean_driver(p, partial=existing is not None)
            with fleet._conn() as conn:
                fleet._check_driver_unique(conn, p.get("phone", ""), p.get("id_number", ""), existing)
        except fleet.FleetError as e:
            return [str(e)], []
        return [], []

    def write(self, p, existing):
        from backend.app.core import fleet
        if existing is None:
            fleet.create_driver(p)
        else:
            fleet.update_driver(existing, p)


class TrailerImporter(Importer):
    def dup_key(self, p):
        from backend.app.core.fleet import plate_key
        return plate_key(p.get("plate")) or None

    def find(self, p):
        from backend.app.core import fleet
        key = fleet.plate_key(p.get("plate"))
        if not key:
            return None
        with fleet._conn() as conn:
            row = conn.execute("SELECT id, plate, deleted_at FROM fleet_trailers WHERE plate_key = ?;", (key,)).fetchone()
        if not row:
            return None
        if row[2]:
            raise RowError(f"Moóc {row[1]} đang nằm trong thùng rác: hãy khôi phục moóc đó hoặc xóa hẳn")
        return row[0]

    def check(self, p, existing):
        from backend.app.core import fleet, fleet_trailers
        try:
            fleet_trailers._clean(p, partial=existing is not None)
        except fleet.FleetError as e:
            return [str(e)], []
        return [], []

    def write(self, p, existing):
        from backend.app.core import fleet_trailers
        if existing is None:
            fleet_trailers.create_trailer(p)
        else:
            fleet_trailers.update_trailer(existing, p)


IMPORTERS = {
    "booking": BookingImporter, "vessel": VesselImporter, "container": ContainerImporter,
    "fleet_vehicle": VehicleImporter, "fleet_truck": VehicleImporter,
    "fleet_driver": DriverImporter, "fleet_trailer": TrailerImporter,
}


def importer_for(tab: str, collection_id: int | None) -> Importer:
    if tab not in IMPORTERS:
        raise ImportFileError("Tab không hỗ trợ nhập Excel")
    imp = IMPORTERS[tab](tab, collection_id)
    if imp.needs_collection and not collection_id:
        raise ImportFileError("Hãy chọn bộ sưu tập trước khi nhập")
    return imp


# --- preview / commit ------------------------------------------------------------------------------------------
def _plan(imp: Importer, rows: list[tuple[int, dict, list[str]]], mode: str):
    """Each row's status (new / update / skip / error), with the payload to write."""
    if mode not in MODES:
        raise ImportFileError(f"Chế độ không hợp lệ: {mode}")
    seen: dict = {}
    out = []
    for row_no, data, cell_errors in rows:
        payload = imp.payload(data)
        errors, warnings, existing = list(cell_errors), [], None
        key = imp.dup_key(payload)
        if key and key in seen:
            errors.append(f"Trùng với dòng {seen[key]} trong file")
        elif key:
            seen[key] = row_no
        if not errors:
            try:
                existing = imp.find(payload)
            except RowError as e:
                errors.append(str(e))
        status = "error" if errors else "new" if existing is None else "skip" if mode == "skip" else "update"
        if status == "update":
            if isinstance(imp, _PortRowImporter):
                payload = imp.merged(payload, existing, mode)
            elif mode == "update":
                payload = {k: v for k, v in payload.items() if v not in ("", None)}
        elif status == "new" and isinstance(imp, _PortRowImporter):
            payload = imp.merged(payload, None, mode)
        if status in ("new", "update"):
            problems, notes = imp.check(payload, existing if status == "update" else None)
            errors += problems
            warnings += notes
            if problems:
                status = "error"
        out.append({"row_no": row_no, "status": status, "data": data, "payload": payload, "errors": errors,
                    "warnings": warnings, "existing": existing})
    return out


def _counts(planned) -> dict:
    counts = {"new": 0, "update": 0, "skip": 0, "error": 0}
    for r in planned:
        counts[r["status"]] += 1
    return counts


def preview(tab: str, content: bytes, mode: str = "skip", collection_id: int | None = None,
            sheet: str | None = None) -> dict:
    imp = importer_for(tab, collection_id)
    parsed = parse(tab, content, sheet)
    planned = _plan(imp, parsed.rows, mode)
    return {
        "tab": tab, "sheets": parsed.sheets, "sheet": parsed.sheet, "header_row": parsed.header_row,
        "columns": parsed.columns, "warnings": parsed.warnings, "mode": mode, "counts": _counts(planned),
        "rows": [{"row_no": r["row_no"], "status": r["status"], "data": r["data"], "errors": r["errors"],
                  "warnings": r["warnings"], "existing_id": r["existing"] if isinstance(r["existing"], int)
                  else (r["existing"] or {}).get("id")} for r in planned],
    }


def commit(tab: str, rows: list[dict], mode: str = "skip", collection_id: int | None = None) -> dict:
    """Writes the previewed rows ({row_no, data}), checking each again (the data may have changed since)."""
    imp = importer_for(tab, collection_id)
    if len(rows) > MAX_ROWS:
        raise ImportFileError(f"Tối đa {MAX_ROWS} dòng mỗi lần nhập")
    clean = []
    for i, r in enumerate(rows):
        # each cell is read again (reading is idempotent), so a bad cell still fails its row
        data, errors = {}, []
        for key, value in (r.get("data") or {}).items():
            if key not in imp.cols:
                continue
            try:
                data[key] = normalize_cell(imp.cols[key], value)
            except CellError as e:
                data[key] = _plain(value)
                errors.append(str(e))
        clean.append((int(r.get("row_no") or i + 1), data, errors))
    planned = _plan(imp, clean, mode)
    todo = [(r["row_no"], r["payload"], r["existing"]) for r in planned if r["status"] in ("new", "update")]
    failed = imp.write_all(todo)
    result = {"created": 0, "updated": 0, "skipped": 0, "errors": []}
    for r in planned:
        if r["status"] == "skip":
            result["skipped"] += 1
        elif r["status"] == "error":
            result["errors"].append({"row_no": r["row_no"], "message": "; ".join(r["errors"])})
        elif r["row_no"] in failed:
            result["errors"].append({"row_no": r["row_no"], "message": failed[r["row_no"]]})
        else:
            result["created" if r["status"] == "new" else "updated"] += 1
    logger.info(f"Excel import tab={tab} collection={collection_id} mode={mode} created={result['created']} "
                f"updated={result['updated']} skipped={result['skipped']} errors={len(result['errors'])}")
    return result


# --- blank template --------------------------------------------------------------------------------------------
_KIND_HINTS = {
    "date_dmy": "Ngày DD/MM/YYYY hoặc DD/MM/YYYY HH:mm (ô ngày của Excel cũng được)",
    "date_iso": "Ngày DD/MM/YYYY (ô ngày của Excel cũng được)",
    "vessel_time": "HH:mm DD/MM/YYYY (ô ngày giờ của Excel cũng được)",
    "stamp": "DD/MM/YYYY HH:mm hoặc YYYY-MM-DD HH:mm:ss",
    "int": "Số nguyên", "weight": "Số (tấn), VD 12,5",
    "phone": "Số điện thoại", "id_number": "Số CCCD 12 số",
    "plate": "Biển số, VD 51C-123.45", "container": "Số cont, VD MSCU1234565",
    "port": "Mã cảng: " + ", ".join(PORT_NAMES),
}


def template_workbook(tab: str) -> io.BytesIO:
    """An empty import file for `tab`: its headers (required ones red) and a guide sheet."""
    if tab not in SPECS:
        raise ImportFileError("Tab không hỗ trợ nhập Excel")
    from openpyxl import Workbook
    from openpyxl.styles import Alignment, Font, PatternFill
    cols, _, title = SPECS[tab]
    wb = Workbook()
    ws = wb.active
    ws.title = title[:31]
    for i, col in enumerate(cols, start=1):
        cell = ws.cell(row=1, column=i, value=col.labels[0])
        color = "C0392B" if col.required else "2C3E50"
        cell.fill = PatternFill(start_color=color, end_color=color, fill_type="solid")
        cell.font = Font(bold=True, color="FFFFFF")
        cell.alignment = Alignment(horizontal="center", vertical="center", wrap_text=True)
        ws.column_dimensions[cell.column_letter].width = max(len(col.labels[0]) + 4, 14)
        if col.kind in ("phone", "id_number", "plate", "container", "date_dmy", "date_iso", "vessel_time", "stamp"):
            for r in range(2, 502):  # typed as text so Excel keeps leading zeros
                ws.cell(row=r, column=i).number_format = "@"
    ws.freeze_panes = "A2"

    guide = wb.create_sheet("Hướng dẫn")
    guide.append(["Cột", "Bắt buộc", "Cách nhập / giá trị hợp lệ", "Tên khác được chấp nhận"])
    for cell in guide[1]:
        cell.font = Font(bold=True)
    for col in cols:
        hint = _KIND_HINTS.get(col.kind, "Chữ")
        if col.kind == "status":
            hint = "Một trong: " + ", ".join(labels[0] for labels in col.statuses.values())
        guide.append([col.labels[0], "Có" if col.required else "", hint, ", ".join(col.labels[1:])])
    if tab == "booking":
        guide.append(["", "", "Mỗi dòng cần ít nhất Số Booking hoặc Tên tàu.", ""])
    guide.append(["", "", "Dòng tiêu đề có thể nằm trong 10 dòng đầu; cột lạ được bỏ qua. File xuất từ app nhập lại được.", ""])
    for letter, width in zip("ABCD", (28, 10, 70, 50)):
        guide.column_dimensions[letter].width = width
    out = io.BytesIO()
    wb.save(out)
    out.seek(0)
    return out
