"""The "Ảnh, file, link" panel names who sent each photo, also when the message arrived without a name."""
import pytest
from fastapi.testclient import TestClient

from backend.app.main import app

ACCOUNT = {"uid": "acc-media", "display_name": "Điều vận", "status": "connected"}
GROUP = "grp_media_names"
PHOTO = "https://f1.zdn.vn/img/photo.jpg"


@pytest.fixture()
def client():
    with TestClient(app) as c:
        c.post("/api/v1/zalo/session", json=ACCOUNT)
        yield c


def _incoming(client, msg_id, sender_id, sender_name, msg_type="text", content="", media_url=""):
    r = client.post(
        "/api/v1/zalo/messages/incoming",
        json={
            "thread_id": GROUP,
            "msg_id": msg_id,
            "thread_type": "group",
            "display_name": "Nhóm ảnh",
            "sender_id": sender_id,
            "sender_name": sender_name,
            "msg_type": msg_type,
            "content": content,
            "media_url": media_url,
        },
    )
    assert r.status_code == 200


def test_unnamed_photo_sender_takes_the_name_from_their_other_messages(client):
    _incoming(client, "m1", "uid_kim", "Kim Ngân", content="chào anh")
    # synced from the phone: the photo carries no name
    _incoming(client, "m2", "uid_kim", "", msg_type="image", media_url=PHOTO)

    senders = client.get(f"/api/v1/zalo/conversations/{GROUP}/media/senders").json()
    assert [(s["sender_name"], s["count"]) for s in senders] == [("Kim Ngân", 1)]

    items = client.get(f"/api/v1/zalo/conversations/{GROUP}/media?kind=image").json()["items"]
    assert [i["sender_name"] for i in items] == ["Kim Ngân"]


def test_group_reader_without_a_name_is_named_in_the_receipt(client):
    _incoming(client, "r1", "uid_kim", "Kim Ngân", content="chào anh")
    out = client.post(
        "/api/v1/zalo/messages/outgoing",
        json={"thread_id": GROUP, "msg_id": "r_out", "content": "Dạ team nhận thông tin ạ", "status": "sent"},
    )
    assert out.status_code == 200
    # Zalo's seen report carries only the reader's uid
    client.post("/api/v1/zalo/receipts", json=[{"thread_id": GROUP, "uid": "uid_kim", "kind": "seen", "msg_ids": ["r_out"]}])

    receipt = client.get(f"/api/v1/zalo/conversations/{GROUP}/receipts").json()
    assert receipt["status"] == "seen"
    assert receipt["seen_by"] == ["Kim Ngân"]
    assert receipt["seen_users"] == [{"uid": "uid_kim", "name": "Kim Ngân", "avatar": ""}]


def test_saved_member_faces_show_on_messages_and_readers(client):
    _incoming(client, "p1", "uid_lan", "", content="em gửi ảnh")
    saved = client.post(
        "/api/v1/zalo/people",
        json=[{"uid": "uid_lan", "name": "Lan", "avatar": "https://s120.zadn.vn/lan.jpg"}, {"uid": "", "name": "x"}],
    )
    assert saved.json() == {"saved": 1}
    # a later list without the avatar keeps the one we know
    client.post("/api/v1/zalo/people", json=[{"uid": "uid_lan", "name": "Lan Anh", "avatar": ""}])

    msgs = client.get(f"/api/v1/zalo/conversations/{GROUP}/messages").json()
    lan = [m for m in msgs if m["sender_id"] == "uid_lan"][0]
    assert (lan["sender_name"], lan["sender_avatar"]) == ("Lan Anh", "https://s120.zadn.vn/lan.jpg")

    client.post("/api/v1/zalo/messages/outgoing", json={"thread_id": GROUP, "msg_id": "p_out", "content": "ok", "status": "sent"})
    client.post("/api/v1/zalo/receipts", json=[{"thread_id": GROUP, "uid": "uid_lan", "kind": "seen", "msg_ids": ["p_out"]}])
    receipt = client.get(f"/api/v1/zalo/conversations/{GROUP}/receipts").json()
    assert receipt["seen_users"] == [{"uid": "uid_lan", "name": "Lan Anh", "avatar": "https://s120.zadn.vn/lan.jpg"}]


def test_group_without_a_picture_gets_member_faces(client):
    # synced from Zalo with its size and some members' faces
    client.post(
        "/api/v1/zalo/conversations/batch",
        json=[{"thread_id": "grp_faces", "thread_type": "group", "display_name": "Nhóm mặt",
               "member_count": 6, "member_avatars": ["https://a/1", "not-a-url", "https://a/2"]}],
    )
    conv = client.get("/api/v1/zalo/conversations/grp_faces").json()
    assert conv["member_count"] == 6
    assert conv["member_avatars"][:2] == ["https://a/1", "https://a/2"]

    # a group Zalo gave no faces for borrows those of the people who wrote in it
    client.post("/api/v1/zalo/people", json=[{"uid": "uid_hoa", "name": "Hoa", "avatar": "https://a/hoa"}])
    _incoming(client, "f1", "uid_hoa", "Hoa", content="xin chào")
    group = client.get(f"/api/v1/zalo/conversations/{GROUP}").json()
    assert "https://a/hoa" in group["member_avatars"]
