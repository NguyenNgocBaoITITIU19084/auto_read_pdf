"""Fuel report photos in watched chats: OCR first, Gemini when OCR reads nothing, runs assembled into rows
(services/fuel_photos.py). No network, no OCR engine, no thread: the tests stub them and drain the queue."""
import pytest
from fastapi.testclient import TestClient

from backend.app.main import app
from backend.app.services import fuel_photos as fp

TICKET = "TẠO PHIẾU THÀNH CÔNG\nMã phiếu FLM000043044\nNgày tạo phiếu 16/12/2026 lúc 09:52\nSố xe 50E-760.04\nSố lượng 400 Lít"
PLATE = "TRA-SAS 50E-760.04"
PUMP = "NG SỐ 2760.00\nLÍT 400.00\nƠN GIÁ L 5400"
# what each fake photo gives local OCR ('' = OCR reads nothing) and Gemini (None = Gemini not asked / fails)
PHOTOS = {
    "ticket": (TICKET, None),
    "plate": (PLATE, None),
    "pump": (PUMP, None),
    "dash": ("", {"kind": "odometer", "odo": 54381, "plate": "", "liters": None, "ticket_no": "", "datetime": ""}),
    "cat": ("", {"kind": "other", "plate": "", "liters": None, "ticket_no": "", "odo": None, "datetime": ""}),
    "blur": ("", None),
}


@pytest.fixture()
def client(fresh_db, monkeypatch):
    from backend.app.core import zalo as zalo_core
    zalo_core.save_session(uid="acc-test", display_name="Điều vận", status="connected")
    monkeypatch.setattr(fp, "_ensure_worker", lambda: None)
    monkeypatch.setattr(fp, "GEMINI_GAP_SECONDS", 0)
    monkeypatch.setattr(fp, "_photo_bytes", lambda msg: (msg["media_url"].rsplit("/", 1)[1].encode(), ""))
    monkeypatch.setattr(fp, "_local_ocr", lambda data: PHOTOS[data.decode()][0])
    asked = []

    def gemini(data):
        asked.append(data.decode())
        g = PHOTOS[data.decode()][1]
        return (fp.normalize_gemini(g), "") if g else (None, fp.MSG_GEMINI_FAILED)

    monkeypatch.setattr(fp, "_gemini_read", gemini)
    c = TestClient(app)
    c.asked = asked
    c.post("/api/v1/fleet/vehicles", json={"plate": "50E-760.04"})
    _send(c, "chào", "2026-12-16 09:00:00", kind="text")
    assert c.post("/api/v1/fuel/watch/guard", json={"watch": True}).status_code == 200
    return c


def _send(c, what, at, kind="image", sender="Mạnh Hùng"):
    body = {"thread_id": "guard", "thread_type": "group", "display_name": "Bảo vệ", "sender_id": sender,
            "sender_name": sender, "msg_type": kind, "created_at": at, "msg_id": f"{what}-{at}",
            "content": what if kind == "text" else "",
            "media_url": f"https://f.zdn.vn/{what}" if kind == "image" else ""}
    return c.post("/api/v1/zalo/messages/incoming", json=body).json()["message"]["id"]


def _entries(c):
    return c.get("/api/v1/fuel/entries").json()


def _chat_statuses(client):
    messages = client.get("/api/v1/zalo/conversations/guard/messages").json()
    return {m["id"]: m["fuel_status"] for m in messages if m["fuel_status"]}


def test_run_of_photos_becomes_one_row_with_its_proof(client):
    ids = [_send(client, w, f"2026-12-16 09:5{i}:00") for i, w in enumerate(("pump", "ticket", "plate", "dash"))]
    fp.drain()
    assert _chat_statuses(client) == dict.fromkeys(ids, "reading")
    assert client.get(f"/api/v1/fuel/messages/{ids[0]}/entry").status_code == 404
    # still within the quiet time after the last photo: nothing yet
    assert fp.assemble_ready(now="2026-12-16 09:54:00") == 0
    assert _entries(client)["photos"] == {"reading": 0, "waiting": 4, "unread": 0}
    assert fp.assemble_ready(now="2026-12-16 10:10:00") == 1
    [row] = _entries(client)["items"]
    assert (row["truck"], row["liters"], row["ticket_no"], row["odo"], row["fuel_at"], row["source"]) == (
        "50E-760.04", 400.0, "FLM000043044", 54381, "2026-12-16 09:52:00", "zalo_photo")
    assert row["sender_name"] == "Mạnh Hùng"
    assert row["evidence"] == ids and row["message_id"] == ids[1]
    assert client.asked == ["dash"]          # only the photo OCR could not read went to Gemini
    proof = client.get(f"/api/v1/fuel/entries/{row['id']}/evidence").json()
    assert [p["id"] for p in proof] == ids
    assert [p["kind_label"] for p in proof] == ["Ảnh trụ bơm", "Ảnh phiếu", "Ảnh biển số", "Ảnh đồng hồ ODO"]
    assert [p["engine"] for p in proof] == ["ocr", "ocr", "ocr", "gemini"]
    assert proof[0]["thread_id"] == "guard"
    assert _chat_statuses(client) == dict.fromkeys(ids, "added")
    for mid in ids:
        assert client.get(f"/api/v1/fuel/messages/{mid}/entry").json() == {"entry_id": row["id"], "product": "diesel"}
    url = f"/api/v1/fuel/entries/{row['id']}/status"
    assert client.post(url, json={"status": "dismissed"}).is_success
    assert _chat_statuses(client) == {}
    assert client.get(f"/api/v1/fuel/messages/{ids[0]}/entry").status_code == 404
    assert client.post(url, json={"status": "new"}).is_success
    assert _chat_statuses(client) == dict.fromkeys(ids, "added")


