import json

import pytest
from fastapi.testclient import TestClient

from backend.app.core import database as db
from backend.app.core import zalo as zalo_core
from backend.app.services import zalo_archive as za


@pytest.fixture
def zdb(tmp_path, monkeypatch):
    monkeypatch.setenv("DB_PATH", str(tmp_path / "chat.db"))
    db.init_db()
    with db.get_connection() as conn:
        conn.execute("INSERT OR REPLACE INTO zalo_sessions (id, uid, status, updated_at) VALUES (1, 'me', 'connected', '');")
    monkeypatch.setattr(za, "wake", lambda: None)
    monkeypatch.setattr(za, "enqueue", lambda *_a, **_k: None)
    return tmp_path


def _row(msg_id):
    with db.get_connection() as conn:
        conn.row_factory = None
        cur = conn.execute("SELECT * FROM zalo_messages WHERE msg_id = ?;", (msg_id,))
        cols = [c[0] for c in cur.description]
        r = cur.fetchone()
        return dict(zip(cols, r)) if r else None


META = {"uidFrom": "d1", "idTo": "me", "ts": "1700000000000", "ttl": 0, "st": 3, "at": 5, "cmd": 501,
        "propertyExt": None}


def test_new_columns_exist(zdb):
    with db.get_connection() as conn:
        cols = {r[1] for r in conn.execute("PRAGMA table_info(zalo_messages);")}
    for c in ("cli_msg_id", "zalo_msg_type", "raw_meta", "quote_json", "mentions_json", "call_json", "recalled_at"):
        assert c in cols


def test_record_message_stores_zalo_meta(zdb):
    zalo_core.record_message(
        thread_id="t1", direction="in", msg_id="m1", content="@An chào", cli_msg_id="c1", zalo_msg_type="webchat",
        raw_meta=json.dumps(META), mentions_json='[{"uid":"u2","pos":0,"len":3}]',
        quote_json='{"msg_id":"m0","sender_name":"Bình","text":"hi"}',
    )
    r = _row("m1")
    assert r["cli_msg_id"] == "c1"
    assert r["zalo_msg_type"] == "webchat"
    assert json.loads(r["raw_meta"])["uidFrom"] == "d1"
    assert json.loads(r["mentions_json"])[0]["uid"] == "u2"
    assert json.loads(r["quote_json"])["sender_name"] == "Bình"


def test_echo_fills_meta_of_message_sent_from_app(zdb):
    zalo_core.record_message(thread_id="t1", direction="out", msg_id="m2", content="xin chào", status="sent")
    assert _row("m2")["cli_msg_id"] == ""
    res = zalo_core.record_message(thread_id="t1", direction="out", msg_id="m2", content="xin chào",
                                   cli_msg_id="c2", zalo_msg_type="webchat", raw_meta=json.dumps(META))
    r = _row("m2")
    assert r["cli_msg_id"] == "c2"
    assert r["zalo_msg_type"] == "webchat"
    assert r["content"] == "xin chào"
    assert res["duplicate"] is True  # meta alone does not redraw as a new message

    # never overwritten once set
    zalo_core.record_message(thread_id="t1", direction="out", msg_id="m2", content="xin chào", cli_msg_id="other")
    assert _row("m2")["cli_msg_id"] == "c2"


def test_zalo_pc_placeholder_still_upgrades_and_takes_meta(zdb):
    with db.get_connection() as conn:
        conn.execute("INSERT INTO zalo_conversations (account_uid, thread_id, thread_type, display_name, updated_at)"
                     " VALUES ('me', 't1', 'user', 'Chat', '');")
        conn.execute("INSERT INTO zalo_messages (account_uid, msg_id, thread_id, direction, msg_type, content, status,"
                     " created_at) VALUES ('me', 'm3', 't1', 'in', 'image', '', 'zalo_pc', '2026-01-01 00:00:00');")
    res = zalo_core.record_message(thread_id="t1", direction="in", msg_id="m3", msg_type="image",
                                   media_url="https://p/a.jpg", cli_msg_id="c3")
    r = _row("m3")
    assert r["status"] == "received"
    assert r["cli_msg_id"] == "c3"
    assert res.get("updated") is True


