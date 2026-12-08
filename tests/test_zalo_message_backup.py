"""Every Zalo message is kept (recalled ones included and marked) and can be looked up again."""
import pytest
from fastapi.testclient import TestClient

from backend.app.core import database as db
from backend.app.core import zalo as zalo_core
from backend.app.services import zalo_archive as za


@pytest.fixture
def zdb(tmp_path, monkeypatch):
    monkeypatch.setenv("DB_PATH", str(tmp_path / "backup.db"))
    db.init_db()
    with db.get_connection() as conn:
        conn.execute("INSERT OR REPLACE INTO zalo_sessions (id, uid, status, updated_at) VALUES (1, 'me', 'connected', '');")
    monkeypatch.setattr(za, "wake", lambda: None)
    monkeypatch.setattr(za, "enqueue", lambda *_a, **_k: None)
    return tmp_path


def _content(msg_id):
    with db.get_connection() as conn:
        return conn.execute("SELECT content, media_url, recalled_at FROM zalo_messages WHERE msg_id = ?;",
                            (msg_id,)).fetchone()


def test_pc_imported_message_keeps_its_text_when_the_phone_syncs_it_as_recalled(zdb):
    zalo_core.record_message(thread_id="t1", direction="in", msg_id="m1", content="Cont TGHU123 giao 8h",
                             status="zalo_pc")
    # The phone sync of a recalled message: same id, no text.
    zalo_core.record_message(thread_id="t1", direction="in", msg_id="m1", content="", msg_type="text")
    zalo_core.mark_recalled([{"msg_id": "m1"}])
    content, _url, recalled_at = _content("m1")
    assert content == "Cont TGHU123 giao 8h"
    assert recalled_at


def test_voice_clips_are_archived_like_photos_and_files():
    url = "https://voice-aac-dl.zdn.vn/1/abc.aac"
    assert za.archivable(url, "voice")
    assert za.guess_ext("", b"\xff\xf1\x50\x80", "https://x.zdn.vn/1/abc") == ".aac"
    label, _ = za.file_label({"msg_type": "voice", "sender_name": "An"})
    assert label == "Tin thoại An"


def _seed():
    rec = zalo_core.record_message
    rec(thread_id="t1", direction="in", msg_id="a", content="Đã giao cont TGHU123", display_name="Anh Tài",
        created_at="2026-12-01 08:00:00")
    rec(thread_id="t1", direction="in", msg_id="b", content="", msg_type="image",
        media_url="https://f1.zdn.vn/p/1.jpg", created_at="2026-12-02 09:00:00")
    rec(thread_id="t2", direction="in", msg_id="c", content="Báo giá tháng 12", msg_type="image",
        media_url="https://example.com/bao-gia", display_name="Khách B", created_at="2026-12-03 10:00:00")
    rec(thread_id="t2", direction="in", msg_id="d", content="[Tin nhắn thoại]", msg_type="voice",
        media_url="https://voice-aac-dl.zdn.vn/1/v.aac", created_at="2026-12-04 10:00:00")
    rec(thread_id="t2", direction="in", msg_id="e", content="[^1,2^]", msg_type="text",
        created_at="2026-12-05 10:00:00")
    rec(thread_id="t2", direction="in", msg_id="f", content="Booking.pdf", msg_type="file",
        media_url="https://f1.dlfl.vn/x/Booking.pdf", created_at="2026-12-06 10:00:00")
    zalo_core.mark_recalled([{"msg_id": "a"}])


def test_search_ignores_accents_and_case_and_includes_recalled(zdb):
    _seed()
    res = zalo_core.search_messages(q="da GIAO tghu")
    assert [m["msg_id"] for m in res["items"]] == ["a"]
    assert res["items"][0]["recalled_at"]
    assert res["items"][0]["conversation_name"] == "Anh Tài"


def test_search_filters(zdb):
    _seed()
    ids = lambda **kw: [m["msg_id"] for m in zalo_core.search_messages(**kw)["items"]]
    assert ids(recalled_only=True) == ["a"]
    assert ids(msg_type="image") == ["b"]
    assert ids(msg_type="link") == ["c"]
    assert ids(msg_type="voice") == ["d"]
    assert ids(msg_type="sticker") == ["e"]
    assert ids(msg_type="file") == ["f"]
    assert ids(msg_type="text") == ["a"]
    assert ids(thread_id="t1") == ["b", "a"]
    assert ids(date_from="2026-12-02", date_to="2026-12-03") == ["c", "b"]
    assert ids(q="khach b") == ["f", "e", "d", "c"]
    assert zalo_core.search_messages(limit=2)["total"] == 6


def test_search_api(zdb):
    from backend.app.main import app
    _seed()
    client = TestClient(app)
    r = client.get("/api/v1/zalo/messages/search", params={"q": "bao gia"})
    assert r.status_code == 200
    body = r.json()
    assert body["total"] == 1 and body["items"][0]["msg_id"] == "c"
    assert client.get("/api/v1/zalo/messages/search", params={"msg_type": "x"}).status_code == 400


def test_search_gives_avatars(zdb):
    with db.get_connection() as conn:
        conn.execute("UPDATE zalo_sessions SET avatar = 'https://a/me.jpg' WHERE id = 1;")
    zalo_core.record_message(thread_id="t1", direction="in", msg_id="x1", content="hi", avatar="https://a/t1.jpg",
                             display_name="An")
    zalo_core.record_message(thread_id="t1", direction="out", msg_id="x2", content="chào")
    got = {m["msg_id"]: m for m in zalo_core.search_messages()["items"]}
    assert got["x1"]["sender_avatar"] == "https://a/t1.jpg"
    assert got["x1"]["conversation_avatar"] == "https://a/t1.jpg"
    assert got["x2"]["sender_avatar"] == "https://a/me.jpg"
