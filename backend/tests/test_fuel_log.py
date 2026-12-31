"""Fuel log: reports read from watched Zalo chats, flags, statistics (core/fuel.py, api/fuel.py)."""
import pytest
from fastapi.testclient import TestClient

from backend.app.main import app


@pytest.fixture()
def client(fresh_db):
    from backend.app.core import zalo as zalo_core
    zalo_core.save_session(uid="acc-test", display_name="Điều vận", status="connected")
    c = TestClient(app)
    for plate in ("51C-123.45", "51D-678.90"):
        assert c.post("/api/v1/fleet/vehicles", json={"plate": plate}).status_code == 200
    return c


def _say(c, text, at, thread="guard", msg_id=None, kind="text"):
    body = {"thread_id": thread, "thread_type": "group", "display_name": "Bảo vệ cổng", "sender_id": "g1",
            "sender_name": "Bảo vệ", "msg_type": kind, "content": text, "created_at": at,
            "msg_id": msg_id or f"m-{at}-{abs(hash(text))}"}
    r = c.post("/api/v1/zalo/messages/incoming", json=body)
    assert r.status_code == 200, r.text
    return r.json()


def _entries(c, **params):
    return c.get("/api/v1/fuel/entries", params=params).json()


def test_unknown_chat_cannot_be_watched(client):
    assert client.post("/api/v1/fuel/watch/nope", json={"watch": True}).status_code == 404


def test_unwatched_chat_is_not_read(client):
    _say(client, "Xe 51C-123.45 đổ 200 lít phiếu 1 ODO 1000", "2026-12-01 08:00:00")
    assert _entries(client)["items"] == []


def test_watch_reads_history_then_live_messages(client):
    _say(client, "Xe 51C-123.45 đổ 200 lít phiếu 1 ODO 100000", "2026-12-01 08:00:00")
    _say(client, "chào anh", "2026-12-01 08:05:00")
    r = client.post("/api/v1/fuel/watch/guard", json={"watch": True}).json()
    assert r["added"] == 1
    _say(client, "Số xe: 51C12345\nSố lít: 150,5\nSố phiếu: 2\nODO: 100.500", "2026-12-03 08:00:00")
    items = _entries(client)["items"]
    assert [i["ticket_no"] for i in items] == ["2", "1"]
    latest = items[0]
    assert latest["vehicle_plate"] == "51C-123.45"
    assert latest["interval_km"] is None
    for row in items:
        assert client.post(f"/api/v1/fuel/entries/{row['id']}/status", json={"status": "confirmed"}).is_success
    latest = _entries(client)["items"][0]
    assert latest["interval_km"] == 500
    assert latest["l_per_100km"] == 30.1
    assert latest["warnings"] == []
    assert latest["sender_name"] == "Bảo vệ"
    # a message read once is never read again (rewatching does not duplicate)
    client.post("/api/v1/fuel/watch/guard", json={"watch": False})
    assert client.post("/api/v1/fuel/watch/guard", json={"watch": True}).json()["added"] == 0
    assert [w["display_name"] for w in client.get("/api/v1/fuel/watch").json()] == ["Bảo vệ cổng"]


def test_history_sync_batch_is_swept(client):
    _say(client, "hello", "2026-12-01 07:00:00")
    client.post("/api/v1/fuel/watch/guard", json={"watch": True})
    r = client.post("/api/v1/zalo/messages/batch", json=[{
        "thread_id": "guard", "thread_type": "group", "msg_id": "b1", "sender_name": "Bảo vệ", "msg_type": "text",
        "content": "51D67890 đổ 80 lít odo 5000 phiếu 9", "created_at": "2026-12-02 09:00:00"}])
    assert r.json()["inserted"] == 1
    assert [i["ticket_no"] for i in _entries(client)["items"]] == ["9"]


def _watch(c):
    _say(c, "chào", "2026-11-30 07:00:00")
    assert c.post("/api/v1/fuel/watch/guard", json={"watch": True}).status_code == 200


