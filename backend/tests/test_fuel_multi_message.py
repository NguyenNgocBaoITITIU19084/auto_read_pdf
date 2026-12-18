"""One fuel report sent over several messages, and tickets whose litres differ from what was pumped (full tank).

Rule under test (core/fuel.py, _report_context): messages of the same person in the same chat, each no more than
REPORT_GAP_MINUTES (15) after the one before, are one report unless a figure says otherwise (another plate, ticket
code, pumped litres or ODO). A run of photos is assembled QUIET_MINUTES (2) after its last photo, so the later
batches below arrive after the first one is already a row: they must complete it, not make a second row."""
import pytest

from backend.app.services import fuel_photos as fp
from test_fuel_photos import PHOTOS, _send, assigned, client  # noqa: F401  (fixtures)

PUMP_190 = "NG SỐ 1311.00\nLÍT 190.00\nƠN GIÁ L 6900"


@pytest.fixture(autouse=True)
def more_photos(monkeypatch):
    monkeypatch.setitem(PHOTOS, "pump190", (PUMP_190, None))
    monkeypatch.setitem(PHOTOS, "plateB", ("TRA-SAS 51C-123.45", None))
    monkeypatch.setitem(PHOTOS, "pumpB", ("NG SỐ 1380.00\nLÍT 200.00\nƠN GIÁ L 6900", None))


def _items(c, query=""):
    return c.get(f"/api/v1/fuel/entries{query}").json()["items"]


def _batch(c, kinds, start, sender="Mạnh Hùng", assemble_at=None):
    """Sends photos one minute apart from `start` ('HH:MM' on 2026-12-16), reads them, and assembles."""
    h, m = map(int, start.split(":"))
    ids = []
    for i, kind in enumerate(kinds):
        ids.append(_send(c, kind, f"2026-12-16 {h + (m + i) // 60:02d}:{(m + i) % 60:02d}:00", sender=sender))
    fp.drain()
    if assemble_at:
        fp.assemble_ready(now=f"2026-12-16 {assemble_at}:00")
    return ids


# --- photos split over several messages (chat without roles) -----------------------------------------------------
@pytest.mark.parametrize("split", [
    (("ticket", "plate"), ("pump", "dash")),                 # 2 + 2
    (("ticket", "plate", "pump"), ("dash",)),                # 3 + 1, the last batch has no plate
    (("pump",), ("plate",), ("ticket", "dash")),             # 1 + 1 + 2
    (("dash", "pump"), ("ticket", "plate")),                 # no plate or ticket in the first batch
])
def test_one_report_in_several_batches_is_one_row(client, split):
    ids, minute = [], 0
    for batch in split:
        ids += _batch(client, batch, f"09:{50 + minute:02d}")
        minute += len(batch) + 3                              # 3-4 minutes between batches: longer than QUIET
        fp.assemble_ready(now=f"2026-12-16 {9 + (50 + minute) // 60:02d}:{(50 + minute) % 60:02d}:00")
    fp.assemble_ready(now="2026-12-16 11:00:00")
    [row] = _items(client)
    assert sorted(row["evidence"]) == sorted(ids)
    assert (row["truck"], row["liters"], row["ticket_no"], row["odo"]) == ("50E-760.04", 400.0, "FLM000043044", 54381)


def test_batches_more_than_15_minutes_apart_are_not_joined(client):
    _batch(client, ("ticket", "plate", "pump"), "09:00", assemble_at="09:10")
    _batch(client, ("dash",), "09:30", assemble_at="09:40")
    assert len(_items(client)) == 2


def test_two_trucks_back_to_back_stay_two_rows(client):
    a = _batch(client, ("ticket", "plate", "pump"), "09:50", assemble_at="09:56")
    b = _batch(client, ("plateB", "pumpB"), "10:00", assemble_at="10:05")       # another plate
    rows = sorted(_items(client), key=lambda r: r["id"])
    assert [(r["truck"], r["liters"], sorted(r["evidence"])) for r in rows] == [
        ("50E-760.04", 400.0, sorted(a)), ("51C-123.45", 200.0, sorted(b))]


def test_the_next_trucks_pump_with_the_same_litres_does_not_join(client):
    # tickets are round numbers: truck B's pump can read 400 like truck A's; a second pump display is the next fill
    a = _batch(client, ("ticket", "plate", "pump"), "09:50", assemble_at="09:56")
    b = _batch(client, ("pump",), "10:00", assemble_at="10:05")
    b += _batch(client, ("plateB",), "10:07", assemble_at="10:12")
    rows = sorted(_items(client), key=lambda r: r["id"])
    assert [sorted(r["evidence"]) for r in rows] == [sorted(a), sorted(b)]
    assert rows[1]["plate"] == "51C-123.45" and rows[1]["liters"] == 400.0


