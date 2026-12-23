"""Fuel report photos: what one photo says, and how a run of photos becomes fills.

A fill at the gate is reported as a run of photos from one person, often for several trucks at once:
- "TẠO PHIẾU THÀNH CÔNG" screenshot of the fuel app: ticket code (FLM000043044), date and time, plate, litres;
- the fuel app's form: plate, litres and "Nhập số KM hiện tại" (ODO);
- the truck's plate;
- the pump display (TỔNG SỐ / LÍT / ĐƠN GIÁ): litres;
- the dashboard: ODO.

`read_photo_text` reads the text local OCR (or the photo's caption) gives: rule based. OCR often lists every label
first and every value after, so values are found by their own shape (a ticket code, a date, a plate, "400 Lít"),
not by the label beside them.

`assemble` turns one run of read photos into fills: one per truck plate. A photo with no plate goes to the fill
with the same litres (pump display), else to the fill of the photo next to it (dashboard after the truck's plate).
"""
import re
from typing import Any, Optional

from backend.app.services.fuel_parser import _PLATE_RE, clean_plate, fold, mentions_urea, parse_liters, parse_odo

KINDS = ("ticket", "form", "odometer", "pump", "plate", "other")
KIND_LABELS = {
    "ticket": "Ảnh phiếu", "form": "Ảnh form nhập KM", "odometer": "Ảnh đồng hồ ODO", "pump": "Ảnh trụ bơm",
    "plate": "Ảnh biển số", "other": "Ảnh",
}

# FLM000043044 (container trucks' app) or CD-2612183 (rigid trucks' app)
_TICKET_CODE = re.compile(r"(?<![a-z0-9])([a-z]{2,4})(-?)(\d{6,})(?![a-z0-9])")
_DATE_TIME = re.compile(r"(\d{1,2})(?:/|\s+th\s*)(\d{1,2})(?:/|,\s*)(\d{4})\D{0,12}?(\d{1,2})[:h](\d{2})(?::(\d{2}))?")
_LITERS = re.compile(r"(\d[\d.,]*)\s*(?:lit|lít|ltr|l)(?![a-z%])")
_ODO = re.compile(r"(?<![a-z])(?:odo|o\.d\.o)[ \t]*[:=\-]?[ \t]*(\d[\d., \t]{2,10}\d)\s*(?:km)?")
_KM_NUM = re.compile(r"(\d{1,3}(?:[.,\s]\d{3})+|\d{4,7})\s*km")
_DECIMAL = re.compile(r"(?<![\d.,])(\d{1,5}[.,]\d{2})(?![\d])")
_GROUPED = re.compile(r"(?<![\d.,])(\d{1,3}(?:[.,]\d{3})+|\d{4,7})(?![\d.,])")
_SMALL = re.compile(r"(?m)^\s*(\d{1,4}(?:[.,]\d{1,2})?)\s*$")


def ticket_code(m: re.Match) -> str:
    """'flm000043044' -> 'FLM000043044', 'cd-2612183' -> 'CD-2612183'."""
    return f"{m.group(1)}{m.group(2)}{m.group(3)}".upper()


def ticket_key(ticket: str) -> str:
    """The same ticket however it was typed: 'cd 2612183', 'CD-2612183' -> 'CD2612183'."""
    return re.sub(r"[^A-Z0-9]", "", (ticket or "").upper())


def _plates(text: str) -> list[str]:
    return [clean_plate(m.group(1)) for m in _PLATE_RE.finditer(text)]


def _when(text: str) -> str:
    m = _DATE_TIME.search(text)
    if not m:
        return ""
    d, mo, y, h, mi, sec = (int(x or 0) for x in m.groups())
    if not (1 <= d <= 31 and 1 <= mo <= 12 and 0 <= h <= 23 and 0 <= mi <= 59):
        return ""
    return f"{y:04d}-{mo:02d}-{d:02d} {h:02d}:{mi:02d}:{sec:02d}"


