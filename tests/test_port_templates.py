"""Bookings → port container-registration sheets (Cát Lái, CLGN): one row per container, booking fields only."""
import io
import time

import pytest
from fastapi.testclient import TestClient
from openpyxl import load_workbook

from backend.app.core import database as db
from backend.app.main import app
from backend.app.services.port_templates import (
    PORT_TEMPLATES, TEMPLATE_DIR, booking_rows, container_count, container_weight, export_port_template,
    size_from_equipment, size_from_iso, split_vessel,
)


@pytest.fixture(autouse=True)
def _db():
    db.init_db()


BK1 = {"Booking No": "279591958", "Carrier": "MAERSK", "Vessel": "MAERSK ALTAIR 645E", "Equipment Type": "40'HC",
       "Port of Discharging": "LOS ANGELES", "Place of Delivery": "LA", "T/S Port": "", "Q'ty": "2"}
BK2 = {"Booking No": "339IVN0121044", "Carrier": "MSC", "Vessel": "MSC MONICA III HR642R (EC2)",
       "Port of Discharging": "", "Place of Delivery": "VALPARAISO", "T/S Port": "BUSAN", "Q'ty": "1"}


def _ws(buf):
    return load_workbook(io.BytesIO(buf.getvalue())).active


@pytest.mark.parametrize("text,expected", [
    ("MAERSK ALTAIR 645E", ("MAERSK ALTAIR", "645E")),
    ("WAN HAI 286 S115", ("WAN HAI 286", "S115")),
    ("MSC MONICA III HR642R (EC2)", ("MSC MONICA III", "HR642R")),
    ("EVER WORLD 1763-015S", ("EVER WORLD", "1763-015S")),
    ("ARCHER", ("ARCHER", "")),
    ("", ("", "")),
])
def test_split_vessel(text, expected):
    assert split_vessel(text) == expected


def test_container_count():
    assert container_count("3") == 3
    assert container_count("") == 1
    assert container_count("abc") == 1
    assert container_count("5 x 40HC") == 5
    assert container_count("99999") == 200


def test_shipped_templates_have_no_sample_rows():
    for spec in PORT_TEMPLATES.values():
        ws = load_workbook(TEMPLATE_DIR / spec["file"]).active
        assert ws.max_row == 1
        assert ws["A1"].value == "STT" and ws["I1"].value == "SO_CONT"


def test_cat_lai_one_row_per_container_goods_in_extra_columns():
    ws = _ws(export_port_template("cat_lai", [BK1, BK2], goods="GENCOM", owner="HÙNG 0963052618"))
    assert ws.max_row == 4
    assert [ws[f"A{r}"].value for r in (2, 3, 4)] == ["1", "2", "3"]
    assert [ws[f"D{r}"].value for r in (2, 3, 4)] == ["279591958", "279591958", "339IVN0121044"]
    assert (ws["B2"].value, ws["C2"].value, ws["E2"].value, ws["F2"].value, ws["H2"].value, ws["X2"].value) == \
        ("HBCX", "MAERSK", "MAERSK ALTAIR", "645E", "LOS ANGELES", "1")
    # POD missing → place of delivery; T/S port filled
    assert (ws["G4"].value, ws["H4"].value) == ("BUSAN", "VALPARAISO")
    assert (ws["AE2"].value, ws["AF2"].value) == ("GENCOM", "HÙNG 0963052618")
    # CTL: P/Q/R stay empty; no ePort containers → only the size (from the booking's type)
    assert (ws["K2"].value, ws["K4"].value) == ("4500", None)
    for col in ("P", "Q", "R", "I", "J", "L", "M", "O"):
        assert ws[f"{col}2"].value is None
    assert ws["I2"].number_format == "@"
    assert ws["A1"].comment is None and ws["B1"].comment is not None  # header notes kept


def test_clgn_goods_and_owner_in_p_and_r():
    ws = _ws(export_port_template("clgn_hbcx", [BK1], goods="GENCOM", owner="HÙNG"))
    assert ws.max_row == 3
    assert (ws["P2"].value, ws["R2"].value) == ("GENCOM", "HÙNG")
    assert ws["AE1"].value is None


@pytest.mark.parametrize("iso,code", [("45G1", "4500"), ("22G0", "2200"), ("42G1", "4200"), ("45R1", "4532"),
                                      ("22U1", "2251"), (" 22t6 ", "2270"), ("", ""), ("XX", ""), ("45Q1", "")])