def test_photos_of_something_else_make_no_row(client):
    _send(client, "cat", "2026-12-16 11:00:00")
    fp.drain()
    assert fp.assemble_ready(now="2026-12-16 12:00:00") == 0
    assert _entries(client)["items"] == []


def test_run_nobody_could_read_stays_unread_for_the_button(client):
    _send(client, "blur", "2026-12-16 09:50:00")
    fp.drain()
    fp.assemble_ready(now="2026-12-16 11:00:00")
    assert _entries(client)["photos"]["unread"] == 1
    assert client.post("/api/v1/fuel/rescan").json()["photos"] == 1


def test_unreadable_photo_waits_and_can_be_read_again(client):
    _send(client, "ticket", "2026-12-16 09:50:00")
    _send(client, "blur", "2026-12-16 09:51:00")
    fp.drain()
    fp.assemble_ready(now="2026-12-16 10:30:00")
    [row] = _entries(client)["items"]
    assert len(row["evidence"]) == 2         # the unread photo is still kept as proof of the run
    # an unread photo not yet in a run is offered again by the button
    _send(client, "blur", "2026-12-16 15:00:00")
    fp.drain()
    assert _entries(client)["photos"]["unread"] == 1
    assert client.post("/api/v1/fuel/rescan").json()["photos"] == 1


def test_late_photo_completes_the_same_truck(client):
    _send(client, "ticket", "2026-12-16 09:50:00")
    fp.drain()
    fp.assemble_ready(now="2026-12-16 10:00:00")
    _send(client, "plate", "2026-12-16 10:05:00")
    _send(client, "dash", "2026-12-16 10:05:30")
    fp.drain()
    fp.assemble_ready(now="2026-12-16 10:30:00")
    [row] = _entries(client)["items"]
    assert row["odo"] == 54381 and len(row["evidence"]) == 3


def test_old_photos_wait_when_a_chat_is_turned_on(client):
    client.post("/api/v1/fuel/watch/guard", json={"watch": False})
    _send(client, "ticket", "2020-01-01 09:00:00")
    client.post("/api/v1/fuel/watch/guard", json={"watch": True})
    fp.drain()
    assert _entries(client)["photos"] == {"reading": 0, "waiting": 0, "unread": 0}


# --- right-click "read into the fuel log" on one message, in any chat, at any age ------------------------------
def _read(c, message_id):
    return c.post(f"/api/v1/fuel/messages/{message_id}/read").json()


def test_menu_reads_a_text_message_in_an_unwatched_chat(client):
    client.post("/api/v1/fuel/watch/guard", json={"watch": False})
    mid = _send(client, "Xe 50E-760.04 đổ 120 lít", "2025-01-02 08:00:00", kind="text")
    assert _entries(client)["items"] == []
    res = _read(client, mid)
    assert res["status"] == "added" and res["parsed"]["liters"] == 120.0
    assert _chat_statuses(client) == {mid: "added"}
    assert client.get(f"/api/v1/fuel/messages/{mid}/entry").json() == {"entry_id": res["entry_id"], "product": "diesel"}
    [row] = _entries(client)["items"]
    assert row["message_id"] == mid and row["fuel_at"] == "2025-01-02 08:00:00"
    # asked again: points at the same row, no copy
    assert _read(client, mid) == {"status": "exists", "entry_id": row["id"], "product": "diesel"}
    assert _read(client, _send(client, "ok anh", "2025-01-02 08:01:00", kind="text")) == {"status": "nothing"}


def test_menu_on_one_photo_reads_its_whole_run_even_when_old(client):
    client.post("/api/v1/fuel/watch/guard", json={"watch": False})
    ids = [_send(client, w, at) for w, at in (
        ("pump", "2025-01-02 08:00:00"), ("ticket", "2025-01-02 08:03:00"), ("plate", "2025-01-02 08:05:00"))]
    _send(client, "dash", "2025-01-02 09:30:00")        # an hour later: another run
    res = _read(client, ids[2])
    assert (res["status"], res["photos"], res["queued"]) == ("reading", 3, 3)
    fp.drain()
    fp.assemble_ready(now="2025-01-02 12:00:00")
    [row] = _entries(client)["items"]
    assert row["evidence"] == ids and row["ticket_no"] == "FLM000043044"
    assert _read(client, ids[0]) == {"status": "exists", "entry_id": row["id"], "product": "diesel"}
    assert {mid for mid, status in _chat_statuses(client).items() if status == "added"} == set(ids)