def read_photo_text(text: str) -> dict:
    """{kind, plate, liters, ticket_no, odo, at, fields}: what a photo's text says ('' / None when not there)."""
    f = fold(text)
    out: dict[str, Any] = {"kind": "other", "plate": "", "liters": None, "ticket_no": "", "odo": None, "at": ""}
    plates = _plates(f)
    # dates and plates hold digits that must not be read as litres or km
    bare = _DATE_TIME.sub(" ", f)
    for p in _PLATE_RE.finditer(bare):
        bare = bare.replace(p.group(0), " ")

    code = _TICKET_CODE.search(f) if "phieu" in f else None
    if code:
        # the ticket code's digits are no litres, km or ODO
        bare = bare.replace(code.group(0), " ")
    is_form = "km hien tai" in f or "so km" in f or ("nhap so" in f and "km" in f)
    urea = "diesel" not in f and mentions_urea(f)
    if urea:
        out["product"] = "urea"
    new_app = ("do dau" in f or "dau diesel" in f or urea) and (
        "driver app" in f or ("tieu thu" in f and "chuan" in f and "100km" in f.replace(" ", "")))
    if new_app:
        # On the Driver App card OCR can read the numeric province as SO (50).
        # Only repair the two digits directly before the series and a hyphenated suffix.
        if not plates:
            fixed = re.sub(r"(?<![a-z0-9])([0-9so]{2})(?=[a-z]{1,2}-[0-9]{3}[.]?[0-9]{1,2}\b)",
                           lambda m: m[1].replace("s", "5").replace("o", "0"), f)
            plates = _plates(fixed)
        liters = _LITERS.search(bare)
        out.update(kind="ticket", app_kind="new", plate=plates[0] if plates else "",
                   ticket_no=ticket_code(code) if code else "", liters=parse_liters(liters.group(1)) if liters else None)
    elif code and not is_form:
        out["kind"] = "ticket"
        out["ticket_no"] = ticket_code(code)
        out["at"] = _when(f)
        out["plate"] = plates[0] if plates else ""
        m = _LITERS.search(bare.replace("0.5%", " "))
        out["liters"] = parse_liters(m.group(1)) if m else None
    elif is_form:
        # the fuel app's form: the rigid trucks' one also carries the ticket code ("Mã phiếu: CD-2612183")
        out["kind"] = "form"
        out["ticket_no"] = ticket_code(code) if code else ""
        out["plate"] = plates[0] if plates else ""
        nums = [g for g in _GROUPED.findall(bare)]
        if nums:
            out["odo"] = max(parse_odo(n) or 0 for n in nums) or None
        small = [parse_liters(s) for s in _SMALL.findall(bare)]
        small = [s for s in small if s and s != out["odo"] and s <= 2000]
        m = _LITERS.search(bare)
        out["liters"] = parse_liters(m.group(1)) if m else (small[0] if small else None)
    elif _ODO.search(f) or ("trip" in f and _KM_NUM.search(f)):
        out["kind"] = "odometer"
        m = _ODO.search(f)
        if m:
            out["odo"] = parse_odo(m.group(1))
        else:
            # the larger km figure on a dashboard is the ODO, the smaller one the trip
            out["odo"] = max(parse_odo(n) or 0 for n in _KM_NUM.findall(f)) or None
    elif ("don gia" in f or "tong so" in f or "ng so" in f) and "lit" in f:
        out["kind"] = "pump"
        decimals = _DECIMAL.findall(bare)
        # the display reads TỔNG SỐ, LÍT, ĐƠN GIÁ top to bottom: litres are the second figure
        if len(decimals) >= 2:
            out["liters"] = parse_liters(decimals[1])
        elif decimals:
            out["liters"] = parse_liters(decimals[0])
    elif plates:
        out["kind"] = "plate"
        out["plate"] = plates[0]
    if out["kind"] != "other" and not out["at"]:
        out["at"] = _when(f)
    out["fields"] = sum(1 for k in ("plate", "liters", "ticket_no", "odo") if out[k] not in (None, ""))
    return out


def useful(read: dict) -> bool:
    """A photo read well enough: it says what it is and at least one figure of a fill."""
    return read.get("kind") not in (None, "", "other") and bool(read.get("fields"))


def _key(plate: str) -> str:
    return re.sub(r"[\s.\-_/]+", "", plate or "").upper()