@pytest.mark.parametrize("chat", ["em gửi đầy đủ ảnh rồi", "xe đầy hàng", "bãi đầy rồi", "ok anh"])
def test_everyday_chat_after_the_photos_does_not_mark_the_tank_full(client, chat):
    _batch(client, ("ticket", "plate", "pump190"), "09:50", assemble_at="09:56")
    mid = _send(client, chat, "2026-12-16 09:58:00", kind="text")
    [row] = _items(client)
    assert not row["full_tank"] and "liters_mismatch" in row["warnings"] and mid not in row["evidence"]


def test_a_chat_line_between_batches_does_not_break_the_report(client):
    ids = _batch(client, ("ticket", "plate"), "09:50", assemble_at="09:55")
    chat = _send(client, "mạng yếu quá", "2026-12-16 09:56:00", kind="text")
    ids += _batch(client, ("pump", "dash"), "10:05", assemble_at="10:20")
    [row] = _items(client)
    assert set(row["evidence"]) == set(ids) and chat not in row["evidence"]


# --- text split over several messages -----------------------------------------------------------------------------
def test_a_report_cut_in_two_lines_is_one_row(client):
    a = _send(client, "Xe 50E-760.04 phiếu 300 l", "2026-12-16 09:50:00", kind="text")
    b = _send(client, "đổ 190 đầy", "2026-12-16 09:51:30", kind="text")
    [row] = _items(client)
    assert row["evidence"] == [a, b]
    assert (row["liters"], row["ticket_liters"], row["full_tank"], row["liters_diff"]) == (190.0, 300.0, True, -110.0)
    assert "liters_mismatch" not in row["warnings"]


def test_second_line_adds_to_a_typed_report(client):
    a = _send(client, "Xe 50E-760.04 đổ 400 lít", "2026-12-16 09:50:00", kind="text")
    b = _send(client, "ODO 54381", "2026-12-16 09:52:00", kind="text")
    [row] = _items(client)
    assert row["evidence"] == [a, b] and row["odo"] == 54381


def test_lines_far_apart_are_separate(client):
    _send(client, "Xe 50E-760.04 phiếu 300 l", "2026-12-16 09:00:00", kind="text")
    _send(client, "đổ 190 đầy", "2026-12-16 09:40:00", kind="text")
    assert _items(client) == []


# --- text with photos ---------------------------------------------------------------------------------------------
def test_text_sent_while_the_photos_are_read_joins_their_row(client):
    ids = _batch(client, ("ticket", "plate", "pump190"), "09:50")
    note = _send(client, "phiếu 400 l, đổ 190 đầy", "2026-12-16 09:53:00", kind="text")
    fp.drain()
    fp.assemble_ready(now="2026-12-16 10:00:00")
    [row] = _items(client)
    assert set(row["evidence"]) == {*ids, note}
    assert (row["liters"], row["ticket_liters"], row["full_tank"]) == (190.0, 400.0, True)
    assert "liters_mismatch" not in row["warnings"]


def test_one_word_note_after_the_photos_marks_the_tank_full(client):
    ids = _batch(client, ("ticket", "plate", "pump190"), "09:50", assemble_at="09:56")
    [row] = _items(client)
    assert (row["liters"], row["ticket_liters"]) == (190.0, 400.0) and "liters_mismatch" in row["warnings"]
    note = _send(client, "đầy", "2026-12-16 09:58:00", kind="text")
    [row] = _items(client)
    assert row["full_tank"] and note in row["evidence"] and "liters_mismatch" not in row["warnings"]
    assert set(ids) <= set(row["evidence"])


def test_text_before_the_photos_and_photos_complete_it(client):
    note = _send(client, "Xe 50E-760.04 đổ 400 lít", "2026-12-16 09:45:00", kind="text")
    ids = _batch(client, ("ticket", "pump", "dash"), "09:50", assemble_at="10:00")
    [row] = _items(client)
    assert set(row["evidence"]) == {note, *ids} and row["odo"] == 54381


def test_pumping_more_than_the_ticket_is_flagged_even_when_full(client):
    _send(client, "Xe 50E-760.04 phiếu 300 l đổ 320 đầy", "2026-12-16 09:50:00", kind="text")
    [row] = _items(client)
    assert row["full_tank"] and "liters_mismatch" in row["warnings"]


