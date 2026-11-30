import hashlib
from pathlib import Path

import pytest
import requests

from backend.app.core import database as db
from backend.app.core import zalo as zalo_core
from backend.app.services import zalo_archive as za


@pytest.fixture(autouse=True)
def setup_database(tmp_path, monkeypatch):
    monkeypatch.setenv("DB_PATH", str(tmp_path / "test_archive.db"))
    db.init_db()
    with db.get_connection() as conn:
        conn.execute(
            "INSERT OR REPLACE INTO zalo_sessions (id, uid, status, updated_at) VALUES (1, 'u1', 'connected', '');"
        )
    monkeypatch.setattr(za, "wake", lambda: None)  # tests drive the worker by hand
    monkeypatch.setitem(za._state, "paused", "")
    monkeypatch.setitem(za._state, "checked", False)
    monkeypatch.setitem(za._state, "move", None)
    monkeypatch.setitem(za._state, "sweep_mark", 0)
    monkeypatch.setitem(za._state, "full_sweep_at", None)
    monkeypatch.setitem(za._state, "warning", "")
    yield


def add_msg(thread="t1", name="An Lekhac 50H166.23", msg_type="image", content="",
            url="https://photo-stal-1.zdn.vn/gr/jpg/abc/x.jpg", created="2026-11-26 13:41:05",
            direction="in", sender="An Lekhac", msg_id=None) -> dict:
    res = zalo_core.record_message(
        thread_id=thread, direction=direction, content=content, msg_id=msg_id, display_name=name,
        sender_name=sender, msg_type=msg_type, media_url=url, created_at=created,
    )
    return res["message"]


# ---- Task 1: naming ----------------------------------------------------------------------------
def test_safe_name_strips_windows_forbidden_and_reserved():
    assert za.safe_name('a<b>c:d"e/f\\g|h?i*j', 80) == "a_b_c_d_e_f_g_h_i_j"
    assert za.safe_name("  tên.  ", 80) == "tên"
    assert za.safe_name("CON", 80) == "_CON"
    assert za.safe_name("nul.txt", 80) == "_nul.txt"
    assert za.safe_name("", 80) == "_"
    assert za.safe_name("x" * 100, 10) == "x" * 10


def test_stamp_from_created_at():
    assert za.stamp("2026-11-26 13:41:05") == ("2026-11", "2026-11-26 13-41-05")


def test_guess_ext_prefers_name_then_bytes_then_url():
    assert za.guess_ext("EIR_TCLU123.PDF", b"", "") == ".pdf"
    assert za.guess_ext("", b"\xff\xd8\xff\xe0", "https://a.zdn.vn/x.jxl") == ".jpg"
    assert za.guess_ext("", b"\x89PNG\r\n", "") == ".png"
    assert za.guess_ext("", b"%PDF-1.7", "") == ".pdf"
    assert za.guess_ext("", b"\x00\x00\x00\x18ftypmp42", "") == ".mp4"
    assert za.guess_ext("", b"????", "https://a.dlfl.vn/f/report.xlsx") == ".xlsx"
    assert za.guess_ext("", b"????", "https://a.dlfl.vn/f/noext") == ".bin"


def test_file_label_for_photos_and_files():
    assert za.file_label({"msg_type": "image", "sender_name": "An", "direction": "in"}) == ("An", "")
    assert za.file_label({"msg_type": "image", "sender_name": "", "direction": "out"}) == ("Tôi", "")
    assert za.file_label({"msg_type": "file", "content": "EIR_TCLU123.pdf"}) == ("EIR_TCLU123", "EIR_TCLU123.pdf")


def test_build_rel_path_layout_and_length():
    rel = za.build_rel_path("An Lekhac", "2026-11-26 13:41:05", "An", ".jpg", root_len=20)
    assert rel == "An Lekhac/2026-11/2026-11-26 13-41-05 An.jpg"
    long_rel = za.build_rel_path("Chat", "2026-11-26 13:41:05", "L" * 400, ".pdf", root_len=100)
    assert 100 + 1 + len(long_rel) <= za.MAX_PATH
    assert long_rel.endswith(".pdf")


def test_chat_folder_is_fixed_at_first_use_and_unique():
    add_msg(thread="t1", name="Đội xe")
    add_msg(thread="t2", name="Đội xe")
    with db.get_connection() as conn:
        f1 = za.chat_folder(conn, "u1", "t1")
        f2 = za.chat_folder(conn, "u1", "t2")
        conn.execute("UPDATE zalo_conversations SET display_name = 'Tên mới' WHERE thread_id = 't1';")
        assert za.chat_folder(conn, "u1", "t1") == f1
    assert f1 == "Đội xe"
    assert f2 != f1 and f2.startswith("Đội xe")


def test_archive_root_default_and_setting(tmp_path):
    assert za.archive_root() == Path(db.get_db_path()).parent / "Zalo Archive"
    db.set_system_setting(za.ROOT_SETTING, str(tmp_path / "Kho"))
    assert za.archive_root() == tmp_path / "Kho"


# ---- Task 2: atomic save -----------------------------------------------------------------------
JPEG = b"\xff\xd8\xff\xe0" + b"photo-bytes" * 10


def test_store_bytes_writes_file_and_row():
    m = add_msg()
    rel = za.store_bytes(m["id"], JPEG)
    assert rel == "An Lekhac 50H166.23/2026-11/2026-11-26 13-41-05 An Lekhac.jpg"
    path = za.local_path(m["id"])
    assert path and path.read_bytes() == JPEG
    with db.get_connection() as conn:
        row = conn.execute("SELECT status, sha256, size FROM zalo_media_archive WHERE message_id = ?;", (m["id"],)).fetchone()
    assert row == ("saved", hashlib.sha256(JPEG).hexdigest(), len(JPEG))
    assert not list((za.archive_root() / za.INCOMING).glob("*.part"))


def test_same_name_different_bytes_gets_numbered_same_bytes_reused():
    a = add_msg(msg_id="m1")
    b = add_msg(msg_id="m2")  # same second, same sender -> same name
    c = add_msg(msg_id="m3")
    rel_a = za.store_bytes(a["id"], JPEG)
    rel_b = za.store_bytes(b["id"], JPEG + b"other")
    rel_c = za.store_bytes(c["id"], JPEG)
    assert rel_b.endswith("An Lekhac (2).jpg")
    assert rel_c == rel_a
    assert (za.archive_root() / rel_a).read_bytes() == JPEG  # the first file is never overwritten
    assert (za.archive_root() / rel_b).read_bytes() == JPEG + b"other"


def test_file_message_keeps_its_name():
    m = add_msg(msg_type="file", content="EIR_TCLU123.pdf", url="https://f.dlfl.vn/x/EIR_TCLU123.pdf")
    rel = za.store_bytes(m["id"], b"%PDF-1.7 data")
    assert rel.endswith("2026-11-26 13-41-05 EIR_TCLU123.pdf")


def test_failed_write_leaves_no_final_file():
    m = add_msg()

    def broken():
        yield b"\xff\xd8\xff"
        raise OSError("disk full")

    with pytest.raises(OSError):
        za._write_part(za.archive_root(), m["id"], broken())
    assert not list((za.archive_root() / za.INCOMING).glob("*.part"))
    assert za.local_path(m["id"]) is None


def test_failure_after_write_part_leaves_no_part(monkeypatch):
    m = add_msg()

    def boom(*a, **k):
        raise OSError("share went away")

    monkeypatch.setattr(za, "_place", boom)
    with pytest.raises(OSError):
        za.store_bytes(m["id"], JPEG)
    assert not list((za.archive_root() / za.INCOMING).glob("*.part"))
    assert za.local_path(m["id"]) is None


def test_place_never_overwrites_a_file_that_is_already_there():
    root = za.archive_root()
    target = root / "Chat" / "2026-11" / "2026-11-26 13-41-05 An.jpg"
    target.parent.mkdir(parents=True)
    target.write_bytes(b"someone else's file")
    part = za._incoming_dir(root) / "5.part"
    part.write_bytes(JPEG)
    rel = za._place(part, root, "Chat/2026-11/2026-11-26 13-41-05 An.jpg", hashlib.sha256(JPEG).hexdigest())
    assert rel.endswith("An (2).jpg")
    assert target.read_bytes() == b"someone else's file"
    assert (root / rel).read_bytes() == JPEG
    assert not part.exists()


