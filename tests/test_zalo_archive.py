import hashlib
from pathlib import Path

import pytest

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
