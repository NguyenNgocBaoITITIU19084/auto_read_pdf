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


def test_sent_file_echo_fills_link_and_checksum(zdb):
    # Sent from the app: recorded before Zalo has a link. The echo brings the link and the checksum.
    zalo_core.record_message(thread_id="t1", direction="out", msg_id="m1", msg_type="file", content="EIR.pdf",
                             status="sent")
    r = zalo_core.record_message(thread_id="t1", direction="out", msg_id="m1", msg_type="file", content="EIR.pdf",
                                 media_url="https://f9-zpc.dlfl.vn/x/EIR.pdf", media_checksum="abc", status="sent")
    assert r["duplicate"] is False and r["updated"] is True
    assert r["message"]["media_url"] == "https://f9-zpc.dlfl.vn/x/EIR.pdf"
    assert r["message"]["media_checksum"] == "abc"


def test_checksum_only_fill_is_still_a_duplicate(zdb):
    m = zalo_core.record_message(thread_id="t1", direction="in", msg_id="f1", msg_type="file", content="a.pdf",
                                 media_url="https://f.dlfl.vn/a.pdf")["message"]
    r = zalo_core.record_message(thread_id="t1", direction="in", msg_id="f1", msg_type="file", content="a.pdf",
                                 media_url="https://f.dlfl.vn/a.pdf", media_checksum="abc")
    assert r["duplicate"] is True and "updated" not in r
    assert _row(m["id"])["media_checksum"] == "abc"


def test_batch_echo_fills_link_and_checksum(zdb):
    m = zalo_core.record_message(thread_id="t1", direction="out", msg_id="m1", msg_type="file", content="EIR.pdf",
                                 status="sent")["message"]
    zalo_core.record_messages_batch([{"thread_id": "t1", "msg_id": "m1", "direction": "out", "msg_type": "file",
                                      "content": "EIR.pdf", "media_url": "https://f.dlfl.vn/EIR.pdf",
                                      "media_checksum": "abc"}])
    row = _row(m["id"])
    assert (row["media_url"], row["media_checksum"]) == ("https://f.dlfl.vn/EIR.pdf", "abc")


JPEG = b"\xff\xd8\xff\xe0" + b"x" * 50 + b"\xff\xd9"


def test_store_loose_writes_the_file(zdb):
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
    (u / "notes.txt").write_text("ignore me", encoding="utf-8")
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


@pytest.fixture
def no_worker(monkeypatch):
    monkeypatch.setattr(zpi, "wake", lambda: None)


def _items():
    with db.get_connection() as conn:
        return {r[0]: r[1] for r in conn.execute("SELECT source_rel, status FROM zalo_pc_import_items;")}


def test_import_matched_placeholder_and_documents(zdb, no_worker):
    root, dl, md5 = make_zalo_pc(zdb)
    m = zalo_core.record_message(thread_id="1017308797658031355", thread_type="group", direction="in",
                                 msg_id="7792771902352", msg_type="image", media_url="https://photo.zdn.vn/gone.jpg")["message"]
    f = zalo_core.record_message(thread_id="t1", direction="in", msg_id="f1", msg_type="file", content="EIR.pdf",
                                 media_url="https://f.dlfl.vn/EIR.pdf", media_checksum=md5)["message"]
    zpi.start(str(root), ["1017308797658031355_group", "t1"], include_documents=True)
    assert zpi.run_pending(100) == 5
    st = zpi.stats()
    assert st["state"] == "done" and st["counts"] == {"saved": 2, "placeholder_saved": 2, "loose_saved": 1}
    p = za.local_path(m["id"])
    assert p.suffix == ".jpg" and p.read_bytes()[:3] == b"\xff\xd8\xff"
    assert za.local_path(f["id"]).read_bytes().startswith(b"%PDF")
    placeholders = zm.list_media("1017308797658031355", "image")["items"]
    assert len(placeholders) == 2 and all(i["archive_status"] == "saved" for i in placeholders)
    loose = list((za.archive_root() / "Zalo PC - chưa rõ chat").rglob("*.webp"))
    assert len(loose) == 1
    assert not any(p.suffix == ".part" for p in za.archive_root().rglob("*"))