def test_ticket_and_pumped_litres_differ_without_full_is_flagged(client):
    _send(client, "Xe 50E-760.04 phiếu 300 l đổ 190 l", "2026-12-16 09:50:00", kind="text")
    [row] = _items(client)
    assert not row["full_tank"] and "liters_mismatch" in row["warnings"]
    # the reviewer ticks "đầy bình"
    res = client.put(f"/api/v1/fuel/entries/{row['id']}", json={"full_tank": True})
    assert res.is_success and res.json()["full_tank"] and "liters_mismatch" not in res.json()["warnings"]


def test_manual_entry_keeps_both_figures_and_stats_use_pumped(client):
    body = {"fuel_at": "2026-12-16 09:00", "liters": "190", "ticket_liters": "300", "full_tank": True,
            "plate": "50E-760.04", "odo": 1000}
    row = client.post("/api/v1/fuel/entries", json=body).json()
    assert (row["liters"], row["ticket_liters"], row["full_tank"]) == (190.0, 300.0, True)
    assert client.get("/api/v1/fuel/stats").json()["total"]["liters"] == 190.0
    assert client.post("/api/v1/fuel/entries", json=dict(body, ticket_liters="0")).status_code == 400


# --- groups with roles: the guard's report ------------------------------------------------------------------------
def _pump190(monkeypatch):
    original = fp._local_ocr
    monkeypatch.setattr(fp, "_local_ocr", lambda payload: PUMP_190 if payload.endswith(b"|pump190") else original(payload))


def test_guard_report_split_2_plus_2_is_one_row(assigned):
    a = _batch(assigned, ("plate", "dash"), "11:10", sender="bv", assemble_at="11:15")
    b = _batch(assigned, ("pump", "ticket"), "11:20", sender="bv", assemble_at="11:30")
    [row] = _items(assigned)
    assert set(row["evidence"]) == {*a, *b} and row["reconciliation"]["state"] == "matched"


def test_guard_full_tank_can_be_approved_and_counts_pumped_litres(assigned, monkeypatch):
    _pump190(monkeypatch)
    ids = _batch(assigned, ("plate", "dash", "pump190", "ticket"), "11:10", sender="bv", assemble_at="11:16")
    [row] = _items(assigned)
    assert row["reconciliation"]["state"] == "review"           # 400 on the ticket, 190 at the pump, nothing said
    url = f"/api/v1/fuel/entries/{row['id']}/status"
    assert assigned.post(url, json={"status": "confirmed"}).status_code == 400
    note = _send(assigned, "phiếu 400 l, đổ 190 đầy", "2026-12-16 11:18:00", kind="text", sender="bv")
    [row] = _items(assigned)
    assert set(row["evidence"]) == {*ids, note}
    assert row["reconciliation"]["state"] == "matched" and row["full_tank"]
    assert (row["liters"], row["ticket_liters"], row["liters_diff"]) == (190.0, 400.0, -210.0)
    assert assigned.post(url, json={"status": "confirmed"}).is_success
    [row] = _items(assigned)
    assert (row["status"], row["liters"], row["ticket_liters"]) == ("confirmed", 190.0, 400.0)
    assert assigned.get("/api/v1/fuel/stats").json()["total"]["liters"] == 190.0


def test_reviewer_ticks_full_tank_and_approves_in_one_step(assigned, monkeypatch):
    _pump190(monkeypatch)
    _batch(assigned, ("plate", "dash", "pump190", "ticket"), "11:10", sender="bv", assemble_at="11:16")
    [row] = _items(assigned)
    res = assigned.put(f"/api/v1/fuel/entries/{row['id']}?approve=true", json={"full_tank": True, "note": ""})
    assert res.is_success, res.text
    assert (res.json()["status"], res.json()["liters"], res.json()["full_tank"]) == ("confirmed", 190.0, True)
    assert assigned.get("/api/v1/fuel/stats").json()["total"]["liters"] == 190.0


def test_guard_resends_the_same_photo_and_sends_the_next_trucks_pump(assigned):
    ids = _batch(assigned, ("plate", "dash", "pump", "ticket"), "11:10", sender="bv", assemble_at="11:16")
    again = _batch(assigned, ("pump",), "11:20", sender="bv", assemble_at="11:25")   # the same picture again
    [row] = _items(assigned)
    assert set(row["evidence"]) == {*ids, *again}


def test_dispatcher_ticket_300_and_guard_full_at_190_meet_on_one_row(assigned, monkeypatch):
    _pump190(monkeypatch)
    _batch(assigned, ("ticket",), "09:00", sender="dd", assemble_at="09:05")
    _batch(assigned, ("plate", "dash", "pump190"), "11:10", sender="bv", assemble_at="11:16")
    _send(assigned, "đổ 190 đầy", "2026-12-16 11:17:00", kind="text", sender="bv")
    [row] = _items(assigned)
    assert row["full_tank"] and row["ticket_liters"] == 400.0 and row["liters"] == 190.0
