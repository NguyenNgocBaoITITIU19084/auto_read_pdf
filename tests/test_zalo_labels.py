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
    monkeypatch.setenv("DB_PATH", str(tmp_path / "labels.db"))
    db.init_db()
    _login("me")
    monkeypatch.setattr(za, "wake", lambda: None)
    monkeypatch.setattr(za, "enqueue", lambda *_a, **_k: None)
    return tmp_path


def test_presets_seeded_once(zdb):
    labels = zalo_core.list_labels()
    assert [l["name"] for l in labels][:2] == ["Khách hàng", "Hãng tàu / Đại lý"]
    for l in labels:
        zalo_core.delete_label(l["id"])
    db.init_db()  # app restart
    assert zalo_core.list_labels() == []


def test_set_labels_filter_and_counts(zdb):
    a = zalo_core.create_label("A", "blue")
    b = zalo_core.create_label("B", "nope")
    assert b["color"] == "slate"
    zalo_core.upsert_conversation(thread_id="t1", display_name="One")
    zalo_core.upsert_conversation(thread_id="t2", display_name="Two")
    zalo_core.upsert_conversation(thread_id="t3", display_name="Three")

    conv = zalo_core.set_conversation_labels("t1", [a["id"], b["id"], a["id"], 99999])
    assert conv["label_ids"] == [a["id"], b["id"]]
    zalo_core.set_conversation_labels("t2", [a["id"]])
    zalo_core.set_conversation_labels("t3", [a["id"]])
    zalo_core.update_conversation("t3", hidden=True)

    res = zalo_core.list_conversations(label_id=a["id"])
    assert {c["thread_id"] for c in res["items"]} == {"t1", "t2"}
    assert res["counts"]["labels"] == {a["id"]: 2, b["id"]: 1}
    # combines with the other filters; hidden chats only under "hidden"
    hidden = zalo_core.list_conversations(filter_by="hidden", label_id=a["id"])
    assert [c["thread_id"] for c in hidden["items"]] == ["t3"]

    # replacing the set, then clearing it
    assert zalo_core.set_conversation_labels("t1", [b["id"]])["label_ids"] == [b["id"]]
    assert zalo_core.set_conversation_labels("t1", [])["label_ids"] == []
    assert zalo_core.set_conversation_labels("missing", [a["id"]]) is None


def test_delete_label_removes_links(zdb):
    a = zalo_core.create_label("A")
    zalo_core.upsert_conversation(thread_id="t1", display_name="One")
    zalo_core.set_conversation_labels("t1", [a["id"]])
    assert zalo_core.delete_label(a["id"])
    assert zalo_core.get_conversation("t1")["label_ids"] == []
    with db.get_connection() as conn:
        assert conn.execute("SELECT COUNT(*) FROM zalo_conversation_labels;").fetchone()[0] == 0
    assert not zalo_core.delete_label(a["id"])


def test_labels_belong_to_the_account(zdb):
    a = zalo_core.create_label("A")
    zalo_core.upsert_conversation(thread_id="t1", display_name="Mine")
    zalo_core.set_conversation_labels("t1", [a["id"]])
    _login("other")
    zalo_core.upsert_conversation(thread_id="t1", display_name="Theirs")
    assert zalo_core.get_conversation("t1")["label_ids"] == []
    _login("me")
    assert zalo_core.get_conversation("t1")["label_ids"] == [a["id"]]


def test_label_routes(zdb):
    from backend.app.main import app
    client = TestClient(app)
    created = client.post("/api/v1/zalo/labels", json={"name": "  VIP ", "color": "rose"}).json()
    assert created["name"] == "VIP"
    assert client.post("/api/v1/zalo/labels", json={"name": " "}).status_code == 400
    assert client.put(f"/api/v1/zalo/labels/{created['id']}", json={"name": "Khách VIP"}).json()["name"] == "Khách VIP"
    assert client.put("/api/v1/zalo/labels/99999", json={"name": "x"}).status_code == 404

    client.post("/api/v1/zalo/conversations", json={"thread_id": "t9", "display_name": "N"})
    r = client.put("/api/v1/zalo/conversations/t9/labels", json={"label_ids": [created["id"]]})
    assert r.status_code == 200 and r.json()["label_ids"] == [created["id"]]
    assert client.put("/api/v1/zalo/conversations/nope/labels", json={"label_ids": []}).status_code == 404

    listed = client.get("/api/v1/zalo/conversations", params={"label": created["id"]}).json()
    assert [c["thread_id"] for c in listed["items"]] == ["t9"]
    assert client.delete(f"/api/v1/zalo/labels/{created['id']}").json() == {"ok": True}
    assert client.delete(f"/api/v1/zalo/labels/{created['id']}").status_code == 404
