"""Adding a Zalo message in no row yet to a fuel row by hand: POST /fuel/entries/{id}/evidence/{message_id}
(core/fuel.py, attach_message), and the list "Thêm ảnh từ chat" offers (GET /fuel/entries/{id}/candidates).

The messages attached below are sent while the chat is not watched, so nothing reads them on its own."""
from backend.app.services import fuel_photos as fp
from test_fuel_photos import _chat_statuses, _send, client  # noqa: F401  (fixtures)


def _items(c):
    return c.get("/api/v1/fuel/entries").json()["items"]


def _row(c, entry_id):
    return next(r for r in _items(c) if r["id"] == entry_id)


def _attach(c, entry_id, message_id):
    return c.post(f"/api/v1/fuel/entries/{entry_id}/evidence/{message_id}")


def _photo_row(c, kinds=("ticket", "plate", "pump")):
    """A row read from photos sent 09:50.. in the watched chat; the chat is then turned off."""
    ids = [_send(c, kind, f"2026-12-16 09:{50 + i}:00") for i, kind in enumerate(kinds)]
    fp.drain()
    fp.assemble_ready(now="2026-12-16 10:00:00")
    [row] = _items(c)
    assert sorted(row["evidence"]) == sorted(ids)
    c.post("/api/v1/fuel/watch/guard", json={"watch": False})
    return row


def test_a_photo_is_read_into_the_row_it_is_attached_to(client):
    row = _photo_row(client)
    assert row["odo"] is None
    dash = _send(client, "dash", "2026-12-16 10:40:00")           # 40 minutes later: no run would join it
    res = _attach(client, row["id"], dash)
    assert res.status_code == 200 and res.json() == {"status": "attached", "entry_id": row["id"], "reading": True}
    fp.drain()
    after = _row(client, row["id"])
    assert dash in after["evidence"] and after["odo"] == 54381
    assert (after["liters"], after["ticket_no"], after["truck"]) == (400.0, "FLM000043044", "50E-760.04")
    # the automatic reader never makes a second row of it
    fp.assemble_ready(now="2026-12-16 12:00:00")
    assert len(_items(client)) == 1
    assert _chat_statuses(client)[dash] == "added"


def test_a_typed_line_gives_the_litres_pumped(client):
    row = _photo_row(client, ("ticket", "plate"))                  # ticket for 400 L, no pump photo
    assert row["liters"] == 400.0
    note = _send(client, "đổ 190 đầy bình", "2026-12-16 11:30:00", kind="text")
    assert _attach(client, row["id"], note).json()["reading"] is False
    after = _row(client, row["id"])
    assert (after["liters"], after["ticket_liters"], after["full_tank"]) == (190.0, 400.0, True)
    assert note in after["evidence"]


def test_a_text_without_figures_is_kept_as_proof_only(client):
    row = _photo_row(client)
    note = _send(client, "xe vào bãi rồi anh", "2026-12-16 10:20:00", kind="text")
    assert _attach(client, row["id"], note).status_code == 200
    after = _row(client, row["id"])
    assert note in after["evidence"] and (after["liters"], after["ticket_no"]) == (400.0, "FLM000043044")


def test_attaching_twice_changes_nothing(client):
    row = _photo_row(client)
    note = _send(client, "đổ 400 lít", "2026-12-16 10:20:00", kind="text")
    assert _attach(client, row["id"], note).json()["status"] == "attached"
    assert _attach(client, row["id"], note).json() == {"status": "exists", "entry_id": row["id"], "reading": False}
    assert _row(client, row["id"])["evidence"].count(note) == 1


def test_a_message_of_another_row_is_refused(client):
    row = _photo_row(client)
    other = client.post("/api/v1/fuel/entries", json={"plate": "50E-760.04", "liters": 100, "fuel_at": "2026-12-16 15:00"}).json()
    res = _attach(client, other["id"], row["evidence"][0])
    assert res.status_code == 409 and f"#{row['id']}" in res.json()["detail"]
    assert row["evidence"][0] not in _row(client, other["id"])["evidence"]


def test_a_photo_the_reader_is_still_assembling_is_refused(client):
    row = _photo_row(client)
    client.post("/api/v1/fuel/watch/guard", json={"watch": True})
    dash = _send(client, "dash", "2026-12-16 11:00:00")
    fp.drain()                                                     # read, not yet assembled (quiet time not over)
    res = _attach(client, row["id"], dash)
    assert res.status_code == 409
    assert dash not in _row(client, row["id"])["evidence"]


