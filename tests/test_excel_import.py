"""Excel import: reading cells and headers, preview (writes nothing), commit through the forms' own rules, for every
tab (booking, vessel schedules, containers, tractors, trucks, drivers, trailers)."""
import io
from datetime import date, datetime, timedelta

import pytest
from openpyxl import Workbook

from backend.app.core import database as db
from backend.app.core import fleet, fleet_trailers
from backend.app.services import excel_import as ei
from backend.app.services.excel_import_specs import SPECS
from backend.app.services.exporter import export_columns_to_excel


@pytest.fixture(autouse=True)
def _fresh(tmp_path, monkeypatch):
    monkeypatch.setenv("DB_PATH", str(tmp_path / "import.db"))
    db.init_db()


def xlsx(*rows) -> bytes:
    wb = Workbook()
    ws = wb.active
    for row in rows:
        ws.append(list(row))
    out = io.BytesIO()
    wb.save(out)
    return out.getvalue()


def run(tab, content, mode="skip", collection_id=None):
    """Preview, then commit every previewed row (what the modal does)."""
    pv = ei.preview(tab, content, mode, collection_id)
    rows = [{"row_no": r["row_no"], "data": r["data"]} for r in pv["rows"]]
    return pv, ei.commit(tab, rows, mode, collection_id)


def future(days=200):
    return (date.today() + timedelta(days=days))


# --- cells and headers -----------------------------------------------------------------------------------------
def test_cells_are_read_the_way_the_app_stores_them():
    cols = {c.key: c for c in SPECS["fleet_driver"][0]}
    assert ei.normalize_cell(cols["phone"], 912345678.0) == "0912345678"
    assert ei.normalize_cell(cols["phone"], "0912 345 678") == "0912 345 678"
    assert ei.normalize_cell(cols["id_number"], 79123456789) == "079123456789"
    assert ei.normalize_cell(cols["license_expiry"], datetime(2027, 3, 15)) == "2027-03-15"
    assert ei.normalize_cell(cols["license_expiry"], "15/03/2027") == "2027-03-15"
    assert ei.normalize_cell(cols["note"], "null") == ""
    assert ei.normalize_cell(cols["status"], "nghi phep") == "leave"
    assert ei.normalize_cell(cols["status"], "Đã nghỉ việc") == "left"
    with pytest.raises(ei.CellError):
        ei.normalize_cell(cols["status"], "Đi chơi")

    booking = {c.key: c for c in SPECS["booking"][0]}
    assert ei.normalize_cell(booking["ETD"], datetime(2026, 12, 20)) == "20/12/2026"
    assert ei.normalize_cell(booking["Port Cargo Cut-off"], datetime(2026, 12, 18, 10, 0)) == "18/12/2026 10:00"
    assert ei.normalize_cell(booking["Q'ty"], 2.0) == "2"

    vessel = {c.key: c for c in SPECS["vessel"][0]}
    assert ei.normalize_cell(vessel["site_id"], "Cát Lái (CTL)") == "CTL"
    assert ei.normalize_cell(vessel["site_id"], "cat lai") == "CTL"
    assert ei.normalize_cell(vessel["closing_time"], datetime(2026, 10, 15, 13, 0)) == "13:00 15/10/2026"

    cont = {c.key: c for c in SPECS["container"][0]}
    assert ei.normalize_cell(cont["containerno"], "mscu 123456-6") == "MSCU1234566"
    assert ei.normalize_cell(cont["gross"], "12,5") == 12.5
    assert ei.normalize_cell(cont["gross"], "12.345,6") == 12345.6
    assert ei.normalize_cell(cont["event_time"], "08/10/2026 09:51") == "2026-10-08 09:51:00"
    with pytest.raises(ei.CellError):
        ei.normalize_cell(cont["gross"], "nặng")


def test_no_label_points_at_two_columns_of_one_tab():
    for tab, (cols, ignored, _) in SPECS.items():
        owner = {}
        for col in cols:
            for name in (col.key, *col.labels):
                assert owner.setdefault(ei.fold(name), col.key) == col.key, (tab, name)