def test_place_loses_race_without_clobbering(monkeypatch):
    # a different file appears at the target right after _place first looks at it
    root = za.archive_root()
    rel = "Chat/2026-11/x.jpg"
    target = root / rel
    part = za._incoming_dir(root) / "6.part"
    part.write_bytes(JPEG)
    real_open = za.os.open
    state = {"n": 0}

    def racing_open(path, flags, *a, **k):
        if Path(path) == target and state["n"] == 0:
            state["n"] += 1
            Path(path).write_bytes(b"raced in")
        return real_open(path, flags, *a, **k)

    monkeypatch.setattr(za.os, "open", racing_open)
    out = za._place(part, root, rel, hashlib.sha256(JPEG).hexdigest())
    assert out == "Chat/2026-11/x (2).jpg"
    assert target.read_bytes() == b"raced in"


def test_place_removes_its_reservation_when_replace_fails(monkeypatch):
    root = za.archive_root()
    part = za._incoming_dir(root) / "7.part"
    part.write_bytes(JPEG)

    def boom(*a, **k):
        raise OSError("nope")

    monkeypatch.setattr(za.os, "replace", boom)
    with pytest.raises(OSError):
        za._place(part, root, "Chat/2026-11/y.jpg", hashlib.sha256(JPEG).hexdigest())
    assert not (root / "Chat/2026-11/y.jpg").exists()


def test_lookups():
    m = add_msg(msg_id="zm-1")
    za.store_bytes(m["id"], JPEG)
    assert za.local_path_for_url(m["media_url"]) == za.local_path(m["id"])
    assert za.statuses_for([m["id"], 999]) == {m["id"]: "saved"}
    assert za.message_id_for("zm-1") == m["id"]
    assert za.message_id_for("nope") is None


def test_startup_check_removes_parts_and_requeues_missing_files():
    m = add_msg()
    za.store_bytes(m["id"], JPEG)
    za.local_path(m["id"]).unlink()
    stray = za.archive_root() / za.INCOMING / "77.part"
    stray.write_bytes(b"half")
    assert za.startup_check() == 1
    assert not stray.exists()
    assert za.statuses_for([m["id"]]) == {m["id"]: "pending"}


def test_startup_check_does_nothing_when_root_is_missing(tmp_path):
    m = add_msg()
    za.store_bytes(m["id"], JPEG)
    db.set_system_setting(za.ROOT_SETTING, str(tmp_path / "offline-share"))
    assert za.startup_check() == 0
    assert za.statuses_for([m["id"]]) == {m["id"]: "saved"}


def test_startup_check_does_nothing_on_an_empty_mount_point():
    m = add_msg()
    za.store_bytes(m["id"], JPEG)
    za.local_path(m["id"]).unlink()
    (za.archive_root() / za.INCOMING).rmdir()  # root exists but looks like an unmounted share
    assert za.startup_check() == 0
    assert za.statuses_for([m["id"]]) == {m["id"]: "saved"}


def test_chat_folders_stay_distinct_even_when_names_and_id_tails_collide():
    add_msg(thread="aaa123456", name="Đội xe")
    add_msg(thread="bbb123456", name="Đội xe")
    add_msg(thread="ccc123456", name="Đội xe")
    add_msg(thread="ddd000000", name="đội xe")  # lowercase: same folder on a case-insensitive disk
    with db.get_connection() as conn:
        folders = [za.chat_folder(conn, "u1", t) for t in ("aaa123456", "bbb123456", "ccc123456", "ddd000000")]
    assert folders[0] == "Đội xe"
    assert len({f.casefold() for f in folders}) == 4


# ---- Task 3: download and status flow ----------------------------------------------------------
def fake_fetch(responses: dict):
    """url -> (status, bytes) ; unknown urls -> 404"""
    calls = []

    def _fetch(url):
        calls.append(url)
        code, body = responses.get(url, (404, b""))
        if code >= 400 or code == 0:
            return code, None, f"Zalo trả lỗi {code}" if code else "timeout"
        return code, iter([body]), ""

    _fetch.calls = calls
    return _fetch


def test_archivable():
    assert za.archivable("https://photo-stal-1.zdn.vn/gr/jxl/a/b.jxl", "image")
    assert za.archivable("https://f9-zpc.dlfl.vn/x/report.pdf", "file")
    assert not za.archivable("https://baomoi.com/x.epi", "image")
    assert not za.archivable("https://zalo.me/s/1/product", "image")
    assert not za.archivable("https://photo-stal-1.zdn.vn/x.jpg", "text")


def test_jxl_is_saved_as_jpeg(monkeypatch):
    jxl = "https://photo-stal-1.zdn.vn/gr/jxl/abc/x.jxl"
    m = add_msg(url=jxl)
    monkeypatch.setattr(za, "_fetch", fake_fetch({"https://photo-stal-1.zdn.vn/gr/jpg/abc/x.jpg": (200, JPEG)}))
    za.sweep()
    assert za.process_one(m["id"]) == "saved"
    assert za.local_path(m["id"]).suffix == ".jpg"


def test_404_is_expired_500_is_failed_with_backoff(monkeypatch):
    gone = add_msg(url="https://photo-stal-1.zdn.vn/gr/jpg/a/gone.jpg", msg_id="g")
    flaky = add_msg(url="https://photo-stal-1.zdn.vn/gr/jpg/a/flaky.jpg", msg_id="f")
    monkeypatch.setattr(za, "_fetch", fake_fetch({flaky["media_url"]: (500, b"")}))
    za.sweep()
    assert za.process_one(gone["id"]) == "expired"
    assert za.process_one(flaky["id"]) == "failed"
    with db.get_connection() as conn:
        attempts, next_try = conn.execute(
            "SELECT attempts, next_try_at FROM zalo_media_archive WHERE message_id = ?;", (flaky["id"],)
        ).fetchone()
    assert attempts == 1 and next_try > za.now_vn_str()
    assert flaky["id"] not in za.due(10)  # not due before its backoff
    assert gone["id"] not in za.due(10)


def test_web_page_links_are_skipped(monkeypatch):
    m = add_msg(url="https://baomoi.com/news.epi", content="Tin tức")
    monkeypatch.setattr(za, "_fetch", fake_fetch({}))
    za.sweep()
    assert za.process_one(m["id"]) == "skipped"
    assert za._fetch.calls == []


def test_sweep_finds_batch_history_and_filled_media(monkeypatch):
    zalo_core.record_messages_batch([{
        "thread_id": "t9", "msg_id": "h1", "msg_type": "image", "direction": "in",
        "media_url": "https://photo-stal-1.zdn.vn/gr/jpg/a/h1.jpg", "created_at": "2026-11-20 08:00:00",
    }])
    out = add_msg(direction="out", url="", msg_id="o1")  # sent from the app, link arrives later
    assert za.sweep() == 1
    zalo_core.record_message(thread_id="t1", direction="out", msg_id="o1", msg_type="image",
                             media_url="https://photo-stal-1.zdn.vn/gr/jpg/a/o1.jpg")
    assert za.sweep() == 1
    assert out["id"] in za.due(10)


def test_existing_booking_copy_is_reused_without_download(monkeypatch, tmp_path):
    m = add_msg()
    copy = tmp_path / "scan.jpg"
    copy.write_bytes(JPEG)
    with db.get_connection() as conn:
        conn.execute(
            "INSERT INTO zalo_booking_scans (message_id, account_uid, thread_id, local_path, status, created_at, updated_at)"
            " VALUES (?, 'u1', 't1', ?, 'saved', '', '');",
            (m["id"], str(copy)),
        )
    monkeypatch.setattr(za, "_fetch", fake_fetch({}))
    za.sweep()
    assert za.process_one(m["id"]) == "saved"
    assert za._fetch.calls == []
    assert za.local_path(m["id"]).read_bytes() == JPEG


def test_process_pending_newest_first_and_retry_failed(monkeypatch):
    old = add_msg(url="https://photo-stal-1.zdn.vn/gr/jpg/a/old.jpg", created="2026-11-01 08:00:00", msg_id="o")
    new = add_msg(url="https://photo-stal-1.zdn.vn/gr/jpg/a/new.jpg", created="2026-11-26 08:00:00", msg_id="n")
    fetch = fake_fetch({new["media_url"]: (200, JPEG), old["media_url"]: (0, b"")})
    monkeypatch.setattr(za, "_fetch", fetch)
    za.sweep()
    assert za.process_pending(limit=10, gap=0) == 2
    assert fetch.calls[0] == new["media_url"]
    assert za.statuses_for([old["id"]]) == {old["id"]: "failed"}
    assert za.retry_failed() == 1
    assert old["id"] in za.due(10)


