"""Tests for Zalo messaging DB + REST API (conversations, incoming/outgoing, driver matching, templates)."""
import pytest
from fastapi.testclient import TestClient

from backend.app.core import fleet
from backend.app.main import app


ACCOUNT = {"uid": "acc-test", "display_name": "Điều vận", "status": "connected"}


@pytest.fixture()
def client():
    """Logged in to a test Zalo account: its chats are the ones every read returns."""
    with TestClient(app) as c:
        c.post("/api/v1/zalo/session", json=ACCOUNT)
        yield c


def test_zalo_session_and_templates_seeded(client):
    client.post("/api/v1/zalo/logout")
    res = client.get("/api/v1/zalo/session")
    assert res.status_code == 200
    assert res.json()["status"] == "disconnected"

    tpl_res = client.get("/api/v1/zalo/templates")
    assert tpl_res.status_code == 200
    templates = tpl_res.json()
    assert len(templates) >= 4
    assert any(t["shortcut"] == "/dieu-xe" for t in templates)


def test_zalo_incoming_auto_matches_driver_and_deduplicates(client):
    driver_id = fleet.create_driver({"name": "Nguyễn Văn A", "phone": "0901234567"})

    payload = {
        "thread_id": "uid_driver_a",
        "msg_id": "msg_1001",
        "thread_type": "user",
        "display_name": "Zalo Tài Xế A",
        "phone": "+84 901 234 567",
        "sender_id": "uid_driver_a",
        "sender_name": "Zalo Tài Xế A",
        "msg_type": "text",
        "content": "Em đã tới cảng Cát Lái lấy rỗng rồi anh",
    }
    r1 = client.post("/api/v1/zalo/messages/incoming", json=payload)
    assert r1.status_code == 200
    d1 = r1.json()
    assert d1["duplicate"] is False
    assert d1["conversation"]["driver_id"] == driver_id
    assert d1["conversation"]["driver_name"] == "Nguyễn Văn A"
    assert d1["conversation"]["unread_count"] == 1
    assert d1["conversation"]["needs_attention"] == 0

    # Duplicate msg_id should not double-count unread or insert twice
    r2 = client.post("/api/v1/zalo/messages/incoming", json=payload)
    assert r2.status_code == 200
    assert r2.json()["duplicate"] is True
    assert r2.json()["conversation"]["unread_count"] == 1

    # Filter by drivers & unread
    convs = client.get("/api/v1/zalo/conversations?filter=drivers").json()
    assert convs["counts"]["drivers"] == 1
    assert convs["counts"]["unread"] == 1
    assert len(convs["items"]) == 1

    # Mark read & resolved
    read_res = client.post("/api/v1/zalo/conversations/uid_driver_a/read")
    assert read_res.status_code == 200
    assert read_res.json()["unread_count"] == 0

    # Mark unread again: back to 1, counted in the unread filter; a second call leaves it at 1
    unread_res = client.post("/api/v1/zalo/conversations/uid_driver_a/unread")
    assert unread_res.status_code == 200
    assert unread_res.json()["unread_count"] == 1
    assert client.post("/api/v1/zalo/conversations/uid_driver_a/unread").json()["unread_count"] == 1
    assert client.get("/api/v1/zalo/conversations?filter=unread").json()["counts"]["unread"] == 1
    assert client.post("/api/v1/zalo/conversations/no_such_thread/unread").status_code == 404
    client.post("/api/v1/zalo/conversations/uid_driver_a/read")

    patch_res = client.patch("/api/v1/zalo/conversations/uid_driver_a", json={"needs_attention": False})
    assert patch_res.status_code == 200
    assert patch_res.json()["needs_attention"] == 0

    # A single conversation can be fetched even when it is outside the current list filter
    one = client.get("/api/v1/zalo/conversations/uid_driver_a")
    assert one.status_code == 200
    assert one.json()["driver_name"] == "Nguyễn Văn A"
    assert client.get("/api/v1/zalo/conversations/no_such_thread").status_code == 404