def test_flags_and_review(client):
    _watch(client)
    _say(client, "Xe 51C-123.45 đổ 200 lít phiếu 1 ODO 100000", "2026-12-01 08:00:00")
    _say(client, "Xe 51C-123.45 đổ 100 lít phiếu 1 ODO 99000", "2026-12-02 08:00:00")   # ODO back, ticket twice
    _say(client, "Xe 99Z-999.99 đổ 50 lít ODO 7000", "2026-12-02 09:00:00")              # unknown truck, no ticket
    data = _entries(client, view="review")
    flags = {i["odo"]: set(i["warnings"]) for i in data["items"]}
    assert flags[99000] == {"duplicate_ticket"}
    assert flags[100000] == {"duplicate_ticket"}
    assert flags[7000] == {"unknown_plate", "missing_ticket"}
    assert data["counts"]["review"] == 3
    # fixing the ODO typo and the ticket clears the flags of both rows
    row = next(i for i in data["items"] if i["odo"] == 99000)
    fixed = client.put(f"/api/v1/fuel/entries/{row['id']}", json={"odo": 101000, "ticket_no": "2"}).json()
    assert fixed["warnings"] == [] and fixed["status"] == "new"
    assert _entries(client)["totals"]["fills"] == 0
    assert client.post(f"/api/v1/fuel/entries/{row['id']}/status", json={"status": "confirmed"}).is_success
    # dismissing the stray report takes it out of the log
    stray = next(i for i in data["items"] if i["odo"] == 7000)
    client.post(f"/api/v1/fuel/entries/{stray['id']}/status", json={"status": "dismissed"})
    counts = _entries(client)["counts"]
    assert counts == {"all": 2, "waiting": 0, "pending": 1, "review": 0, "confirmed": 1, "dismissed": 1}
    pending = _entries(client, view="pending", include_confirmed=True)
    assert [item["status"] for item in pending["items"]] == ["new"]
    assert [item["id"] for item in pending["confirmed_items"]] == [row["id"]]
    assert "confirmed_items" not in _entries(client, view="all", include_confirmed=True)
    assert _entries(client, view="pending", include_confirmed=True, q="no-match")["confirmed_items"] == []


def test_recalled_message_is_flagged(client):
    from backend.app.core import zalo as zalo_core
    _watch(client)
    _say(client, "Xe 51C-123.45 đổ 200 lít phiếu 1 ODO 100000", "2026-12-01 08:00:00", msg_id="r1")
    zalo_core.mark_recalled([{"msg_id": "r1"}])
    assert "recalled" in _entries(client)["items"][0]["warnings"]


def test_manual_entry_and_validation(client):
    r = client.post("/api/v1/fuel/entries", json={"fuel_at": "2026-12-05", "liters": "120,5", "plate": "51d 678.90",
                                                  "odo": "45.000", "ticket_no": "px7"})
    assert r.status_code == 200, r.text
    e = r.json()
    assert (e["liters"], e["odo"], e["ticket_no"], e["vehicle_plate"], e["source"]) == (120.5, 45000, "PX7", "51D-678.90", "manual")
    assert client.post("/api/v1/fuel/entries", json={"fuel_at": "hôm qua", "liters": 1}).status_code == 400
    assert client.post("/api/v1/fuel/entries", json={"fuel_at": "2026-12-05", "liters": -3}).status_code == 400
    assert client.put("/api/v1/fuel/entries/999", json={"liters": 3}).status_code == 404


def test_stats_per_truck_and_month(client):
    for at, liters, odo, ticket in (("2026-11-28", 100, 10000, "1"), ("2026-12-02", 150, 10500, "2"),
                                    ("2026-12-10", 200, 11300, "3")):
        client.post("/api/v1/fuel/entries", json={"fuel_at": at, "liters": liters, "plate": "51C12345", "odo": odo,
                                                  "ticket_no": ticket})
    client.post("/api/v1/fuel/entries", json={"fuel_at": "2026-12-03", "liters": 60, "plate": "51D67890", "odo": 500,
                                              "ticket_no": "4"})
    s = client.get("/api/v1/fuel/stats", params={"date_from": "2026-12-01", "date_to": "2026-12-31"}).json()
    dec = {r["truck"]: r for r in s["by_month"]}
    c = dec["51C-123.45"]
    assert (c["month"], c["fills"], c["liters"], c["km"]) == ("2026-12", 2, 350, 1300)
    assert c["l_per_100km"] == round(350 / 1300 * 100, 2)
    assert dec["51D-678.90"]["km"] == 0 and dec["51D-678.90"]["l_per_100km"] is None
    assert s["total"]["liters"] == 410 and s["total"]["fills"] == 3
    assert client.get("/api/v1/fuel/stats", params={"date_from": "12/2026"}).status_code == 400