def test_reimport_never_duplicates(zdb, no_worker):
    root, _, _ = make_zalo_pc(zdb)
    zpi.start(str(root), ["t1"], include_documents=False)
    zpi.run_pending(100)
    files_before = sorted(p for p in za.archive_root().rglob("*") if p.is_file() and ".incoming" not in p.parts)
    with pytest.raises(ValueError, match="Không có gì mới"):
        zpi.start(str(root), ["t1"], include_documents=False)
    assert zpi.run_pending(100) == 0
    with db.get_connection() as conn:  # no empty "0/0" job left behind
        assert conn.execute("SELECT COUNT(*) FROM zalo_pc_import_jobs;").fetchone()[0] == 1
    assert zpi.stats()["state"] == "done"
    files_after = sorted(p for p in za.archive_root().rglob("*") if p.is_file() and ".incoming" not in p.parts)
    assert files_after == files_before


def test_placeholder_upgraded_by_later_sync_keeps_file(zdb, no_worker):
    root, _, _ = make_zalo_pc(zdb)
    zpi.start(str(root), ["t1"], include_documents=False)
    zpi.run_pending(100)
    zalo_core.record_messages_batch([{"thread_id": "t1", "msg_id": "1111111111111", "direction": "in",
                                      "sender_id": "s1", "sender_name": "An", "msg_type": "image",
                                      "media_url": "https://photo.zdn.vn/old.jpg", "created_at": "2025-10-01 08:00:00"}])
    with db.get_connection() as conn:
        mid, status, name = conn.execute(
            "SELECT id, status, sender_name FROM zalo_messages WHERE msg_id = '1111111111111';").fetchone()
    assert (status, name) == ("received", "An")
    assert za.local_path(mid) is not None


def test_bad_photo_fails_alone(zdb, no_worker):
    root, dl, _ = make_zalo_pc(zdb)
    bad = dl / "picture" / "t1" / "z2222222222222_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb.jxl"
    bad.write_bytes(b"\xff\x0abroken")
    zpi.start(str(root), ["t1"], include_documents=False)
    zpi.run_pending(100)
    items = _items()
    assert items["picture/t1/z2222222222222_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb.jxl"] == "failed"
    assert items["picture/t1/z1111111111111_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.jpg"] == "placeholder_saved"


def test_archive_offline_pauses_and_keeps_pending(zdb, no_worker, monkeypatch):
    root, _, _ = make_zalo_pc(zdb)
    zpi.start(str(root), ["t1"], include_documents=False)

    def offline(*a, **k):
        raise OSError("archive root unavailable")

    real_store = za.store_bytes
    monkeypatch.setattr(za, "store_bytes", offline)
    monkeypatch.setattr(za, "root_problem", lambda: "offline")
    zpi.run_pending(100)
    assert zpi.stats()["state"] == "paused"
    assert set(_items().values()) == {"pending"}
    monkeypatch.setattr(za, "store_bytes", real_store)
    monkeypatch.setattr(za, "root_problem", lambda: "")
    zpi.resume()
    zpi.run_pending(100)
    st = zpi.stats()
    assert st["state"] == "done" and st["counts"] == {"placeholder_saved": 1}


def test_archive_oserror_with_healthy_root_fails_item(zdb, no_worker, monkeypatch):
    root, _, _ = make_zalo_pc(zdb)
    zpi.start(str(root), ["t1"], include_documents=False)
    monkeypatch.setattr(za, "store_bytes", lambda *a, **k: (_ for _ in ()).throw(OSError("name too long")))
    zpi.run_pending(100)
    assert zpi.stats()["state"] == "done" and set(_items().values()) == {"failed"}


def test_unexpected_error_fails_item_not_queue(zdb, no_worker, monkeypatch):
    root, _, _ = make_zalo_pc(zdb)
    zpi.start(str(root), ["t1"], include_documents=False)
    monkeypatch.setattr(za, "store_bytes", lambda *a, **k: (_ for _ in ()).throw(RuntimeError("boom")))
    zpi.run_pending(100)
    assert zpi.stats()["state"] == "done" and set(_items().values()) == {"failed"}