def assemble(photos: list[dict]) -> list[dict]:
    """`photos`: one run in send order, each {message_id, created_at, read: {...}}. Returns the fills:
    {plate, liters, ticket_liters, pump_liters, ticket_no, odo, fuel_at, anchor, evidence: [message_id...],
    parts: [(kind, read)...]}. `liters` is the pump's figure when there is one, `ticket_liters` the ticket's."""
    owner: list[Optional[str]] = [None] * len(photos)
    fills: dict[str, dict] = {}
    tickets_by_plate: dict[str, set[str]] = {}
    for p in photos:
        read = p["read"]
        code = ticket_key(read.get("ticket_no", ""))
        if code:
            tickets_by_plate.setdefault(_key(read.get("plate", "")), set()).add(code)
    known_plates = {_key(p["read"].get("plate", "")) for p in photos} - {""}
    if len(known_plates) == 1 and len(tickets_by_plate.get("", set())) == 1:
        tickets_by_plate.setdefault(next(iter(known_plates)), set()).update(tickets_by_plate[""])
    for i, p in enumerate(photos):
        read = p["read"]
        plate = _key(read.get("plate", ""))
        tickets = tickets_by_plate.get(plate, set())
        code = ticket_key(read.get("ticket_no", ""))
        k = "ticket:" + code if code else "ticket:" + next(iter(tickets)) if len(tickets) == 1 else plate
        if k:
            fills.setdefault(k, {"items": []})
            owner[i] = k
    if not fills:
        if not photos:
            return []
        fills["?"] = {"items": []}
        owner = ["?"] * len(photos)

    def litres_of(k: str) -> Optional[float]:
        for i, p in enumerate(photos):
            if owner[i] == k and p["read"].get("liters") is not None and p["read"].get("kind") in ("ticket", "form"):
                return p["read"]["liters"]
        return None

    # a pump display goes to the truck with the same litres
    for i, p in enumerate(photos):
        r = p["read"]
        if owner[i] is None and r.get("kind") == "pump" and r.get("liters") is not None:
            hits = [k for k in fills if litres_of(k) is not None and abs(litres_of(k) - r["liters"]) < 0.6]
            if len(hits) == 1:
                owner[i] = hits[0]
    # the rest: the truck of the nearest photo that has one (the earlier one on a tie)
    fixed = list(owner)
    for i in range(len(photos)):
        if fixed[i] is not None:
            continue
        for d in range(1, len(photos)):
            before = fixed[i - d] if i - d >= 0 else None
            after = fixed[i + d] if i + d < len(photos) else None
            if before or after:
                owner[i] = (f"unassigned:{i}" if before and after and before != after and before.startswith("ticket:") and after.startswith("ticket:") and len(known_plates) == 1 else before or after)
                fills.setdefault(owner[i], {"items": []})
                break
    for i, p in enumerate(photos):
        if owner[i]:
            fills[owner[i]]["items"].append(p)

    order = {"ticket": 0, "form": 1, "pump": 2, "odometer": 3, "plate": 4, "other": 5}
    out = []
    for k, fill in fills.items():
        items = fill["items"]
        if not items:
            continue
        ranked = sorted(items, key=lambda p: order.get(p["read"].get("kind"), 9))

        def first(field: str, kinds: tuple[str, ...] = ()) -> Any:
            for p in ranked:
                if kinds and p["read"].get("kind") not in kinds:
                    continue
                v = p["read"].get(field)
                if v not in (None, ""):
                    return v
            return None

        ticket = next((p for p in ranked if p["read"].get("kind") == "ticket"), None)
        pumped = first("liters", ("pump",))
        allowed = first("liters", ("ticket", "form"))
        out.append({
            "plate": first("plate") or "",
            # what was pumped counts; the ticket's litres stand in only when no pump display was read
            "liters": pumped if pumped is not None else allowed if allowed is not None else first("liters"),
            "ticket_liters": allowed,
            "pump_liters": pumped,
            "ticket_no": first("ticket_no") or "",
            "odo": first("odo", ("form", "odometer")) or first("odo"),
            "fuel_at": first("at") or items[0]["created_at"],
            "anchor": (ticket or items[0])["message_id"],
            "evidence": [p["message_id"] for p in items],
            "parts": [(p["read"].get("kind"), p["read"]) for p in items],
        })
    return out


def describe(parts: list[tuple[str, dict]]) -> str:
    """One line per photo of what was read, kept as the row's 'original message'."""
    lines = []
    for kind, r in parts:
        bits = [b for b in (
            r.get("ticket_no"), r.get("plate"),
            f"{r['liters']:g} lít" if r.get("liters") is not None else "",
            f"ODO {r['odo']}" if r.get("odo") is not None else "",
            r.get("at", "")[:16],
        ) if b]
        lines.append(f"{KIND_LABELS.get(kind, 'Ảnh')}: {', '.join(bits) if bits else 'không đọc được'}")
    return "\n".join(lines)
