"""The Cont tab looks containers up without saving them (save=false) and stores the ones the user adds."""
from fastapi.testclient import TestClient

from backend.app.api import containers as containers_api
from backend.app.core import database as db
from backend.app.main import app

ROW = {"SITE": "CTL", "CONTAINERNO": "TEMU7654321", "EVENT_TIME": "2027-01-01 08:00", "EVENT_TYPE": "GATE IN"}


def test_lookup_without_save_then_add(monkeypatch):
    monkeypatch.setattr(containers_api, "search_containers", lambda *a, **k: [dict(ROW)])
    col = db.create_collection("Lookup popup")
    client = TestClient(app)

    res = client.post("/api/v1/containers/search",
                      json={"collection_id": col, "site_id": "CTL", "container_nos": "TEMU7654321", "save": False}).json()
    assert res["count"] == 1 and res["saved"] is False
    assert res["items"][0]["CONTAINERNO"] == "TEMU7654321"
    assert db.get_containers(col) == []

    saved = client.post("/api/v1/containers/save", json={"collection_id": col, "items": res["items"] + [{"NOTE": "x"}]}).json()
    assert saved == {"status": "success", "saved": 1}
    assert [c["containerno"] for c in db.get_containers(col)] == ["TEMU7654321"]


def test_lookup_saves_by_default(monkeypatch):
    monkeypatch.setattr(containers_api, "search_containers", lambda *a, **k: [dict(ROW)])
    col = db.create_collection("Lookup default")
    res = TestClient(app).post("/api/v1/containers/search",
                               json={"collection_id": col, "site_id": "CTL", "container_nos": "TEMU7654321"}).json()
    assert res["saved"] is True
    assert [c["containerno"] for c in db.get_containers(col)] == ["TEMU7654321"]
