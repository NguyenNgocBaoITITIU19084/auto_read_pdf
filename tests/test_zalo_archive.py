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