def test_menu_rereads_a_photo_judged_not_a_fill(client):
    mid = _send(client, "cat", "2026-12-16 11:00:00")
    fp.drain()
    fp.assemble_ready(now="2026-12-16 12:00:00")
    assert _read(client, mid)["queued"] == 1
    assert _entries(client)["photos"]["reading"] == 1


# --- the two halves of one fill: the dispatcher sends the ticket, the guard reports after filling ----------------
def test_dispatcher_ticket_waits_then_the_guard_report_joins_it(client, monkeypatch):
    monkeypatch.setattr("backend.app.core.fuel.now_vn_str", lambda: "2026-12-16 10:10:00")
    t = _send(client, "ticket", "2026-12-16 10:03:00", sender="Anh Sa Quản lý")
    fp.drain()
    fp.assemble_ready(now="2026-12-16 10:10:00")
    [row] = _entries(client)["items"]
    assert row["stage"] == "waiting" and row["ticket_no"] == "FLM000043044"
    assert set(row["proof"]) == {"ticket"} and not row["needs_review"]
    assert _entries(client)["counts"]["waiting"] == 1
    # the guard's run after filling: the same ticket screen, the plate, the pump
    ids = [_send(client, w, f"2026-12-16 11:5{i}:00") for i, w in enumerate(("plate", "pump", "ticket"))]
    fp.drain()
    fp.assemble_ready(now="2026-12-16 12:30:00")
    [row] = _entries(client)["items"]
    assert row["evidence"] == [t, *ids]
    assert row["stage"] == "filled" and set(row["proof"]) == {"ticket", "plate", "pump"}
    assert row["proof"]["pump"]["liters"] == 400.0 and "duplicate_ticket" not in row["warnings"]


def test_a_ticket_the_guard_never_reports_is_flagged_late(client, monkeypatch):
    from backend.app.core import fuel
    monkeypatch.setattr(fuel, "now_vn_str", lambda: "2026-12-16 10:10:00")
    _send(client, "ticket", "2026-12-16 10:03:00", sender="Anh Sa Quản lý")
    fp.drain()
    fp.assemble_ready(now="2026-12-16 10:10:00")
    assert _entries(client)["items"][0]["warnings"] == []
    monkeypatch.setattr(fuel, "now_vn_str", lambda: "2026-12-16 17:00:00")   # ticket made 09:52, 7 hours on
    [row] = _entries(client)["items"]
    assert row["stage"] == "waiting" and "guard_late" in row["warnings"] and row["needs_review"]


def test_pump_litres_off_the_ticket_are_flagged(client, monkeypatch):
    monkeypatch.setitem(PHOTOS, "pump", ("NG SỐ 2133.00\nLÍT 395.00\nƠN GIÁ L 5400", None))
    for i, w in enumerate(("ticket", "plate", "pump")):
        _send(client, w, f"2026-12-16 11:5{i}:00")
    fp.drain()
    fp.assemble_ready(now="2026-12-16 12:30:00")
    [row] = _entries(client)["items"]
    assert "liters_mismatch" in row["warnings"]


def test_typed_report_completes_a_waiting_ticket(client):
    _send(client, "ticket", "2026-12-16 10:03:00", sender="Anh Sa Quản lý")
    fp.drain()
    fp.assemble_ready(now="2026-12-16 10:10:00")
    mid = _send(client, "Xe 50E-760.04 đổ 400 lít phiếu FLM000043044 ODO 54381", "2026-12-16 11:50:00", kind="text")
    [row] = _entries(client)["items"]
    assert row["stage"] == "filled" and row["odo"] == 54381 and mid in row["evidence"]


def test_guard_run_without_a_readable_ticket_joins_the_waiting_ticket_of_its_truck(client):
    _send(client, "ticket", "2026-12-16 10:03:00", sender="Anh Sa Quản lý")
    fp.drain()
    fp.assemble_ready(now="2026-12-16 10:10:00")
    for i, w in enumerate(("plate", "pump", "dash")):              # no ticket photo in the guard's run
        _send(client, w, f"2026-12-16 11:5{i}:00")
    fp.drain()
    fp.assemble_ready(now="2026-12-16 12:30:00")
    [row] = _entries(client)["items"]
    assert row["stage"] == "filled" and set(row["proof"]) == {"ticket", "plate", "pump", "odo"}
    assert row["ticket_no"] == "FLM000043044" and row["odo"] == 54381