def test_disk_error_propagates_and_keeps_row_pending(monkeypatch):
    m = add_msg()
    monkeypatch.setattr(za, "_fetch", fake_fetch({m["media_url"]: (200, JPEG)}))

    def no_space(*a, **k):
        raise OSError(28, "No space left on device")

    monkeypatch.setattr(za, "_write_part", no_space)
    za.sweep()
    with pytest.raises(OSError):
        za.process_pending(limit=10, gap=0)
    assert za.statuses_for([m["id"]]) == {m["id"]: "pending"}


def test_root_problem_reports_unwritable_folder(tmp_path):
    blocker = tmp_path / "file-not-folder"
    blocker.write_text("x", encoding="utf-8")
    db.set_system_setting(za.ROOT_SETTING, str(blocker / "Kho"))
    assert "Không ghi được" in za.root_problem()


def test_chat_folder_same_thread_id_different_accounts_get_distinct_folders():
    add_msg(thread="tX", name="Khach A")
    with db.get_connection() as conn:
        for uid in ("u2", "u3"):
            conn.execute(
                "INSERT INTO zalo_conversations (account_uid, thread_id, display_name) VALUES (?, 'tX', 'Khach A');",
                (uid,),
            )
        folders = [za.chat_folder(conn, uid, "tX") for uid in ("u1", "u2", "u3")]
    assert len({f.casefold() for f in folders}) == 3
    assert folders[2].endswith(" (2)")


def test_chat_folder_long_colliding_names_stay_within_limit_and_distinct():
    long_name = "N" * 120
    add_msg(thread="t-aaa111", name=long_name)
    add_msg(thread="t-bbb222", name=long_name)
    with db.get_connection() as conn:
        f1 = za.chat_folder(conn, "u1", "t-aaa111")
        f2 = za.chat_folder(conn, "u1", "t-bbb222")
    assert len(f1) <= za.MAX_CHAT_FOLDER and len(f2) <= za.MAX_CHAT_FOLDER
    assert f1 != f2


# ---- Task 3 fix round 1 ------------------------------------------------------------------------
def test_round_on_empty_mount_point_pauses_and_touches_nothing():
    m = add_msg()
    za.store_bytes(m["id"], JPEG)
    za.local_path(m["id"]).unlink()
    (za.archive_root() / za.INCOMING).rmdir()  # root exists but is empty, like an unmounted share
    assert za.run_round() is True
    assert za._state["paused"]
    assert not (za.archive_root() / za.INCOMING).exists()
    with db.get_connection() as conn:
        row = conn.execute("SELECT status, rel_path FROM zalo_media_archive WHERE message_id = ?;", (m["id"],)).fetchone()
    assert row[0] == "saved" and row[1]


def test_round_on_fresh_archive_creates_root_and_saves(monkeypatch):
    m = add_msg()
    monkeypatch.setattr(za, "_fetch", fake_fetch({m["media_url"]: (200, JPEG)}))
    monkeypatch.setattr(za, "GAP_SECONDS", 0)
    assert not za.archive_root().exists()
    assert za.run_round() is False
    assert za._state["paused"] == ""
    assert za.local_path(m["id"]).read_bytes() == JPEG


def test_one_bad_row_does_not_stall_the_queue(monkeypatch):
    bad = add_msg(thread="bad", url="https://photo-stal-1.zdn.vn/gr/jpg/a/bad.jpg", created="2026-11-26 09:00:00", msg_id="b")
    good = add_msg(thread="ok", url="https://photo-stal-1.zdn.vn/gr/jpg/a/ok.jpg", created="2026-11-25 09:00:00", msg_id="g")
    monkeypatch.setattr(za, "_fetch", fake_fetch({bad["media_url"]: (200, JPEG), good["media_url"]: (200, JPEG + b"2")}))
    real = za.chat_folder

    def picky(conn, account_uid, thread_id):
        if thread_id == "bad":
            raise ValueError("boom")
        return real(conn, account_uid, thread_id)

    monkeypatch.setattr(za, "chat_folder", picky)
    za.sweep()
    assert za.process_pending(limit=10, gap=0) == 2
    assert za.statuses_for([bad["id"], good["id"]]) == {bad["id"]: "failed", good["id"]: "saved"}
    with db.get_connection() as conn:
        attempts, next_try, err = conn.execute(
            "SELECT attempts, next_try_at, error FROM zalo_media_archive WHERE message_id = ?;", (bad["id"],)
        ).fetchone()
    assert attempts == 1 and next_try > za.now_vn_str() and "boom" in err
    assert not list((za.archive_root() / za.INCOMING).glob("*.part"))


def test_403_is_failed_first_then_expired_from_fourth_attempt(monkeypatch):
    m = add_msg()
    monkeypatch.setattr(za, "_fetch", fake_fetch({m["media_url"]: (403, b"")}))
    za.sweep()
    assert za.process_one(m["id"]) == "failed"
    za._set(m["id"], attempts=2)
    assert za.process_one(m["id"]) == "failed"
    za._set(m["id"], attempts=3)
    assert za.process_one(m["id"]) == "expired"


def test_jxl_expired_only_when_every_link_is_gone(monkeypatch):
    jxl = "https://photo-stal-1.zdn.vn/gr/jxl/abc/x.jxl"
    m = add_msg(url=jxl)
    jpg = "https://photo-stal-1.zdn.vn/gr/jpg/abc/x.jpg"
    monkeypatch.setattr(za, "_fetch", fake_fetch({jpg: (404, b""), jxl: (500, b"")}))
    za.sweep()
    assert za.process_one(m["id"]) == "failed"
    monkeypatch.setattr(za, "_fetch", fake_fetch({jpg: (404, b""), jxl: (410, b"")}))
    assert za.process_one(m["id"]) == "expired"


def test_retry_failed_also_requeues_expired():
    gone = add_msg(msg_id="g")
    za._set(gone["id"], status="expired", attempts=1)
    assert za.retry_failed() == 1
    assert za.statuses_for([gone["id"]]) == {gone["id"]: "pending"}
    assert gone["id"] in za.due(10)


def _proxy_cache(monkeypatch, tmp_path, url, data):
    from backend.app.services import storage

    cache = tmp_path / "proxy-cache"
    cache.mkdir()
    monkeypatch.setattr(storage, "zalo_media_cache_dir", lambda: cache)
    key = hashlib.sha256(url.encode("utf-8")).hexdigest()[:24]
    (cache / f"{key}.jpg").write_bytes(data)


def test_valid_proxy_cache_is_reused_without_download(monkeypatch, tmp_path):
    m = add_msg()
    cached = b"\xff\xd8\xff\xe0" + b"full-photo" * 5 + b"\xff\xd9"
    _proxy_cache(monkeypatch, tmp_path, m["media_url"], cached)
    monkeypatch.setattr(za, "_fetch", fake_fetch({}))
    za.sweep()
    assert za.process_one(m["id"]) == "saved"
    assert za._fetch.calls == []
    assert za.local_path(m["id"]).read_bytes() == cached


def test_truncated_proxy_cache_is_ignored_and_downloaded(monkeypatch, tmp_path):
    m = add_msg()
    _proxy_cache(monkeypatch, tmp_path, m["media_url"], b"\xff\xd8\xff\xe0" + b"cut-off" * 5)
    monkeypatch.setattr(za, "_fetch", fake_fetch({m["media_url"]: (200, JPEG)}))
    za.sweep()
    assert za.process_one(m["id"]) == "saved"
    assert za._fetch.calls == [m["media_url"]]
    assert za.local_path(m["id"]).read_bytes() == JPEG


def test_jxl_falls_back_to_original_when_jpg_variant_errors(monkeypatch):
    jxl = "https://photo-stal-1.zdn.vn/gr/jxl/abc/x.jxl"
    jxl_bytes = b"\xff\xd8\xff\xe0original-link-bytes"
    m = add_msg(url=jxl)
    monkeypatch.setattr(za, "_fetch", fake_fetch({
        "https://photo-stal-1.zdn.vn/gr/jpg/abc/x.jpg": (500, b""), jxl: (200, jxl_bytes)}))
    za.sweep()
    assert za.process_one(m["id"]) == "saved"
    assert za.local_path(m["id"]).read_bytes() == jxl_bytes


def test_connection_dropped_mid_stream_is_failed_and_leaves_no_part(monkeypatch):
    m = add_msg()

    def dropping():
        yield JPEG
        raise requests.ConnectionError("reset")

    monkeypatch.setattr(za, "_fetch", lambda url: (200, dropping(), ""))
    za.sweep()
    assert za.process_one(m["id"]) == "failed"
    assert not list((za.archive_root() / za.INCOMING).glob("*.part"))


