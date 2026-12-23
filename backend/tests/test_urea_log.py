"""Urea log (tab "Đổ urê"): the fuel log's code with product="urea" (core/fuel.py). The two logs never mix."""
import json

import pytest

from backend.app.core import fuel
from backend.app.services import fuel_photos as fp
from backend.app.services.fuel_parser import parse_fuel_message, split_products
from backend.app.services.fuel_photo_parser import read_photo_text
from test_fuel_photos import PHOTOS, _send, assigned, client  # noqa: F401  (fixtures: "guard" is watched for diesel)

TRUCK = "50E-760.04"


def _items(c, product="urea", **params):
    return c.get("/api/v1/fuel/entries", params={"product": product, **params}).json()["items"]


def _say(c, text, at, sender="Mạnh Hùng"):
    return _send(c, text, f"2026-12-16 {at}:00", kind="text", sender=sender)


def _watch(c, product, on=True, thread="guard"):
    r = c.post(f"/api/v1/fuel/watch/{thread}", params={"product": product}, json={"watch": on})
    assert r.status_code == 200, r.text
    return r.json()


def _figures(row):
    return row["truck"], row["liters"], row["odo"], row["ticket_no"]


# --- the reader --------------------------------------------------------------------------------------------------
@pytest.mark.parametrize("text, liters", [
    ("đổ ure 20 lít", 20), ("urê: 20,5", 20.5), ("Số lít URE: 20", 20), ("20l ure", 20), ("adblue 18.5 lít", 18.5),
    ("ure xe 51C-123.45 20 lít", 20), ("phiếu 30 lít, đổ 20 lít ure", 20),
])
def test_urea_lines(text, liters):
    parts = split_products(text)
    assert set(parts) == {"urea"}
    assert parse_fuel_message(parts["urea"])["liters"] == liters


@pytest.mark.parametrize("text", [
    "xe 51C-123.45 đổ 200 lít dầu, 20 lít ure, phiếu 0123, ODO 125430",
    "Xe 51C-123.45\nDầu: 200 lít\nUrê: 20 lít\nPhiếu: 0123\nODO: 125430",
    "Xe 51C-123.45\nDầu: 200\nUrê: 20\nPhiếu: 0123\nODO: 125430",
    "20 lít ure, 200 lít dầu xe 51C-123.45 phiếu 0123 ODO 125430",
])
def test_one_line_with_both(text):
    parts = {k: parse_fuel_message(v) for k, v in split_products(text).items()}
    assert {k: (v["liters"], v["plate"], v["odo"], v["ticket_no"]) for k, v in parts.items()} == {
        "diesel": (200, "51C-123.45", 125430, "0123"), "urea": (20, "51C-123.45", 125430, "")}


def test_no_urea_filled_and_a_code_after_the_word():
    parts = split_products("xe 51C-123.45 đổ 200 lít, ure chưa đổ")
    assert parse_fuel_message(parts[""])["liters"] == 200
    parts = split_products("phiếu ure 0123 xe 51C-123.45 đổ 30 lít")
    assert set(parts) == {"urea"}
    assert parse_fuel_message(parts["urea"])["ticket_no"] == "0123"


def test_marker_on_a_photo():
    assert read_photo_text("TẠO PHIẾU THÀNH CÔNG\nMã phiếu FLM000043044\nURE 20 Lít")["product"] == "urea"
    assert "product" not in read_photo_text("TẠO PHIẾU THÀNH CÔNG\nMã phiếu FLM000043044\n400 Lít")
    assert fp.normalize_gemini({"kind": "ticket", "product": "urea", "liters": 20})["product"] == "urea"


# --- which log ---------------------------------------------------------------------------------------------------
def test_named_urea_leaves_the_diesel_log(client):
    _say(client, f"Xe {TRUCK} đổ ure 20 lít phiếu 5 ODO 1000", "08:00")
    assert _items(client, "diesel") == []
    [row] = _items(client)
    assert _figures(row) == (TRUCK, 20, 1000, "5")
    assert row["product"] == "urea"


def test_chat_watched_only_for_urea(client):
    _watch(client, "diesel", False)
    _say(client, f"Xe {TRUCK} đổ 20 lít phiếu 5 ODO 1000", "08:00")
    assert _items(client) == []
    assert _watch(client, "urea")["added"] == 1            # its history is read
    _say(client, f"Xe {TRUCK} đổ 25 lít phiếu 6 ODO 1500", "12:00")
    assert [r["liters"] for r in _items(client)] == [25, 20]
    assert _items(client, "diesel") == []
    conv = client.get("/api/v1/zalo/conversations").json()["items"][0]
    assert (conv["watch_fuel"], conv["watch_urea"]) == (0, 1)
    assert [w["thread_id"] for w in client.get("/api/v1/fuel/watch", params={"product": "urea"}).json()] == ["guard"]
    assert client.get("/api/v1/fuel/watch").json() == []