def test_issuer_and_guard_retain_original_photo(client, monkeypatch):
    from io import BytesIO

    from PIL import Image

    buf = BytesIO()
    Image.new("RGB", (2, 2)).save(buf, format="PNG")
    image = buf.getvalue()
    monkeypatch.setattr(fp, "_photo_bytes", lambda msg: (image + b"|" + msg["media_url"].rsplit("/", 1)[1].encode(), ""))
    texts = {"ticket": TICKET, "plate": PLATE, "pump": PUMP + "\n16 Th12, 2026 10:13:55",
             "dash": "ODO 35741 km", "wrong": "TỔNG SỐ 2600.00\nLÍT 390.00\nĐƠN GIÁ 5400\n16 Th12, 2026 10:13:55"}
    monkeypatch.setattr(fp, "_local_ocr", lambda payload: texts[payload.rsplit(b"|", 1)[1].decode()])

    _send(client, "ticket", "2026-12-16 09:52:00", sender="manager")
    for who, hour, pump in (("guard", "11", "wrong"),):
        for i, kind in enumerate(("plate", "dash", pump, "ticket")):
            _send(client, kind, f"2026-12-16 {hour}:1{i}:55", sender=who)
    fp.drain()
    fp.assemble_ready(now="2026-12-16 11:25:00")
    [row] = _entries(client)["items"]
    base = f"/api/v1/fuel/entries/{row['id']}"
    data = client.get(f"{base}/evidence").json()
    assert len(data) == 5
    assert all(photo["saved"] for photo in data)
    filtered = client.get("/api/v1/fuel/entries", params={"sender": "guard", "q": "50E76004"}).json()
    assert [item["id"] for item in filtered["items"]] == [row["id"]]
    assert set(filtered["filter_options"]["senders"]) == {"manager", "guard"}
    for sender in ("manager", "guard"):
        photo = next(p for p in data if p["sender_name"] == sender and p["slot"] == "ticket")
        assert client.put(f"{base}/evidence/{photo['id']}", json={
            "role": sender, "slot": "ticket", "remember": True,
        }).status_code == 200
    [row] = _entries(client)["items"]
    assert row["reconciliation"]["counts"] == {"manager": 1, "dispatcher": 0, "guard": 4}
    assert row["reconciliation"]["issues"] == ["liters"]
    assert row["reconciliation"]["guard_sent_at"] == "2026-12-16 11:13:55"
    assert row["reconciliation"]["actual_at"] == "2026-12-16 10:13:55"
    assert client.post(f"{base}/status", json={"status": "confirmed"}).status_code == 400
    assert _entries(client)["totals"]["fills"] == 0

    photo = next(p for p in data if p["sender_name"] == "guard" and p["slot"] == "pump")
    image_url = f"/api/v1/fuel/evidence/{photo['id']}/image"
    assert client.get(image_url).content == image + b"|wrong"
    source = "/api/v1/zalo/conversations/guard/messages"
    exact = client.get(source, params={"around_id": photo["id"], "account_uid": "acc-test"})
    assert photo["id"] in [m["id"] for m in exact.json()]
    assert client.get(source, params={"around_id": photo["id"], "account_uid": "another"}).status_code == 409

    assert client.put(f"{base}/evidence/{photo['id']}", json={
        "role": "guard", "slot": "pump", "fields": {"liters": 400},
    }).status_code == 200
    [row] = _entries(client)["items"]
    assert row["reconciliation"]["state"] == "matched"
    response = client.post(f"{base}/status", json={"status": "confirmed"})
    assert response.status_code == 200, response.text
    assert (response.json()["liters"], response.json()["odo"]) == (400, 35741)
    assert client.get("/api/v1/fuel/stats").json()["total"]["liters"] == 400

    from backend.app.core.database import get_connection
    with get_connection() as conn:
        conn.execute("DELETE FROM zalo_messages WHERE id = ?", (photo["id"],))
    assert client.get(image_url).content == image + b"|wrong"
    saved = next(m for m in client.get(f"{base}/evidence").json() if m["id"] == photo["id"])
    assert not saved["source_available"] and saved["zalo_message_id"]


def test_two_tickets_for_same_truck_remain_separate(client, monkeypatch):
    original_ocr = fp._local_ocr

    def ocr(data):
        if data == b"ticket2":
            return TICKET.replace("FLM000043044", "FLM000043045").replace("400 Lít", "200 Lít")
        return original_ocr(data)

    monkeypatch.setattr(fp, "_local_ocr", ocr)
    for kind, minute in (("ticket", "03"), ("ticket2", "05")):
        _send(client, kind, f"2026-12-16 10:{minute}:00", sender="manager")
    fp.drain()
    fp.assemble_ready(now="2026-12-16 10:10:00")
    assert {row["ticket_no"] for row in _entries(client)["items"]} == {"FLM000043044", "FLM000043045"}


@pytest.fixture()
def assigned(client, monkeypatch):
    from io import BytesIO
    from PIL import Image
    buf = BytesIO()
    Image.new("RGB", (2, 2)).save(buf, format="PNG")
    texts = {"ticket": TICKET, "plate": PLATE, "pump": PUMP + "\n16 Th12, 2026 10:13:55",
             "dash": "ODO 35741 km",
             "new": "Driver App\nĐổ dầu\nChờ duyệt\n400 lít Dầu diesel\n50E-760.04\n147.420 → 148.422 km\nTiêu thụ 39.92"}
    monkeypatch.setattr(fp, "_photo_bytes", lambda msg: (buf.getvalue() + b"|" + msg["media_url"].rsplit("/", 1)[1].encode(), ""))
    monkeypatch.setattr(fp, "_local_ocr", lambda payload: texts[payload.rsplit(b"|", 1)[1].decode()])
    roles = {"ql": "manager", "dd": "dispatcher", "dd2": "dispatcher", "bv": "guard", "bv2": "guard"}
    path = "/api/v1/fuel/groups/guard/roles"
    assert client.put(path, json=roles).is_success
    assert client.get(path).json()["roles"] == roles
    assert client.put(path, json={"bad": "driver"}).status_code == 400
    return client