def test_unknown_message_row_or_kind_is_refused(client):
    row = _photo_row(client)
    assert _attach(client, row["id"], 999999).status_code == 404
    assert _attach(client, 999999, row["evidence"][0]).status_code == 404
    sticker = client.post("/api/v1/zalo/messages/incoming", json={
        "thread_id": "guard", "thread_type": "group", "display_name": "Bảo vệ", "sender_id": "x", "sender_name": "x",
        "msg_type": "sticker", "created_at": "2026-12-16 10:10:00", "msg_id": "st-1", "content": ""}).json()["message"]["id"]
    assert _attach(client, row["id"], sticker).status_code == 400


def test_an_approved_row_only_gains_proof(client):
    entry = client.post("/api/v1/fuel/entries", json={
        "plate": "50E-760.04", "liters": 250, "odo": 54000, "ticket_no": "TAY-1", "fuel_at": "2026-12-16 10:00"}).json()
    assert client.post(f"/api/v1/fuel/entries/{entry['id']}/status", json={"status": "confirmed"}).status_code == 200
    client.post("/api/v1/fuel/watch/guard", json={"watch": False})
    note = _send(client, "Xe 50E-760.04 đổ 120 lít", "2026-12-16 10:05:00", kind="text")
    ticket = _send(client, "ticket", "2026-12-16 10:06:00")
    assert _attach(client, entry["id"], note).status_code == 200
    assert _attach(client, entry["id"], ticket).status_code == 200
    before = client.get("/api/v1/fuel/entries?view=confirmed").json()["totals"]
    fp.drain()
    after = _row(client, entry["id"])
    assert after["status"] == "confirmed"
    # still counted in the reports, never sent back for review
    confirmed = client.get("/api/v1/fuel/entries?view=confirmed").json()
    assert entry["id"] in [r["id"] for r in confirmed["items"]] and confirmed["totals"] == before
    assert entry["id"] not in [r["id"] for r in client.get("/api/v1/fuel/entries?view=review").json()["items"]]
    from backend.app.core import fuel
    assert entry["id"] not in fuel.notify_reviews()
    assert (after["liters"], after["odo"], after["ticket_no"]) == (250.0, 54000, "TAY-1")
    assert {note, ticket} <= set(after["evidence"])


def test_a_photo_keeps_what_a_typed_report_gave(client):
    client.post("/api/v1/fuel/watch/guard", json={"watch": False})
    typed = _send(client, "Xe 50E-760.04 phiếu 300 l, đổ 190 đầy", "2026-12-16 10:00:00", kind="text")
    res = client.post(f"/api/v1/fuel/messages/{typed}/read").json()
    assert res["status"] == "added"
    plate = _send(client, "plate", "2026-12-16 10:30:00")
    ticket = _send(client, "ticket", "2026-12-16 10:31:00")       # the ticket photo says 400 L
    _attach(client, res["entry_id"], plate)
    _attach(client, res["entry_id"], ticket)
    fp.drain()
    after = _row(client, res["entry_id"])
    assert (after["liters"], after["full_tank"], after["truck"]) == (190.0, True, "50E-760.04")
    assert after["ticket_no"] == "FLM000043044"                    # a blank the photo could fill


def test_candidates_are_the_unattached_messages_near_the_fill(client):
    row = _photo_row(client)
    near = _send(client, "dash", "2026-12-16 10:10:00")
    far_text = _send(client, "đổ 400 lít", "2026-12-16 12:00:00", kind="text")
    _send(client, "dash", "2026-12-17 09:00:00")                   # the next day: out of the window
    got = client.get(f"/api/v1/fuel/entries/{row['id']}/candidates").json()
    ids = [m["id"] for m in got]
    assert ids[0] == near and far_text in ids                     # nearest first
    assert not set(row["evidence"]) & set(ids)                     # the row's own photos are not offered
    assert all(m["msg_type"] in ("image", "text") for m in got)
    _attach(client, row["id"], near)
    assert near not in [m["id"] for m in client.get(f"/api/v1/fuel/entries/{row['id']}/candidates").json()]
