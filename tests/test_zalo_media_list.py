"""The per-chat "Ảnh, file, link" list (services/zalo_media.py and its routes)."""
import pytest
from fastapi.testclient import TestClient

from backend.app.core import database as db
from backend.app.core import zalo as zalo_core
from backend.app.main import app
from backend.app.services import zalo_archive as za
from backend.app.services import zalo_media as zm

client = TestClient(app)
JPEG = b"\xff\xd8\xff\xe0" + b"photo" * 20 + b"\xff\xd9"


@pytest.fixture(autouse=True)
def setup_database(tmp_path, monkeypatch):
    monkeypatch.setenv("DB_PATH", str(tmp_path / "test_media.db"))
    db.init_db()
    with db.get_connection() as conn:
        conn.execute("INSERT OR REPLACE INTO zalo_sessions (id, uid, status, updated_at) VALUES (1, 'u1', 'connected', '');")
    monkeypatch.setattr(za, "wake", lambda: None)
    monkeypatch.setitem(za._state, "warning", "")
    yield


def msg(thread="t1", msg_type="image", content="", url="", created="2026-11-26 13:41:05", direction="in",
        sender_id="s1", sender="An", msg_id=None) -> dict:
    return zalo_core.record_message(
        thread_id=thread, direction=direction, content=content, msg_id=msg_id, display_name="Đội xe",
        sender_id=sender_id, sender_name=sender, msg_type=msg_type, media_url=url, created_at=created,
    )["message"]


PHOTO = "https://photo-stal-1.zdn.vn/gr/jpg/a/{}.jpg"
FILE = "https://f9-zpc.dlfl.vn/x/{}"


def test_kinds_are_split_into_photos_files_and_links():
    p = msg(url=PHOTO.format("p1"))
    f = msg(msg_type="file", content="EIR_TCLU123.pdf", url=FILE.format("EIR_TCLU123.pdf"))
    card = msg(content="Tin tức hôm nay", url="https://baomoi.com/a.epi")  # an OA link card stored as "image"
    txt = msg(msg_type="text", content="xem https://eport.saigonnewport.com.vn/x và http://a.vn/b nhé")
    msg(msg_type="text", content="không có link")

    photos = zm.list_media("t1", "image")["items"]
    files = zm.list_media("t1", "file")["items"]
    links = zm.list_media("t1", "link")["items"]

    assert [i["id"] for i in photos] == [p["id"]]
    assert [(i["id"], i["name"]) for i in files] == [(f["id"], "EIR_TCLU123.pdf")]
    assert {(i["id"], i["url"]) for i in links} == {
        (card["id"], "https://baomoi.com/a.epi"),
        (txt["id"], "https://eport.saigonnewport.com.vn/x"),
        (txt["id"], "http://a.vn/b"),
    }
    assert len({i["key"] for i in links}) == 3  # one unique key per link, even from one message


def test_newest_first_with_paging():
    ids = [msg(url=PHOTO.format(n), created=f"2026-11-2{n} 08:00:00", msg_id=f"m{n}")["id"] for n in range(1, 6)]
    first = zm.list_media("t1", "image", limit=2)
    assert [i["id"] for i in first["items"]] == [ids[4], ids[3]]
    second = zm.list_media("t1", "image", limit=2, before_id=first["next_before_id"])
    assert [i["id"] for i in second["items"]] == [ids[2], ids[1]]
    last = zm.list_media("t1", "image", limit=2, before_id=second["next_before_id"])
    assert [i["id"] for i in last["items"]] == [ids[0]]
    assert last["next_before_id"] is None


def test_sender_filter_search_and_other_chats_and_accounts_excluded():
    a = msg(msg_type="file", content="Booking A.pdf", url=FILE.format("a.pdf"), sender_id="s1", msg_id="a")
    msg(msg_type="file", content="Booking B.pdf", url=FILE.format("b.pdf"), sender_id="s2", sender="Bình", msg_id="b")
    msg(thread="t2", msg_type="file", content="Booking C.pdf", url=FILE.format("c.pdf"), msg_id="c")
    with db.get_connection() as conn:  # another Zalo account's copy of the same chat
        conn.execute(
            "INSERT INTO zalo_conversations (account_uid, thread_id, thread_type, display_name, updated_at)"
            " VALUES ('u2', 't1', 'user', 'Đội xe', '');"
        )
        conn.execute(
            "INSERT INTO zalo_messages (account_uid, msg_id, thread_id, direction, sender_id, sender_name, msg_type,"
            " content, media_url, booking_no, status, created_at) VALUES ('u2','x','t1','in','s1','An','file',"
            " 'Booking X.pdf', ?, '', 'received', '2026-11-26 09:00:00');",
            (FILE.format("x.pdf"),),
        )
    assert [i["id"] for i in zm.list_media("t1", "file", sender_id="s1")["items"]] == [a["id"]]
    assert {i["name"] for i in zm.list_media("t1", "file", q="booking b")["items"]} == {"Booking B.pdf"}
    assert {i["name"] for i in zm.list_media("t1", "file")["items"]} == {"Booking A.pdf", "Booking B.pdf"}


def test_senders_list_counts_media_only():
    msg(url=PHOTO.format(1), sender_id="s1", sender="An", msg_id="1")
    msg(url=PHOTO.format(2), sender_id="s1", sender="An", msg_id="2")
    msg(msg_type="file", content="a.pdf", url=FILE.format("a.pdf"), sender_id="s2", sender="Bình", msg_id="3")
    msg(msg_type="text", content="chào", sender_id="s3", sender="Chi", msg_id="4")
    msg(url=PHOTO.format(5), direction="out", sender_id="u1", sender="Tôi", msg_id="5")
    senders = zm.list_senders("t1")
    assert [(s["sender_id"], s["count"]) for s in senders] == [("s1", 2), ("s2", 1), ("u1", 1)]
    assert next(s for s in senders if s["sender_id"] == "u1")["is_me"] is True


def test_items_carry_archive_status_and_size():
    p = msg(url=PHOTO.format("saved"), msg_id="s")
    za.store_bytes(p["id"], JPEG)
    item = zm.list_media("t1", "image")["items"][0]
    assert item["archive_status"] == "saved" and item["size"] == len(JPEG)


def test_routes():
    msg(url=PHOTO.format(1), msg_id="1")
    res = client.get("/api/v1/zalo/conversations/t1/media", params={"kind": "image"})
    assert res.status_code == 200 and len(res.json()["items"]) == 1
    assert client.get("/api/v1/zalo/conversations/t1/media", params={"kind": "video"}).status_code == 422
    assert client.get("/api/v1/zalo/conversations/t1/media/senders").json()[0]["sender_id"] == "s1"


def test_open_chat_folder(monkeypatch):
    opened = []
    monkeypatch.setattr(za, "_open_path", lambda p: opened.append(p))
    assert client.post("/api/v1/zalo/conversations/t1/archive-folder/open").status_code == 404  # nothing saved yet
    p = msg(url=PHOTO.format(1), msg_id="1")
    za.store_bytes(p["id"], JPEG)
    res = client.post("/api/v1/zalo/conversations/t1/archive-folder/open")
    assert res.status_code == 200
    assert opened and opened[0] == za.archive_root() / "Đội xe"