def _guard_run(client):
    for i, kind in enumerate(("plate", "dash", "pump", "ticket")):
        _send(client, kind, f"2026-12-16 11:1{i}:55", sender="bv")
    fp.drain()
    fp.assemble_ready(now="2026-12-16 11:25:00")


def test_guard_only_then_issuer_after_approval(assigned):
    from backend.app.core import database as db
    c = assigned
    _send(c, "new", "2026-12-16 08:00:00", sender="unassigned")
    _guard_run(c)
    [row] = _entries(c)["items"]
    assert row["reconciliation"]["state"] == "matched" and not row["reconciliation"]["app_kind"]
    base = f"/api/v1/fuel/entries/{row['id']}"
    assert c.put(base, json={"note": "ok"}).json()["status"] == "new"
    assert _entries(c)["totals"]["fills"] == 0
    assert c.put(base + "/manual-created?created=true").status_code == 400
    assert c.post(base + "/status", json={"status": "confirmed"}).is_success
    for minute in (30, 31):
        _send(c, "new", f"2026-12-16 11:{minute}:00", sender="dd2")
        fp.drain()
        fp.assemble_ready(now="2026-12-16 11:40:00")
    [row] = _entries(c)["items"]
    assert (row["status"], row["fuel_at"], row["odo"], row["liters"]) == ("confirmed", "2026-12-16 11:13:55", 35741, 400)
    assert row["reconciliation"]["app_kind"] == "new"
    assert len([n for n in db.list_notifications()["items"] if n["kind"] == "fuel_manual"]) == 1
    assert _entries(c)["totals"]["liters"] == 400


def test_new_app_before_guard(assigned):
    c = assigned
    _send(c, "new", "2026-12-16 10:00:00", sender="ql")
    fp.drain()
    fp.assemble_ready(now="2026-12-16 10:00:10")
    [row] = c.get("/api/v1/fuel/entries?manual=pending&role=manager").json()["items"]
    assert row["odo"] is None and row["stage"] == "waiting" and not row["ticket_no"]
    base = f"/api/v1/fuel/entries/{row['id']}"
    assert c.post(base + "/status", json={"status": "confirmed"}).status_code == 400
    assert c.put(base + "/manual-created?created=true").json()["manual_created_at"]
    _guard_run(c)
    [row] = c.get("/api/v1/fuel/entries?manual=done").json()["items"]
    assert row["reconciliation"]["state"] == "matched" and row["ticket_no"] == "FLM000043044"
    assert c.get("/api/v1/fuel/stats").json()["total"]["fills"] == 0
    assert c.put(base + "/manual-created?created=false").json()["status"] == "new"
    assert c.post(base + "/status", json={"status": "confirmed"}).is_success
    assert c.get("/api/v1/fuel/stats?manual=pending").json()["total"]["liters"] == 400


def test_private_ticket_and_guard_text(assigned):
    c = assigned
    url = "/api/v1/zalo/messages/incoming"
    dm = dict(thread_id="dd", thread_type="user", sender_id="dd", sender_name="Điều độ")
    c.post(url, json=dict(dm, msg_id="start", content="xin chào"))
    assert c.post("/api/v1/fuel/watch/dd", json={"watch": True}).is_success
    c.post(url, json=dict(dm, msg_id="issuer", msg_type="image", created_at="2026-12-16 09:00:00",
                          media_url="https://f.zdn.vn/new"))
    fp.drain()
    fp.assemble_ready(now="2026-12-16 09:01:00")
    [row] = _entries(c)["items"]
    assert row["reconciliation"]["issuer_role"] == "dispatcher"
    _guard_run(c)
    _send(c, "Phiếu FLM000043044, ODO 35741, 400 lít", "2026-12-16 11:15:05", kind="text", sender="bv")
    [row] = _entries(c)["items"]
    assert row["reconciliation"]["state"] == "matched"
    assert row["reconciliation"]["issued_at"] == "2026-12-16 09:52:00"
    assert row["fuel_at"] == "2026-12-16 11:13:55" and row["status"] == "new"
    assert len(row["evidence"]) == 6


def test_driver_app_card_ocr():
    from backend.app.services.fuel_photo_parser import read_photo_text
    read = read_photo_text("Driver App\nDé dau\n400 lit Dau diesel\n( SOF-22917\n147.420 + 148.422 km")
    assert (read["app_kind"], read["plate"], read["liters"], read["odo"]) == ("new", "50F-22917", 400, None)


