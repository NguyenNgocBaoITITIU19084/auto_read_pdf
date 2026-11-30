import pytest

from backend.app.core import database as db
from backend.app.services import zalo_booking as zb
from backend.app.services import zalo_archive as za


@pytest.fixture
def zdb(tmp_path, monkeypatch):
    monkeypatch.setenv("DB_PATH", str(tmp_path / "rescan.db"))
    db.init_db()
    monkeypatch.setattr(za, "wake", lambda: None)
    queued = []
    monkeypatch.setattr(zb, "_queue", type("Q", (), {"put": lambda self, item: queued.append(item)})())
    monkeypatch.setattr(zb, "_ensure_worker", lambda: None)
    with db.get_connection() as conn:
        conn.execute("INSERT OR REPLACE INTO zalo_sessions (id, uid, status, updated_at) VALUES (1, 'me', 'connected', '');")
        conn.execute("INSERT INTO zalo_conversations (account_uid, thread_id, display_name, updated_at) VALUES ('me','t1','x','');")
        cur = conn.execute(
            "INSERT INTO zalo_messages (account_uid, msg_id, thread_id, direction, msg_type, content, media_url, created_at)"
            " VALUES ('me', 'm1', 't1', 'in', 'file', 'BK123.pdf', 'https://f.zdn.vn/BK123.pdf', '2026-01-01 10:00:00');")
        mid = cur.lastrowid
    return mid, queued


def _set_status(mid, status):
    with db.get_connection() as conn:
        conn.execute(
            "INSERT OR REPLACE INTO zalo_booking_scans (message_id, account_uid, thread_id, file_name, kind, status,"
            " created_at, updated_at) VALUES (?, 'me', 't1', 'BK123.pdf', 'pdf', ?, '', '');", (mid, status))


@pytest.mark.parametrize("status", [zb.DISMISSED, zb.DUPLICATE, zb.NOT_BOOKING, zb.ERROR])
def test_a_click_reads_a_dismissed_or_duplicate_file_again(zdb, status):
    mid, queued = zdb
    _set_status(mid, status)
    res = zb.scan_now(mid)
    assert res["status"] == zb.DOWNLOADING
    assert queued == [(mid, True)]


@pytest.mark.parametrize("status", [zb.SAVED, zb.PENDING_REVIEW, zb.SCANNING])
def test_saved_pending_or_running_scans_are_not_restarted(zdb, status):
    mid, queued = zdb
    _set_status(mid, status)
    assert zb.scan_now(mid)["status"] == status
    assert queued == []