def test_unreadable_source_fails_item_not_job(zdb, no_worker, monkeypatch):
    import builtins
    root, dl, _ = make_zalo_pc(zdb)
    bad = dl / "picture" / "t1" / "z3333333333333_cccccccccccccccccccccccccccccccc.jpg"
    bad.write_bytes(JPEG)
    zpi.start(str(root), ["t1"], include_documents=False)
    real_open = builtins.open

    def fake_open(file, *a, **k):
        if str(file) == str(bad):
            raise PermissionError(13, "denied")
        return real_open(file, *a, **k)

    with monkeypatch.context() as m:
        m.setattr(builtins, "open", fake_open)
        zpi.run_pending(100)
    assert zpi.stats()["state"] == "done"
    items = _items()
    assert items["picture/t1/" + bad.name] == "failed"
    assert items["picture/t1/z1111111111111_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.jpg"] == "placeholder_saved"
    with db.get_connection() as conn:
        assert conn.execute("SELECT error FROM zalo_pc_import_items WHERE source_rel = ?;",
                            ("picture/t1/" + bad.name,)).fetchone()[0]


def test_empty_source_fails_without_placeholder(zdb, no_worker):
    root, dl, _ = make_zalo_pc(zdb)
    (dl / "picture" / "t1" / "z4444444444444_dddddddddddddddddddddddddddddddd.jpg").write_bytes(b"")
    zpi.start(str(root), ["t1"], include_documents=False)
    zpi.run_pending(100)
    assert _items()["picture/t1/z4444444444444_dddddddddddddddddddddddddddddddd.jpg"] == "failed"
    with db.get_connection() as conn:
        assert conn.execute("SELECT COUNT(*) FROM zalo_messages WHERE msg_id = '4444444444444';").fetchone()[0] == 0


def test_store_bytes_none_fails_item(zdb, no_worker, monkeypatch):
    root, _, _ = make_zalo_pc(zdb)
    zpi.start(str(root), ["t1"], include_documents=False)
    monkeypatch.setattr(za, "store_bytes", lambda *a, **k: None)
    zpi.run_pending(100)
    assert set(_items().values()) == {"failed"}


def test_cancel_of_paused_job_stays_cancelled(zdb, no_worker, monkeypatch):
    root, _, _ = make_zalo_pc(zdb)
    zpi.start(str(root), ["t1"], include_documents=False)
    monkeypatch.setattr(za, "store_bytes", lambda *a, **k: (_ for _ in ()).throw(OSError("offline")))
    monkeypatch.setattr(za, "root_problem", lambda: "offline")
    zpi.run_pending(100)
    assert zpi.stats()["state"] == "paused"
    job_id = zpi.stats()["job_id"]
    zpi.cancel()
    zpi._retry_paused(job_id)
    assert zpi.stats()["state"] == "cancelled"


def test_concurrent_starts_make_one_job(zdb, no_worker):
    import threading
    root, _, _ = make_zalo_pc(zdb)
    results = []

    def go():
        try:
            zpi.start(str(root), ["t1"], include_documents=False)
            results.append("ok")
        except ValueError:
            results.append("rejected")

    ts = [threading.Thread(target=go) for _ in range(4)]
    [t.start() for t in ts]
    [t.join() for t in ts]
    assert results.count("ok") == 1
    with db.get_connection() as conn:
        assert conn.execute("SELECT COUNT(*) FROM zalo_pc_import_jobs;").fetchone()[0] == 1


def test_cancel_and_routes(zdb, no_worker):
    root, _, _ = make_zalo_pc(zdb)
    from fastapi.testclient import TestClient
    from backend.app.main import app
    client = TestClient(app)
    assert client.post("/api/v1/zalo/pc-import/scan", json={"root": str(root)}).json()["account_uid"] == "u1"
    assert client.post("/api/v1/zalo/pc-import/scan", json={"root": str(zdb / "nope")}).status_code == 400
    dr = client.post("/api/v1/zalo/pc-import/dry-run", json={"root": str(root), "folders": ["t1"], "include_documents": False})
    assert dr.json()["photos"] == 1
    assert client.post("/api/v1/zalo/pc-import/start", json={"root": str(root), "folders": ["t1"], "include_documents": False}).status_code == 200
    assert client.post("/api/v1/zalo/pc-import/start", json={"root": str(root), "folders": ["t1"], "include_documents": False}).status_code == 400
    client.post("/api/v1/zalo/pc-import/cancel")
    assert client.get("/api/v1/zalo/pc-import").json()["state"] == "cancelled"
    assert zpi.run_pending(100) == 0


