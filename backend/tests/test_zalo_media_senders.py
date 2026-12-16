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