def test_batch_stores_and_fills_meta(zdb):
    zalo_core.record_messages_batch([
        {"thread_id": "t1", "msg_id": "m4", "content": "a", "cli_msg_id": "c4", "zalo_msg_type": "webchat"},
        {"thread_id": "t1", "msg_id": "m5", "msg_type": "call", "content": "Cuộc gọi nhỡ",
         "call_json": '{"missed":true,"video":false,"group":false,"duration":0}'},
    ])
    assert _row("m4")["cli_msg_id"] == "c4"
    assert json.loads(_row("m5")["call_json"])["missed"] is True
    zalo_core.record_messages_batch([{"thread_id": "t1", "msg_id": "m5", "content": "x", "cli_msg_id": "c5"}])
    assert _row("m5")["cli_msg_id"] == "c5"


def test_call_preview_uses_its_sentence(zdb):
    res = zalo_core.record_message(thread_id="t9", direction="in", msg_id="m6", msg_type="call",
                                   content="Cuộc gọi thoại · 2 phút", call_json='{"duration":120}')
    assert res["conversation"]["last_message_preview"] == "Cuộc gọi thoại · 2 phút"


# --- recalls -----------------------------------------------------------------------------------------------

def test_mark_recalled_keeps_content_and_is_idempotent(zdb):
    zalo_core.record_message(thread_id="t1", direction="in", msg_id="r1", content="nội dung gốc", cli_msg_id="rc1")
    zalo_core.record_message(thread_id="t1", direction="in", msg_id="r2", content="khác", cli_msg_id="rc2")
    assert zalo_core.mark_recalled([{"msg_id": "r1"}, {"cli_msg_id": "rc2"}]) == {"t1"}
    assert _row("r1")["recalled_at"] != ""
    assert _row("r1")["content"] == "nội dung gốc"
    assert _row("r2")["recalled_at"] != ""
    first = _row("r1")["recalled_at"]
    assert zalo_core.mark_recalled([{"msg_id": "r1"}]) == set()
    assert _row("r1")["recalled_at"] == first
    assert zalo_core.mark_recalled([{"msg_id": "0", "cli_msg_id": ""}, {}]) == set()


def test_recall_does_not_touch_status(zdb):
    zalo_core.record_message(thread_id="t1", direction="out", msg_id="r3", content="x", status="sent")
    zalo_core.mark_recalled([{"msg_id": "r3"}])
    assert _row("r3")["status"] == "sent"


# --- receipts ------------------------------------------------------------------------------------------------

def _out(msg_id, created, cli=""):
    zalo_core.record_message(thread_id="t1", direction="out", msg_id=msg_id, content=msg_id, status="sent",
                             created_at=created, cli_msg_id=cli)


def test_receipts_summary_for_user_chat(zdb):
    _out("o1", "2026-01-01 10:00:00")
    _out("o2", "2026-01-01 10:01:00", cli="co2")
    assert zalo_core.receipt_summary("t1")["status"] == "sent"
    zalo_core.record_receipts([{"thread_id": "t1", "uid": "d1", "kind": "delivered", "msg_ids": ["x", "co2"]}])
    s = zalo_core.receipt_summary("t1")
    assert s["status"] == "delivered"
    assert s["last_out_id"] == _row("o2")["id"]
    zalo_core.record_receipts([{"thread_id": "t1", "uid": "d1", "kind": "seen", "msg_ids": ["o2"]}])
    assert zalo_core.receipt_summary("t1")["status"] == "seen"
    # an older seen never moves the receipt back
    zalo_core.record_receipts([{"thread_id": "t1", "uid": "d1", "kind": "seen", "msg_ids": ["o1"]}])
    assert zalo_core.receipt_summary("t1")["status"] == "seen"
    # a newer outgoing message is only "sent" again
    _out("o3", "2026-01-01 10:02:00")
    assert zalo_core.receipt_summary("t1")["status"] == "sent"