def test_resume_marks_running_job_for_the_worker(zdb, no_worker):
    root, _, _ = make_zalo_pc(zdb)
    zpi.start(str(root), ["t1"], include_documents=False)
    zpi.resume()  # as at app start: the job is still running, items pending
    assert zpi.stats()["state"] == "running" and zpi.run_pending(100) == 1


def test_start_rejects_bad_folder_names(zdb, no_worker):
    root, _, _ = make_zalo_pc(zdb)
    with pytest.raises(ValueError):
        zpi.start(str(root), ["../x"], include_documents=False)


def test_document_checksum_case_insensitive_import(zdb, no_worker):
    root, dl, md5 = make_zalo_pc(zdb)
    (dl / "file" / md5).rename(dl / "file" / md5.upper())
    f = zalo_core.record_message(thread_id="t1", direction="in", msg_id="f1", msg_type="file", content="EIR.pdf",
                                 media_url="https://f.dlfl.vn/EIR.pdf", media_checksum=md5)["message"]
    zpi.start(str(root), [], include_documents=True)
    zpi.run_pending(100)
    assert za.local_path(f["id"]).read_bytes().startswith(b"%PDF")


def test_reimport_retries_failed_items(zdb, no_worker):
    root, dl, _ = make_zalo_pc(zdb)
    bad = dl / "picture" / "t1" / "z2222222222222_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb.jxl"
    bad.write_bytes(b"\xff\x0abroken")
    zpi.start(str(root), ["t1"], include_documents=False)
    zpi.run_pending(100)
    bad.unlink()
    (dl / "picture" / "t1" / bad.name).write_bytes(make_jxl())
    st = zpi.start(str(root), ["t1"], include_documents=False)
    assert st["total"] == 1
    zpi.run_pending(100)
    assert _items()["picture/t1/" + bad.name] == "placeholder_saved"


def test_two_accounts_import_the_same_folder(zdb, no_worker):
    root, _, _ = make_zalo_pc(zdb, uid="u1")
    make_zalo_pc(zdb, uid="u2")
    zpi.start(str(root), ["t1"], include_documents=True)
    zpi.run_pending(100)
    with db.get_connection() as conn:
        conn.execute("UPDATE zalo_sessions SET uid = 'u2' WHERE id = 1;")
    st = zpi.start(str(root), ["t1"], include_documents=True)
    assert st["total"] == 3
    zpi.run_pending(100)
    assert zpi.stats()["state"] == "done"
    with db.get_connection() as conn:
        rows = conn.execute("SELECT account_uid, source_rel, status FROM zalo_pc_import_items"
                            " WHERE source_rel LIKE 'picture/%';").fetchall()
        assert sorted((u, s) for u, _, s in rows) == [("u1", "placeholder_saved"), ("u2", "placeholder_saved")]
        mids = [r[0] for r in conn.execute("SELECT id FROM zalo_messages WHERE msg_id = '1111111111111' ORDER BY account_uid;")]
    assert len(mids) == 2 and all(za.local_path(m) is not None for m in mids)