def test_guard_late_odo_and_pending_filter(assigned):
    c = assigned
    for i, kind in enumerate(("plate", "pump", "ticket")):
        _send(c, kind, f"2026-12-16 11:1{i}:00", sender="bv2")
    fp.drain()
    fp.assemble_ready(now="2026-12-16 11:16:00")
    [row] = _entries(c)["items"]
    assert row["reconciliation"]["state"] == "review"
    base = f"/api/v1/fuel/entries/{row['id']}"
    assert c.post(base + "/status", json={"status": "confirmed"}).status_code == 400
    _send(c, "dash", "2026-12-16 11:18:00", sender="bv2")
    fp.drain()
    fp.assemble_ready(now="2026-12-16 11:21:00")
    [pending] = c.get("/api/v1/fuel/entries?view=pending").json()["items"]
    assert pending["id"] == row["id"] and pending["odo"] == 35741
    assert _entries(c)["totals"]["fills"] == 0
    assert c.post(base + "/status", json={"status": "confirmed"}).is_success
    assert _entries(c)["totals"]["fills"] == 1


def test_issuer_old_app_no_reminder_and_missing_guard(assigned):
    from backend.app.core import database as db
    _send(assigned, "ticket", "2026-12-16 09:00:00", sender="dd")
    fp.drain()
    fp.assemble_ready(now="2026-12-16 09:01:00")
    [row] = _entries(assigned)["items"]
    assert row["reconciliation"]["app_kind"] == "old"
    assert row["stage"] == "waiting"
    assert not any(n["kind"] == "fuel_manual" for n in db.list_notifications()["items"])
    _guard_run(assigned)
    [row] = _entries(assigned)["items"]
    assert row["status"] == "new" and row["reconciliation"]["state"] == "matched"
    assert len(row["evidence"]) == 5


def test_unread_preview_retry_and_skip_individually(client, monkeypatch):
    from io import BytesIO
    from PIL import Image
    buf = BytesIO()
    Image.new("RGB", (2, 2)).save(buf, format="PNG")
    monkeypatch.setattr(fp, "_photo_bytes", lambda msg: (buf.getvalue(), ""))
    monkeypatch.setattr(fp, "_local_ocr", lambda _: "")
    monkeypatch.setattr(fp, "_gemini_read", lambda _: (None, "Ảnh mờ"))
    ids = [_send(client, "blur", f"2026-12-16 09:5{i}:00") for i in range(2)]
    fp.drain()
    base = "/api/v1/fuel/unread"
    rows = client.get(base).json()
    assert [r["id"] for r in rows] == ids[::-1]
    assert rows[0]["error"] == "Ảnh mờ" and rows[0]["thread_name"] == "Bảo vệ"
    assert rows[0]["sender_name"] == "Mạnh Hùng" and rows[0]["saved"]
    assert client.get(f"/api/v1/fuel/evidence/{ids[0]}/image").content == buf.getvalue()
    assert client.post(f"{base}/{ids[0]}/skip").is_success
    assert client.post(f"{base}/{ids[0]}/retry").status_code == 409
    assert _entries(client)["photos"]["unread"] == 1
    assert client.post(f"{base}/{ids[1]}/retry").is_success
    assert client.get(base).json() == []
    assert _entries(client)["photos"]["reading"] == 1
    monkeypatch.setattr(fp, "_local_ocr", lambda _: TICKET)
    fp.drain()
    fp.assemble_ready(now="2026-12-16 11:00:00")
    [row] = _entries(client)["items"]
    assert row["evidence"] == [ids[1]] and row["status"] == "new"
    assert client.post(f"{base}/{ids[1]}/skip").status_code == 409
    assert client.post("/api/v1/fuel/rescan").json()["photos"] == 0


def test_reread_and_delete_keep_archived_fuel_sources(assigned, monkeypatch):
    c = assigned
    _send(c, "ticket", "2026-12-16 10:00:00", sender="ql")
    _guard_run(c)
    [row] = _entries(c)["items"]
    base = f"/api/v1/fuel/entries/{row['id']}"
    assert row["reconciliation"]["issued_at"] == "2026-12-16 09:52:00"
    assert c.post(base + "/status", json={"status": "confirmed"}).is_success
    original = fp._local_ocr
    monkeypatch.setattr(fp, "_local_ocr", lambda data: original(data).replace("35741", "35888"))
    assert c.post(base + "/reread").json() == {"photos": 5}
    assert _entries(c)["photos"]["reading"] == 5
    assert c.delete(base).status_code == 409
    assert c.post(base + "/status", json={"status": "confirmed"}).status_code == 400
    fp.drain()
    [fresh] = _entries(c)["items"]
    assert (fresh["id"], fresh["status"], fresh["odo"]) == (row["id"], "new", 35888)
    assert fresh["evidence"] == row["evidence"]
    assert c.delete(base).is_success
    assert not _entries(c)["items"]
    assert all(fp.saved_photo(mid) for mid in row["evidence"])
    assert c.post("/api/v1/fuel/rescan").json()["photos"] == 0
    [trash] = c.get("/api/v1/fuel/entries?view=dismissed").json()["items"]
    assert trash["id"] == row["id"] and trash["has_photos"]
    assert c.post(base + "/reread").json()["photos"] == 5
    fp.drain()
    fp.assemble_ready(now="2026-12-16 11:25:00")
    [rebuilt] = _entries(c)["items"]
    assert rebuilt["id"] == row["id"] and not rebuilt["deleted_at"]
    assert set(rebuilt["evidence"]) == set(row["evidence"])