def test_receipts_group_names(zdb):
    _out("g1", "2026-01-01 10:00:00")
    zalo_core.record_receipts([
        {"thread_id": "t1", "uid": "a", "name": "An", "kind": "seen", "msg_ids": ["g1"]},
        {"thread_id": "t1", "uid": "b", "name": "Bình", "kind": "seen", "msg_ids": ["g1"]},
        {"thread_id": "t1", "uid": "me", "name": "Tôi", "kind": "seen", "msg_ids": ["g1"]},
    ])
    s = zalo_core.receipt_summary("t1")
    assert s["status"] == "seen"
    assert sorted(s["seen_by"]) == ["An", "Bình"]


def test_receipt_for_unknown_message_is_ignored(zdb):
    assert zalo_core.record_receipts([{"thread_id": "t1", "uid": "d", "kind": "seen", "msg_ids": ["nope"]}]) == 0


def test_no_outgoing_message_no_status(zdb):
    assert zalo_core.receipt_summary("t1")["status"] == ""


# --- seen target and zalo ref ------------------------------------------------------------------------------

def test_seen_target_is_latest_incoming_with_meta(zdb):
    zalo_core.record_message(thread_id="t1", direction="in", msg_id="i1", content="a", created_at="2026-01-01 09:00:00",
                             cli_msg_id="ci1", zalo_msg_type="webchat", raw_meta=json.dumps(META))
    zalo_core.record_message(thread_id="t1", direction="in", msg_id="i2", content="b", created_at="2026-01-01 09:05:00")
    t = zalo_core.seen_target("t1")
    assert t["msg_id"] == "i1"
    assert t["cli_msg_id"] == "ci1"
    assert t["raw_meta"]["cmd"] == 501
    assert zalo_core.seen_target("other") is None


def test_message_ref(zdb):
    zalo_core.record_message(thread_id="t1", direction="in", msg_id="q1", content="hello", sender_id="d1",
                             sender_name="An", cli_msg_id="cq1", zalo_msg_type="webchat", raw_meta=json.dumps(META),
                             thread_type="group")
    mid = _row("q1")["id"]
    ref = zalo_core.message_ref(mid)
    assert ref["msg_id"] == "q1" and ref["cli_msg_id"] == "cq1"
    assert ref["thread_type"] == "group"
    assert ref["raw_meta"]["uidFrom"] == "d1"
    assert zalo_core.message_ref(99999) is None


# --- API -----------------------------------------------------------------------------------------------------

@pytest.fixture
def client(zdb):
    from backend.app.main import app
    return TestClient(app)


def test_api_round_trip(client):
    r = client.post("/api/v1/zalo/messages/incoming", json={
        "thread_id": "t1", "msg_id": "a1", "content": "x", "cli_msg_id": "ca1", "zalo_msg_type": "webchat",
        "raw_meta": json.dumps(META), "mentions_json": "", "quote_json": "", "call_json": ""})
    assert r.status_code == 200
    mid = r.json()["message"]["id"]
    rows = client.get("/api/v1/zalo/conversations/t1/messages").json()
    assert rows[0]["cli_msg_id"] == "ca1"
    assert client.get(f"/api/v1/zalo/messages/{mid}/zalo-ref").json()["cli_msg_id"] == "ca1"
    assert client.get("/api/v1/zalo/conversations/t1/seen-target").json()["msg_id"] == "a1"
    assert client.post("/api/v1/zalo/messages/recalls", json=[{"msg_id": "a1"}]).json() == {"threads": ["t1"]}
    assert client.get("/api/v1/zalo/conversations/t1/messages").json()[0]["recalled_at"]
    client.post("/api/v1/zalo/messages/outgoing", json={"thread_id": "t1", "msg_id": "a2", "content": "y"})
    assert client.post("/api/v1/zalo/receipts", json=[
        {"thread_id": "t1", "uid": "d", "kind": "seen", "msg_ids": ["a2"]}]).json()["changed"] == 1
    assert client.get("/api/v1/zalo/conversations/t1/receipts").json()["status"] == "seen"
    out_id = client.get("/api/v1/zalo/conversations/t1/messages").json()[-1]["id"]
    assert client.post(f"/api/v1/zalo/messages/{out_id}/recalled").json()["ok"] is True
    assert client.get("/api/v1/zalo/messages/999999/zalo-ref").status_code == 404


