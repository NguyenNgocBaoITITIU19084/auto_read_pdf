"""Fuel report photos: OCR text read by rules, and a run of photos assembled into fills (fuel_photo_parser.py).

The texts mimic what local OCR gives for the photos the gate guard sent on 2026-12-16."""
from backend.app.services.fuel_photo_parser import assemble, describe, read_photo_text, useful

# "TẠO PHIẾU THÀNH CÔNG" screenshot, OCR reading label / value pairs
TICKET_PAIRS = """Cây xăng *
TẠO PHIẾU THÀNH CÔNG
Mã phiếu FLM000043044
Ngày tạo phiếu 16/12/2026 lúc 09:52
Cây xăng CÂY DẦU TRASAS
Nhiên liệu DẦU DO 0.5%
Số xe 50E-760.04
Số lượng 400 Lít
Đóng Chỉnh sửa
Chứng từ *"""

# the same kind of screen, OCR listing every label first and every value after
TICKET_COLUMNS = """TẠO PHIẾU THÀNH CÔNG
Mã phiếu
Ngày tạo phiếu
Cây xăng
Nhiên liệu
Số xe
Số lượng
FLM000043040
16/12/2026 lúc 05:53
CÂY DẦU TRASAS
DẦU DO 0.5%
50E-751 14
300 Lít
Đóng
Chỉnh sửa"""

FORM = """CÂY DẦU TRASAS
Nhiên liệu *
DẦU DO 0.5%
Số xe *
51C43129
Nhập số lượng *
50
Nhập số KM hiện tại *
446,086
Chứng từ *"""

PLATE = "TRA-SAS\n50E-760.04"
PLATE_STACKED = "51C-43129\n51C\n431.29"
PUMP = "NG SỐ 2760.00\nLÍT 400.00\nƠN GIÁ L 5400"
DASH = "Fuel Cons.\n---L/100km\nTRIP 4336.6km\nODO 54381km"


def test_ticket_screen_label_pairs():
    r = read_photo_text(TICKET_PAIRS)
    assert (r["kind"], r["ticket_no"], r["plate"], r["liters"], r["at"]) == (
        "ticket", "FLM000043044", "50E-760.04", 400.0, "2026-12-16 09:52:00")


def test_ticket_screen_columns():
    r = read_photo_text(TICKET_COLUMNS)
    assert (r["kind"], r["ticket_no"], r["plate"], r["liters"], r["at"]) == (
        "ticket", "FLM000043040", "50E-751 14", 300.0, "2026-12-16 05:53:00")


def test_km_form():
    r = read_photo_text(FORM)
    assert (r["kind"], r["plate"], r["liters"], r["odo"]) == ("form", "51C43129", 50.0, 446086)


def test_plate_pump_dashboard():
    assert (read_photo_text(PLATE)["kind"], read_photo_text(PLATE)["plate"]) == ("plate", "50E-760.04")
    assert read_photo_text(PLATE_STACKED)["plate"] == "51C-43129"
    pump = read_photo_text(PUMP)
    assert (pump["kind"], pump["liters"]) == ("pump", 400.0)
    dash = read_photo_text(DASH)
    assert (dash["kind"], dash["odo"]) == ("odometer", 54381)


def test_unreadable_photo_is_not_useful():
    assert not useful(read_photo_text(""))
    assert not useful(read_photo_text("16 thg 12, 2026"))
    assert useful(read_photo_text(PLATE))


def _p(i, text, at="2026-12-16 09:55:00"):
    return {"message_id": i, "created_at": at, "read": read_photo_text(text)}


def test_run_of_photos_for_three_trucks():
    """The run the guard sent: photos of three trucks mixed together, in this order."""
    run = [
        _p(1, PUMP),                                   # 400 litres -> 50E-760.04 (same litres as its ticket)
        _p(2, TICKET_PAIRS),
        _p(3, PLATE),
        _p(4, "ODO 54381km"),                          # right after 50E-760.04's plate
        _p(5, "NG SỐ 7620.00\nLÍT 300.00\nƠN GIÁ L 5400"),  # 300 litres -> 50E-751.14
        _p(6, "TRIP 4336.6km ODO 54389km"),            # between 50E-751.14's pump and plate
        _p(7, "TRA-SAS 50E-751.14"),
        _p(8, TICKET_COLUMNS),
        _p(9, "NG SỐ 2700.00\nLÍT 50.00\nƠN GIÁ L 5400"),   # 50 litres -> 51C-431.29 (its form says 50)
        _p(10, PLATE_STACKED),
        _p(11, FORM),
    ]
    fills = {f["plate"]: f for f in assemble(run)}
    a = fills["50E-760.04"]
    assert (a["ticket_no"], a["liters"], a["odo"], a["fuel_at"], a["anchor"]) == (
        "FLM000043044", 400.0, 54381, "2026-12-16 09:52:00", 2)
    assert sorted(a["evidence"]) == [1, 2, 3, 4]
    b = next(f for p, f in fills.items() if p.replace(" ", "").replace(".", "").endswith("75114"))
    assert (b["ticket_no"], b["liters"], b["odo"], b["anchor"]) == ("FLM000043040", 300.0, 54389, 8)
    assert sorted(b["evidence"]) == [5, 6, 7, 8]
    c = next(f for p, f in fills.items() if p.replace("-", "").replace(".", "").startswith("51C43129"))
    assert (c["ticket_no"], c["liters"], c["odo"]) == ("", 50.0, 446086)
    assert sorted(c["evidence"]) == [9, 10, 11]
    assert "Ảnh phiếu: FLM000043044" in describe(a["parts"])


def test_run_without_any_plate_is_one_fill():
    fills = assemble([_p(1, PUMP), _p(2, DASH)])
    assert len(fills) == 1 and fills[0]["plate"] == "" and fills[0]["liters"] == 400.0 and fills[0]["odo"] == 54381


# the rigid trucks' fuel app (2026-12-16, xe tải 51C43129): its form carries the ticket code with a dash
TRUCK_FORM = """Thông tin đổ dầu
Mã phiếu: CD-2612183
Ngày lập phiếu: 16/12/2026 lúc
Cây xăng *
CÂY DẦU TRASAS
Nhiên liệu *
DẦU DO 0.5%
Số xe *
51C43129
Nhập số lượng *
50
Nhập số KM hiện tại *
446,086
Chứng từ *
Đóng
Lưu"""


def test_truck_form_gives_its_dashed_ticket_code():
    r = read_photo_text(TRUCK_FORM)
    assert (r["kind"], r["ticket_no"], r["plate"], r["liters"], r["odo"]) == (
        "form", "CD-2612183", "51C43129", 50.0, 446086)


def test_dashed_ticket_code_on_a_ticket_screen():
    r = read_photo_text("TẠO PHIẾU THÀNH CÔNG\nMã phiếu CD-2612183\nSố xe 51C-431.29\nSố lượng 50 Lít")
    assert (r["kind"], r["ticket_no"], r["liters"]) == ("ticket", "CD-2612183", 50.0)


def test_ticket_key_ignores_how_it_was_typed():
    from backend.app.services.fuel_photo_parser import ticket_key
    assert ticket_key("cd 2612183") == ticket_key("CD-2612183") == "CD2612183"


def test_dashboard_ocr_equals_sign_does_not_turn_trip_into_odometer():
    read = read_photo_text("TRIP 2411.6km\nODO = 35741km")
    assert read["kind"] == "odometer"
    assert read["odo"] == 35741
