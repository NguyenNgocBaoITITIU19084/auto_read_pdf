"""Messages Zalo gives back after a disconnect (is_history) land where they belong in the chat."""
import pytest
from fastapi.testclient import TestClient

from backend.app.core import database as db
from backend.app.core import zalo as zalo_core
from backend.app.main import app
from backend.app.services import zalo_booking


@pytest.fixture()
def client(fresh_db):
    zalo_core.save_session(uid="me", display_name="Điều vận", status="connected")
    return TestClient(app)


def _post(c, msg_id, at, way="incoming", **extra):
    r = c.post(f"/api/v1/zalo/messages/{way}", json={"thread_id": "t", "msg_id": msg_id, "content": msg_id, "created_at": at, **extra})
    assert r.status_code == 200
    return r.json()


def test_missed_message_is_unread_and_an_older_one_only_fills_history(client):
    before = "2026-12-23 10:00:00"
    _post(client, "known", before)
    # a live message can be saved before the missed ones arrive
    _post(client, "live", "2026-12-23 10:31:00")
    missed = _post(client, "missed", "2026-12-23 10:30:00", is_history=True, unread_after=before)["conversation"]
    assert (missed["unread_count"], missed["last_message_preview"]) == (3, "live")
    older = _post(client, "older", "2026-12-23 09:00:00", is_history=True, unread_after=before)["conversation"]
    assert (older["unread_count"], older["last_message_at"]) == (3, "2026-12-23 10:31:00")
    newest = _post(client, "newest", "2026-12-23 10:40:00", is_history=True, unread_after=before)["conversation"]
    assert (newest["unread_count"], newest["last_message_preview"]) == (4, "newest")
    again = _post(client, "missed", "2026-12-23 10:30:00", is_history=True, unread_after=before)
    assert again["duplicate"] and again["conversation"]["unread_count"] == 4


@pytest.mark.parametrize("contact_synced", [False, True])
def test_first_import_is_not_unread(client, contact_synced):
    if contact_synced:
        client.post("/api/v1/zalo/conversations/batch", json=[{"thread_id": "t", "display_name": "An"}])
    for n in range(3):
        conv = _post(client, f"a{n}", f"2026-12-01 09:0{n}:00", is_history=True)["conversation"]
    assert (conv["unread_count"], conv["last_message_preview"]) == (0, "a2")


def test_own_message_sent_from_the_phone_keeps_its_time(client):
    res = _post(client, "mine", "2026-12-23 08:00:00", way="outgoing", is_history=True)
    assert res["message"]["created_at"] == "2026-12-23 08:00:00"


def test_message_synced_under_its_client_id_is_not_doubled(client):
    _post(client, "c1", "2026-12-23 08:00:00", cli_msg_id="c1")
    assert _post(client, "g1", "2026-12-23 08:00:00", cli_msg_id="c1", is_history=True)["duplicate"]


def test_only_recent_missed_files_are_scanned_for_bookings(monkeypatch):
    queued = []
    monkeypatch.setattr(zalo_booking, "is_candidate", lambda m: True)
    monkeypatch.setattr(zalo_booking, "get_scan", lambda i: None)
    monkeypatch.setattr(zalo_booking, "enqueue_message", lambda m, force: queued.append(m["id"]))
    conv = {"watch_booking": 1}
    zalo_booking.on_message({"id": 1, "created_at": "2020-01-01 00:00:00"}, conv, history=True)
    zalo_booking.on_message({"id": 2, "created_at": zalo_booking.now_vn_str()}, conv, history=True)
    assert queued == [2]


def test_photo_once_taken_for_a_file_becomes_a_photo(client):
    _post(client, "p", "2026-12-23 08:00:00", msg_type="file", media_url="https://x.zdn.vn/a.jpg", zalo_msg_type="chat.photo")
    with db.get_connection() as conn:
        mid = conn.execute("SELECT id FROM zalo_messages WHERE msg_id = 'p'").fetchone()[0]
        conn.execute("INSERT OR IGNORE INTO fuel_seen (message_id) VALUES (?)", (mid,))
    db.init_db()
    with db.get_connection() as conn:
        assert conn.execute("SELECT msg_type FROM zalo_messages WHERE id = ?", (mid,)).fetchone()[0] == "image"
        assert not conn.execute("SELECT 1 FROM fuel_seen WHERE message_id = ?", (mid,)).fetchone()
