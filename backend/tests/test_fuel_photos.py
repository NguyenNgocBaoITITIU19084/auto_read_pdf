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


def test_run_of_photos_becomes_one_row_with_its_proof(client):
    ids = [_send(client, w, f"2026-12-16 09:5{i}:00") for i, w in enumerate(("pump", "ticket", "plate", "dash"))]
    fp.drain()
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
    [row] = _entries(client)["items"]
    assert row["message_id"] == mid and row["fuel_at"] == "2025-01-02 08:00:00"
    # asked again: points at the same row, no copy
    assert _read(client, mid) == {"status": "exists", "entry_id": row["id"]}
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
    assert _read(client, ids[0]) == {"status": "exists", "entry_id": row["id"]}


def test_menu_rereads_a_photo_judged_not_a_fill(client):
    mid = _send(client, "cat", "2026-12-16 11:00:00")
    fp.drain()
    fp.assemble_ready(now="2026-12-16 12:00:00")
    assert _read(client, mid)["queued"] == 1
    assert _entries(client)["photos"]["reading"] == 1


# --- the two halves of one fill: the dispatcher sends the ticket, the guard reports after filling ----------------
def test_dispatcher_ticket_waits_then_the_guard_report_joins_it(client):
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


def test_three_people_must_match_and_retain_original_photo(client, monkeypatch):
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
    for who, hour, pump in (("driver", "10", "pump"), ("guard", "11", "wrong")):
        for i, kind in enumerate(("plate", "dash", pump, "ticket")):
            _send(client, kind, f"2026-12-16 {hour}:1{i}:55", sender=who)
    fp.drain()
    fp.assemble_ready(now="2026-12-16 11:25:00")
    [row] = _entries(client)["items"]
    base = f"/api/v1/fuel/entries/{row['id']}"
    data = client.get(f"{base}/evidence").json()
    assert len(data) == 9
    assert all(photo["saved"] for photo in data)
    filtered = client.get("/api/v1/fuel/entries", params={"sender": "driver", "q": "50E76004"}).json()
    assert [item["id"] for item in filtered["items"]] == [row["id"]]
    assert set(filtered["filter_options"]["senders"]) == {"manager", "driver", "guard"}
    for sender in ("manager", "driver", "guard"):
        photo = next(p for p in data if p["sender_name"] == sender and p["slot"] == "ticket")
        assert client.put(f"{base}/evidence/{photo['id']}", json={
            "role": sender, "slot": "ticket", "remember": True,
        }).status_code == 200
    [row] = _entries(client)["items"]
    assert row["reconciliation"]["counts"] == {"manager": 1, "driver": 4, "guard": 4}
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
