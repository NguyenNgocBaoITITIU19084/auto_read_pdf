import hashlib
import io
import json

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


def make_zalo_pc(tmp_path, uid="u1"):
    """A fake D:\\Zalo Data with two chats and two documents."""
    root = tmp_path / "Zalo Data"
    dl = root / "media" / uid / "ZaloDownloads"
    g = dl / "picture" / "1017308797658031355_group"
    u = dl / "picture" / "t1"
    for d in (g, u, dl / "file", dl / "fileNoise", root / "message" / "Database"):
        d.mkdir(parents=True, exist_ok=True)
    jxl = make_jxl()
    (g / "z7792771902352_bb3fe290ade26476947ab36c9ca9d186.jxl").write_bytes(jxl)
    (g / "z7916471037736_401937c27b23d8181354af9e9a1d667a.jxl").write_bytes(jxl)
    (u / "z1111111111111_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.jpg").write_bytes(JPEG)
    (u / "notes.txt").write_text("ignore me")
    pdf = b"%PDF-1.3\n" + b"y" * 40
    md5 = hashlib.md5(pdf).hexdigest()
    (dl / "file" / md5).write_bytes(pdf)
    (dl / "file" / ("0" * 32)).write_bytes(b"RIFF\x00\x00\x00\x00WEBPVP8 rest")
    (dl / "picture" / ".rescache").write_text(json.dumps({"_version_": 1, "data": {
        "1017308797658031355_group": [1, 2 * len(jxl)], "t1": [1, len(JPEG)]}}))
    (g / ".rescache").write_text(json.dumps({"_version_": 1, "data": {
        p.name: [0, p.stat().st_size] for p in g.iterdir() if p.suffix == ".jxl"}}))
    (dl / "file" / ".rescache").write_text(json.dumps({"_version_": 1, "count": 2, "data": {md5: [0, len(pdf)]}}))
    return root, dl, md5


def test_find_downloads_accepts_root_or_inside(zdb):
    root, dl, _ = make_zalo_pc(zdb)
    assert zpi.find_downloads(str(root), "u1") == dl
    assert zpi.find_downloads(str(dl / "picture"), "u1") == dl
    with pytest.raises(ValueError, match="u1"):
        zpi.find_downloads(str(root), "u1x")


def test_scan_lists_chats_and_documents(zdb):
    root, dl, _ = make_zalo_pc(zdb)
    zalo_core.record_message(thread_id="t1", direction="in", display_name="Mạnh hùng", msg_type="text", content="hi")
    s = zpi.scan(str(root))
    assert s["account_uid"] == "u1" and s["decoder_ok"] is True
    chats = {c["thread_id"]: c for c in s["chats"]}
    assert chats["1017308797658031355"]["is_group"] is True and chats["1017308797658031355"]["photos"] == 2
    assert chats["1017308797658031355"]["known"] is False
    assert chats["t1"]["name"] == "Mạnh hùng" and chats["t1"]["known"] is True and chats["t1"]["photos"] == 1
    assert s["documents"]["count"] == 2  # counted from the folder: the .rescache may be stale


def test_scan_refuses_without_session(zdb):
    root, _, _ = make_zalo_pc(zdb)
    with db.get_connection() as conn:
        conn.execute("UPDATE zalo_sessions SET uid = '' WHERE id = 1;")
    with pytest.raises(ValueError, match="Zalo"):
        zpi.scan(str(root))


def test_scan_reports_other_accounts(zdb):
    root, _, _ = make_zalo_pc(zdb, uid="u2")
    with pytest.raises(ValueError) as e:
        zpi.scan(str(root))
    assert "u2" in str(e.value)


def test_dry_run_counts(zdb):
    root, dl, md5 = make_zalo_pc(zdb)
    zalo_core.record_message(thread_id="1017308797658031355", thread_type="group", direction="in",
                             msg_id="7792771902352", msg_type="image", media_url="https://photo.zdn.vn/gone.jpg")
    zalo_core.record_message(thread_id="t1", direction="in", msg_id="f1", msg_type="file", content="EIR.pdf",
                             media_url="https://f.dlfl.vn/EIR.pdf", media_checksum=md5)
    r = zpi.dry_run(str(root), ["1017308797658031355_group", "t1"], include_documents=True)
    assert (r["photos"], r["matched"], r["already_saved"], r["placeholders"]) == (3, 1, 0, 2)
    assert (r["documents"], r["documents_matched"], r["documents_unmatched"]) == (2, 1, 1)
    assert r["need_bytes"] > 0 and r["free_bytes"] is not None


def test_dry_run_rejects_bad_folder_names(zdb):
    root, _, _ = make_zalo_pc(zdb)
    for bad in ("../..", "a/b", "a\\b", "..", ".", ".hidden", "", "_group"):
        with pytest.raises(ValueError, match="không hợp lệ"):
            zpi.dry_run(str(root), [bad], False)


def test_dry_run_counts_duplicate_folder_once(zdb):
    root, _, _ = make_zalo_pc(zdb)
    one = zpi.dry_run(str(root), ["t1"], False)
    twice = zpi.dry_run(str(root), ["t1", "t1"], False)
    assert one["photos"] == twice["photos"] == 1 and one["need_bytes"] == twice["need_bytes"]


def test_scan_skips_unsafe_rescache_keys(zdb):
    root, dl, _ = make_zalo_pc(zdb)
    (dl / "picture" / ".rescache").write_text(json.dumps({"_version_": 1, "data": {
        "t1": [1, 5], "../..": [1, 5], ".hidden": [1, 5]}}))
    s = zpi.scan(str(root))
    assert [c["folder"] for c in s["chats"]] == ["t1"]


def test_find_downloads_skips_empty_media_ancestor(zdb):
    root, dl, _ = make_zalo_pc(zdb)
    inner = root / "message"
    (inner / "media").mkdir()  # an empty media/ between the chosen folder and the real one
    assert zpi.find_downloads(str(inner), "u1") == dl


def test_scan_survives_malformed_rescache(zdb):
    root, dl, _ = make_zalo_pc(zdb)
    (dl / "picture" / ".rescache").write_text(json.dumps({"data": []}))
    s = zpi.scan(str(root))
    assert {c["folder"] for c in s["chats"]} == {"1017308797658031355_group", "t1"}


def test_dry_run_matches_checksums_case_insensitively(zdb):
    root, dl, md5 = make_zalo_pc(zdb)
    upper = md5.upper()
    (dl / "file" / md5).rename(dl / "file" / upper)
    zalo_core.record_message(thread_id="t1", direction="in", msg_id="f1", msg_type="file", content="EIR.pdf",
                             media_url="https://f.dlfl.vn/EIR.pdf", media_checksum=md5)
    r = zpi.dry_run(str(root), [], include_documents=True)
    assert r["documents_matched"] == 1