def test_header_row_under_a_title_and_unknown_columns():
    content = xlsx(["DANH SÁCH TÀI XẾ"], [], ["STT", "Họ tên", "SĐT", "Màu áo"], [1, "Nguyễn Văn A", 912345678, "xanh"])
    parsed = ei.parse("fleet_driver", content)
    assert parsed.header_row == 3
    assert parsed.rows == [(4, {"name": "Nguyễn Văn A", "phone": "0912345678"}, [])]
    assert any("Màu áo" in w for w in parsed.warnings)
    assert {c["header"]: c["status"] for c in parsed.columns}["STT"] == "ignored"


def test_file_level_errors():
    with pytest.raises(ei.ImportFileError, match="xls"):
        ei.parse("fleet_driver", b"\xd0\xcf\x11\xe0" + b"0" * 100)
    with pytest.raises(ei.ImportFileError, match="xlsx"):
        ei.parse("fleet_driver", b"plate,status\n")
    with pytest.raises(ei.ImportFileError, match="bắt buộc"):
        ei.parse("fleet_driver", xlsx(["SĐT", "CCCD"], ["0912345678", "079123456789"]))
    with pytest.raises(ei.ImportFileError, match="Số Booking hoặc Tên tàu"):
        ei.parse("booking", xlsx(["Hãng tàu", "Ghi chú"], ["ONE", "x"]))
    with pytest.raises(ei.ImportFileError, match="bộ sưu tập"):
        ei.preview("booking", xlsx(["Số Booking"], ["BK1"]), "skip", None)


def test_headers_renamed_by_an_export_template_are_understood():
    db.create_export_template("fleet_driver", "Mẫu HR", [
        {"key": "name", "header": "Lái xe", "color": None, "fill": "header"},
        {"key": "phone", "header": "Di động", "color": None, "fill": "header"}])
    parsed = ei.parse("fleet_driver", xlsx(["Lái xe", "Di động"], ["Trần B", "0988000111"]))
    assert parsed.rows[0][1] == {"name": "Trần B", "phone": "0988000111"}


# --- fleet -----------------------------------------------------------------------------------------------------
def test_tractors_preview_writes_nothing_then_commit_creates_and_hitches():
    content = xlsx(["Biển số", "Moóc", "Hạn đăng kiểm", "Trạng thái", "Ghi chú"],
                   ["51C-123.45", "51R-001.11", future().strftime("%d/%m/%Y"), "Sẵn sàng", "xe mới"],
                   ["51C-999.99", None, "null", None, None])
    pv = ei.preview("fleet_vehicle", content)
    assert pv["counts"] == {"new": 2, "update": 0, "skip": 0, "error": 0}
    assert fleet.list_vehicles() == []
    _, res = run("fleet_vehicle", content)
    assert res == {"created": 2, "updated": 0, "skipped": 0, "errors": []}
    trucks = {v["plate"]: v for v in fleet.list_vehicles()}
    assert trucks["51C-123.45"]["trailer_plate"] == "51R-001.11"
    assert trucks["51C-123.45"]["registration_expiry"] == future().isoformat()
    assert trucks["51C-123.45"]["category"] == "tractor"
    assert [t["plate"] for t in fleet_trailers.list_trailers()] == ["51R-001.11"]


def test_existing_plates_skip_update_or_overwrite():
    fleet.create_vehicle({"plate": "51C-123.45", "vehicle_type": "Hino", "note": "cũ"})
    content = xlsx(["Xe", "Loại xe", "Ghi chú"], ["51c 12345", None, "mới"])
    pv, res = run("fleet_vehicle", content, "skip")
    assert pv["rows"][0]["status"] == "skip" and res["skipped"] == 1
    _, res = run("fleet_vehicle", content, "update")
    assert res["updated"] == 1
    truck = fleet.list_vehicles()[0]
    assert (truck["vehicle_type"], truck["note"]) == ("Hino", "mới")      # blank cell kept the stored value
    _, res = run("fleet_vehicle", content, "overwrite")
    assert fleet.list_vehicles()[0]["vehicle_type"] == ""                  # overwrite clears it


