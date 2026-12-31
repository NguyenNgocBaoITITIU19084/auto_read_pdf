"""Fuel and urea prices (đơn giá) and the cost of each fill in VND.

- The user keeps a price list per product: each price starts on a day (`effective_from`) and holds until the next one.
- `price` is per litre before VAT; each price row carries its own VAT rate (10 by default), so a change of rate is a
  new row, not a code change.
- A fill costs its pumped litres x the price in effect on the day it was filled (the guard's time, not the ticket's).
  Each fill is rounded to whole đồng and totals add the rounded figures, so the log export adds up to the stats.
- Only approved fills have a cost. A fill with no price in effect yet has none (None, never 0), and is counted as
  `unpriced` so totals that miss it are visible.
- Prices are read each time the log is read: correcting a price recomputes every fill it covers.
"""
import re
import sqlite3
from bisect import bisect_right
from datetime import datetime
from typing import Callable, Optional

from backend.app.core.timezone import now_vn_str

DEFAULT_VAT = 10.0
MIN_PRICE, MAX_PRICE = 1_000, 1_000_000
MAX_VAT = 20.0
COST_FIELDS = ("unit_price", "vat_rate", "cost_net", "cost_vat", "cost_total")


class PriceError(Exception):
    def __init__(self, message: str, status: int = 400):
        super().__init__(message)
        self.status = status


def create_price_table(conn: sqlite3.Connection) -> None:
    conn.execute("""CREATE TABLE IF NOT EXISTS fuel_prices (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        product TEXT NOT NULL DEFAULT 'diesel',
        effective_from TEXT NOT NULL,
        price REAL NOT NULL,
        vat_rate REAL NOT NULL DEFAULT 10,
        note TEXT NOT NULL DEFAULT '',
        updated_at TEXT NOT NULL,
        UNIQUE(product, effective_from))""")


def _conn():
    from backend.app.core.database import get_connection
    return get_connection()


def parse_price(value) -> float:
    """A VND price per litre as typed: "18.500", "18,500", "18 500 đ" = 18500; "17.236,36" / "17,236.36" = 17236.36.
    A lone separator before exactly 3 digits groups thousands, otherwise it is the decimal point."""
    if isinstance(value, bool):
        raise ValueError("price")
    if isinstance(value, (int, float)):
        number = float(value)
    else:
        text = re.sub(r"(?i)\s|đ|vnd|vnđ", "", str(value or ""))
        if not re.fullmatch(r"\d[\d.,]*", text) or text[-1] in ".,":
            raise ValueError("price")
        seps = [c for c in text if c in ".,"]
        if len(set(seps)) == 2:
            decimal = text[max(text.rfind("."), text.rfind(","))]
            group = "," if decimal == "." else "."
            whole, _, frac = text.rpartition(decimal)
            if decimal in whole or not re.fullmatch(r"\d{1,3}(\%s\d{3})*" % group, whole):
                raise ValueError("price")
            number = float(whole.replace(group, "") + "." + frac)
        elif seps:
            sep = seps[0]
            parts = text.split(sep)
            if all(len(p) == 3 for p in parts[1:]) and len(parts[0]) <= 3:
                number = float("".join(parts))
            elif len(parts) == 2:
                number = float(parts[0] + "." + parts[1])
            else:
                raise ValueError("price")
        else:
            number = float(text)
    if not MIN_PRICE <= number <= MAX_PRICE:
        raise ValueError("price")
    return round(number, 2)


def _clean(body: dict) -> dict:
    day = str(body.get("effective_from") or "")
    try:
        if not re.fullmatch(r"\d{4}-\d{2}-\d{2}", day):
            raise ValueError(day)
        datetime.strptime(day, "%Y-%m-%d")
    except ValueError:
        raise PriceError("Ngày áp dụng không hợp lệ (YYYY-MM-DD)") from None
    try:
        price = parse_price(body.get("price"))
    except ValueError:
        raise PriceError(f"Đơn giá phải là số đồng mỗi lít, từ {MIN_PRICE:,} đến {MAX_PRICE:,}".replace(",", ".")) from None
    vat = body.get("vat_rate")
    try:
        vat = DEFAULT_VAT if vat in (None, "") else float(str(vat).replace(",", "."))
    except ValueError:
        vat = -1
    if not 0 <= vat <= MAX_VAT:
        raise PriceError(f"Thuế VAT phải từ 0 đến {MAX_VAT:g}%")
    return {"effective_from": day, "price": price, "vat_rate": vat, "note": str(body.get("note") or "").strip()[:200]}