def test_pending_is_manual_and_independent_of_unread(client):
    url = "/api/v1/zalo/conversations/manual"
    pending = "/api/v1/zalo/conversations?filter=pending"

    def message(msg_id, endpoint="incoming"):
        payload = {"thread_id": "manual", "msg_id": msg_id, "content": "Alo"}
        return client.post(f"/api/v1/zalo/messages/{endpoint}", json=payload).json()["conversation"]

    message("first")
    assert message("second")["unread_count"] == 2
    assert client.get(pending).json()["counts"]["pending"] == 0
    assert client.patch(url, json={"needs_attention": True}).json()["needs_attention"] == 1
    assert client.post(url + "/read").json()["needs_attention"] == 1
    assert message("reply", "outgoing")["needs_attention"] == 1
    assert message("third")["needs_attention"] == 1
    assert client.get(pending).json()["counts"]["pending"] == 1
    client.patch(url, json={"needs_attention": False})
    assert message("fourth")["needs_attention"] == 0
    assert client.get(pending).json()["items"] == []


def test_zalo_outgoing_and_template_crud(client):
    out_res = client.post(
        "/api/v1/zalo/messages/outgoing",
        json={
            "thread_id": "uid_customer_1",
            "msg_id": "out_1",
            "display_name": "Khách Hàng B",
            "content": "Booking SGN123456 cắt máng 18:00",
            "booking_no": "SGN123456",
        },
    )
    assert out_res.status_code == 200
    assert out_res.json()["message"]["direction"] == "out"
    assert out_res.json()["conversation"]["unread_count"] == 0

    msgs = client.get("/api/v1/zalo/conversations/uid_customer_1/messages").json()
    assert len(msgs) == 1
    assert msgs[0]["booking_no"] == "SGN123456"

    # Template CRUD
    created = client.post(
        "/api/v1/zalo/templates",
        json={"name": "Báo hạ bãi", "shortcut": "/ha-bai", "category": "dispatch", "content": "Đã hạ cont {booking_no}"},
    )
    assert created.status_code == 200
    tid = created.json()["id"]

    updated = client.put(f"/api/v1/zalo/templates/{tid}", json={"content": "Đã hạ cont {booking_no} OK"})
    assert updated.status_code == 200
    assert "OK" in updated.json()["content"]

    deleted = client.delete(f"/api/v1/zalo/templates/{tid}")
    assert deleted.status_code == 200

    # Logged out: nothing of the account is shown (templates stay)...
    before = client.get("/api/v1/zalo/conversations").json()["counts"]["all"]
    msgs_before = client.get("/api/v1/zalo/conversations/uid_customer_1/messages").json()
    assert before > 0 and msgs_before
    logout_res = client.post("/api/v1/zalo/logout")
    assert logout_res.status_code == 200
    assert logout_res.json()["status"] == "disconnected"
    assert client.get("/api/v1/zalo/conversations").json()["counts"]["all"] == 0
    assert client.get("/api/v1/zalo/conversations/uid_customer_1/messages").json() == []
    assert client.get("/api/v1/zalo/booking-scans/summary").json()["pending_review"] == 0
    assert len(client.get("/api/v1/zalo/templates").json()) >= 4

    # ...and logging in again to the same account brings everything back
    client.post("/api/v1/zalo/session", json=ACCOUNT)
    assert client.get("/api/v1/zalo/conversations").json()["counts"]["all"] == before
    assert client.get("/api/v1/zalo/conversations/uid_customer_1/messages").json() == msgs_before

    # Another account sees none of it
    client.post("/api/v1/zalo/session", json={**ACCOUNT, "uid": "acc-other"})
    assert client.get("/api/v1/zalo/conversations").json()["counts"]["all"] == 0
    client.post("/api/v1/zalo/session", json=ACCOUNT)


def test_zalo_messages_page_by_time_even_when_history_is_inserted_later(client):
    tid = "uid_paging"
    # Live messages arrive first (low ids, newest times)...
    for i in range(3):
        client.post("/api/v1/zalo/messages/incoming", json={
            "thread_id": tid, "msg_id": f"live_{i}", "content": f"live {i}",
            "created_at": f"2026-11-20 10:00:0{i}",
        })
    # ...then a phone sync inserts older history (higher ids, older times).
    batch = [
        {"thread_id": tid, "msg_id": f"old_{i}", "content": f"old {i}", "created_at": f"2026-11-01 09:00:0{i}"}
        for i in range(3)
    ]
    assert client.post("/api/v1/zalo/messages/batch", json=batch).json()["inserted"] == 3

    page1 = client.get(f"/api/v1/zalo/conversations/{tid}/messages", params={"limit": 2}).json()
    assert [m["content"] for m in page1] == ["live 1", "live 2"]

    page2 = client.get(
        f"/api/v1/zalo/conversations/{tid}/messages", params={"limit": 2, "before_id": page1[0]["id"]}
    ).json()
    assert [m["content"] for m in page2] == ["old 2", "live 0"]

    page3 = client.get(
        f"/api/v1/zalo/conversations/{tid}/messages", params={"limit": 10, "before_id": page2[0]["id"]}
    ).json()
    assert [m["content"] for m in page3] == ["old 0", "old 1"]


