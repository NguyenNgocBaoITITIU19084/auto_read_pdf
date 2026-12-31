"""Fuel cost in VND: price list per product with the day it starts (core/fuel.py prices, api/fuel.py /fuel/prices).

A fill costs its pumped litres x the price in effect on the day it was filled; the price is before VAT and each price
row carries its VAT rate. Only approved fills have a cost; a fill with no price in effect has none (not 0)."""
import pytest
from fastapi.testclient import TestClient

from backend.app.core.fuel_prices import parse_price
from backend.app.main import app


@pytest.fixture()
def client(fresh_db):
    c = TestClient(app)
    for plate in ("51C-123.45", "51D-678.90"):
        assert c.post("/api/v1/fleet/vehicles", json={"plate": plate}).status_code == 200
    return c


def _fill(c, at, liters, plate="51C-123.45", odo=None, product="diesel"):
    r = c.post("/api/v1/fuel/entries", json={"fuel_at": at, "liters": liters, "plate": plate, "odo": odo,
                                            "product": product})
    assert r.status_code == 200, r.text
    return r.json()


def _price(c, day, price, product="diesel", vat_rate=None):
    body = {"effective_from": day, "price": price, **({"vat_rate": vat_rate} if vat_rate is not None else {})}
    r = c.post("/api/v1/fuel/prices", params={"product": product}, json=body)
    assert r.status_code == 200, r.text
    return r.json()


def _items(c, product="diesel"):
    return {i["id"]: i for i in c.get("/api/v1/fuel/entries", params={"product": product}).json()["items"]}


@pytest.mark.parametrize("text, value", [
    ("18.500", 18500), ("18500", 18500), ("18,500", 18500), ("17.236,36", 17236.36), ("17236,36", 17236.36),
    ("17,236.36", 17236.36), (" 18 500 đ ", 18500), (18500, 18500), (17236.36, 17236.36), ("123.456", 123456),
])
def test_price_input(text, value):
    assert parse_price(text) == value


@pytest.mark.parametrize("text", ["", "abc", "18.5", "0", "-18500", "5000000", "18.500.5"])
def test_price_input_rejected(text):
    with pytest.raises(ValueError):
        parse_price(text)


def test_price_list_crud(client):
    assert client.get("/api/v1/fuel/prices").json() == {"items": []}
    a = _price(client, "2026-12-01", "18.500")
    assert a["price"] == 18500 and a["vat_rate"] == 10 and a["price_with_vat"] == 20350
    _price(client, "2026-12-11", "19.000")
    _price(client, "2026-12-01", "20.000", product="urea")
    items = client.get("/api/v1/fuel/prices").json()["items"]
    assert [(p["effective_from"], p["price"]) for p in items] == [("2026-12-11", 19000), ("2026-12-01", 18500)]
    # the same day again replaces that day's price
    _price(client, "2026-12-11", "19.100")
    assert [p["price"] for p in client.get("/api/v1/fuel/prices").json()["items"]] == [19100, 18500]
    r = client.put(f"/api/v1/fuel/prices/{a['id']}", json={"effective_from": "2026-11-30", "price": "18.400",
                                                            "vat_rate": 8})
    assert r.status_code == 200 and r.json()["vat_rate"] == 8 and r.json()["effective_from"] == "2026-11-30"
    assert client.delete(f"/api/v1/fuel/prices/{a['id']}").status_code == 200
    assert [p["effective_from"] for p in client.get("/api/v1/fuel/prices").json()["items"]] == ["2026-12-11"]
    assert client.delete(f"/api/v1/fuel/prices/{a['id']}").status_code == 404
    urea = client.get("/api/v1/fuel/prices", params={"product": "urea"}).json()["items"]
    assert [p["price"] for p in urea] == [20000]


@pytest.mark.parametrize("body", [
    {"effective_from": "01/12/2026", "price": "18.500"}, {"effective_from": "2026-12-01", "price": "18.5"},
    {"effective_from": "2026-12-01", "price": "18.500", "vat_rate": -1},
    {"effective_from": "2026-12-01", "price": "18.500", "vat_rate": 30},
])
def test_price_validation(client, body):
    r = client.post("/api/v1/fuel/prices", json=body)
    assert r.status_code == 400 and r.json()["detail"]


def test_moving_a_price_onto_another_day_is_refused(client):
    _price(client, "2026-12-01", 18500)
    b = _price(client, "2026-12-11", 19000)
    r = client.put(f"/api/v1/fuel/prices/{b['id']}", json={"effective_from": "2026-12-01", "price": 19000})
    assert r.status_code == 409


