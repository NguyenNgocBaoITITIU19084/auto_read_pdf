import pytest
from fastapi.testclient import TestClient

from backend.app.core import database as db
from backend.app.core import zalo as zalo_core
from backend.app.services import zalo_archive as za


@pytest.fixture
def zdb(tmp_path, monkeypatch):
    monkeypatch.setenv("DB_PATH", str(tmp_path / "groups.db"))
    db.init_db()
    with db.get_connection() as conn:
        conn.execute("INSERT OR REPLACE INTO zalo_sessions (id, uid, status, updated_at) VALUES (1, 'me', 'connected', '');")
    monkeypatch.setattr(za, "wake", lambda: None)
    monkeypatch.setattr(za, "enqueue", lambda *_a, **_k: None)
    return tmp_path


def test_left_at_column_and_toggle(zdb):
    zalo_core.upsert_conversation(thread_id="g1", thread_type="group", display_name="Nhóm xe")
    assert zalo_core.get_conversation("g1")["left_at"] == ""
    conv = zalo_core.set_group_left("g1", True)
    assert conv["left_at"] != ""
    # a message arriving later does not reopen it
    zalo_core.record_message(thread_id="g1", direction="in", msg_id="x1", content="hi")
    assert zalo_core.get_conversation("g1")["left_at"] != ""
    assert zalo_core.set_group_left("g1", False)["left_at"] == ""
    assert zalo_core.set_group_left("nope", True) is None


def test_left_route(zdb):
    from backend.app.main import app
    client = TestClient(app)
    client.post("/api/v1/zalo/conversations", json={"thread_id": "g2", "thread_type": "group", "display_name": "N"})
    r = client.post("/api/v1/zalo/conversations/g2/left", json={"left": True})
    assert r.status_code == 200 and r.json()["left_at"]
    listed = {c["thread_id"]: c for c in client.get("/api/v1/zalo/conversations").json()["items"]}
    assert listed["g2"]["left_at"]
    assert client.post("/api/v1/zalo/conversations/zz/left", json={"left": True}).status_code == 404


def test_upsert_route_keeps_group_faces(zdb):
    """POST /conversations takes the group's member count and faces (it used to fail with 500 on them)."""
    from backend.app.main import app
    client = TestClient(app)
    faces = ["https://a/1.jpg", "https://a/2.jpg", "https://a/3.jpg"]
    r = client.post("/api/v1/zalo/conversations",
                    json={"thread_id": "g3", "thread_type": "group", "display_name": "N", "member_count": 7, "member_avatars": faces})
    assert r.status_code == 200
    assert r.json()["member_count"] == 7 and r.json()["member_avatars"] == faces
    # an update without them keeps what is stored
    r = client.post("/api/v1/zalo/conversations", json={"thread_id": "g3", "thread_type": "group", "display_name": "N2"})
    assert r.json()["member_count"] == 7 and r.json()["member_avatars"] == faces