def test_vehicle_rows_that_cannot_go_in_are_reported_not_raised():
    gone = fleet.create_vehicle({"plate": "51C-000.01"})
    fleet.delete_vehicle(gone)
    fleet.create_vehicle({"plate": "51D-000.02", "category": "truck"})
    content = xlsx(["Biển số", "Hạn bảo hiểm"],
                   ["51C-000.01", None], ["51D-000.02", None], ["51C-777.77", "31/02/2027"],
                   ["51C-888.88", None], ["51C-888.88", None])
    pv, res = run("fleet_vehicle", content)
    errors = {r["row_no"]: " ".join(r["errors"]) for r in pv["rows"] if r["status"] == "error"}
    assert "thùng rác" in errors[2]
    assert "Xe tải" in errors[3]
    assert "ngày không hợp lệ (31/02/2027), nhập dạng DD/MM/YYYY" in errors[4]
    assert "Trùng với dòng 5" in errors[6]
    assert res["created"] == 1 and len(res["errors"]) == 4


def test_trucks_tab_creates_trucks_and_expired_papers_start_not_ready():
    content = xlsx(["Biển số", "Loại thùng", "Khối lượng toàn bộ (kg)", "Hạn đăng kiểm"],
                   ["51D-111.11", "Thùng kín", 7500, datetime(2020, 1, 1)])
    _, res = run("fleet_truck", content)
    assert res["created"] == 1
    truck = fleet.list_vehicles()[0]
    assert (truck["category"], truck["body_type"], truck["gross_weight"]) == ("truck", "Thùng kín", 7500)
    assert truck["status"] == "not_ready"


def test_drivers_matched_by_phone_and_cccd_clash_is_a_row_error():
    fleet.create_driver({"name": "Lê C", "phone": "0912345678"})
    fleet.create_driver({"name": "Phạm D", "id_number": "079000000001"})
    fleet.create_driver({"name": "Hồ G", "phone": "0977000000"})
    content = xlsx(["Họ tên", "SĐT", "CCCD", "Hạng bằng", "Hạn bằng lái", "Trạng thái"],
                   ["Lê Văn C", 912345678, None, "fc", future().strftime("%d/%m/%Y"), "Đang làm"],
                   ["Hồ Văn G", "0977000000", "079000000001", "C", None, None],
                   ["Mới F", "0900000009", 79000000002, "C", None, "Nghỉ phép"])
    pv, res = run("fleet_driver", content, "update")
    assert [r["status"] for r in pv["rows"]] == ["update", "error", "new"]
    assert "Phạm D" in pv["rows"][1]["errors"][0]
    assert res["updated"] == 1 and res["created"] == 1
    drivers = {d["name"]: d for d in fleet.list_drivers()}
    assert drivers["Lê Văn C"]["license_class"] == "FC"
    assert drivers["Mới F"]["id_number"] == "079000000002"
    assert drivers["Mới F"]["status"] == "leave"


def test_trailers_import_and_reimport_of_an_export():
    content = xlsx(["Moóc", "Loại moóc", "Số khung", "Năm SX", "Hạn đăng kiểm"],
                   ["51R-222.22", "Sàn 40'", "abc123", 2019, future().strftime("%d/%m/%Y")])
    _, res = run("fleet_trailer", content)
    assert res["created"] == 1
    trailer = fleet_trailers.list_trailers()[0]
    assert (trailer["chassis_no"], trailer["year"]) == ("ABC123", "2019")
    pv, _ = run("fleet_trailer", content)
    assert pv["rows"][0]["status"] == "skip"


