"""Reads a fuel report typed in a Zalo chat ("đổ dầu"): liters actually pumped, ticket number, truck plate and ODO.

Rule based, no AI. The guard types it by hand, so every field takes several labels and spellings, on one line or
many, in any order. Examples it reads:

    Xe 51C-123.45 đổ 200 lít, phiếu 0123, ODO 125.430
    Số lít đổ thực tế: 185,5
    Số phiếu: PX-0456
    Số xe: 51D12345
    Số km: 98 765

A field that is not there stays None; the caller decides what to do with a half report.
"""
import re
import unicodedata
from typing import Optional

# đ/Đ do not decompose under NFD
_FOLD_EXTRA = str.maketrans({"đ": "d", "Đ": "D"})

# A number as typed: "125.430", "125,430", "125 430", "185,5", "200"
_NUM = r"\d{1,3}(?:[.,\s]\d{3})+(?:[.,]\d{1,2})?|\d+(?:[.,]\d+)?"

# Vietnamese plate: province (2 digits) + series (1-2 letters, maybe a digit) + 4-5 digits, with any dots/dashes/spaces
_PLATE = r"\d{2}\s?[a-z]{1,2}\d?[\s.\-]*\d{3}[\s.]?\d{1,2}"
_PLATE_RE = re.compile(rf"(?<![a-z0-9])({_PLATE})(?![a-z0-9])")

_SEP = r"\s*(?:[:=\-–>]+|la)?\s*"

_LITERS_LABELLED = re.compile(
    rf"(?<![a-z])(?:so\s*)?(?:lit|lits|ltr)(?:\s*(?:do|dau|thuc\s*te|thuc\s*do|da\s*do|do\s*thuc\s*te))*{_SEP}({_NUM})(?!\s*km)"
)
_LITERS_UNIT = re.compile(rf"({_NUM})\s*(?:lit|lits|ltr|l)(?![a-z])")
_LITERS_DO = re.compile(rf"(?<![a-z])(?:do|dau)\s*(?:dau\s*)?({_NUM})(?=\s*(?:$|[,;\n]))", re.MULTILINE)

_TICKET = re.compile(
    rf"(?<![a-z])(?:so\s*)?(?:phieu(?:\s*(?:xuat|xuat\s*kho|do\s*dau|dau|nhien\s*lieu))?(?:\s*so)?|pxk|px|sp)"
    rf"\s*(?:[:=#\-–]+|la)?\s*(?:so\s*)?([a-z0-9][a-z0-9\-/.]*)"
)

# "xe 12345", "BS: 123.45": only the last digits typed; the truck list resolves them
_PLATE_LABELLED = re.compile(r"(?<![a-z])(?:so\s*xe|bien\s*so(?:\s*xe)?|bks|bs|xe)\s*(?:[:=\-–]+|la)?\s*(\d{3}[.\-]?\d{1,2})(?![\d.,])")

_ODO = re.compile(
    rf"(?<![a-z])(?:odo|o\.d\.o|cong\s*to(?:\s*met)?|so\s*km(?:\s*(?:da\s*chay|xe|hien\s*tai))?|km(?:\s*(?:da\s*chay|xe))?)"
    rf"{_SEP}({_NUM})"
)
_ODO_UNIT = re.compile(rf"({_NUM})\s*km(?![a-z])")


def fold(text: str) -> str:
    s = unicodedata.normalize("NFD", str(text or "").translate(_FOLD_EXTRA))
    return "".join(ch for ch in s if unicodedata.category(ch) != "Mn").lower()


def parse_odo(raw: str) -> Optional[int]:
    """ODO is a whole number of km: every dot, comma and space is a thousands mark."""
    digits = re.sub(r"[.,\s]", "", raw or "")
    return int(digits) if digits.isdigit() else None


def parse_liters(raw: str) -> Optional[float]:
    """Vietnamese writing: a single comma is the decimal mark ("185,5"). A dot is decimal only when 1-2 digits follow
    it and it is the only one ("185.5"); otherwise dots, repeated commas and spaces group thousands ("1.200")."""
    s = re.sub(r"\s", "", raw or "")
    if not s:
        return None
    if "," in s and "." in s:
        dec = max(s.rfind(","), s.rfind("."))
        s = re.sub(r"[.,]", "", s[:dec]) + "." + s[dec + 1:]
    elif s.count(",") == 1:
        s = s.replace(",", ".")
    elif "," in s:
        s = s.replace(",", "")
    elif s.count(".") == 1 and len(s.rpartition(".")[2]) <= 2:
        pass
    else:
        s = s.replace(".", "")
    try:
        return round(float(s), 2)
    except ValueError:
        return None


def clean_plate(raw: str) -> str:
    """'51c-123.45' -> '51C-123.45' as typed, upper case and single spaces; '' when it holds no digit."""
    s = re.sub(r"\s+", " ", str(raw or "")).strip(" .-:").upper()
    return s if re.search(r"\d", s) else ""


def parse_fuel_message(text: str) -> dict:
    """{liters, ticket_no, plate, odo, fields} where `fields` counts what was found (0-4)."""
    folded = fold(text)
    # read each field once and blank it out, so "phiếu 200" is not taken for 200 litres too
    work = folded

    def take(m: re.Match) -> None:
        nonlocal work
        a, b = m.span()
        work = work[:a] + " " * (b - a) + work[b:]

    plate = ""
    m = _PLATE_RE.search(work)
    if m:
        plate = clean_plate(m.group(1))
        take(m)
    else:
        m = _PLATE_LABELLED.search(work)
        if m:
            plate = clean_plate(m.group(1))
            take(m)

    odo = None
    m = _ODO.search(work)
    if m:
        odo = parse_odo(m.group(1))
        take(m)
    else:
        m = _ODO_UNIT.search(work)
        if m:
            odo = parse_odo(m.group(1))
            take(m)

    ticket = ""
    # "hình phiếu kèm ODO, Mã phiếu CD-2612183": the first "phiếu" followed by a code with digits
    m = next((t for t in _TICKET.finditer(work) if re.search(r"\d", t.group(1))), None)
    if m:
        ticket = m.group(1).strip(".-/").upper()
        take(m)

    liters = None
    for pattern in (_LITERS_LABELLED, _LITERS_UNIT, _LITERS_DO):
        m = pattern.search(work)
        if m:
            liters = parse_liters(m.group(1))
            take(m)
            break

    fields = sum(1 for v in (liters, ticket, plate, odo) if v not in (None, ""))
    return {"liters": liters, "ticket_no": ticket, "plate": plate, "odo": odo, "fields": fields}


def looks_like_fuel_report(parsed: dict) -> bool:
    """Two fields or more, one of them litres or ODO: "xe 51C ra cổng" alone is chat, not a report."""
    return parsed["fields"] >= 2 and (parsed["liters"] is not None or parsed["odo"] is not None)