def test_lock_is_not_held_while_the_response_headers_are_fetched(monkeypatch):
    m = add_msg()
    seen = []

    def fetch(url):
        seen.append(za._io_lock.locked())
        return 200, iter([JPEG]), ""

    monkeypatch.setattr(za, "_fetch", fetch)
    za.sweep()
    assert za.process_pending(limit=5, gap=0) == 1
    assert za.statuses_for([m["id"]]) == {m["id"]: "saved"}
    assert seen == [False]


class _FakeResp:
    def __init__(self, code):
        self.status_code, self.closed = code, False

    def iter_content(self, n):
        yield b"abc"

    def close(self):
        self.closed = True


def test_fetch_closes_the_response_on_error_and_after_streaming(monkeypatch):
    err = _FakeResp(500)
    monkeypatch.setattr(za.requests, "get", lambda *a, **k: err)
    assert za._fetch("https://a.zdn.vn/x.jpg")[1] is None and err.closed
    ok = _FakeResp(200)
    monkeypatch.setattr(za.requests, "get", lambda *a, **k: ok)
    _, chunks, _ = za._fetch("https://a.zdn.vn/x.jpg")
    assert list(chunks) == [b"abc"] and ok.closed
    unread = _FakeResp(200)
    monkeypatch.setattr(za.requests, "get", lambda *a, **k: unread)
    za._fetch("https://a.zdn.vn/x.jpg")[1].close()
    assert unread.closed


# ---- Task 4: hooks -----------------------------------------------------------------------------
from fastapi.testclient import TestClient  # noqa: E402

from backend.app.main import app  # noqa: E402
from backend.app.services import storage  # noqa: E402

client = TestClient(app)


def test_incoming_message_is_queued_and_listed_with_status():
    res = client.post("/api/v1/zalo/messages/incoming", json={
        "thread_id": "t1", "msg_id": "live1", "msg_type": "image", "display_name": "Đội xe",
        "media_url": "https://photo-stal-1.zdn.vn/gr/jpg/a/live1.jpg",
    })
    mid = res.json()["message"]["id"]
    assert za.statuses_for([mid]) == {mid: "pending"}
    rows = client.get("/api/v1/zalo/conversations/t1/messages").json()
    assert next(r for r in rows if r["id"] == mid)["archive_status"] == "pending"


def test_archived_file_route_serves_the_saved_copy():
    m = add_msg()
    za.store_bytes(m["id"], JPEG)
    res = client.get(f"/api/v1/zalo/messages/{m['id']}/file")
    assert res.status_code == 200 and res.content == JPEG
    assert client.get("/api/v1/zalo/messages/999999/file").status_code == 404


def test_media_proxy_serves_archived_copy_without_network(monkeypatch):
    m = add_msg(url="https://photo-stal-1.zdn.vn/gr/jxl/a/b.jxl")
    za.store_bytes(m["id"], JPEG)
    monkeypatch.setattr("backend.app.api.zalo.requests.get", lambda *a, **k: (_ for _ in ()).throw(AssertionError()))
    res = client.get("/api/v1/zalo/media", params={"url": m["media_url"]})
    assert res.status_code == 200 and res.content == JPEG


def _post_local_copy(msg_id="sent1", name="KH_DOI_XE.xlsx"):
    import base64

    return client.post("/api/v1/zalo/messages/local-copy", json={
        "msg_id": msg_id, "file_name": name, "data_b64": base64.b64encode(b"PK\x03\x04xlsx").decode(),
    })


def _sent(msg_id="sent1"):
    return add_msg(direction="out", msg_type="file", content="KH_DOI_XE.xlsx", url="", msg_id=msg_id)


def _spools():
    return list((za.archive_root() / za.INCOMING).glob("*.spool"))


def test_local_copy_with_free_lock_is_saved_before_the_route_returns(monkeypatch):
    monkeypatch.setattr(za, "store_bytes_later", lambda *a, **k: (_ for _ in ()).throw(AssertionError("no thread")))
    m = _sent()
    assert _post_local_copy().status_code == 200
    assert za.local_path(m["id"]).name.endswith("KH_DOI_XE.xlsx")
    assert _spools() == []


def test_local_copy_with_busy_lock_spools_to_disk_then_finishes(monkeypatch):
    import time

    monkeypatch.setattr(za, "LOCK_WAIT", 0.05)
    m = _sent()
    za._io_lock.acquire()
    try:
        t0 = time.time()
        assert _post_local_copy().status_code == 200
        assert time.time() - t0 < 5
        assert len(_spools()) == 1 and za.local_path(m["id"]) is None
    finally:
        za._io_lock.release()
    for _ in range(100):
        if za.local_path(m["id"]) and not _spools():
            break
        time.sleep(0.05)
    assert za.local_path(m["id"]).name.endswith("KH_DOI_XE.xlsx") and _spools() == []


def test_leftover_spool_is_finalized_by_run_round(monkeypatch):
    monkeypatch.setattr(za, "root_problem", lambda: "")
    m = _sent()
    d = za._incoming_dir(za.archive_root())
    (d / f"sent-{m['id']}.spool").write_bytes(b"PK\x03\x04xlsx")
    (d / "99.part").write_bytes(b"half")
    za.startup_check()
    assert (d / f"sent-{m['id']}.spool").exists() and not (d / "99.part").exists()
    za.run_round()
    assert za.local_path(m["id"]).read_bytes() == b"PK\x03\x04xlsx" and _spools() == []


def test_local_copy_survives_archive_failure(monkeypatch):
    def boom(*a, **k):
        raise RuntimeError("disk exploded")

    monkeypatch.setattr(za, "_write_part", boom)
    _sent()
    assert _post_local_copy().status_code == 200


def test_media_proxy_serves_archived_html_as_attachment():
    url = "https://f1.dlfl.vn/file/evil.html"
    m = add_msg(msg_type="file", content="evil.html", url=url)
    za.store_bytes(m["id"], b"<script>alert(1)</script>")
    res = client.get("/api/v1/zalo/media", params={"url": url})
    assert res.status_code == 200
    assert res.headers["content-type"].startswith("application/octet-stream")
    assert res.headers["content-disposition"].startswith("attachment")
    assert res.headers["x-content-type-options"] == "nosniff"


def test_archive_enqueue_failure_never_blocks_intake(monkeypatch):
    import sqlite3

    def boom(_):
        raise sqlite3.OperationalError("database is locked")

    monkeypatch.setattr(za, "enqueue", boom)
    res = client.post("/api/v1/zalo/messages/incoming", json={
        "thread_id": "t1", "msg_id": "live2", "msg_type": "image", "display_name": "Đội xe",
        "media_url": "https://photo-stal-1.zdn.vn/gr/jpg/a/live2.jpg",
    })
    assert res.status_code == 200
    assert za.message_id_for("live2") is not None
    assert za.sweep() == 1


def test_archived_file_html_is_served_as_attachment():
    m = add_msg(msg_type="file", content="evil.html", url="https://f.zdn.vn/evil.html")
    za.store_bytes(m["id"], b"<script>alert(1)</script>")
    res = client.get(f"/api/v1/zalo/messages/{m['id']}/file")
    assert res.status_code == 200
    assert res.headers["content-type"].startswith("application/octet-stream")
    assert res.headers["content-disposition"].startswith("attachment")
    assert res.headers["x-content-type-options"] == "nosniff"


def test_archived_file_jpg_is_served_inline():
    m = add_msg()
    za.store_bytes(m["id"], JPEG)
    res = client.get(f"/api/v1/zalo/messages/{m['id']}/file")
    assert res.headers["content-type"] == "image/jpeg"
    assert res.headers["content-disposition"].startswith("inline")
    assert res.headers["x-content-type-options"] == "nosniff"


def test_archived_file_of_other_account_is_404():
    with db.get_connection() as conn:
        conn.execute("UPDATE zalo_sessions SET uid = 'u2' WHERE id = 1;")
    m = add_msg()
    za.store_bytes(m["id"], JPEG)
    with db.get_connection() as conn:
        conn.execute("UPDATE zalo_sessions SET uid = 'u1' WHERE id = 1;")
    assert client.get(f"/api/v1/zalo/messages/{m['id']}/file").status_code == 404


def test_no_clean_up_touches_the_archive(monkeypatch, tmp_path):
    # keep the clean-up away from this machine's real image cache in the OS temp folder
    monkeypatch.setattr(storage, "zalo_media_cache_dir", lambda: tmp_path / "media-cache")
    m = add_msg()
    za.store_bytes(m["id"], JPEG)
    path = za.local_path(m["id"])
    for target in storage.CLEAN_TARGETS:
        storage.clean(target)
    assert path.read_bytes() == JPEG
    assert za.statuses_for([m["id"]]) == {m["id"]: "saved"}