# --- booking ---------------------------------------------------------------------------------------------------
def test_bookings_go_into_the_collection_and_an_export_imports_back():
    col = db.create_collection("Import test")
    content = xlsx(["Số Booking", "Hãng tàu", "Tên tàu / Số chuyến", "Ngày tàu chạy (ETD)", "Số lượng", "Trạng thái"],
                   ["bk001", "ONE", "EVER OATH 123E", datetime(2026, 12, 20), 2, "Đã đóng hàng"],
                   ["BK002", "MSC", None, "21/12/2026", "abc", None],
                   [" bk001 ", "ONE", None, None, None, None])
    pv, res = run("booking", content, collection_id=col)
    assert [r["status"] for r in pv["rows"]] == ["new", "error", "error"]
    assert res["created"] == 1
    stored = db.get_bookings(col)
    assert len(stored) == 1
    assert (stored[0]["Booking No"], stored[0]["ETD"], stored[0]["Q'ty"], stored[0]["Trạng thái"]) == \
        ("BK001", "20/12/2026", "2", "stuffed")

    # export with the table's default headers, import into another collection: same data
    keys = ["Booking No", "Carrier", "Vessel", "ETD", "Q'ty", "Ghi chú"]
    labels = {c.key: c.labels[0] for c in SPECS["booking"][0]}
    buf = export_columns_to_excel(stored, [{"key": k, "header": labels[k], "color": None, "fill": "header"} for k in keys])
    other = db.create_collection("Import test 2")
    _, res = run("booking", buf.getvalue(), collection_id=other)
    assert res["created"] == 1
    again = db.get_bookings(other)[0]
    assert all(again[k] == stored[0][k] for k in keys)


def test_existing_booking_updated_and_status_changed():
    col = db.create_collection("Upd")
    db.insert_booking(col, {"Booking No": "BK9", "Carrier": "ONE", "Ghi chú": "giữ"})
    content = xlsx(["Số Booking", "Hãng tàu", "Ghi chú", "Trạng thái"], ["bk9", "HMM", None, "Hoàn tất"])
    _, res = run("booking", content, "update", col)
    assert res["updated"] == 1
    b = db.get_bookings(col)[0]
    assert (b["Carrier"], b["Ghi chú"], b["Trạng thái"]) == ("HMM", "giữ", "done")


# --- vessel schedules / containers -----------------------------------------------------------------------------
def test_vessel_rows_insert_and_update_keeps_blank_cells():
    col = db.create_collection("Tàu")
    content = xlsx(["Mã cảng", "Tên tàu", "Số chuyến", "Hạn đóng máng", "Đại lý"],
                   ["Cát Lái (CTL)", "ever oath", "123e", datetime(2026, 12, 18, 10, 0), "EMC"],
                   ["CTL", "EVER OATH", "123E", None, None])
    pv, res = run("vessel", content, collection_id=col)
    assert [r["status"] for r in pv["rows"]] == ["new", "error"]
    assert res["created"] == 1
    row = db.get_vessel_schedules(col)[0]
    assert (row["site_id"], row["vessel_name"], row["in_out_voyage"], row["closing_time"]) == \
        ("CTL", "EVER OATH", "123E", "10:00 18/12/2026")

    _, res = run("vessel", xlsx(["Mã cảng", "Tên tàu", "Số chuyến", "Đại lý"], ["CTL", "EVER OATH", "123E", "EVG"]),
                 "update", col)
    assert res["updated"] == 1
    rows = db.get_vessel_schedules(col)
    assert len(rows) == 1 and (rows[0]["agent"], rows[0]["closing_time"]) == ("EVG", "10:00 18/12/2026")