def _out(row) -> dict:
    keys = ("id", "product", "effective_from", "price", "vat_rate", "note", "updated_at")
    p = dict(zip(keys, row))
    p["price_with_vat"] = round(p["price"] * (1 + p["vat_rate"] / 100), 2)
    return p


_COLS = "id, product, effective_from, price, vat_rate, note, updated_at"


def list_prices(product: str = "diesel") -> list[dict]:
    with _conn() as conn:
        rows = conn.execute(f"SELECT {_COLS} FROM fuel_prices WHERE product=? ORDER BY effective_from DESC",
                            (product,)).fetchall()
    return [_out(r) for r in rows]


def save_price(product: str, body: dict, price_id: Optional[int] = None) -> dict:
    """New price (the same day again replaces that day's price), or an edit of price `price_id`."""
    data = _clean(body)
    now = now_vn_str()
    with _conn() as conn:
        conn.execute("BEGIN IMMEDIATE")
        if price_id is None:
            conn.execute("""INSERT INTO fuel_prices (product, effective_from, price, vat_rate, note, updated_at)
                            VALUES (?, ?, ?, ?, ?, ?)
                            ON CONFLICT(product, effective_from) DO UPDATE SET price=excluded.price,
                                vat_rate=excluded.vat_rate, note=excluded.note, updated_at=excluded.updated_at""",
                         (product, data["effective_from"], data["price"], data["vat_rate"], data["note"], now))
            row = conn.execute(f"SELECT {_COLS} FROM fuel_prices WHERE product=? AND effective_from=?",
                               (product, data["effective_from"])).fetchone()
            return _out(row)
        found = conn.execute("SELECT product FROM fuel_prices WHERE id=?", (price_id,)).fetchone()
        if not found:
            raise PriceError("Không tìm thấy đơn giá", 404)
        clash = conn.execute("SELECT 1 FROM fuel_prices WHERE product=? AND effective_from=? AND id!=?",
                             (found[0], data["effective_from"], price_id)).fetchone()
        if clash:
            raise PriceError("Ngày này đã có đơn giá khác: sửa dòng đó thay vì dòng này", 409)
        conn.execute("UPDATE fuel_prices SET effective_from=?, price=?, vat_rate=?, note=?, updated_at=? WHERE id=?",
                     (data["effective_from"], data["price"], data["vat_rate"], data["note"], now, price_id))
        return _out(conn.execute(f"SELECT {_COLS} FROM fuel_prices WHERE id=?", (price_id,)).fetchone())


def delete_price(price_id: int) -> None:
    with _conn() as conn:
        if not conn.execute("DELETE FROM fuel_prices WHERE id=?", (price_id,)).rowcount:
            raise PriceError("Không tìm thấy đơn giá", 404)


def price_lookup(conn, product: str) -> Callable[[str], Optional[tuple[float, float]]]:
    """day "YYYY-MM-DD..." -> (price before VAT, VAT %) in effect that day, or None before the first price."""
    rows = conn.execute("SELECT effective_from, price, vat_rate FROM fuel_prices WHERE product=? "
                        "ORDER BY effective_from", (product,)).fetchall()
    days = [r[0] for r in rows]

    def at(day: str) -> Optional[tuple[float, float]]:
        i = bisect_right(days, day[:10])
        return (rows[i - 1][1], rows[i - 1][2]) if i else None

    return at


def _round(x: float) -> int:
    # half up, whole đồng (Python's round() is half-to-even)
    return int(x + 0.5) if x >= 0 else -int(-x + 0.5)


def cost_of(liters: Optional[float], price: Optional[tuple[float, float]]) -> dict:
    if liters is None or price is None:
        return dict.fromkeys(COST_FIELDS)
    unit, vat = price
    net = _round(liters * unit)
    tax = _round(net * vat / 100)
    return {"unit_price": unit, "vat_rate": vat, "cost_net": net, "cost_vat": tax, "cost_total": net + tax}