def test_zalo_reactions_attach_to_messages_and_newest_wins(client):
    tid = "uid_react"
    client.post("/api/v1/zalo/session", json={
        "uid": "me_uid", "status": "connected", "display_name": "Bảo", "avatar": "https://a/me.jpg"})
    client.post("/api/v1/zalo/messages/incoming", json={"thread_id": tid, "msg_id": "m_react", "content": "Em tới cảng rồi"})

    r = client.post("/api/v1/zalo/reactions", json=[
        {"msg_id": "m_react", "thread_id": tid, "sender_id": "me_uid", "icon": "/-strong", "created_at": "2026-11-25 10:00:00"},
        {"msg_id": "m_react", "thread_id": tid, "sender_id": "other", "sender_name": "A", "icon": "/-strong", "created_at": "2026-11-25 10:00:01"},
        {"msg_id": "m_react", "thread_id": tid, "sender_id": "third", "icon": ":>", "created_at": "2026-11-25 10:00:02"},
        # An older event for the same person must not override the newer one
        {"msg_id": "m_react", "thread_id": tid, "sender_id": "third", "icon": "/-heart", "created_at": "2026-11-25 09:00:00"},
    ])
    assert r.status_code == 200

    msgs = client.get(f"/api/v1/zalo/conversations/{tid}/messages").json()
    reactions = msgs[-1]["reactions"]
    people = reactions[0].pop("people")
    assert reactions[0] == {"icon": "/-strong", "count": 2, "mine": True, "names": ["A"]}
    assert people == [
        {"uid": "me_uid", "name": "Bảo", "avatar": "https://a/me.jpg", "count": 1, "mine": True},
        {"uid": "other", "name": "A", "avatar": "", "count": 1, "mine": False},
    ]
    assert reactions[1]["icon"] == ":>" and reactions[1]["count"] == 1

    # Empty icon removes that person's reaction
    client.post("/api/v1/zalo/reactions", json=[{"msg_id": "m_react", "sender_id": "third", "icon": "", "created_at": "2026-11-25 10:05:00"}])
    msgs = client.get(f"/api/v1/zalo/conversations/{tid}/messages").json()
    assert [x["icon"] for x in msgs[-1]["reactions"]] == ["/-strong"]


def test_zalo_reactions_count_every_tap_once(client):
    tid = "uid_taps"
    client.post("/api/v1/zalo/session", json={"uid": "me_uid", "status": "connected"})
    client.post("/api/v1/zalo/messages/incoming", json={"thread_id": tid, "msg_id": "m_taps", "content": "Cảm ơn con"})

    def tap(event_id, icon="/-heart", second=0):
        return {"msg_id": "m_taps", "thread_id": tid, "sender_id": "other", "icon": icon, "event_id": str(event_id),
                "created_at": f"2026-12-21 20:05:{second:02d}"}

    def shown():
        msgs = client.get(f"/api/v1/zalo/conversations/{tid}/messages").json()
        return [(r["icon"], r["count"]) for r in msgs[-1]["reactions"]]

    # One person taps the heart 5 times within the same second, then a like: Zalo shows all of them
    taps = [tap(9000 + i) for i in range(5)] + [tap(9005, "/-strong", 1)]
    assert client.post("/api/v1/zalo/reactions", json=taps).json()["changed"] == 6
    assert shown() == [("/-heart", 5), ("/-strong", 1)]

    # Zalo repeats events after a reconnect: nothing is counted twice
    assert client.post("/api/v1/zalo/reactions", json=taps).json()["changed"] == 0
    assert shown() == [("/-heart", 5), ("/-strong", 1)]

    # Taking it back clears every tap, a repeat of the old ones does not restore them, a new tap starts again at 1
    client.post("/api/v1/zalo/reactions", json=[tap(9006, "", 2)])
    assert shown() == []
    client.post("/api/v1/zalo/reactions", json=taps)
    assert shown() == []
    client.post("/api/v1/zalo/reactions", json=[tap(9007, second=3)])
    assert shown() == [("/-heart", 1)]