def test_containers_insert_with_weights_and_check_digit_warning():
    col = db.create_collection("Cont")
    content = xlsx(["Số Container", "Mã cảng", "Loại tác nghiệp", "Thời gian tác nghiệp", "Trọng lượng hàng (T)"],
                   ["MSCU1234566", "ITC", "ingate", datetime(2026, 10, 8, 9, 51, 4), "23,87"],
                   ["ABCD1234567", "ITC", "UNLOAD", "08/10/2026 10:00", 1],
                   ["MSCU7654321", "ITC", "UNLOAD", None, "nặng"])
    pv, res = run("container", content, collection_id=col)
    assert [r["status"] for r in pv["rows"]] == ["new", "new", "error"]
    assert pv["rows"][1]["warnings"] and not pv["rows"][0]["warnings"]
    assert res["created"] == 2
    rows = {r["containerno"]: r for r in db.get_containers(col)}
    assert rows["MSCU1234566"]["gross"] == 23.87
    assert rows["MSCU1234566"]["event_type"] == "INGATE"
    assert rows["MSCU1234566"]["event_time"] == "2026-10-08 09:51:04"
    pv, _ = run("container", content, collection_id=col)
    assert [r["status"] for r in pv["rows"]][:2] == ["skip", "skip"]


def test_iso6346():
    assert ei.iso6346_ok("CSQU3054383") and ei.iso6346_ok("MSCU1234566")
    assert not ei.iso6346_ok("MSCU1234565") and not ei.iso6346_ok("MSC1234566")


def test_template_has_every_column_and_a_guide():
    from openpyxl import load_workbook
    for tab, (cols, _, _) in SPECS.items():
        wb = load_workbook(ei.template_workbook(tab))
        headers = [c.value for c in wb.worksheets[0][1]]
        assert headers == [c.labels[0] for c in cols]
        assert "Hướng dẫn" in wb.sheetnames
        # the template reads back as an (empty) import
        assert ei.parse(tab, _save(wb)).rows == []


def _save(wb) -> bytes:
    out = io.BytesIO()
    wb.save(out)
    return out.getvalue()


# --- API -------------------------------------------------------------------------------------------------------
def test_api_preview_writes_nothing_commit_writes_and_bad_input_is_400():
    from fastapi.testclient import TestClient
    from backend.app.main import app
    client = TestClient(app)
    content = xlsx(["Biển số", "Ghi chú"], ["51C-123.45", "a"], ["51C-234.56", "b"])
    files = {"file": ("xe.xlsx", content, "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet")}
    r = client.post("/api/v1/import/fleet_vehicle/preview", files=files, data={"mode": "skip"})
    assert r.status_code == 200, r.text
    body = r.json()
    assert body["counts"]["new"] == 2 and fleet.list_vehicles() == []
    rows = [{"row_no": x["row_no"], "data": x["data"]} for x in body["rows"]]
    r = client.post("/api/v1/import/fleet_vehicle/commit", json={"mode": "skip", "rows": rows})
    assert r.json() == {"created": 2, "updated": 0, "skipped": 0, "errors": []}
    assert len(fleet.list_vehicles()) == 2

    assert client.post("/api/v1/import/fleet_history/preview", files=files).status_code == 400
    bad = {"file": ("x.xls", b"\xd0\xcf\x11\xe0" + b"0" * 64, "application/vnd.ms-excel")}
    r = client.post("/api/v1/import/fleet_vehicle/preview", files=bad)
    assert r.status_code == 400 and "xlsx" in r.json()["detail"]
    r = client.post("/api/v1/import/booking/preview", files=files)
    assert r.status_code == 400 and "bộ sưu tập" in r.json()["detail"]

    r = client.get("/api/v1/import/fleet_driver/template")
    assert r.status_code == 200 and r.content[:2] == b"PK"
    assert set(client.get("/api/v1/import/tabs").json()) == set(SPECS)


def test_updating_a_container_keeps_what_the_file_cannot_hold():
    col = db.create_collection("Cont key")
    db.insert_containers(col, [{"containerno": "MSCU1234566", "site_id": "ITC", "event_time": "2026-10-08 09:51:04",
                                "event_type": "INGATE", "item_key": 987654, "bill_book": "BK1", "location": "A1"}])
    content = xlsx(["Số Container", "Thời gian tác nghiệp", "Loại tác nghiệp", "Vị trí bãi", "Số Vận đơn / Booking"],
                   ["MSCU1234566", "2026-10-08 09:51:04", "INGATE", "B2", None])
    for mode in ("update", "overwrite"):
        _, res = run("container", content, mode, col)
        assert res["updated"] == 1
        row = db.get_containers(col)[0]
        assert (row["item_key"], row["location"]) == (987654, "B2"), mode
    # the store never blanks the booking number of an event row (it links the container to its booking)
    assert db.get_containers(col)[0]["bill_book"] == "BK1"