def test_old_items_table_is_rebuilt_with_account(tmp_path, monkeypatch):
    monkeypatch.setenv("DB_PATH", str(tmp_path / "old.db"))
    with db.get_connection() as conn:
        conn.execute("CREATE TABLE zalo_pc_import_jobs (id INTEGER PRIMARY KEY AUTOINCREMENT, root TEXT NOT NULL,"
                     " account_uid TEXT NOT NULL, state TEXT NOT NULL, error TEXT NOT NULL DEFAULT '',"
                     " created_at TEXT NOT NULL, updated_at TEXT NOT NULL);")
        conn.execute("CREATE TABLE zalo_pc_import_items (source_rel TEXT PRIMARY KEY, job_id INTEGER NOT NULL,"
                     " kind TEXT NOT NULL, thread_id TEXT NOT NULL DEFAULT '', thread_type TEXT NOT NULL DEFAULT 'user',"
                     " msg_id TEXT NOT NULL DEFAULT '', size INTEGER NOT NULL DEFAULT 0, status TEXT NOT NULL,"
                     " message_id INTEGER, error TEXT NOT NULL DEFAULT '');")
        conn.execute("CREATE INDEX ix_zpi_items_job ON zalo_pc_import_items(job_id, status);")
        conn.execute("INSERT INTO zalo_pc_import_jobs (root, account_uid, state, created_at, updated_at)"
                     " VALUES ('r', 'u7', 'done', '', '');")
        conn.execute("INSERT INTO zalo_pc_import_items (source_rel, job_id, kind, status) VALUES ('picture/t/a.jpg', 1, 'photo', 'saved');")
    db.init_db()
    db.init_db()  # idempotent
    with db.get_connection() as conn:
        assert conn.execute("SELECT account_uid, source_rel, status FROM zalo_pc_import_items;").fetchall() == \
            [("u7", "picture/t/a.jpg", "saved")]
        assert conn.execute("SELECT name FROM sqlite_master WHERE name = 'zalo_pc_import_items_old';").fetchone() is None
        assert conn.execute("SELECT name FROM sqlite_master WHERE name = 'ix_zpi_items_job';").fetchone() is not None


def test_photo_whose_msg_id_is_in_another_thread(zdb, no_worker):
    root, _, _ = make_zalo_pc(zdb)
    other = zalo_core.record_message(thread_id="elsewhere", direction="in", msg_id="1111111111111",
                                     msg_type="image", media_url="https://photo.zdn.vn/x.jpg")["message"]
    zpi.start(str(root), ["t1"], include_documents=False)
    zpi.run_pending(100)
    assert _items()["picture/t1/z1111111111111_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.jpg"] == "saved"
    assert za.local_path(other["id"]) is not None
    with db.get_connection() as conn:
        assert conn.execute("SELECT COUNT(*) FROM zalo_messages WHERE msg_id = '1111111111111';").fetchone()[0] == 1


def test_start_lists_folders_outside_the_write_lock(zdb, no_worker, monkeypatch):
    root, _, _ = make_zalo_pc(zdb)
    real = zpi._photos
    seen = []

    def photos(folder):
        seen.append(zpi._start_lock.locked())
        return real(folder)

    monkeypatch.setattr(zpi, "_photos", photos)
    zpi.start(str(root), ["t1"], include_documents=False)
    assert seen == [False]


def test_resume_route_retries_a_paused_job(zdb, monkeypatch):
    woke = []
    monkeypatch.setattr(zpi, "wake", lambda: woke.append(1))
    root, _, _ = make_zalo_pc(zdb)
    zpi.start(str(root), ["t1"], include_documents=False)
    with db.get_connection() as conn:
        conn.execute("UPDATE zalo_pc_import_jobs SET state = 'paused', error = 'Tạm dừng: offline';")
    woke.clear()
    from fastapi.testclient import TestClient
    from backend.app.main import app
    r = TestClient(app).post("/api/v1/zalo/pc-import/resume")
    assert r.status_code == 200 and r.json()["state"] == "running" and r.json()["error"] == "" and woke == [1]
    zpi.cancel()
    assert TestClient(app).post("/api/v1/zalo/pc-import/resume").json()["state"] == "cancelled"


def test_messages_route_shows_a_saved_placeholder(zdb):
    pid = _placeholder()
    za.store_bytes(pid, JPEG)
    from fastapi.testclient import TestClient
    from backend.app.main import app
    rows = TestClient(app).get("/api/v1/zalo/conversations/t1/messages").json()
    row = next(r for r in rows if r["id"] == pid)
    assert (row["status"], row["media_url"], row["archive_status"]) == ("zalo_pc", "", "saved")


def test_scan_remembers_the_folder(zdb):
    root, _, _ = make_zalo_pc(zdb)
    assert zpi.stats()["saved_root"] == ""
    zpi.scan(str(root))
    assert zpi.stats()["saved_root"] == str(root)


def test_failed_scan_keeps_the_saved_folder(zdb):
    root, _, _ = make_zalo_pc(zdb)
    zpi.scan(str(root))
    with pytest.raises(ValueError):
        zpi.scan(str(zdb / "nope"))
    assert zpi.stats()["saved_root"] == str(root)