def test_failed_reread_keeps_prior_reading(assigned, monkeypatch):
    _guard_run(assigned)
    [row] = _entries(assigned)["items"]
    base = f"/api/v1/fuel/entries/{row['id']}"
    monkeypatch.setattr(fp, "_photo_bytes", lambda msg: (None, "Lỗi tải ảnh"))
    assert assigned.post(base + "/reread").is_success
    fp.drain()
    [fresh] = _entries(assigned)["items"]
    assert fresh["odo"] == 35741
    assert fresh["reconciliation"]["issued_at"] == "2026-12-16 09:52:00"
    assert all(p["photo_status"] == "reread_failed" for p in assigned.get(base + "/evidence").json())


def test_trash_restores_approval_and_expires_after_30_days(assigned, monkeypatch):
    from backend.app.core import database as db, fuel
    c = assigned
    _guard_run(c)
    [row] = _entries(c)["items"]
    base = f"/api/v1/fuel/entries/{row['id']}"
    assert c.post(base + "/status", json={"status": "confirmed"}).is_success
    monkeypatch.setattr(fuel, "now_vn_str", lambda: "2026-12-18 14:20:00")
    assert c.delete(base).is_success
    assert _entries(c)["totals"]["liters"] == 0
    [item] = c.get("/api/v1/fuel/entries?view=dismissed").json()["items"]
    assert item["expires_at"] == "2027-01-17 14:20:00"
    assert c.post(base + "/status", json={"status": "new"}).json()["status"] == "confirmed"
    assert _entries(c)["totals"]["liters"] == 400
    assert c.post(base + "/status", json={"status": "dismissed"}).is_success
    monkeypatch.setattr(fuel, "now_vn_str", lambda: "2027-01-17 14:19:59")
    assert fuel.purge_expired_trash() == 0
    assert all(fp.saved_photo(mid) for mid in row["evidence"])
    monkeypatch.setattr(fuel, "now_vn_str", lambda: "2027-01-17 14:20:00")
    assert db.purge_expired_trash() >= 1
    assert not c.get("/api/v1/fuel/entries?view=dismissed").json()["items"]
    assert c.post(base + "/status", json={"status": "new"}).status_code == 404
    with db.get_connection() as conn:
        for mid in row["evidence"]:
            assert conn.execute("SELECT 1 FROM zalo_messages WHERE id=?", (mid,)).fetchone()
            for table in ("fuel_photos", "fuel_photo_files", "fuel_photo_labels", "fuel_guard_reports"):
                assert not conn.execute(f"SELECT 1 FROM {table} WHERE message_id=?", (mid,)).fetchone()
    assert c.post("/api/v1/fuel/rescan").json()["photos"] == 0


def _type(c, mid, slot, **fields):
    return c.put(f"/api/v1/fuel/unread/{mid}", json={"slot": slot, "fields": fields})


def test_figures_typed_for_unread_photos_make_one_row(client):
    """The network was down for the whole report: every photo is typed, one after the other."""
    mids = [_send(client, "blur", f"2026-12-16 09:5{i}:00") for i in range(3)]
    fp.drain()
    assert _type(client, mids[0], "odo").status_code == 400
    assert _type(client, mids[0], "pump", odo=5).status_code == 400
    assert _type(client, mids[0], "odo", odo=280618).is_success
    fp.drain()
    fp.assemble_ready(now="2026-12-16 11:00:00")       # the other two go into the row unread
    assert _type(client, mids[1], "pump", liters=185.5).is_success
    assert _type(client, mids[2], "plate", plate="50e 76004").is_success
    [row] = _entries(client)["items"]
    assert (row["odo"], row["liters"], row["truck"], row["evidence"]) == (280618, 185.5, "50E-760.04", mids)
    assert row["proof"]["odo"]["odo"] == 280618
    assert _type(client, mids[0], "odo", odo=1).status_code == 409
    assert _entries(client)["photos"]["unread"] == 0


def test_typed_plate_puts_a_late_odo_in_its_truck_s_row(client):
    _run_of = [_send(client, k, f"2026-12-16 09:5{i}:00") for i, k in enumerate(("ticket", "pump"))]
    fp.drain()
    fp.assemble_ready(now="2026-12-16 10:05:00")
    late = _send(client, "blur", "2026-12-16 10:20:00", sender="")
    fp.drain()
    assert _type(client, late, "odo", odo=280618, plate="50E-760.04").is_success
    fp.drain()
    fp.assemble_ready(now="2026-12-16 11:00:00")
    [row] = _entries(client)["items"]
    assert (row["odo"], row["evidence"]) == (280618, [*_run_of, late])


