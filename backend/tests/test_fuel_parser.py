"""Fuel reports typed in Zalo by the gate guard (services/fuel_parser.py)."""
import pytest

from backend.app.services.fuel_parser import looks_like_fuel_report, parse_fuel_message, parse_liters, parse_odo


@pytest.mark.parametrize("raw,expected", [
    ("200", 200.0), ("185,5", 185.5), ("185.5", 185.5), ("185.50", 185.5), ("1.200", 1200.0),
    ("1 200", 1200.0), ("1.200,5", 1200.5), ("1,200.5", 1200.5), ("1,200,000", 1200000.0),
])
def test_liters_numbers(raw, expected):
    assert parse_liters(raw) == expected


@pytest.mark.parametrize("raw,expected", [
    ("125430", 125430), ("125.430", 125430), ("125,430", 125430), ("125 430", 125430), ("1.025.430", 1025430),
])
def test_odo_numbers(raw, expected):
    assert parse_odo(raw) == expected


def test_one_line_report():
    p = parse_fuel_message("Xe 51C-123.45 đổ 200 lít, phiếu 0123, ODO 125.430")
    assert p == {"liters": 200.0, "ticket_no": "0123", "plate": "51C-123.45", "odo": 125430, "ticket_liters": None,
                 "full_tank": False, "fields": 4}


def test_multi_line_labelled_report():
    p = parse_fuel_message("Số lít đổ thực tế: 185,5\nSố phiếu: PX-0456\nSố xe: 51D12345\nSố KM: 98 765")
    assert p["liters"] == 185.5
    assert p["ticket_no"] == "PX-0456"
    assert p["plate"] == "51D12345"
    assert p["odo"] == 98765


def test_any_order_and_units():
    p = parse_fuel_message("ODO: 230500 km\n60H 789.01\n250L\nPXK 7788")
    assert (p["liters"], p["ticket_no"], p["plate"], p["odo"]) == (250.0, "7788", "60H 789.01", 230500)


def test_numbers_after_unit_like_km():
    p = parse_fuel_message("51C12345 - 150 lít - 120.000 km - phiếu số 12")
    assert (p["liters"], p["odo"], p["ticket_no"], p["plate"]) == (150.0, 120000, "12", "51C12345")


def test_ticket_number_is_not_taken_for_liters():
    p = parse_fuel_message("phiếu 300\nxe 51C12345\nodo 1000")
    assert p["ticket_no"] == "300"
    assert p["liters"] is None


def test_last_digits_plate_kept_for_matching():
    p = parse_fuel_message("Xe 12345 đổ 100 lít odo 5000")
    assert p["plate"] == "12345"
    assert p["liters"] == 100.0


def test_unaccented_typing():
    p = parse_fuel_message("so lit thuc te 210, so phieu 99, bien so 51C 678.90, cong to 45678")
    assert (p["liters"], p["ticket_no"], p["plate"], p["odo"]) == (210.0, "99", "51C 678.90", 45678)


def test_chat_is_not_a_report():
    assert not looks_like_fuel_report(parse_fuel_message("Xe 51C12345 vào cổng lúc 8h"))
    assert not looks_like_fuel_report(parse_fuel_message("anh ơi mai có hàng không"))
    assert looks_like_fuel_report(parse_fuel_message("51C12345 đổ 200 lít"))


def test_ticket_after_an_earlier_word_phieu():
    # the dispatcher's note of 2026-12-16: the first "phiếu" is followed by a word, the code comes later
    from backend.app.services.fuel_parser import parse_fuel_message
    r = parse_fuel_message("như này là xe tải, hình phiếu kèm ODO\nMã phiếu CD-2612183")
    assert (r["ticket_no"], r["odo"], r["liters"]) == ("CD-2612183", None, None)
    assert parse_fuel_message("thông thường điều phối/qly sẽ gửi hình phiếu lên trc (hoặc gửi riêng)")["fields"] == 0


@pytest.mark.parametrize("text,liters,ticket_liters", [
    ("phiếu 300 l, đổ 190 đầy", 190.0, 300.0),
    ("Phiếu 300l đổ 190l đầy bình", 190.0, 300.0),
    ("phieu 300 lit do 190 day", 190.0, 300.0),
    ("phiếu 300, đổ 190 đầy", 190.0, 300.0),          # no unit: a full tank makes 300 the ticket's litres
    ("phiếu cấp 300 đổ được 190 thì đầy", 190.0, 300.0),
    ("số lít trên phiếu: 300, thực tế 190 full", 190.0, 300.0),
])
def test_ticket_litres_and_full_tank(text, liters, ticket_liters):
    p = parse_fuel_message(text)
    assert (p["liters"], p["ticket_liters"], p["full_tank"], p["ticket_no"]) == (liters, ticket_liters, True, "")
    assert looks_like_fuel_report(p)


def test_full_tank_words():
    from backend.app.services.fuel_parser import says_full_tank
    for yes in ("đầy", "Đầy rồi", "đầy bình nhé", "đổ đầy rồi", "190 lít đầy", "do 190 day", "đổ dầu đầy", "190l full"):
        assert says_full_tank(yes), yes
    # everyday chat at the gate: not a full tank
    for no in ("ở đây nhé", "đây anh", "day 2", "em gửi đầy đủ ảnh rồi", "xe đầy hàng", "bãi đầy rồi",
               "xe 50E-760.04 đây", "ODO 54381 đây", "đổ 190 l đầy đủ ảnh", "full hàng rồi"):
        assert not says_full_tank(no), no


def test_a_plain_number_after_phieu_is_still_a_ticket_without_full():
    assert parse_fuel_message("phiếu 300, đổ 190")["ticket_no"] == "300"
    assert parse_fuel_message("Xe 51C-123.45 đổ 200 lít, phiếu 0123")["ticket_no"] == "0123"