# --- sender names ---------------------------------------------------------------------------------------------

def _group(thread="g1"):
    zalo_core.upsert_conversation(thread_id=thread, thread_type="group", display_name="Nhóm xe")


def test_list_messages_fills_missing_sender_names(zdb):
    _group()
    # a contact chat names the person; another message of theirs carries the name Zalo sent
    zalo_core.upsert_conversation(thread_id="u1", thread_type="user", display_name="Anh Tuấn", avatar="https://a/u1.jpg")
    zalo_core.record_message(thread_id="g1", direction="in", msg_id="n0", sender_id="u2", sender_name="Bình Nguyễn",
                             content="x", created_at="2026-01-01 08:00:00")
    zalo_core.record_messages_batch([
        {"thread_id": "g1", "msg_id": "n1", "sender_id": "u1", "content": "a", "created_at": "2026-01-01 09:00:00"},
        {"thread_id": "g1", "msg_id": "n2", "sender_id": "u2", "content": "b", "created_at": "2026-01-01 09:01:00"},
        {"thread_id": "g1", "msg_id": "n3", "sender_id": "u9", "content": "c", "created_at": "2026-01-01 09:02:00"},
    ])
    rows = {r["msg_id"]: r for r in zalo_core.list_messages("g1")}
    assert rows["n1"]["sender_name"] == "Anh Tuấn"
    assert rows["n1"]["sender_avatar"] == "https://a/u1.jpg"
    assert rows["n2"]["sender_name"] == "Bình Nguyễn"
    assert rows["n3"]["sender_name"] == ""
    assert rows["n0"]["sender_name"] == "Bình Nguyễn"


def test_sender_name_from_group_member_receipt(zdb):
    _group()
    zalo_core.record_message(thread_id="g1", direction="out", msg_id="o9", content="x", created_at="2026-01-01 09:00:00")
    zalo_core.record_receipts([{"thread_id": "g1", "uid": "u7", "name": "Cường", "kind": "seen", "msg_ids": ["o9"]}])
    zalo_core.record_messages_batch([{"thread_id": "g1", "msg_id": "n7", "sender_id": "u7", "content": "a",
                                      "created_at": "2026-01-01 09:05:00"}])
    rows = {r["msg_id"]: r for r in zalo_core.list_messages("g1")}
    assert rows["n7"]["sender_name"] == "Cường"


# --- quotes resolved against the quoted message ---------------------------------------------------------------

def test_reply_points_at_the_quoted_message(zdb):
    zalo_core.record_message(thread_id="t1", direction="out", msg_id="orig1", cli_msg_id="corig1", content="Lấy cont chưa?",
                             created_at="2026-01-01 09:00:00")
    zalo_core.record_message(thread_id="t1", direction="in", msg_id="rep1", sender_id="d1", sender_name="An", content="Rồi anh",
                             created_at="2026-01-01 09:05:00",
                             quote_json='{"msg_id":"","cli_msg_id":"corig1","sender_id":"me","sender_name":"","text":"Lấy cont chưa?"}')
    zalo_core.record_message(thread_id="t1", direction="in", msg_id="rep2", sender_id="d1", content="?",
                             created_at="2026-01-01 09:06:00",
                             quote_json='{"msg_id":"gone","sender_id":"d9","sender_name":"","text":"cũ"}')
    rows = {r["msg_id"]: r for r in zalo_core.list_messages("t1")}
    q = rows["rep1"]["quote"]
    assert q["ref_id"] == rows["orig1"]["id"]
    assert q["mine"] is True
    assert q["text"] == "Lấy cont chưa?"
    assert rows["rep2"]["quote"]["ref_id"] is None
    assert rows["rep2"]["quote"]["mine"] is False
    assert rows["orig1"]["quote"] is None