# ---- Task 5: stats and move --------------------------------------------------------------------
def test_stats_counts_and_bytes(monkeypatch):
    a = add_msg(msg_id="a")
    za.store_bytes(a["id"], JPEG)
    add_msg(url="https://photo-stal-1.zdn.vn/gr/jpg/a/p.jpg", msg_id="p")
    za.sweep()
    s = za.stats()
    assert s["counts"]["saved"] == 1 and s["counts"]["pending"] == 1
    assert s["saved_bytes"] == len(JPEG)
    assert s["root"] == str(za.archive_root())
    assert client.get("/api/v1/zalo/archive").json()["counts"]["saved"] == 1


def test_move_files_copies_verifies_then_switches(tmp_path):
    m = add_msg()
    za.store_bytes(m["id"], JPEG)
    old_root = za.archive_root()
    old_file = za.local_path(m["id"])
    new_root = tmp_path / "D" / "Kho Zalo"
    new_root.mkdir(parents=True)
    za.move_files(old_root, new_root)
    assert za.archive_root() == new_root
    assert za.local_path(m["id"]).read_bytes() == JPEG
    assert not old_file.exists()


def test_move_refuses_to_overwrite_a_different_file(tmp_path):
    m = add_msg()
    rel = za.store_bytes(m["id"], JPEG)
    old_root = za.archive_root()
    new_root = tmp_path / "Kho2"
    (new_root / rel).parent.mkdir(parents=True)
    (new_root / rel).write_bytes(b"someone else's file")
    with pytest.raises(OSError):
        za.move_files(old_root, new_root)
    assert za.archive_root() == old_root
    assert (old_root / rel).read_bytes() == JPEG
    assert (new_root / rel).read_bytes() == b"someone else's file"


def test_start_move_validates_target(tmp_path):
    with pytest.raises(ValueError):
        za.start_move(str(za.archive_root()))
    with pytest.raises(ValueError):
        za.start_move(str(za.archive_root() / "inside"))
    res = client.post("/api/v1/zalo/archive/move", json={"path": str(za.archive_root())})
    assert res.status_code == 400


def test_open_and_retry_routes(monkeypatch):
    opened = []
    monkeypatch.setattr(za, "_open_path", lambda path: opened.append(path))
    assert client.post("/api/v1/zalo/archive/open").json()["root"] == str(za.archive_root())
    assert opened
    gone = add_msg(msg_id="g")
    za._set(gone["id"], status="failed", attempts=2)
    assert client.post("/api/v1/zalo/archive/retry").json() == {"queued": 1}


@pytest.mark.parametrize("platform", ["win32", "darwin", "linux"])
def test_open_path_uses_the_platform_opener(monkeypatch, platform):
    started, spawned = [], []
    monkeypatch.setattr(za.sys, "platform", platform)
    monkeypatch.setattr(za.os, "startfile", lambda p: started.append(p), raising=False)
    monkeypatch.setattr(za.subprocess, "Popen", lambda cmd: spawned.append(cmd))
    za._open_path(Path("/kho"))
    if platform == "win32":
        assert started == [str(Path("/kho"))] and spawned == []
    else:
        assert started == [] and spawned == [["open" if platform == "darwin" else "xdg-open", str(Path("/kho"))]]


# ---- Task 5: move correctness and hardening ----------------------------------------------------
def test_move_leaves_new_root_usable_by_the_worker(monkeypatch, tmp_path):
    m = add_msg(msg_id="a")
    za.store_bytes(m["id"], JPEG)
    old_root = za.archive_root()
    (old_root / za.INCOMING / "7.part").write_bytes(b"leftover")
    new_root = tmp_path / "Kho3"
    za.move_files(old_root, new_root)
    assert (new_root / za.INCOMING).is_dir()
    assert not (new_root / za.INCOMING / "7.part").exists()
    assert za.root_problem() == ""
    p = add_msg(url="https://photo-stal-1.zdn.vn/gr/jpg/a/p.jpg", msg_id="p")
    monkeypatch.setattr(za, "_fetch", fake_fetch({p["media_url"]: (200, JPEG + b"2")}))
    monkeypatch.setattr(za, "GAP_SECONDS", 0)
    za.run_round()
    assert za._state["paused"] == ""
    assert za.local_path(p["id"]).read_bytes() == JPEG + b"2"
    assert za.local_path(p["id"]).is_relative_to(new_root)


def test_move_finalizes_pending_spools_first(tmp_path):
    m = add_msg(direction="out", msg_type="file", content="KH.xlsx", url="", msg_id="s1")
    d = za._incoming_dir(za.archive_root())
    (d / f"sent-{m['id']}.spool").write_bytes(b"PK\x03\x04xlsx")
    old_root = za.archive_root()
    new_root = tmp_path / "Kho4"
    za.move_files(old_root, new_root)
    assert za.local_path(m["id"]).read_bytes() == b"PK\x03\x04xlsx"
    assert za.local_path(m["id"]).is_relative_to(new_root)
    assert list(new_root.rglob("*.spool")) == []


def test_move_aborts_and_keeps_a_spool_that_cannot_be_finalized(tmp_path):
    add_msg(msg_id="a")
    d = za._incoming_dir(za.archive_root())
    (d / "sent-99999.spool").write_bytes(b"orphan bytes")  # no such message: cannot be finalized
    old_root = za.archive_root()
    with pytest.raises(OSError, match="sent-99999.spool"):
        za.move_files(old_root, tmp_path / "Kho5")
    assert za.archive_root() == old_root
    assert (d / "sent-99999.spool").read_bytes() == b"orphan bytes"


def test_store_bytes_looks_the_message_up_once(monkeypatch):
    m = add_msg()
    calls = []
    real = za._message
    monkeypatch.setattr(za, "_message", lambda i: calls.append(i) or real(i))
    za.store_bytes(m["id"], JPEG)
    assert len(calls) == 1


def test_bad_spool_does_not_stall_the_round(monkeypatch):
    m = _sent()
    d = za._incoming_dir(za.archive_root())
    (d / f"sent-{m['id']}.spool").write_bytes(b"x")

    def boom(spool):
        raise PermissionError(13, "locked")

    monkeypatch.setattr(za, "finalize_spool", boom)
    p = add_msg(url="https://photo-stal-1.zdn.vn/gr/jpg/a/p.jpg", msg_id="p")
    monkeypatch.setattr(za, "_fetch", fake_fetch({p["media_url"]: (200, JPEG)}))
    monkeypatch.setattr(za, "GAP_SECONDS", 0)
    za.run_round()
    assert za._state["paused"] == ""
    assert za.local_path(p["id"]).read_bytes() == JPEG
    assert (d / f"sent-{m['id']}.spool").exists()


def test_disk_full_while_finalizing_a_spool_still_pauses(monkeypatch):
    import errno

    m = _sent()
    d = za._incoming_dir(za.archive_root())
    (d / f"sent-{m['id']}.spool").write_bytes(b"x")

    def full(spool):
        raise OSError(errno.ENOSPC, "No space left")

    monkeypatch.setattr(za, "finalize_spool", full)
    with pytest.raises(OSError):
        za.finalize_spools()


def test_unreadable_booking_copy_falls_back_to_download(monkeypatch, tmp_path):
    m = add_msg()
    copy = tmp_path / "scan.jpg"
    copy.write_bytes(JPEG)
    with db.get_connection() as conn:
        conn.execute(
            "INSERT INTO zalo_booking_scans (message_id, account_uid, thread_id, local_path, status, created_at, updated_at)"
            " VALUES (?, 'u1', 't1', ?, 'saved', '', '');",
            (m["id"], str(copy)),
        )

    def locked(path):
        raise PermissionError(13, "locked")

    monkeypatch.setattr(za, "_file_chunks", locked)
    monkeypatch.setattr(za, "_fetch", fake_fetch({m["media_url"]: (200, JPEG)}))
    za.sweep()
    assert za.process_one(m["id"]) == "saved"
    assert za._fetch.calls
    assert za.local_path(m["id"]).read_bytes() == JPEG


def test_retry_resets_attempts_so_a_403_gets_its_grace_again(monkeypatch):
    m = add_msg(msg_id="f")
    za._set(m["id"], status="expired", attempts=5)
    assert za.retry_failed() == 1
    with db.get_connection() as conn:
        assert conn.execute("SELECT attempts FROM zalo_media_archive WHERE message_id = ?;", (m["id"],)).fetchone()[0] == 0
    monkeypatch.setattr(za, "_fetch", fake_fetch({m["media_url"]: (403, b"")}))
    assert za.process_one(m["id"]) == "failed"