def test_cost_uses_the_price_in_effect_on_the_fill_day(client):
    _price(client, "2026-12-01", "18.000")
    _price(client, "2026-12-11", "19.000")
    before = _fill(client, "2026-11-30 08:00:00", 100)
    first = _fill(client, "2026-12-01 07:00:00", 100)
    eve = _fill(client, "2026-12-10 23:59:00", 100)
    on = _fill(client, "2026-12-11 00:01:00", 150.5)
    items = _items(client)
    assert items[before["id"]]["unit_price"] is None and items[before["id"]]["cost_total"] is None
    assert (items[first["id"]]["unit_price"], items[first["id"]]["cost_net"]) == (18000, 1_800_000)
    assert items[first["id"]]["cost_vat"] == 180_000 and items[first["id"]]["cost_total"] == 1_980_000
    assert items[eve["id"]]["unit_price"] == 18000
    row = items[on["id"]]
    assert (row["unit_price"], row["vat_rate"], row["cost_net"]) == (19000, 10, 2_859_500)
    assert row["cost_vat"] == 285_950 and row["cost_total"] == 3_145_450


def test_cost_is_rounded_to_whole_dong_per_fill(client):
    _price(client, "2026-12-01", "17.236,36")
    fill = _fill(client, "2026-12-02 08:00:00", 33.3)
    row = _items(client)[fill["id"]]
    assert row["cost_net"] == 573_971  # 33.3 x 17236.36 = 573970.788
    assert row["cost_vat"] == 57_397 and row["cost_total"] == 631_368


def test_diesel_and_urea_prices_are_separate(client):
    _price(client, "2026-12-01", 18000)
    _price(client, "2026-12-01", 12000, product="urea")
    _fill(client, "2026-12-02 08:00:00", 100)
    _fill(client, "2026-12-02 08:00:00", 20, product="urea")
    assert [i["unit_price"] for i in _items(client).values()] == [18000]
    assert [i["cost_net"] for i in _items(client, "urea").values()] == [240_000]


def test_unapproved_fills_have_no_cost(client):
    _price(client, "2026-12-01", 18000)
    row = _fill(client, "2026-12-02 08:00:00", 100)
    assert client.post(f"/api/v1/fuel/entries/{row['id']}/status", json={"status": "new"}).is_success
    item = _items(client)[row["id"]]
    assert item["cost_total"] is None and item["unit_price"] is None


def test_editing_a_price_recomputes_past_fills(client):
    p = _price(client, "2026-12-01", 18000)
    row = _fill(client, "2026-12-02 08:00:00", 100)
    client.put(f"/api/v1/fuel/prices/{p['id']}", json={"effective_from": "2026-12-01", "price": 18500})
    assert _items(client)[row["id"]]["cost_net"] == 1_850_000


def test_stats_totals_and_unpriced(client):
    _price(client, "2026-12-01", 18000)
    _fill(client, "2026-11-30 08:00:00", 50, odo=1000)  # before any price
    _fill(client, "2026-12-02 08:00:00", 100, odo=1500)
    _fill(client, "2026-12-03 08:00:00", 33.3, plate="51D-678.90")
    _fill(client, "2027-01-02 08:00:00", 200, odo=2000)
    s = client.get("/api/v1/fuel/stats").json()
    log = client.get("/api/v1/fuel/entries").json()
    rows = log["items"]
    priced = [r for r in rows if r["cost_total"] is not None]
    assert s["total"]["cost_net"] == sum(r["cost_net"] for r in priced)
    assert s["total"]["cost_total"] == sum(r["cost_total"] for r in priced)
    assert s["total"]["cost_total"] == sum(t["cost_total"] for t in s["by_truck"])
    assert s["total"]["cost_total"] == sum(m["cost_total"] or 0 for m in s["by_month"])
    assert s["total"]["unpriced"] == 1 and log["totals"]["unpriced"] == 1
    assert log["totals"]["cost_total"] == s["total"]["cost_total"]
    by_month = {(m["truck"], m["month"]): m for m in s["by_month"]}
    nov = by_month[("51C-123.45", "2026-11")]
    assert nov["cost_total"] is None and nov["unpriced"] == 1
    assert by_month[("51C-123.45", "2026-12")]["cost_total"] == 1_980_000


def test_no_prices_means_no_cost_anywhere(client):
    _fill(client, "2026-12-02 08:00:00", 100)
    s = client.get("/api/v1/fuel/stats").json()
    assert s["total"]["cost_total"] is None and s["total"]["unpriced"] == 1
    assert s["by_truck"][0]["cost_total"] is None


def test_cost_per_km_counts_only_fills_with_an_interval_and_a_price(client):
    _price(client, "2026-12-05", 20000, vat_rate=0)
    _fill(client, "2026-12-01 08:00:00", 100, odo=1000)  # first fill: no interval; also before any price
    _fill(client, "2026-12-03 08:00:00", 50, odo=1500)   # interval 500 km but no price
    _fill(client, "2026-12-06 08:00:00", 60, odo=2000)   # interval 500 km, 1.200.000 đ
    _fill(client, "2026-12-08 08:00:00", 40, odo=2200)   # interval 200 km, 800.000 đ
    _fill(client, "2026-12-09 08:00:00", 30, plate="51D-678.90", odo=500)  # first fill, priced, no interval
    s = client.get("/api/v1/fuel/stats").json()
    truck = {t["truck"]: t for t in s["by_truck"]}
    assert truck["51C-123.45"]["cost_per_km"] == round(2_000_000 / 700)
    assert truck["51D-678.90"]["cost_per_km"] is None
    assert s["total"]["cost_per_km"] == round(2_000_000 / 700)
