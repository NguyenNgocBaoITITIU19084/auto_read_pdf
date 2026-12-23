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
_LITERS_DO = re.compile(
    rf"(?<![a-z])(?:dau\s*[:=]|(?:do|dau))\s*(?:dau\s*)?(?:(?:duoc|thuc\s*te|vao|het)\s*)?({_NUM})(?=\s*(?:$|[,;.\n]|(?:thi\s*|la\s*)?(?:da\s*)?day(?![a-z])|full|fun))",
    re.MULTILINE)
# "thực tế 190", "thực đổ: 190"
_LITERS_ACTUAL = re.compile(rf"(?<![a-z])(?:thuc\s*te|thuc\s*do){_SEP}({_NUM})(?!\s*km)")

# "phiếu 300 l", "phiếu cấp 300", "số lít trên phiếu: 300": the litres the ticket allows, not a ticket code. A bare
# number after "phiếu" with no unit and no "cấp/ghi" stays a ticket code ("phiếu 0123"); see parse_fuel_message.
_TICKET_LITERS = re.compile(
    rf"(?<![a-z])(?:"
    rf"(?:so\s*)?phieu(?:\s*(?:dau|xuat))?\s*(?:[:=\-–]+|la)?\s*({_NUM})\s*(?:lit|lits|ltr|l)(?![a-z])"
    rf"|(?:so\s*)?phieu(?:\s*(?:dau|xuat))?\s*(?:cap|ghi|xin|yeu\s*cau|de\s*nghi){_SEP}({_NUM})(?:\s*(?:lit|lits|ltr|l)(?![a-z]))?"
    rf"|(?:so\s*)?lit\s*(?:tren|theo|ghi\s*tren)\s*phieu{_SEP}({_NUM})(?:\s*(?:lit|lits|ltr|l)(?![a-z]))?"
    rf")"
)

# "đổ 190 đầy", "đầy bình", "đổ đầy", "190 full", or "đầy" / "đầy rồi" as the whole message: the tank was filled up
# before the ticket's litres ran out. "đầy" alone in a sentence is not enough ("gửi đầy đủ ảnh", "xe đầy hàng", "bãi đầy
# rồi"), and without the accent "day" is also "đây" (here: "xe 50E-760.04 đây"), so the word only counts next to the
# litres, "đổ/dầu" or "bình/thùng".
_NUM_START = r"(?<![\w.,\-])"
_FULL_ALONE = re.compile(r"^\W*(?:đã\s*)?đầy(?:\s*(?:rồi|r|bình|thùng|nhé|nha|ạ|a|luôn|anh|chị|sếp))*\W*$", re.IGNORECASE)
_FULL_ACCENTED = re.compile(
    rf"{_NUM_START}(?:{_NUM})\s*(?:lít|lit|l)?\s*(?:là\s*|thì\s*|đã\s*|là\s*đã\s*|thì\s*đã\s*)?đầy(?!\s*đủ)(?!\w)"
    r"|(?:đổ|dầu)\s*(?:dầu\s*)?(?:đã\s*)?đầy(?!\s*đủ)(?!\w)",
    re.IGNORECASE)
_FULL_FOLDED = re.compile(
    rf"(?<![a-z])(?:day\s*(?:binh|thung|bon)|full\s*binh|do\s*full)(?![a-z])"
    rf"|(?<![a-z])(?:do|dau)\s*(?:dau\s*)?(?:duoc\s*)?{_NUM_START}(?:{_NUM})\s*(?:lit|lits|ltr|l)?\s*(?:thi\s*|la\s*)?"
    rf"(?:day(?!\s*du)|full)(?![a-z])"
    rf"|{_NUM_START}(?:{_NUM})\s*(?:lit|lits|ltr|l)?\s*full(?![a-z])"
)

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


# Urea (AdBlue) for the exhaust: reported like fuel, kept in its own log (core/fuel.py, `product`)
_UREA = re.compile(r"(?<![a-z])(?:ure|urea|ad[ \-]?blue)(?![a-z])")
_UNIT = r"(?:lit|lits|ltr|l)(?![a-z])"
# "ure: 20 lít", "ure đổ 20"; "20 lít ure"
_UREA_AFTER = re.compile(rf"(?<![a-z])(?:ure|urea|ad[ \-]?blue)(?:\s*(?:do|duoc|thuc\s*te|la|[:=\-–>]))*\s*({_NUM})"
                         rf"(?![\d.,]*\d)(?!\s*km)(?:\s*{_UNIT}|(?![a-z]))")
_UREA_BEFORE = re.compile(rf"(?<![\w.,\-])({_NUM})\s*{_UNIT}\s*(?:ure|urea|ad[ \-]?blue)(?![a-z])")
_UREA_NONE = re.compile(r"(?:(?:chua|khong|ko)\s*(?:do\s*|can\s*)?(?:ure|urea|ad[ \-]?blue)|(?:ure|urea|ad[ \-]?blue)\s*(?:chua|khong|ko))(?![a-z])")