def test_generic_round_error_shows_the_pause_at_once(monkeypatch):
    def boom():
        raise RuntimeError("weird")

    monkeypatch.setattr(za, "sweep", boom)
    calls = iter(["", "Ổ đĩa sắp đầy"])
    monkeypatch.setattr(za, "root_problem", lambda: next(calls, "Ổ đĩa sắp đầy"))
    za.run_round()
    assert za._state["paused"] == "Ổ đĩa sắp đầy"


# ---- Task 5 fix round 1: the move can never delete the archive ---------------------------------
def _alias_of(root: Path) -> Path:
    alias = Path(str(root).swapcase())
    if alias == root or not alias.exists():
        pytest.skip("case-sensitive filesystem")
    return alias


def test_start_move_refuses_the_same_folder_under_another_spelling():
    m = add_msg()
    za.store_bytes(m["id"], JPEG)
    root = za.archive_root()
    alias = _alias_of(root)
    with pytest.raises(ValueError):
        za.start_move(str(alias))
    assert za.local_path(m["id"]).read_bytes() == JPEG
    assert za._state["move"] is None or za._state["move"].get("state") != "running"


def test_move_files_to_an_alias_of_the_old_root_deletes_nothing():
    m = add_msg()
    za.store_bytes(m["id"], JPEG)
    root = za.archive_root()
    alias = _alias_of(root)
    with pytest.raises(OSError):
        za.move_files(root, alias)
    assert za.local_path(m["id"]).read_bytes() == JPEG
    assert za.archive_root() == root


def test_start_move_rejects_an_old_root_inside_the_new_folder():
    with pytest.raises(ValueError):
        za.start_move(str(za.archive_root().parent))


def test_move_from_a_root_missing_files_raises_and_changes_nothing(tmp_path):
    a = add_msg(msg_id="a")
    b = add_msg(msg_id="b", url="https://photo-stal-1.zdn.vn/gr/jpg/a/b.jpg")
    za.store_bytes(a["id"], JPEG)
    za.store_bytes(b["id"], JPEG + b"b")
    old_root = za.archive_root()
    za.local_path(a["id"]).unlink()
    with pytest.raises(OSError, match="1"):
        za.move_files(old_root, tmp_path / "KhoX")
    assert za.archive_root() == old_root
    assert za.local_path(b["id"]).read_bytes() == JPEG + b"b"
    assert not (tmp_path / "KhoX").exists() or not list((tmp_path / "KhoX").rglob("*.jpg"))


def test_move_from_an_offline_root_raises(tmp_path):
    m = add_msg()
    za.store_bytes(m["id"], JPEG)
    old_root = za.archive_root()
    (old_root / za.INCOMING).rmdir()
    with pytest.raises(OSError):
        za.move_files(old_root, tmp_path / "KhoY")
    assert za.archive_root() == old_root


def test_original_changed_since_it_was_saved_is_reported(tmp_path):
    m = add_msg()
    za.store_bytes(m["id"], JPEG)
    za.local_path(m["id"]).write_bytes(b"edited")
    with pytest.raises(OSError, match="Tệp gốc đã thay đổi"):
        za.move_files(za.archive_root(), tmp_path / "KhoZ")


def test_move_aborts_when_the_root_is_not_the_one_it_was_started_for(tmp_path):
    m = add_msg()
    za.store_bytes(m["id"], JPEG)
    other = tmp_path / "Other"
    with pytest.raises(OSError):
        za.move_files(other, tmp_path / "KhoW")
    assert za.local_path(m["id"]).read_bytes() == JPEG


def test_second_start_move_while_one_is_running_is_refused(monkeypatch, tmp_path):
    import threading

    release = threading.Event()
    monkeypatch.setattr(za, "move_files", lambda old, new: release.wait(5))
    za.start_move(str(tmp_path / "K1"))
    try:
        with pytest.raises(ValueError, match="Đang chuyển kho"):
            za.start_move(str(tmp_path / "K2"))
    finally:
        release.set()


def test_start_move_happy_path_reports_progress(tmp_path):
    import time

    m = add_msg()
    za.store_bytes(m["id"], JPEG)
    new_root = tmp_path / "KhoMoi"
    za.start_move(str(new_root))
    for _ in range(100):
        if za.stats()["move"]["state"] != "running":
            break
        time.sleep(0.05)
    mv = za.stats()["move"]
    assert mv["state"] == "done" and mv["done"] == mv["total"] == 1
    assert za.archive_root() == new_root.resolve()
    assert za.local_path(m["id"]).read_bytes() == JPEG


def test_spool_arriving_during_the_move_follows_to_the_new_root(monkeypatch, tmp_path):
    m = _sent()
    other = add_msg(msg_id="o")
    za.store_bytes(other["id"], JPEG)
    old_root = za.archive_root()
    new_root = tmp_path / "KhoS"
    real_set = db.set_system_setting

    def set_and_spool(key, value):
        # a send that spooled to the old root just before the switch
        (old_root / za.INCOMING / f"sent-{m['id']}.spool").write_bytes(b"PK\x03\x04xlsx")
        real_set(key, value)

    monkeypatch.setattr(db, "set_system_setting", set_and_spool)
    za.move_files(old_root, new_root)
    assert not list((old_root / za.INCOMING).glob("*.spool")) if (old_root / za.INCOMING).exists() else True
    assert (new_root / za.INCOMING / f"sent-{m['id']}.spool").exists()
    za.run_round()
    assert za.local_path(m["id"]).read_bytes() == b"PK\x03\x04xlsx"


# ---- Final review fixes ------------------------------------------------------------------------
def _row(message_id):
    with db.get_connection() as conn:
        return conn.execute(
            "SELECT status, rel_path FROM zalo_media_archive WHERE message_id = ?;", (message_id,)
        ).fetchone()


def test_c1_renamed_root_is_never_recreated_and_rows_keep_their_path(monkeypatch):
    import os

    old = add_msg(msg_id="old")
    rel = za.store_bytes(old["id"], JPEG)
    root = za.archive_root()
    off = root.with_name("offline")
    os.rename(root, off)  # share unmounted / drive letter reassigned: the files are intact elsewhere
    za.run_round()
    assert za._state["paused"]
    sent = add_msg(direction="out", msg_type="file", content="KH_DOI_XE.xlsx", url="", msg_id="sent1")
    assert _post_local_copy().status_code == 200  # a file sent while the archive is offline
    assert not root.exists()  # neither the root nor .incoming was recreated
    monkeypatch.setattr(za, "GAP_SECONDS", 0)
    monkeypatch.setattr(za, "_fetch", lambda url: (404, None, "gone"))
    za.run_round()
    assert za._state["paused"]
    assert not root.exists()
    assert _row(old["id"]) == ("saved", rel)
    assert za.local_path(sent["id"]) is None
    os.rename(off, root)  # the share comes back
    za.run_round()
    assert za._state["paused"] == ""
    assert _row(old["id"]) == ("saved", rel)
    assert za.local_path(old["id"]).read_bytes() == JPEG


def test_c1_store_sent_on_an_offline_root_creates_nothing_and_does_not_raise(monkeypatch):
    import os

    old = add_msg(msg_id="old")
    za.store_bytes(old["id"], JPEG)
    root = za.archive_root()
    os.rename(root, root.with_name("gone"))
    sent = _sent()
    za.store_sent(sent["id"], b"PK\x03\x04xlsx", "KH_DOI_XE.xlsx")
    monkeypatch.setattr(za, "LOCK_WAIT", 0.01)
    za._io_lock.acquire()
    try:
        t = za.store_sent(sent["id"], b"PK\x03\x04xlsx", "KH_DOI_XE.xlsx")  # busy: spool path
    finally:
        za._io_lock.release()
    if t:
        t.join(5)
    assert not root.exists()


def test_c1_startup_check_refuses_a_mass_reset():
    ids = []
    for i in range(8):
        m = add_msg(msg_id=f"m{i}", url=f"https://photo-stal-1.zdn.vn/gr/jpg/a/{i}.jpg",
                    created=f"2026-11-26 13:41:0{i}")
        za.store_bytes(m["id"], JPEG + bytes([i]))
        ids.append(m["id"])
    for mid in ids[:5]:  # 5 of 8 gone: looks like the wrong disk, not files deleted by hand
        za.local_path(mid).unlink()
    assert za.startup_check() == 0
    assert "5/8" in za._state["warning"] and za._state["paused"] == ""
    assert all(_row(mid)[0] == "saved" and _row(mid)[1] for mid in ids)
    assert "5/8" in za.stats()["warning"]