def test_unnamed_report_in_a_chat_watched_for_both_is_diesel(client):
    _watch(client, "urea")
    _say(client, f"Xe {TRUCK} đổ 200 lít phiếu 5 ODO 1000", "08:00")
    assert len(_items(client, "diesel")) == 1 and _items(client) == []


def test_line_with_both_makes_a_row_in_each_log_once(client):
    mid = _say(client, f"Xe {TRUCK} đổ 200 lít dầu, 20 lít ure, phiếu 7, ODO 1000", "08:00")
    for _ in range(2):
        assert [_figures(r) for r in _items(client, "diesel")] == [(TRUCK, 200, 1000, "7")]
        [row] = _items(client)
        assert _figures(row) == (TRUCK, 20, 1000, "")
        assert row["evidence"] == [mid]
        client.post("/api/v1/fuel/rescan")
        _watch(client, "urea")
    assert "lít dầu" in row["raw_text"]


def test_short_urea_line_after_the_diesel_report(client):
    _say(client, f"Xe {TRUCK} đổ 200 lít phiếu 7 ODO 1000", "08:00")
    _say(client, "ure 20 lít", "08:03")
    assert [_figures(r) for r in _items(client, "diesel")] == [(TRUCK, 200, 1000, "7")]
    assert [_figures(r) for r in _items(client)] == [(TRUCK, 20, 1000, "")]


def test_urea_line_then_truck_and_odo(client):
    _say(client, "ure 20 lít", "08:00")
    _say(client, f"xe {TRUCK} ODO 1000", "08:02")
    assert [_figures(r) for r in _items(client)] == [(TRUCK, 20, 1000, "")]
    assert _items(client, "diesel") == []


def test_urea_chat_without_a_report_makes_nothing(client):
    _say(client, "hết ure rồi anh", "08:00")
    _say(client, "mai nhập 1000 lít ure", "09:00")
    assert _items(client) == [] and _items(client, "diesel") == []


# --- the logs do not mix -----------------------------------------------------------------------------------------
def test_figures_are_worked_out_inside_one_log(client):
    for text, at in ((f"Xe {TRUCK} đổ 200 lít phiếu 1 ODO 1000", "08:00"),
                     (f"Xe {TRUCK} đổ ure 20 lít phiếu 1 ODO 1400", "10:00"),
                     (f"Xe {TRUCK} đổ 150 lít phiếu 2 ODO 1500", "12:00")):
        _say(client, text, at)
    for product in ("diesel", "urea"):
        for row in _items(client, product):
            assert row["warnings"] == [], row
            assert client.post(f"/api/v1/fuel/entries/{row['id']}/status", json={"status": "confirmed"}).is_success
    newest = _items(client, "diesel")[0]
    assert (newest["interval_km"], newest["l_per_100km"]) == (500, 30)
    stats = {p: client.get("/api/v1/fuel/stats", params={"product": p}).json()["total"] for p in ("diesel", "urea")}
    assert (stats["diesel"]["fills"], stats["diesel"]["liters"]) == (2, 350)
    assert (stats["urea"]["fills"], stats["urea"]["liters"]) == (1, 20)


def test_typed_by_hand_and_moved(client):
    body = {"fuel_at": "2026-12-16 08:00", "plate": TRUCK, "liters": 20, "ticket_no": "9", "odo": 1000}
    row = client.post("/api/v1/fuel/entries", json={**body, "product": "urea"}).json()
    assert row["product"] == "urea" and _items(client, "diesel") == []
    moved = client.put(f"/api/v1/fuel/entries/{row['id']}", json={"product": "diesel"}).json()
    assert (moved["product"], moved["status"], moved["liters"]) == ("diesel", "new", 20)
    assert _items(client) == [] and len(_items(client, "diesel")) == 1
    assert client.put(f"/api/v1/fuel/entries/{row['id']}", json={"product": "xăng"}).status_code == 422