def mentions_urea(text: str) -> bool:
    return bool(_UREA.search(fold(text)))


def split_products(text: str) -> dict[str, str]:
    """What a line says about each product: {"": text} when urea is not named, {"urea": text}, or both when one line
    reports the two ("đổ 200 lít dầu, 20 lít ure"): the diesel text without the urea figure, and a urea text with the
    same truck and ODO. The ticket code of such a line is the diesel's."""
    text = unicodedata.normalize("NFC", str(text or ""))
    folded = fold(text)
    if not _UREA.search(folded):
        return {"": text}
    if len(folded) != len(text):
        text = folded          # odd characters: positions must agree
    m = _UREA_NONE.search(folded)
    if m:                      # "ure chưa đổ": the line is about something else
        return {"": text[:m.start()] + " " + text[m.end():]}
    # "phiếu ure 0123": that number is the ticket's code
    after = next((x for x in _UREA_AFTER.finditer(folded)
                  if not re.search(r"phieu\s*(?:(?:so|do|xuat)\s*)?$", folded[:x.start()])), None)
    before = _UREA_BEFORE.search(folded)
    if after and before and re.match(r"\s*(?:dau|do|diesel)(?![a-z])", folded[after.end():]):
        after = None           # "20 lít ure, 200 lít dầu"
    m = after or before
    if m:
        rest = text[:m.start()] + " " + text[m.end():]
        other = parse_fuel_message(rest)
        if other["liters"] is not None:
            urea = " ".join(filter(None, [f"xe {other['plate']}," if other["plate"] else "",
                                          f"ODO {other['odo']}," if other["odo"] is not None else "",
                                          f"ure {m.group(1)} lít"]))
            return {"diesel": rest, "urea": urea}
    return {"urea": text}


def product_text(text: str, product: str) -> str:
    """The part of a line a report of `product` can use; '' when the line is only about the other one."""
    parts = split_products(text)
    return parts.get(product) or parts.get("") or ""


def says_full_tank(text: str) -> bool:
    """The guard wrote that the tank was full ("đổ 190 đầy", "đầy bình", "full")."""
    raw = str(text or "").lower()
    return bool(_FULL_ALONE.match(raw) or _FULL_ACCENTED.search(raw) or _FULL_FOLDED.search(fold(raw)))


def parse_fuel_message(text: str) -> dict:
    """{liters, ticket_no, plate, odo, ticket_liters, full_tank, fields}.
    `liters` is what was actually pumped; `ticket_liters` what the ticket allowed ("phiếu 300 l, đổ 190 đầy");
    `fields` counts the figures found (0-5)."""
    # urea is reported in the same words as fuel: "đổ ure 20", "phiếu ure 0123"
    folded = _UREA.sub("dau", fold(text))
    if folded != fold(text):
        text = folded
    full_tank = says_full_tank(text)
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

    ticket_liters = None
    m = _TICKET_LITERS.search(work)
    if m:
        ticket_liters = parse_liters(next(g for g in m.groups() if g))
        take(m)

    ticket = ""
    # "hình phiếu kèm ODO, Mã phiếu CD-2612183": the first "phiếu" followed by a code with digits
    m = next((t for t in _TICKET.finditer(work) if re.search(r"\d", t.group(1))), None)
    if m:
        ticket = m.group(1).strip(".-/").upper()
        take(m)

    liters = None
    for pattern in (_LITERS_LABELLED, _LITERS_UNIT, _LITERS_ACTUAL, _LITERS_DO):
        m = pattern.search(work)
        if m:
            liters = parse_liters(m.group(1))
            take(m)
            break

    # "phiếu 300, đổ 190 đầy": with a full tank and the litres pumped, a plain number on the ticket (no leading zero,
    # at least the litres pumped) is the ticket's litres rather than its code
    if (ticket_liters is None and full_tank and liters is not None and re.fullmatch(r"[1-9]\d{1,3}", ticket)
            and liters <= int(ticket) <= 5000):
        ticket_liters, ticket = float(ticket), ""

    fields = sum(1 for v in (liters, ticket, plate, odo, ticket_liters) if v not in (None, ""))
    return {"liters": liters, "ticket_no": ticket, "plate": plate, "odo": odo, "ticket_liters": ticket_liters,
            "full_tank": full_tank, "fields": fields}


def has_fuel_figures(parsed: dict) -> bool:
    """Something a fill can use, even alone: a figure, or "đầy" (a line that adds to the report before it)."""
    return bool(parsed.get("fields") or parsed.get("full_tank"))


def looks_like_fuel_report(parsed: dict) -> bool:
    """Two fields or more, one of them litres or ODO: "xe 51C ra cổng" alone is chat, not a report."""
    return parsed["fields"] >= 2 and (parsed["liters"] is not None or parsed["odo"] is not None)