def test_n1_mass_missing_warns_but_keeps_archiving_new_files(monkeypatch):
    ids, rels = [], []
    for i in range(10):
        m = add_msg(msg_id=f"m{i}", url=f"https://photo-stal-1.zdn.vn/gr/jpg/a/{i}.jpg",
                    created=f"2026-11-26 13:41:0{i}")
        rels.append(za.store_bytes(m["id"], JPEG + bytes([i])))
        ids.append(m["id"])
    for mid in ids[:6]:  # the user deleted 6 of 10 photos by hand
        za.local_path(mid).unlink()
    fresh = add_msg(msg_id="fresh", url="https://photo-stal-1.zdn.vn/gr/jpg/a/fresh.jpg")
    monkeypatch.setattr(za, "_fetch", fake_fetch({fresh["media_url"]: (200, JPEG + b"fresh")}))
    monkeypatch.setattr(za, "GAP_SECONDS", 0)
    za.run_round()
    assert za._state["paused"] == ""
    assert "6/10" in za._state["warning"] and "6/10" in za.stats()["warning"]
    assert za._state["checked"] is True
    assert [_row(mid) for mid in ids] == [("saved", rel) for rel in rels]  # nothing erased
    za.run_round()
    assert za.local_path(fresh["id"]).read_bytes() == JPEG + b"fresh"
    assert [_row(mid) for mid in ids] == [("saved", rel) for rel in rels]


def test_m2_requeued_rows_still_protect_an_offline_root():
    import os

    m = add_msg(msg_id="old")
    za.store_bytes(m["id"], JPEG)
    za.local_path(m["id"]).unlink()
    assert za.startup_check() == 1  # the only row is now pending, its rel_path kept
    root = za.archive_root()
    os.rename(root, root.with_name("gone"))
    other = add_msg(msg_id="new", url="https://photo-stal-1.zdn.vn/gr/jpg/a/n.jpg")
    with pytest.raises(OSError):
        za.store_bytes(other["id"], JPEG + b"n")
    assert za.root_problem()
    assert not root.exists()


def test_m3_restored_file_is_saved_again_without_download(monkeypatch):
    m = add_msg()
    rel = za.store_bytes(m["id"], JPEG)
    path = za.local_path(m["id"])
    path.rename(path.with_name("aside.jpg"))
    assert za.startup_check() == 1
    path.with_name("aside.jpg").rename(path)  # the user puts it back
    monkeypatch.setattr(za, "_fetch", fake_fetch({}))
    assert za.process_one(m["id"]) == "saved"
    assert za._fetch.calls == []
    assert _row(m["id"]) == ("saved", rel)
    assert za.local_path(m["id"]).read_bytes() == JPEG


def test_m3_expired_row_with_its_file_back_is_saved_on_retry(monkeypatch):
    m = add_msg()
    rel = za.store_bytes(m["id"], JPEG)
    za._set(m["id"], status="expired", error="Zalo đã xoá tệp này")  # rel_path kept
    assert za.retry_failed() == 1
    monkeypatch.setattr(za, "_fetch", fake_fetch({}))
    assert za.process_one(m["id"]) == "saved"
    assert za._fetch.calls == [] and _row(m["id"]) == ("saved", rel)


def test_m3_kept_path_with_different_content_is_downloaded_again(monkeypatch):
    m = add_msg()
    za.store_bytes(m["id"], JPEG)
    path = za.local_path(m["id"])
    za._set(m["id"], status="pending")
    path.write_bytes(b"someone edited it")
    monkeypatch.setattr(za, "_fetch", fake_fetch({m["media_url"]: (200, JPEG)}))
    assert za.process_one(m["id"]) == "saved"
    assert za._fetch.calls == [m["media_url"]]
    assert path.read_bytes() == b"someone edited it"  # never overwritten
    assert za.local_path(m["id"]).read_bytes() == JPEG


def test_c1_requeued_row_keeps_its_path_until_saved_again(monkeypatch):
    m = add_msg()
    rel = za.store_bytes(m["id"], JPEG)
    za.local_path(m["id"]).unlink()
    assert za.startup_check() == 1
    assert _row(m["id"]) == ("pending", rel)
    assert za.local_path(m["id"]) is None
    monkeypatch.setattr(za, "_fetch", fake_fetch({m["media_url"]: (200, JPEG + b"new")}))
    assert za.process_one(m["id"]) == "saved"
    assert _row(m["id"]) == ("saved", rel)
    assert za.local_path(m["id"]).read_bytes() == JPEG + b"new"


def test_c1_startup_check_holds_the_io_lock(monkeypatch):
    m = add_msg()
    za.store_bytes(m["id"], JPEG)
    seen = []
    real = za._set

    def spy(*a, **k):
        seen.append(za._io_lock.locked())
        return real(*a, **k)

    monkeypatch.setattr(za, "_set", spy)
    za.local_path(m["id"]).unlink()
    za.startup_check()
    assert seen == [True]


def test_open_root_does_not_recreate_an_offline_root(monkeypatch):
    import os

    m = add_msg()
    za.store_bytes(m["id"], JPEG)
    root = za.archive_root()
    os.rename(root, root.with_name("gone"))
    opened = []
    monkeypatch.setattr(za, "_open_path", lambda path: opened.append(path))
    res = client.post("/api/v1/zalo/archive/open")
    assert res.status_code == 500 and res.json()["detail"]
    assert opened == [] and not root.exists()


def test_i1_move_copies_through_a_short_temp_name_in_incoming(monkeypatch, tmp_path):
    import re
    import shutil

    m = add_msg()
    za.store_bytes(m["id"], JPEG)
    new_root = tmp_path / "KhoNgan"
    temps = []
    real = shutil.copy2

    def spy(src, dst, *a, **k):
        temps.append(Path(dst))
        return real(src, dst, *a, **k)

    monkeypatch.setattr(za.shutil, "copy2", spy)
    za.move_files(za.archive_root(), new_root)
    assert len(temps) == 1
    assert temps[0].parent == new_root / za.INCOMING
    assert re.fullmatch(r"[0-9a-f]{32}\.part", temps[0].name)
    assert not temps[0].exists()
    assert za.local_path(m["id"]).read_bytes() == JPEG


def test_i1_start_move_rejects_a_root_too_deep_for_windows(tmp_path):
    m = add_msg()
    rel = za.store_bytes(m["id"], JPEG)
    deep = tmp_path / ("d" * max(1, 259 - len(str(tmp_path)) - 1 - len(rel)))
    assert len(str(deep / rel)) >= 259
    with pytest.raises(ValueError, match=str(len(str(deep / rel)))):
        za.start_move(str(deep))
    assert not deep.exists()
    assert za._state["move"] is None


def test_i3_sweep_scans_only_new_messages_until_the_periodic_full_rescan():
    a = add_msg(msg_id="a", url="https://photo-stal-1.zdn.vn/gr/jpg/a/a.jpg")
    old = add_msg(msg_id="old", url="")  # its link arrives late, after a newer file was swept
    b = add_msg(msg_id="b", url="https://photo-stal-1.zdn.vn/gr/jpg/a/b.jpg")
    assert za.sweep() == 2
    assert za._state["sweep_mark"] == b["id"]
    with db.get_connection() as conn:
        conn.execute("UPDATE zalo_messages SET media_url = 'https://photo-stal-1.zdn.vn/gr/jpg/a/o.jpg' WHERE id = ?;",
                     (old["id"],))
    assert za.sweep() == 0  # below the mark: a normal round does not rescan the whole table
    c = add_msg(msg_id="c", url="https://photo-stal-1.zdn.vn/gr/jpg/a/c.jpg")
    assert za.sweep() == 1 and c["id"] in za.due(10)
    za._state["full_sweep_at"] = None  # 30 minutes later
    assert za.sweep() == 1
    assert old["id"] in za.due(10)
    assert a["id"] in za.due(10)


def test_i3_normal_sweep_filters_on_the_mark(monkeypatch):
    add_msg(msg_id="a", url="https://photo-stal-1.zdn.vn/gr/jpg/a/a.jpg")
    za.sweep()
    sqls = []
    real = db.get_connection

    class Spy:
        def __init__(self):
            self.cm = real()

        def __enter__(self):
            conn = self.cm.__enter__()
            conn.set_trace_callback(sqls.append)
            return conn

        def __exit__(self, *a):
            return self.cm.__exit__(*a)

    monkeypatch.setattr(db, "get_connection", Spy)
    za.sweep()
    insert = [s for s in sqls if "INSERT OR IGNORE INTO zalo_media_archive" in s]
    assert insert and "m.id >" in insert[0]


class _SlowResp:
    def __init__(self):
        self.status_code, self.closed = 200, False

    def iter_content(self, n):
        for _ in range(1000):
            yield JPEG

    def close(self):
        self.closed = True