# --- recalls the phone sync reports as "Tin nhắn đã được thu hồi" -------------------------------------------------

RECALLED = "Tin nhắn đã được thu hồi"


def test_old_synced_recall_placeholders_are_marked_on_startup(zdb):
    with db.get_connection() as conn:
        conn.execute("INSERT INTO zalo_conversations (account_uid, thread_id, display_name, updated_at) VALUES ('me','t1','x','');")
        for mid, zt, content in (("s1", "36", RECALLED), ("s2", "", RECALLED), ("s3", "webchat", RECALLED), ("s4", "36", "khác")):
            conn.execute("INSERT INTO zalo_messages (account_uid, msg_id, thread_id, content, zalo_msg_type, created_at)"
                         " VALUES ('me', ?, 't1', ?, ?, '2026-01-01 10:00:00');", (mid, content, zt))
    db.init_db()  # runs create_zalo_tables again
    db.init_db()  # and once more: nothing changes the second time
    assert _row("s1")["recalled_at"] == "2026-01-01 10:00:00" and _row("s1")["content"] == ""
    assert _row("s2")["recalled_at"] and _row("s2")["content"] == ""
    # someone really typing the sentence in a live chat, or another type-36 text, is left alone
    assert _row("s3")["recalled_at"] == "" and _row("s3")["content"] == RECALLED
    assert _row("s4")["recalled_at"] == ""


def test_synced_recall_keeps_the_content_received_before(zdb):
    zalo_core.record_message(thread_id="t1", direction="in", msg_id="r9", cli_msg_id="c9", content="nội dung thật")
    zalo_core.record_messages_batch([{"thread_id": "t1", "msg_id": "r9", "cli_msg_id": "c9", "content": ""}])
    zalo_core.mark_recalled([{"msg_id": "r9", "cli_msg_id": "c9"}])
    assert _row("r9")["content"] == "nội dung thật"
    assert _row("r9")["recalled_at"]


CONTACT = '{"kind":"contact","userId":"123456789","name":"Tài xế An","phone":"0901234567"}'
PLACE = '{"kind":"location","lat":10.77,"lon":106.7,"title":"Cảng Cát Lái"}'


def test_contact_and_location_keep_their_card_and_preview(zdb):
    zalo_core.record_message(thread_id="t9", direction="in", msg_id="k1", msg_type="contact", content="Tài xế An",
                             card_json=CONTACT)
    assert json.loads(_row("k1")["card_json"])["userId"] == "123456789"
    zalo_core.record_messages_batch([{"thread_id": "t9", "msg_id": "k2", "msg_type": "location",
                                      "content": "Cảng Cát Lái", "card_json": PLACE, "created_at": "2099-01-01 00:00:00"}])
    assert json.loads(_row("k2")["card_json"])["lat"] == 10.77
    conv = zalo_core.get_conversation("t9")
    assert conv["last_message_preview"] == "[Vị trí] Cảng Cát Lái"


def test_card_stored_as_photo_becomes_a_card_when_it_comes_again(zdb):
    # before cards were read, a contact card was kept as a photo of the person's avatar
    zalo_core.record_message(thread_id="t9", direction="in", msg_id="k3", msg_type="image",
                             media_url="https://ava.zdn.vn/a.jpg")
    res = zalo_core.record_message(thread_id="t9", direction="in", msg_id="k3", msg_type="contact",
                                   content="Tài xế An", card_json=CONTACT)
    assert res.get("updated") is True
    r = _row("k3")
    assert (r["msg_type"], r["content"], r["media_url"]) == ("contact", "Tài xế An", "")
    assert json.loads(r["card_json"])["name"] == "Tài xế An"
