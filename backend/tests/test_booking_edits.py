"""Manual edits ("sửa tay") of bookings read from a file, counted per carrier and field (core/booking_edits.py)."""
import pytest
from fastapi.testclient import TestClient

from backend.app.core import database as db
from backend.app.main import app


@pytest.fixture()
def client(fresh_db):
    return TestClient(app)


@pytest.fixture()
def col(fresh_db):
    return db.create_collection("edits")


def _read(col, no, carrier="CMA", pdf="bk.pdf", **extra):
    return db.insert_booking(col, {"Booking No": no, "Carrier": carrier, "Tên file PDF": pdf, "Vessel": "EVER OATH",
                                   "Port Cargo Cut-off": "21/12/2026 10:00", **extra})


def _put(c, booking_id, **fields):
    r = c.put(f"/api/v1/bookings/{booking_id}", json={"booking": fields})
    assert r.status_code == 200, r.text


def _stats(c, col=None):
    return c.get("/api/v1/bookings/edit-stats", params={"collection_id": col} if col else {}).json()


def test_counts_changed_fields_per_carrier(client, col):
    a, b = _read(col, "A1"), _read(col, "B1")
    _read(col, "W1", carrier="WAN HAI")
    _put(client, a, **{"Vessel": "EVER OATH 2", "Q'ty": "2"})
    _put(client, a, **{"Vessel": "EVER OATH 3"})            # the same field again: still one booking
    _put(client, b, **{"Port Cargo Cut-off": "22/12/2026 10:00"})
    s = _stats(client, col)
    assert (s["read"], s["edited"]) == (3, 2)
    assert s["fields"] == [{"field": "Vessel", "bookings": 1}, {"field": "Port Cargo Cut-off", "bookings": 1},
                           {"field": "Q'ty", "bookings": 1}]
    cma = s["carriers"][0]
    assert (cma["carrier"], cma["read"], cma["edited"]) == ("CMA", 2, 2)
    assert cma["fields"] == {"Vessel": 1, "Q'ty": 1, "Port Cargo Cut-off": 1}
    assert s["carriers"][1] == {"carrier": "WAN HAI", "read": 1, "edited": 0, "fields": {}}
    assert s["since"]


def test_an_unchanged_save_note_and_status_log_nothing(client, col):
    a = _read(col, "A1")
    _put(client, a, **{"Booking No": "A1", "Vessel": " EVER  OATH ", "Carrier": "CMA", "Ghi chú": "gọi lại"})
    db.set_booking_status([a], "done")
    assert _stats(client, col)["edited"] == 0


def test_typed_bookings_and_automatic_updates_are_not_counted(client, col):
    typed = _read(col, "T1", pdf="")
    _put(client, typed, Vessel="OTHER")
    a = _read(col, "A1")
    db.update_booking(a, {"Vessel": "CHANGED BY IMPORT"})   # not the user's form
    s = _stats(client, col)
    assert (s["read"], s["edited"]) == (1, 0)


def test_bookings_added_before_counting_began_are_left_out(client, col):
    a = _read(col, "OLD")
    db.set_system_setting("booking_edits_since", "2999-01-01 00:00:00")
    _put(client, a, Vessel="X")
    assert _stats(client, col) == {"since": "2999-01-01 00:00:00", "read": 0, "edited": 0, "fields": [], "carriers": []}