def test_i4_download_past_the_deadline_fails_with_backoff(monkeypatch):
    m = add_msg()
    clock = [1000.0]

    def tick():
        clock[0] += 60  # every chunk takes a minute
        return clock[0]

    monkeypatch.setattr(za, "_clock", tick)
    resp = _SlowResp()
    monkeypatch.setattr(za, "_fetch", lambda url: (200, za._Stream(resp), ""))
    za.sweep()
    assert za.process_one(m["id"]) == "failed"
    with db.get_connection() as conn:
        attempts, next_try, err = conn.execute(
            "SELECT attempts, next_try_at, error FROM zalo_media_archive WHERE message_id = ?;", (m["id"],)
        ).fetchone()
    assert attempts == 1 and next_try > za.now_vn_str()
    assert resp.closed and not za._io_lock.locked()
    assert not list((za.archive_root() / za.INCOMING).glob("*.part"))


def test_i4_stream_raises_timeout_after_the_deadline(monkeypatch):
    clock = [0.0]
    monkeypatch.setattr(za, "_clock", lambda: clock[0])
    s = za._Stream(_SlowResp())
    it = iter(s)
    next(it)
    clock[0] = za.DOWNLOAD_DEADLINE + 1
    with pytest.raises(requests.exceptions.Timeout):
        next(it)


def test_lifespan_wakes_the_archive(monkeypatch):
    import backend.app.main as main

    calls = []

    async def no_sync():
        return None

    monkeypatch.setattr(main, "restore_auto_sync", no_sync)
    for name in ("register_log_retention_job", "register_reminder_job", "register_auto_import_job",
                 "shutdown_scheduler"):
        monkeypatch.setattr(main, name, lambda: None)
    monkeypatch.setattr(main.bridge, "stop", lambda: None)
    monkeypatch.setattr(main.lan_server, "stop", lambda: None)
    monkeypatch.setattr(za, "wake", lambda: calls.append(1))
    with TestClient(app):
        pass
    assert calls == [1]


def test_booking_scan_reads_the_archived_copy_instead_of_downloading(monkeypatch):
    from backend.app.services import zalo_booking

    m = add_msg()
    za.store_bytes(m["id"], b"just some text, not a booking")
    with db.get_connection() as conn:
        conn.execute(
            "INSERT INTO zalo_booking_scans (message_id, account_uid, thread_id, local_path, status, created_at, updated_at)"
            " VALUES (?, 'u1', 't1', '', 'downloading', '', '');",
            (m["id"],),
        )
    monkeypatch.setattr(zalo_booking, "_download", lambda url: (_ for _ in ()).throw(AssertionError("downloaded")))
    zalo_booking.process(m["id"])
    scan = zalo_booking.get_scan(m["id"])
    assert scan["local_path"] == str(za.local_path(m["id"]))
    assert scan["sha256"] == hashlib.sha256(b"just some text, not a booking").hexdigest()


def test_worker_skips_a_file_the_import_saved_meanwhile(monkeypatch):
    m = add_msg(msg_id="race1")
    za.sweep()
    fetch = fake_fetch({m["media_url"]: (200, JPEG + b"from-zalo")})

    def fetch_then_import(url):
        # the Zalo PC import stores this message's file while the worker is downloading
        za.store_bytes(m["id"], JPEG + b"from-pc")
        return fetch(url)

    monkeypatch.setattr(za, "_fetch", fetch_then_import)
    assert za.process_one(m["id"]) == "saved"
    assert za.local_path(m["id"]).read_bytes() == JPEG + b"from-pc"
    files = [p for p in za.archive_root().rglob("*") if p.is_file() and ".incoming" not in p.parts]
    assert len(files) == 1


def test_worker_failure_never_overwrites_a_saved_row(monkeypatch):
    gone = add_msg(url="https://photo-stal-1.zdn.vn/gr/jpg/a/gone.jpg", msg_id="g2")
    flaky = add_msg(url="https://photo-stal-1.zdn.vn/gr/jpg/a/flaky.jpg", msg_id="f2")
    za.sweep()
    fetch = fake_fetch({flaky["media_url"]: (500, b"")})

    def fetch_then_import(url):
        mid = gone["id"] if url == gone["media_url"] else flaky["id"]
        za.store_bytes(mid, JPEG + url.encode())
        return fetch(url)

    monkeypatch.setattr(za, "_fetch", fetch_then_import)
    assert za.process_one(gone["id"]) == "saved"
    assert za.process_one(flaky["id"]) == "saved"
    with db.get_connection() as conn:
        rows = conn.execute("SELECT status, error FROM zalo_media_archive WHERE message_id IN (?, ?);",
                            (gone["id"], flaky["id"])).fetchall()
    assert rows == [("saved", ""), ("saved", "")]


# ---- Loose files (unmatched Zalo PC documents) -------------------------------------------------
LOOSE_DIR = "Zalo PC - chưa rõ chat/2026-01"
LOOSE_PDF = b"%PDF-1.3 loose doc"


def _loose_rows():
    with db.get_connection() as conn:
        return conn.execute("SELECT rel_path, sha256, size FROM zalo_archive_loose;").fetchall()


def test_store_loose_records_one_row_per_file():
    rel = za.store_loose(LOOSE_DIR, "a.pdf", LOOSE_PDF)
    assert za.store_loose(LOOSE_DIR, "a.pdf", LOOSE_PDF) == rel  # same bytes reuse the file
    assert [tuple(r) for r in _loose_rows()] == [(rel, hashlib.sha256(LOOSE_PDF).hexdigest(), len(LOOSE_PDF))]


def test_move_carries_loose_files_and_removes_the_old_copy(tmp_path):
    m = add_msg()
    za.store_bytes(m["id"], JPEG)
    rel = za.store_loose(LOOSE_DIR, "a.pdf", LOOSE_PDF)
    old_root = za.archive_root()
    new_root = tmp_path / "KhoLoose"
    za.move_files(old_root, new_root)
    assert za.archive_root() == new_root
    assert (new_root / rel).read_bytes() == LOOSE_PDF
    assert not (old_root / rel).exists()


def test_move_refuses_a_different_file_at_a_loose_path(tmp_path):
    rel = za.store_loose(LOOSE_DIR, "a.pdf", LOOSE_PDF)
    old_root = za.archive_root()
    new_root = tmp_path / "KhoLoose2"
    (new_root / rel).parent.mkdir(parents=True)
    (new_root / rel).write_bytes(b"someone else's pdf")
    with pytest.raises(OSError):
        za.move_files(old_root, new_root)
    assert za.archive_root() == old_root
    assert (old_root / rel).read_bytes() == LOOSE_PDF


def test_move_refuses_when_a_loose_file_is_missing(tmp_path):
    m = add_msg()
    za.store_bytes(m["id"], JPEG)
    rel = za.store_loose(LOOSE_DIR, "a.pdf", LOOSE_PDF)
    old_root = za.archive_root()
    (old_root / rel).unlink()
    with pytest.raises(OSError, match="thiếu 1 tệp") as err:
        za.move_files(old_root, tmp_path / "KhoLoose3")
    assert rel in str(err.value) and "…" not in str(err.value)
    assert za.archive_root() == old_root
    assert za.local_path(m["id"]).read_bytes() == JPEG


def test_stats_include_loose_bytes():
    m = add_msg()
    za.store_bytes(m["id"], JPEG)
    za.store_loose(LOOSE_DIR, "a.pdf", LOOSE_PDF)
    s = za.stats()
    assert s["saved_bytes"] == len(JPEG) + len(LOOSE_PDF)
    assert s["counts"]["saved"] == 1 and s["loose_files"] == 1


def test_has_saved_with_only_a_loose_file():
    assert za._has_saved() is False
    za.store_loose(LOOSE_DIR, "a.pdf", LOOSE_PDF)
    assert za._has_saved() is True


def test_longest_path_counts_loose_files(tmp_path):
    rel = za.store_loose(LOOSE_DIR, "a" * 100 + ".pdf", LOOSE_PDF)
    assert za._longest_path_under(tmp_path) == len(str(tmp_path / rel))


def test_move_refusal_names_at_most_three_missing_files(tmp_path):
    rels = [za.store_loose(LOOSE_DIR, f"{i}.pdf", LOOSE_PDF + bytes([i])) for i in range(4)]
    old_root = za.archive_root()
    for rel in rels:
        (old_root / rel).unlink()
    with pytest.raises(OSError, match="thiếu 4 tệp") as err:
        za.move_files(old_root, tmp_path / "KhoLoose4")
    msg = str(err.value)
    assert sum(rel in msg for rel in rels) == 3 and "…" in msg
    assert za.archive_root() == old_root
