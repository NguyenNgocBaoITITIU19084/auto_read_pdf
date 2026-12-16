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