def test_dashboard_keeps_the_two_logs_apart(client):
    from datetime import datetime
    from backend.app.core.timezone import VN_TZ
    at = datetime.now(VN_TZ).strftime("%Y-%m-%d 00:01")
    for product, liters in (("diesel", 200), ("urea", 20), ("urea", 15)):
        client.post("/api/v1/fuel/entries", json={"fuel_at": at, "plate": TRUCK, "liters": liters, "product": product})
    data = client.get("/api/v1/dashboard/summary").json()
    for key, liters, fills in (("fuel", 200, 1), ("urea", 35, 2)):
        for period in ("week", "month"):
            assert (data[key][period]["total"]["liters"], data[key][period]["total"]["fills"]) == (liters, fills)
            assert data[key][period]["top_trucks"][0]["liters"] == liters


def test_review_alert_opens_the_urea_tab(client):
    _say(client, "Xe 99Z-999.99 đổ ure 20 lít ODO 1000", "08:00")
    alerts = [n for n in client.get("/api/v1/notifications").json()["items"] if n["kind"] == "fuel_review"]
    assert [(n["nav_tab"], n["title"][:15]) for n in alerts] == [("urea", "Phiếu đổ urê cầ")]


# --- photos ------------------------------------------------------------------------------------------------------
@pytest.fixture()
def urea_photos(monkeypatch):
    monkeypatch.setitem(PHOTOS, "uticket", (f"TẠO PHIẾU THÀNH CÔNG\nMã phiếu FLM000050000\nSố xe {TRUCK}\nURE 20 Lít", None))
    monkeypatch.setitem(PHOTOS, "upump", ("NG SỐ 200.00\nLÍT 20.00\nƠN GIÁ L 9900", None))


def _run(c, kinds, minute, at):
    for i, kind in enumerate(kinds):
        _send(c, kind, f"2026-12-16 {minute[:3]}{int(minute[3:]) + i:02d}:00")
    fp.drain()
    fp.assemble_ready(now=f"2026-12-16 {at}:00")


def test_diesel_photos_then_urea_photos_of_the_same_truck(client, urea_photos):
    _run(client, ("ticket", "plate", "pump", "dash"), "09:00", "09:06")
    _run(client, ("uticket", "upump"), "09:08", "09:20")
    [diesel], [urea] = _items(client, "diesel"), _items(client)
    assert (diesel["liters"], len(diesel["evidence"])) == (400, 4)
    assert (urea["truck"], urea["liters"], urea["ticket_no"], len(urea["evidence"])) == (TRUCK, 20, "FLM000050000", 2)


def test_unmarked_photos_go_with_the_urea_line_beside_them(client, urea_photos):
    _send(client, "plate", "2026-12-16 09:00:00")
    _send(client, "upump", "2026-12-16 09:01:00")
    _say(client, "ure 20 lít", "09:02")
    fp.drain()
    fp.assemble_ready(now="2026-12-16 09:10:00")
    assert _items(client, "diesel") == []
    [row] = _items(client)
    assert (row["truck"], row["liters"], len(row["evidence"])) == (TRUCK, 20, 3)


def test_menu_reads_photos_into_the_urea_log(client, urea_photos):
    _watch(client, "diesel", False)
    mid = _send(client, "upump", "2026-12-16 09:00:00")
    res = client.post(f"/api/v1/fuel/messages/{mid}/read", params={"product": "urea"}).json()
    assert (res["status"], res["product"]) == ("reading", "urea")
    assert client.get("/api/v1/fuel/summary", params={"product": "urea"}).json()["photos"]["reading"] == 1
    assert client.get("/api/v1/fuel/summary").json()["photos"]["reading"] == 0
    fp.drain()
    fp.assemble_ready(now="2026-12-16 09:10:00")
    [row] = _items(client)
    assert client.get(f"/api/v1/fuel/messages/{mid}/entry").json() == {"entry_id": row["id"], "product": "urea"}


# --- moved or deleted, then the chats are read again -------------------------------------------------------------
def _both_logs(c):
    return sorted((p, r["id"], r["liters"]) for p in ("diesel", "urea") for r in _items(c, p))


def _reread(c):
    assert c.post("/api/v1/fuel/rescan").status_code == 200
    _watch(c, "diesel")
    fp.drain()
    fp.assemble_ready(now="2026-12-16 23:00:00")


@pytest.mark.parametrize("first", ["", f"Xe {TRUCK} phiếu 7 ODO 1000"])      # the diesel half opens a row / completes one
@pytest.mark.parametrize("from_log, to", [("urea", "diesel"), ("diesel", "urea"), ("urea", "trash"), ("diesel", "trash")])
def test_half_of_a_line_with_both_is_not_read_again(client, first, from_log, to):
    if first:
        _say(client, first, "07:58")
    _say(client, f"Xe {TRUCK} đổ 200 lít dầu, 20 lít ure, phiếu 7, ODO 1000", "08:00")
    [row] = _items(client, from_log)
    if to == "trash":
        assert client.delete(f"/api/v1/fuel/entries/{row['id']}").status_code == 200
    else:
        assert client.put(f"/api/v1/fuel/entries/{row['id']}", json={"product": to}).status_code == 200
    before = _both_logs(client)
    assert len(before) == (1 if to == "trash" else 2)
    _reread(client)
    assert _both_logs(client) == before