def test_a_fleet_export_from_the_app_imports_back_unchanged():
    """The Xuất Excel button writes dates as DD/MM/YYYY, statuses as labels and blanks as "null" (FleetTab
    vehicleText / driverText, buildExportRows): importing that file again finds every row and changes nothing."""
    exp = future()
    fleet.create_vehicle({"plate": "51C-123.45", "trailer_plate": "51R-001.11", "registration_expiry": exp.isoformat()})
    fleet.create_vehicle({"plate": "51C-234.56"})
    fleet.create_driver({"name": "Lê C", "phone": "0912345678", "license_expiry": exp.isoformat()})
    before = ({v["plate"]: v for v in fleet.list_vehicles()}, {d["name"]: d for d in fleet.list_drivers()})
    labels = {"ready": "Sẵn sàng", "active": "Đang chạy", "not_ready": "Không sẵn sàng"}
    dmy = lambda iso: f"{iso[8:10]}/{iso[5:7]}/{iso[:4]}" if iso else "null"
    vehicles = xlsx(["STT", "Xe", "Trạng thái", "Tài xế", "Giấy tờ", "Moóc", "Loại xe", "Hạn đăng ký", "Hạn đăng kiểm",
                     "Hạn bảo hiểm", "Ghi chú", "Ngày thêm"],
                    *[[i, v["plate"], labels[v["status"]], "null", "Còn hạn", v["trailer_plate"] or "null", "null",
                       dmy(v["ownership_expiry"]), dmy(v["registration_expiry"]), dmy(v["insurance_expiry"]), "null",
                       "08/12/2026 10:00"] for i, v in enumerate(before[0].values(), 1)])
    drivers = xlsx(["STT", "Tài xế", "Trạng thái", "Xe đang lái", "Bằng lái", "SĐT", "CCCD", "Hạn bằng lái", "Ghi chú"],
                   [1, "Lê C", "Đang làm", "null", "Còn hạn", "0912345678", "null", dmy(exp.isoformat()), "null"])
    for tab, content in (("fleet_vehicle", vehicles), ("fleet_driver", drivers)):
        for mode in ("skip", "update"):
            pv, res = run(tab, content, mode)
            assert {r["status"] for r in pv["rows"]} == {mode if mode == "skip" else "update"}, (tab, mode, pv["rows"])
            assert res["errors"] == []
    after = ({v["plate"]: v for v in fleet.list_vehicles()}, {d["name"]: d for d in fleet.list_drivers()})
    strip = lambda rows: {k: {f: x for f, x in r.items() if f not in ("updated_at",)} for k, r in rows.items()}
    assert strip(after[0]) == strip(before[0]) and strip(after[1]) == strip(before[1])


def test_a_new_phone_with_another_drivers_cccd_is_an_error_not_that_driver():
    fleet.create_driver({"name": "Trần B", "phone": "0912000000", "id_number": "079000000001"})
    fleet.create_driver({"name": "Võ K", "id_number": "079000000009"})      # no phone: the CCCD finds them
    content = xlsx(["Họ tên", "SĐT", "CCCD"], ["Người khác", "0999000000", "079000000001"],
                   ["Võ Văn K", "0988000000", "079000000009"])
    pv, res = run("fleet_driver", content, "update")
    assert pv["rows"][0]["status"] == "error" and "Trần B" in pv["rows"][0]["errors"][0]
    assert pv["rows"][1]["status"] == "update" and res["updated"] == 1
    names = {d["name"] for d in fleet.list_drivers()}
    assert names == {"Trần B", "Võ Văn K"}