def test_reconnect_reads_what_was_missed_and_recent_failures_once_rested(client):
    from backend.app.core import database as db
    at = fp.now_vn_str()
    ids = {k: _send(client, "pump", f"{at[:-2]}{n:02d}") for n, k in enumerate(
        ("unseen", "download", "unreadable", "fresh", "no_key", "old", "skipped"))}
    long_ago = "2020-01-01 00:00:00"
    with db.get_connection() as conn:
        conn.execute("UPDATE fuel_photos SET status='done', assembled=1")
        # stored, but the live hook never got to it
        conn.execute("DELETE FROM fuel_photos WHERE message_id=?", (ids["unseen"],))
        conn.execute("DELETE FROM fuel_seen WHERE message_id=?", (ids["unseen"],))
        for key, status, error, tried in (("download", "error", "Lỗi tải", long_ago), ("unreadable", "unread", "quota", long_ago),
                                          ("fresh", "unread", "quota", at), ("no_key", "unread", fp.MSG_NO_KEY, long_ago),
                                          ("old", "error", "Lỗi tải", long_ago), ("skipped", "skipped", "", long_ago)):
            conn.execute("UPDATE fuel_photos SET status=?, error=?, updated_at=?, assembled=? WHERE message_id=?",
                         (status, error, tried, int(key == "skipped"), ids[key]))
        conn.execute("UPDATE fuel_photos SET created_at=? WHERE message_id=?", (long_ago, ids["old"]))
    assert client.post("/api/v1/fuel/catch-up").json()["photos"] == 2
    with db.get_connection() as conn:
        queued = {r[0] for r in conn.execute("SELECT message_id FROM fuel_photos WHERE status='queued'")}
    assert queued == {ids["unseen"], ids["download"], ids["unreadable"]}
    assert client.post("/api/v1/fuel/catch-up").json()["photos"] == 0


def test_unscanned_lists_failed_and_never_read_photos_only(client):
    from backend.app.core import database as db
    at = fp.now_vn_str()
    failed, never, logged, purged, old = (_send(client, "pump", f"{at[:-2]}{n:02d}") for n in range(5))
    with db.get_connection() as conn:
        conn.execute("UPDATE fuel_photos SET status='error', error='Lỗi tải' WHERE message_id=?", (failed,))
        conn.execute("UPDATE fuel_photos SET status='done', assembled=1 WHERE message_id=?", (logged,))
        conn.execute("DELETE FROM fuel_photos WHERE message_id IN (?, ?, ?)", (never, purged, old))
        conn.execute("UPDATE fuel_seen SET purged=1 WHERE message_id=?", (purged,))
        conn.execute("UPDATE zalo_messages SET created_at='2020-01-01 00:00:00' WHERE id=?", (old,))
    rows = client.get("/api/v1/fuel/unscanned").json()
    assert [(r["id"], r["reason"]) for r in rows] == [(never, "Chưa được quét"), (failed, "Lỗi tải")]
    assert rows[0]["thread_name"] == "Bảo vệ" and rows[0]["product"] == "diesel"
    # a group with roles: a photo of someone without one is not a report
    client.put("/api/v1/fuel/groups/guard/roles", json={"someone else": "guard"})
    assert [r["id"] for r in client.get("/api/v1/fuel/unscanned").json()] == [failed]
    client.post(f"/api/v1/fuel/unread/{failed}/skip")
    assert client.get("/api/v1/fuel/unscanned").json() == []


def test_unscanned_names_who_sent_each_photo(client):
    from backend.app.core import database as db
    at = fp.now_vn_str()
    synced, mine = (_send(client, "pump", f"{at[:-2]}{n:02d}") for n in range(2))
    client.post("/api/v1/zalo/people", json=[{"uid": "u9", "name": "Chú Ba"}])
    with db.get_connection() as conn:
        conn.execute("DELETE FROM fuel_photos WHERE message_id=?", (synced,))
        # the phone sync stores a message with the sender's id only
        conn.execute("UPDATE zalo_messages SET sender_id='u9', sender_name='' WHERE id=?", (synced,))
        conn.execute("UPDATE zalo_messages SET direction='out' WHERE id=?", (mine,))
        conn.execute("UPDATE fuel_photos SET status='error' WHERE message_id=?", (mine,))
    names = {r["id"]: r["sender_name"] for r in client.get("/api/v1/fuel/unscanned").json()}
    assert names == {synced: "Chú Ba", mine: "Bạn"}


def test_unscanned_counts_only_groups_watched_now(client):
    from backend.app.core import database as db
    photo = _send(client, "pump", fp.now_vn_str())
    with db.get_connection() as conn:
        conn.execute("UPDATE fuel_photos SET status='error' WHERE message_id=?", (photo,))
    ids = lambda: [r["id"] for r in client.get("/api/v1/fuel/unscanned").json()]
    client.post("/api/v1/fuel/watch/guard", json={"watch": False})
    assert ids() == []
    client.post("/api/v1/fuel/watch/guard?product=urea", json={"watch": True})
    assert ids() == [photo]
    with db.get_connection() as conn:
        conn.execute("UPDATE zalo_conversations SET thread_type='user' WHERE thread_id='guard'")
    assert ids() == []