def test_photos_moved_to_urea_stay_there(client, urea_photos):
    _run(client, ("plate", "upump"), "09:00", "09:20")
    [row] = _items(client, "diesel")
    client.put(f"/api/v1/fuel/entries/{row['id']}", json={"product": "urea"})
    before = _both_logs(client)
    _reread(client)
    assert _both_logs(client) == before == [("urea", row["id"], 20)]


def test_guard_line_with_both_in_a_group_with_roles(assigned):
    _say(assigned, f"Xe {TRUCK} đổ 200 lít dầu, 20 lít ure, phiếu 7, ODO 1000", "08:00", sender="bv")
    [diesel], [urea] = _items(assigned, "diesel"), _items(assigned)
    assert (diesel["liters"], diesel["reconciliation"]["actual_liters"]) == (200, 200)
    assert (urea["liters"], urea["reconciliation"]["actual_liters"]) == (20, 20)


def test_urea_needs_no_ticket(client):
    _say(client, f"Xe {TRUCK} đổ ure 20 lít ODO 1000", "08:00")
    _say(client, f"Xe {TRUCK} đổ dầu 200 lít ODO 1000", "09:00")
    assert "missing_ticket" not in _items(client)[0]["warnings"]
    assert "missing_ticket" in _items(client, "diesel")[0]["warnings"]


@pytest.mark.parametrize("kinds, ok", [(("plate", "pump", "dash"), True), (("plate", "pump"), False)])
def test_three_guard_photos_approve_urea_but_not_diesel(assigned, kinds, ok):
    for i, kind in enumerate(kinds):
        _send(assigned, kind, f"2026-12-16 11:1{i}:55", sender="bv")
    fp.drain()
    fp.assemble_ready(now="2026-12-16 11:25:00")
    [row] = _items(assigned, "diesel")
    path = f"/api/v1/fuel/entries/{row['id']}"
    assert not assigned.put(path, params={"approve": True}, json={"note": ""}).is_success
    assert assigned.put(path, json={"product": "urea"}).is_success
    assert _items(assigned)[0]["reconciliation"]["state"] == ("matched" if ok else "review")
    done = assigned.put(path, params={"approve": True}, json={"note": ""})
    assert done.is_success == ok, done.text
    if ok:
        assert (done.json()["status"], done.json()["ticket_no"]) == ("confirmed", "")
    else:
        assert "3 ảnh" in done.text


def test_dispatcher_of_a_diesel_and_a_urea_group_keeps_their_private_chat(client):
    from backend.app.core.database import get_connection
    with get_connection() as conn:
        for thread, kind in (("ure-group", "group"), ("dd", "user")):
            conn.execute("INSERT INTO zalo_conversations (account_uid, thread_id, thread_type, display_name) "
                         "VALUES ('acc-test', ?, ?, ?)", (thread, kind, thread))
        for group in ("guard", "ure-group"):
            conn.execute("INSERT INTO fuel_groups VALUES ('acc-test', ?, ?)", (group, json.dumps({"dd": "dispatcher"})))
    _watch(client, "diesel", thread="dd")
    msg = {"account_uid": "acc-test", "thread_id": "dd", "sender_id": "dd", "direction": "in"}
    with get_connection() as conn:
        assert fuel.assignment(conn, msg) == ("dd", "")       # two diesel issuers: not decided
    _watch(client, "urea", thread="ure-group")
    with get_connection() as conn:
        assert fuel.assignment(conn, msg) == ("guard", "dispatcher")


# --- upgrade -----------------------------------------------------------------------------------------------------
def test_old_rows_become_diesel(tmp_path):
    import sqlite3
    conn = sqlite3.connect(tmp_path / "old.db")
    fuel.create_fuel_tables(conn)
    conn.execute("INSERT INTO fuel_entries (fuel_at, created_at, updated_at) VALUES ('2026-12-01', '', '')")
    conn.execute("ALTER TABLE fuel_entries DROP COLUMN product")
    conn.execute("ALTER TABLE fuel_photos DROP COLUMN product")
    fuel.create_fuel_tables(conn)
    assert conn.execute("SELECT product FROM fuel_entries").fetchall() == [("diesel",)]