def test_export_templates_accept_fuel_tabs(client):
    r = client.post("/api/v1/export/templates", json={"tab": "fuel_log", "name": "Sổ dầu", "filename": "so_dau",
                                                      "columns": [{"key": "plate", "header": "Xe"}]})
    assert r.status_code in (200, 201), r.text


def test_rescan_rereads_messages_the_reader_missed(client, monkeypatch):
    from backend.app.core import fuel as fuel_core
    _say(client, "XE 51C12345 // 200L // P.1 // ODO 1000", "2026-12-01 08:00:00")
    real = fuel_core.parse_fuel_message
    monkeypatch.setattr(fuel_core, "parse_fuel_message", lambda text: {**real(text), "liters": None, "odo": None, "fields": 0})
    assert client.post("/api/v1/fuel/watch/guard", json={"watch": True}).json()["added"] == 0
    # the reader is fixed: the button reads the chat again
    monkeypatch.setattr(fuel_core, "parse_fuel_message", real)
    assert client.post("/api/v1/fuel/rescan").json()["added"] == 1
    # a dismissed row is never made again
    row = _entries(client)["items"][0]
    client.post(f"/api/v1/fuel/entries/{row['id']}/status", json={"status": "dismissed"})
    assert client.post("/api/v1/fuel/rescan").json()["added"] == 0
    assert _entries(client)["counts"]["dismissed"] == 1


def test_conversations_carry_the_fuel_watch_flag(client):
    _say(client, "chào", "2026-11-30 07:00:00")
    conv = client.get("/api/v1/zalo/conversations").json()["items"][0]
    assert conv["watch_fuel"] == 0
    r = client.post("/api/v1/fuel/watch/guard", json={"watch": True}).json()
    assert r["conversation"]["watch_fuel"] == 1
    assert client.get("/api/v1/zalo/conversations").json()["items"][0]["watch_fuel"] == 1
    assert client.post("/api/v1/fuel/watch/guard", json={"watch": False}).json()["conversation"]["watch_fuel"] == 0


def test_combined_filters_scope_entries_counts_and_stats(client):
    _watch(client)
    _say(client, "Xe 51C-123.45 đổ 200 lít phiếu 700001 ODO 100000", "2026-12-01 08:00:00")
    _say(client, "Xe 51C-123.45 đổ 150 lít phiếu 700002 ODO 100500", "2026-12-02 08:00:00")
    _say(client, "Xe 51D-678.90 đổ 120 lít phiếu 700003 ODO 5000", "2026-12-02 09:00:00")
    for row in _entries(client)["items"]:
        assert client.post(f"/api/v1/fuel/entries/{row['id']}/status", json={"status": "confirmed"}).status_code == 200

    filters = {"date_from": "2026-12-02", "date_to": "2026-12-02", "truck": "51C12345",
               "sender": "Bao Ve", "q": "700002 bao ve"}
    data = _entries(client, **filters)
    assert [row["ticket_no"] for row in data["items"]] == ["700002"]
    assert data["counts"]["confirmed"] == 1
    assert data["totals"] == {"fills": 1, "liters": 150.0, "trucks": 1,
                              "cost_net": None, "cost_vat": None, "cost_total": None, "unpriced": 1}
    assert set(data["filter_options"]["trucks"]) == {"51C-123.45", "51D-678.90"}
    assert data["filter_options"]["senders"] == ["Bảo vệ"]
    assert [row["ticket_no"] for row in _entries(client, q="51D67890")["items"]] == ["700003"]
    assert client.get("/api/v1/fuel/stats", params=filters).json()["total"]["liters"] == 150


