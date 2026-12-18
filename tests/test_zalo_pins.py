import pytest
from fastapi.testclient import TestClient

from backend.app.core import database as db
from backend.app.core import zalo as zalo_core
from backend.app.services import zalo_archive as za


def _login(uid: str) -> None:
    with db.get_connection() as conn:
        conn.execute("INSERT OR REPLACE INTO zalo_sessions (id, uid, status, updated_at) VALUES (1, ?, 'connected', '');",
                     (uid,))


@pytest.fixture
def zdb(tmp_path, monkeypatch):
    monkeypatch.setenv("DB_PATH", str(tmp_path / "pins.db"))
    db.init_db()
    _login("me")
    monkeypatch.setattr(za, "wake", lambda: None)
    monkeypatch.setattr(za, "enqueue", lambda *_a, **_k: None)
    return tmp_path


def _msg(thread_id: str, msg_id: str, content: str = "", msg_type: str = "text", at: str = "2026-12-01 08:00:00") -> int:
    res = zalo_core.record_message(thread_id=thread_id, msg_id=msg_id, direction="in", content=content, msg_type=msg_type,
                                   sender_id="u1", sender_name="Anh Tài", created_at=at)
    return res["message"]["id"]


def test_pin_list_unpin(zdb):
    a = _msg("t1", "m1", "Booking ABC123", at="2026-12-01 08:00:00")
    b = _msg("t1", "m2", "", msg_type="image", at="2026-12-01 09:00:00")
    other = _msg("t2", "m3", "chat khác")

    assert zalo_core.pin_message(a) == "t1"
    assert zalo_core.pin_message(b) == "t1"
    assert zalo_core.pin_message(other) == "t2"
    assert zalo_core.pin_message(999999) is None

    pins = zalo_core.list_pinned("t1")
    assert {p["id"] for p in pins} == {a, b}
    assert {p["preview"] for p in pins} == {"Booking ABC123", "[Hình ảnh]"}
    assert [p["id"] for p in zalo_core.list_pinned("t2")] == [other]

    rows = zalo_core.list_messages("t1")
    assert {r["id"]: r["pinned"] for r in rows} == {a: True, b: True}

    assert zalo_core.unpin_message(a) is True
    assert zalo_core.unpin_message(a) is False
    assert [p["id"] for p in zalo_core.list_pinned("t1")] == [b]
    assert {r["id"]: r["pinned"] for r in zalo_core.list_messages("t1")} == {a: False, b: True}


def test_pins_belong_to_the_account(zdb):
    a = _msg("t1", "m1", "hello")
    zalo_core.pin_message(a)
    _login("other")
    assert zalo_core.list_pinned("t1") == []
    assert zalo_core.pin_message(a) is None
    _login("me")
    assert [p["id"] for p in zalo_core.list_pinned("t1")] == [a]


def test_pin_api(zdb):
    from backend.app.main import app
    a = _msg("t1", "m1", "Booking ABC123")
    client = TestClient(app)
    res = client.post(f"/api/v1/zalo/messages/{a}/pin")
    assert res.status_code == 200 and [p["id"] for p in res.json()] == [a]
    assert [p["id"] for p in client.get("/api/v1/zalo/conversations/t1/pins").json()] == [a]
    assert client.post("/api/v1/zalo/messages/999999/pin").status_code == 404
    assert client.delete(f"/api/v1/zalo/messages/{a}/pin").json() == []


def test_sync_from_zalo(zdb):
    a = _msg("t1", "m1", "một", at="2026-12-01 08:00:00")
    b = _msg("t1", "m2", "hai", at="2026-12-01 09:00:00")
    c = _msg("t1", "m3", "ba", at="2026-12-01 10:00:00")
    zalo_core.pin_message(a)                 # app only: a sync never removes it
    zalo_core.pin_message(b, on_zalo=True)   # unpinned on the phone since
    pins = zalo_core.sync_zalo_pins("t1", [{"msg_id": "m3"}, {"msg_id": "unknown"}])
    assert [p["id"] for p in pins] == [c, a]
    assert {p["id"]: p["on_zalo"] for p in pins} == {c: True, a: False}
    # pinned on Zalo too now: marked, not duplicated
    pins = zalo_core.sync_zalo_pins("t1", [{"msg_id": "m3"}, {"msg_id": "m1"}])
    assert sorted(p["id"] for p in pins) == [a, c] and all(p["on_zalo"] for p in pins)
    assert zalo_core.sync_zalo_pins("t1", []) == []


def test_old_table_gets_on_zalo(tmp_path, monkeypatch):
    monkeypatch.setenv("DB_PATH", str(tmp_path / "old.db"))
    db.init_db()
    with db.get_connection() as conn:
        conn.execute("DROP TABLE zalo_pinned_messages;")
        conn.execute("CREATE TABLE zalo_pinned_messages (account_uid TEXT NOT NULL DEFAULT '', thread_id TEXT NOT NULL, "
                     "message_id INTEGER NOT NULL, pinned_at TEXT NOT NULL DEFAULT '', PRIMARY KEY (account_uid, message_id));")
    db.init_db()
    with db.get_connection() as conn:
        cols = {r[1] for r in conn.execute("PRAGMA table_info(zalo_pinned_messages);")}
    assert "on_zalo" in cols
