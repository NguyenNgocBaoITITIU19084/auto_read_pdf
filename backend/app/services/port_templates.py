"""Booking → port container-registration sheet (EIR "GIAO_CONT_HANG"), one row per container.

Each port takes its own template file (kept in resources/port_templates with the header comments the port
expects). The booking gives the vessel, voyage, ports and how many rows; the containers ePort lookups found for
the booking number give container no, seal, size and weight. Size falls back to the booking's equipment type;
max gross is not known to the app and stays blank.
"""
import io
import re
from pathlib import Path

TEMPLATE_DIR = Path(__file__).resolve().parent.parent / "resources" / "port_templates"

PHUONG_AN = "HBCX"        # hạ bãi chờ xuất
PHUONG_TIEN_TRUCK = "1"
MAX_ROWS_PER_BOOKING = 200

# Shared columns of the EIR sheet (same letters in both templates)
_COMMON = {"STT": "A", "PHUONG_AN": "B", "CHU_KHAI_THAC": "C", "SO_BOOK": "D", "TEN_TAU_XUAT": "E",
           "MA_CHUYEN": "F", "CANG_CHUYEN_TAI": "G", "CANG_DICH": "H", "SO_CONT": "I", "SO_SEAL": "J",
           "KICH_CO": "K", "TRONG_LUONG": "L", "VGM": "M", "PHUONG_TIEN": "X"}

PORT_TEMPLATES = {
    "cat_lai": {
        "label": "Cát Lái (CTL)",
        "file": "cat_lai.xlsx",
        "last_col": "AH",
        # CTL asks to leave P/Q/R empty: goods and owner go in the extra columns
        "columns": {**_COMMON, "TEN_HANG": "AE", "CHU_HANG": "AF"},
    },
    "clgn_hbcx": {
        "label": "CLGN",
        "file": "clgn_hbcx.xlsx",
        "last_col": "AD",
        "columns": {**_COMMON, "TEN_HANG": "P", "CHU_HANG": "R"},
    },
}

_PAREN_RE = re.compile(r"\([^)]*\)")


def split_vessel(vessel) -> tuple[str, str]:
    """'MAERSK ALTAIR 645E' → ('MAERSK ALTAIR', '645E'). The voyage is the last word when it has a digit;
    a service suffix like '(EC2)' is dropped first."""
    words = " ".join(_PAREN_RE.sub(" ", str(vessel or "")).split()).split(" ")
    words = [w for w in words if w]
    if len(words) >= 2 and any(c.isdigit() for c in words[-1]):
        return " ".join(words[:-1]), words[-1]
    return " ".join(words), ""


# ISO 6346 type group → the port's 2-digit type suffix (2200 dry, 2232 reefer, 2251 open top, 2263 flat, 2270 tank)
_ISO_GROUP = {"G": "00", "V": "00", "B": "00", "S": "00", "R": "32", "H": "32", "U": "51", "P": "63", "T": "70"}
# Booking equipment ("40'HC", "20'DRY ST", "40RH") → the same code
_EQUIPMENT = [
    (re.compile(r"^45.*(HC|HQ|HIGH)"), "L500"),
    (re.compile(r"^40.*(RH|RF.*HC|HC.*RF|REEFER.*HC)"), "4532"),
    (re.compile(r"^20.*(RF|REEFER)"), "2232"),
    (re.compile(r"^40.*(RF|REEFER)"), "4232"),
    (re.compile(r"^40.*(OT|OPEN)"), "4251"),
    (re.compile(r"^20.*(OT|OPEN)"), "2251"),
    (re.compile(r"^40.*(FR|FLAT)"), "4263"),
    (re.compile(r"^20.*(FR|FLAT)"), "2263"),
    (re.compile(r"^20.*(TK|TANK)"), "2270"),
    (re.compile(r"^40.*(HC|HQ|HIGH)"), "4500"),
    (re.compile(r"^40.*(GP|DC|DV|DRY|ST)"), "4200"),
    (re.compile(r"^20.*(GP|DC|DV|DRY|ST)"), "2200"),
]


def size_from_iso(iso) -> str:
    """ePort ISO '45G1' → '4500', '22R1' → '2232'; '' when it isn't a size-type code."""
    code = re.sub(r"\s+", "", str(iso or "")).upper()
    if len(code) != 4 or code[2] not in _ISO_GROUP:
        return ""
    return code[:2] + _ISO_GROUP[code[2]]


def size_from_equipment(equipment) -> str:
    """Booking equipment type '40'HC' → '4500'; '' when unknown."""
    text = re.sub(r"[^A-Z0-9]", "", str(equipment or "").upper())
    return next((code for pattern, code in _EQUIPMENT if pattern.search(text)), "")


def _number(value) -> float:
    try:
        return float(str(value).replace(",", "."))
    except (TypeError, ValueError):
        return 0.0