def test_size_from_iso(iso, code):
    assert size_from_iso(iso) == code


@pytest.mark.parametrize("equipment,code", [("40'HC", "4500"), ("40HC", "4500"), ("20'GP", "2200"), ("20'DRY ST", "2200"),
                                            ("40'GP", "4200"), ("40RH", "4532"), ("20'RF", "2232"), ("45HC", "L500"),
                                            ("", ""), ("MIX", "")])
def test_size_from_equipment(equipment, code):
    assert size_from_equipment(equipment) == code


def test_container_weight():
    assert container_weight({"certified_weight": 23.5, "gross": 20}) == ("23.5", True)
    assert container_weight({"certified_weight": 0.0, "gross": 23.87}) == ("23.87", False)
    assert container_weight({"gross": 23870}) == ("23.87", False)
    assert container_weight({"gross": None}) == ("", False)


def test_eport_containers_fill_the_first_rows():
    found = [{"containerno": "msmu3497896", "item_seal_no": "FX44992051", "iso": "22G1", "gross": 2.5},
             {"containerno": "MSDU2440035", "item_seal_no": "", "iso": "", "certified_weight": 7.5}]
    rows = booking_rows({**BK1, "Q'ty": "3"}, containers=found)
    assert [(r.get("SO_CONT", ""), r["KICH_CO"]) for r in rows] == \
        [("MSMU3497896", "2200"), ("MSDU2440035", "4500"), ("", "4500")]
    assert (rows[0]["SO_SEAL"], rows[0]["TRONG_LUONG"], rows[0]["VGM"]) == ("FX44992051", "2.5", "")
    assert (rows[1]["TRONG_LUONG"], rows[1]["VGM"]) == ("7.5", "Y")
    # more containers than Q'ty: every container gets a row
    assert len(booking_rows({**BK1, "Q'ty": "1"}, containers=found)) == 2


def test_unknown_template_rejected():
    with pytest.raises(ValueError):
        export_port_template("nope", [BK1])


def test_api_exports_in_requested_order():
    client = TestClient(app)
    col = db.create_collection(f"port tpl {time.time_ns()}")
    a = db.insert_booking(col, BK1)
    b = db.insert_booking(col, BK2)
    assert {"id": "cat_lai", "label": "Cát Lái (CTL)"} in client.get("/api/v1/bookings/port-templates").json()
    with db.get_connection() as conn:   # ePort found one of BK1's containers
        conn.execute("INSERT INTO containers (collection_id, containerno, event_time, event_type, iso, gross, "
                     "item_seal_no, bill_book) VALUES (?, 'MRSU9362183', '2026-12-15 10:00', 'INGATE', '45G1', "
                     "6.26, 'ML-VN1783452', ' 279591958 ')", (col,))

    res = client.post("/api/v1/bookings/export-port-template", json={"template": "clgn_hbcx", "ids": [b, a]})
    assert res.status_code == 200
    ws = _ws(io.BytesIO(res.content))
    assert [ws[f"D{r}"].value for r in (2, 3, 4)] == ["339IVN0121044", "279591958", "279591958"]
    assert [(ws[f"I{r}"].value, ws[f"J{r}"].value, ws[f"K{r}"].value, ws[f"L{r}"].value) for r in (3, 4)] == \
        [("MRSU9362183", "ML-VN1783452", "4500", "6.26"), (None, None, "4500", None)]
    assert "CLGN_HBCX_" in res.headers["content-disposition"]

    named = client.post("/api/v1/bookings/export-port-template",
                        json={"template": "cat_lai", "ids": [a], "filename": "Cát Lái 16-12"})
    assert "C%C3%A1t%20L%C3%A1i%2016-12.xlsx" in named.headers["content-disposition"]

    prev = client.post("/api/v1/bookings/port-template-preview?limit=2",
                       json={"template": "cat_lai", "ids": [b, a], "goods": "GENCOM"}).json()
    assert prev["total"] == 3 and len(prev["rows"]) == 2
    assert prev["headers"][0] == "STT" and prev["headers"][30] == "MA_HANG_HOA" and len(prev["headers"]) == 34
    assert prev["rows"][0][3] == "339IVN0121044" and prev["rows"][0][30] == "GENCOM" and prev["rows"][1][0] == "2"

    assert client.post("/api/v1/bookings/export-port-template", json={"template": "x", "ids": [a]}).status_code == 400
    assert client.post("/api/v1/bookings/export-port-template", json={"template": "cat_lai", "ids": []}).status_code == 400
