import io

import pytest
from PIL import Image

from backend.app.core import database as db
from backend.app.core import zalo as zalo_core
from backend.app.services import zalo_archive as za
from backend.app.services import zalo_media as zm
from backend.app.services import zalo_pc_import as zpi


def make_jxl(color=(200, 50, 50), size=(40, 30)) -> bytes:
    import pillow_jxl  # noqa: F401  registers the JXL format

    buf = io.BytesIO()
    Image.new("RGB", size, color).save(buf, format="JXL")
    return buf.getvalue()


def test_jxl_decoder_available():
    assert zpi.jxl_decoder_ok() is True


def test_jxl_to_jpeg_converts():
    out = zpi.jxl_to_jpeg(make_jxl())
    assert out[:3] == b"\xff\xd8\xff"
    assert Image.open(io.BytesIO(out)).size == (40, 30)


def test_jxl_to_jpeg_rejects_garbage():
    with pytest.raises(ValueError):
        zpi.jxl_to_jpeg(b"\xff\x0anot really jxl")


@pytest.fixture
def zdb(tmp_path, monkeypatch):
    monkeypatch.setenv("DB_PATH", str(tmp_path / "pcimport.db"))
    db.init_db()
    with db.get_connection() as conn:
        conn.execute("INSERT OR REPLACE INTO zalo_sessions (id, uid, status, updated_at) VALUES (1, 'u1', 'connected', '');")
    monkeypatch.setattr(za, "wake", lambda: None)
    return tmp_path


def _placeholder(thread="t1", msg_id="7792771902352"):
    with db.get_connection() as conn:
        conn.execute(
            "INSERT OR IGNORE INTO zalo_conversations (account_uid, thread_id, thread_type, display_name, updated_at)"
            " VALUES ('u1', ?, 'user', 'Chat', '');", (thread,))
        cur = conn.execute(
            "INSERT INTO zalo_messages (account_uid, msg_id, thread_id, direction, sender_id, sender_name, msg_type,"
            " content, media_url, booking_no, status, created_at) VALUES ('u1', ?, ?, 'in', '', '', 'image', '', '',"
            " '', 'zalo_pc', '2026-01-02 03:04:05');", (msg_id, thread))
        return cur.lastrowid


def _row(mid):
    with db.get_connection() as conn:
        cur = conn.execute("SELECT * FROM zalo_messages WHERE id = ?;", (mid,))
        return dict(zip([d[0] for d in cur.description], cur.fetchone()))


def test_checksum_column_and_live_message(zdb):
    m = zalo_core.record_message(thread_id="t1", direction="in", msg_id="f1", msg_type="file", content="a.pdf",
                                 media_url="https://f.dlfl.vn/a.pdf", media_checksum="abc123")["message"]
    assert _row(m["id"])["media_checksum"] == "abc123"


def test_live_message_upgrades_placeholder(zdb):
    pid = _placeholder()
    res = zalo_core.record_message(thread_id="t1", direction="out", msg_id="7792771902352", sender_id="u1",
                                   sender_name="Tôi", msg_type="image", media_url="https://photo.zdn.vn/x.jpg",
                                   created_at="2025-12-01 10:00:00")
    assert res["message"]["id"] == pid and not res["duplicate"]
    row = _row(pid)
    assert (row["direction"], row["sender_name"], row["status"], row["created_at"]) == \
        ("out", "Tôi", "received", "2025-12-01 10:00:00")
    assert row["media_url"] == "https://photo.zdn.vn/x.jpg"


def test_batch_upgrades_placeholder_and_fills_checksum(zdb):
    pid = _placeholder()
    f = zalo_core.record_message(thread_id="t1", direction="in", msg_id="f1", msg_type="file", content="a.pdf",
                                 media_url="https://f.dlfl.vn/a.pdf")["message"]
    zalo_core.record_messages_batch([
        {"thread_id": "t1", "msg_id": "7792771902352", "direction": "in", "sender_id": "s9", "sender_name": "An",
         "msg_type": "image", "content": "", "media_url": "", "created_at": "2025-11-30 09:00:00"},
        {"thread_id": "t1", "msg_id": "f1", "direction": "in", "msg_type": "file", "content": "a.pdf",
         "media_url": "https://f.dlfl.vn/a.pdf", "media_checksum": "def456"},
    ])
    row = _row(pid)
    assert (row["sender_id"], row["status"], row["created_at"]) == ("s9", "received", "2025-11-30 09:00:00")
    assert _row(f["id"])["media_checksum"] == "def456"


def test_normal_duplicate_is_not_rewritten(zdb):
    m = zalo_core.record_message(thread_id="t1", direction="in", msg_id="n1", msg_type="text", content="gốc")["message"]
    zalo_core.record_messages_batch([{"thread_id": "t1", "msg_id": "n1", "msg_type": "text", "content": "khác"}])
    assert _row(m["id"])["content"] == "gốc"


JPEG = b"\xff\xd8\xff\xe0" + b"x" * 50 + b"\xff\xd9"


def test_store_loose_writes_without_a_row(zdb):
    rel = za.store_loose("Zalo PC - chưa rõ chat/2026-01", "2026-01-02 03-04-05 018acc46.pdf", b"%PDF-1.3 doc")
    assert rel == "Zalo PC - chưa rõ chat/2026-01/2026-01-02 03-04-05 018acc46.pdf"
    assert (za.archive_root() / rel).read_bytes() == b"%PDF-1.3 doc"
    rel2 = za.store_loose("Zalo PC - chưa rõ chat/2026-01", "2026-01-02 03-04-05 018acc46.pdf", b"%PDF-1.3 doc")
    assert rel2 == rel  # same bytes reuse the file


def test_placeholder_photo_listed_in_panel(zdb):
    pid = _placeholder()
    za.store_bytes(pid, JPEG)
    items = zm.list_media("t1", "image")["items"]
    assert [i["id"] for i in items] == [pid] and items[0]["archive_status"] == "saved"