def container_weight(container: dict) -> tuple[str, bool]:
    """(weight in tonnes as text, whether it is a certified VGM). Certified weight first, then the gross ePort
    shows; kilograms (above 100) are turned into tonnes."""
    for key, certified in (("certified_weight", True), ("gross", False), ("gate_gross_wt", False),
                           ("container_gross", False)):
        n = _number(container.get(key))
        if n > 0:
            tonnes = n / 1000 if n > 100 else n
            return f"{round(tonnes, 3):g}", certified
    return "", False


def container_count(qty) -> int:
    m = re.search(r"\d+", str(qty or ""))
    n = int(m.group()) if m else 0
    return min(max(n, 1), MAX_ROWS_PER_BOOKING)


def _text(value) -> str:
    return " ".join(str(value or "").split())


def booking_rows(booking: dict, goods: str = "", owner: str = "", containers: list[dict] | None = None) -> list[dict]:
    """The sheet's fields for one booking, one row per container: its Q'ty, or more when ePort found more
    containers for the booking. Found containers fill the first rows; the rest keep only the booking's size."""
    vessel, voyage = split_vessel(booking.get("Vessel"))
    dest = _text(booking.get("Port of Discharging")) or _text(booking.get("Place of Delivery"))
    row = {
        "PHUONG_AN": PHUONG_AN,
        "CHU_KHAI_THAC": _text(booking.get("Carrier")),
        "SO_BOOK": _text(booking.get("Booking No")),
        "TEN_TAU_XUAT": vessel,
        "MA_CHUYEN": voyage,
        "CANG_CHUYEN_TAI": _text(booking.get("T/S Port")),
        "CANG_DICH": dest,
        "PHUONG_TIEN": PHUONG_TIEN_TRUCK,
        "TEN_HANG": _text(goods),
        "CHU_HANG": _text(owner),
    }
    containers = [c for c in (containers or []) if _text(c.get("containerno"))]
    size = size_from_equipment(booking.get("Equipment Type"))
    rows = []
    for i in range(max(container_count(booking.get("Q'ty")), len(containers))):
        r = {**row, "KICH_CO": size}
        if i < len(containers):
            c = containers[i]
            weight, certified = container_weight(c)
            r.update(SO_CONT=_text(c.get("containerno")).upper(), SO_SEAL=_text(c.get("item_seal_no")),
                     KICH_CO=size_from_iso(c.get("iso")) or size, TRONG_LUONG=weight, VGM="Y" if certified else "")
        rows.append(r)
    return rows


def _spec(template: str) -> dict:
    spec = PORT_TEMPLATES.get(template)
    if not spec:
        raise ValueError(f"Unknown port template: {template}")
    return spec


def sheet_grid(template: str, bookings: list[dict], goods: str = "", owner: str = "") -> tuple[list[str], list[list[str]]]:
    """(the template's headers, one row of cell texts per container) — what the file holds, for export and preview.
    A booking's "containers" (ePort lookups for its number) fill the container columns."""
    from openpyxl import load_workbook
    from openpyxl.utils import column_index_from_string

    spec = _spec(template)
    ws = load_workbook(TEMPLATE_DIR / spec["file"], read_only=True).active
    last = column_index_from_string(spec["last_col"])
    headers = [str(v or "") for v in next(ws.iter_rows(min_row=1, max_row=1, max_col=last, values_only=True))]
    index = {key: column_index_from_string(letter) - 1 for key, letter in spec["columns"].items()}

    grid = []
    for i, data in enumerate((r for b in bookings for r in booking_rows(b, goods, owner, b.get("containers"))), start=1):
        row = [""] * last
        row[index["STT"]] = str(i)
        for key, col in index.items():
            if key != "STT" and data.get(key):
                row[col] = data[key]
        grid.append(row)
    return headers, grid


def export_port_template(template: str, bookings: list[dict], goods: str = "", owner: str = "") -> io.BytesIO:
    spec = _spec(template)
    if not bookings:
        raise ValueError("No bookings to export")
    _, grid = sheet_grid(template, bookings, goods, owner)

    from openpyxl import load_workbook
    from openpyxl.styles import Border, Side

    wb = load_workbook(TEMPLATE_DIR / spec["file"])
    ws = wb.active
    if ws.max_row > 1:
        ws.delete_rows(2, ws.max_row)

    side = Side(style="thin")
    border = Border(left=side, right=side, top=side, bottom=side)
    for r, values in enumerate(grid, start=2):
        # Every cell is text with a border, like the port's sample, so typed container / seal numbers stay as typed
        for c, value in enumerate(values, start=1):
            cell = ws.cell(row=r, column=c, value=value or None)
            cell.number_format = "@"
            cell.border = border

    cols = spec["columns"]
    for key, width in (("SO_BOOK", 18), ("TEN_TAU_XUAT", 24), ("CANG_DICH", 22), ("CANG_CHUYEN_TAI", 18)):
        letter = cols[key]
        current = ws.column_dimensions[letter].width or 0
        ws.column_dimensions[letter].width = max(current, width)
    ws.freeze_panes = "A2"

    buf = io.BytesIO()
    wb.save(buf)
    buf.seek(0)
    return buf