def test_fuel_dashboard_matches_log_and_stats(client, monkeypatch):
    from backend.app.api import dashboard

    class Clock:
        @staticmethod
        def now(tz):
            from datetime import datetime
            return datetime(2027, 1, 1, 9, tzinfo=tz)

    monkeypatch.setattr(dashboard, "datetime", Clock)
    for at, liters, odo in [("2026-12-02", 100, 1000), ("2026-12-03", 80, 1200),
                            ("2026-12-26", 120, 1600), ("2027-01-01", 60, 1800),
                            ("2027-01-02", 99, 1900)]:
        assert client.post("/api/v1/fuel/entries", json={
            "plate": "51C12345", "fuel_at": at, "liters": liters, "odo": odo, "ticket_no": at,
        }).is_success
    for status in ("new", "dismissed"):
        row = client.post("/api/v1/fuel/entries", json={
            "plate": "51D67890", "fuel_at": "2027-01-01", "liters": 990, "odo": 200, "ticket_no": status,
        }).json()
        assert client.post(f"/api/v1/fuel/entries/{row['id']}/status", json={"status": status}).is_success
    data = client.get("/api/v1/dashboard/summary").json()["fuel"]
    for key, first, days, liters in [("week", "2026-12-26", 7, 180), ("month", "2026-12-03", 30, 260)]:
        params = {"date_from": first, "date_to": "2027-01-01"}
        period = data[key]
        assert period["total"] == client.get("/api/v1/fuel/stats", params=params).json()["total"]
        assert period["total"]["liters"] == liters
        assert len(period["daily"]) == days and period["daily"][0]["date"] == first
        assert sum(d["liters"] for d in period["daily"]) == liters
        assert period["daily"][-1]["fills"] == 1
        assert [r["truck"] for r in period["top_trucks"]] == ["51C-123.45"]
        counts = _entries(client, **params)["counts"]
        assert period["counts"] == {k: counts[k] for k in ("waiting", "pending", "review")}
        assert period["counts"]["pending"] == 1


def test_review_notification_tracks_state_not_just_count(client):
    _watch(client)
    endpoint = "/api/v1/notifications"
    _say(client, "Xe 51C-123.45 đổ 200 lít phiếu 1 ODO 100000", "2026-12-01 08:00:00")
    assert client.get(endpoint).json()["new_fuel_reviews"] == []
    _say(client, "Xe 51C-123.45 đổ 100 lít phiếu 1 ODO 99000", "2026-12-02 08:00:00")
    data = client.get(endpoint).json()
    alerts = [n for n in data["items"] if n["kind"] == "fuel_review"]
    assert len(alerts) == len(data["new_fuel_reviews"]) == 2
    assert all(n["nav_tab"] == "fuel" and "duplicate_ticket" in n["detail"]["warnings"] for n in alerts)
    assert {n["nav_query"] for n in alerts} == {str(r["id"]) for r in _entries(client, view="review")["items"]}
    assert client.get(endpoint).json()["new_fuel_reviews"] == []
    summary = client.post(endpoint + "/claim-os").json()["summary"]
    assert summary["nav_query"] == "review" and summary["title"] == "2 phiếu đổ dầu cần kiểm tra"
    assert client.post(endpoint + "/claim-os").json()["items"] == []
    client.post(endpoint + "/mark-read", json={})
    client.delete(endpoint)
    assert client.get(endpoint).json()["new_fuel_reviews"] == []
    entry = "/api/v1/fuel/entries/" + alerts[0]["nav_query"]
    assert client.put(entry, json={"ticket_no": "2"}).is_success
    assert client.get(endpoint).json()["new_fuel_reviews"] == []
    assert client.put(entry, json={"ticket_no": "1"}).is_success
    assert len(client.get(endpoint).json()["new_fuel_reviews"]) == 2
    assert client.delete(entry).is_success
    assert client.post(endpoint + "/claim-os").json()["items"] == []


def test_review_notification_while_app_hidden(client):
    _watch(client)
    _say(client, "Xe 99Z-999.99 đổ 50 lít ODO 7000", "2026-12-02 09:00:00")
    [row] = _entries(client, view="review")["items"]
    popup = client.post("/api/v1/notifications/claim-os").json()["summary"]
    assert popup["nav_tab"] == "fuel" and popup["nav_query"] == str(row["id"])
    assert "99Z" in popup["title"]
    assert client.get("/api/v1/notifications").json()["new_fuel_reviews"] == []