def test_zalo_sent_file_gets_link_from_its_echo(client):
    tid = "uid_file"
    # Recorded by the app right after sending: Zalo has no link yet
    first = client.post("/api/v1/zalo/messages/outgoing", json={
        "thread_id": tid, "msg_id": "att_1", "msg_type": "image", "content": "", "status": "sent",
    }).json()
    assert first["duplicate"] is False and first["message"]["media_url"] == ""

    # The listener's self-echo of the same message carries the CDN link
    echo = client.post("/api/v1/zalo/messages/outgoing", json={
        "thread_id": tid, "msg_id": "att_1", "msg_type": "image", "content": "",
        "media_url": "https://f1.photo.talk.zdn.vn/abc.jpg",
    }).json()
    assert echo["message"]["media_url"] == "https://f1.photo.talk.zdn.vn/abc.jpg"
    msgs = client.get(f"/api/v1/zalo/conversations/{tid}/messages").json()
    assert len(msgs) == 1 and msgs[0]["media_url"].endswith("abc.jpg")

    # A plain repeat is still a duplicate
    again = client.post("/api/v1/zalo/messages/outgoing", json={"thread_id": tid, "msg_id": "att_1", "content": ""}).json()
    assert again["duplicate"] is True


def test_zalo_outgoing_message_does_not_rename_the_chat(client):
    tid = "uid_rename"
    client.post("/api/v1/zalo/messages/incoming", json={"thread_id": tid, "msg_id": "rn_1", "display_name": "Ngân", "content": "hi"})
    client.post("/api/v1/zalo/messages/outgoing", json={
        "thread_id": tid, "msg_id": "rn_2", "display_name": "Chủ tài khoản", "content": "chào",
    })
    conv = client.get(f"/api/v1/zalo/conversations/{tid}").json()
    assert conv["display_name"] == "Ngân"


def test_zalo_manual_driver_link_and_hidden_chats(client):
    driver_id = fleet.create_driver({"name": "Tài Xế Gắn Tay", "phone": "0900000999"})
    client.post("/api/v1/zalo/messages/incoming", json={"thread_id": "uid_manual", "msg_id": "ml_1", "display_name": "Zalo phụ", "content": "alo"})

    picker = client.get("/api/v1/zalo/drivers/link-candidates").json()
    row = next(d for d in picker if d["id"] == driver_id)
    assert row["linked_thread_id"] is None

    linked = client.patch("/api/v1/zalo/conversations/uid_manual", json={"driver_id": driver_id}).json()
    assert linked["driver_id"] == driver_id and linked["driver_name"] == "Tài Xế Gắn Tay"
    picker = client.get("/api/v1/zalo/drivers/link-candidates").json()
    assert next(d for d in picker if d["id"] == driver_id)["linked_thread_id"] == "uid_manual"
    assert client.patch("/api/v1/zalo/conversations/uid_manual", json={"driver_id": 999999}).status_code == 400

    unlinked = client.patch("/api/v1/zalo/conversations/uid_manual", json={"unlink_driver": True}).json()
    assert unlinked["driver_id"] is None

    # Hidden: out of the normal list and counts, listed under "hidden", new messages don't flag it
    client.post("/api/v1/zalo/messages/incoming", json={"thread_id": "uid_ads", "msg_id": "ad_1", "content": "Khuyến mãi"})
    before = client.get("/api/v1/zalo/conversations").json()["counts"]
    hid = client.patch("/api/v1/zalo/conversations/uid_ads", json={"hidden": True}).json()
    assert hid["hidden"] == 1 and hid["needs_attention"] == 0
    after = client.get("/api/v1/zalo/conversations").json()
    assert "uid_ads" not in [c["thread_id"] for c in after["items"]]
    assert after["counts"]["all"] == before["all"] - 1
    assert after["counts"]["unread_messages"] == before["unread_messages"] - 1
    assert after["counts"]["hidden"] == before.get("hidden", 0) + 1
    assert [c["thread_id"] for c in client.get("/api/v1/zalo/conversations?filter=hidden").json()["items"]] == ["uid_ads"]

    client.post("/api/v1/zalo/messages/incoming", json={"thread_id": "uid_ads", "msg_id": "ad_2", "content": "Mua ngay"})
    assert client.get("/api/v1/zalo/conversations/uid_ads").json()["needs_attention"] == 0

    shown = client.patch("/api/v1/zalo/conversations/uid_ads", json={"hidden": False}).json()
    assert shown["hidden"] == 0
