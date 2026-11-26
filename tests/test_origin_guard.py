"""CORS allowlist + origin guard: web pages the user opens must not be able to drive the local backend."""
import pytest
from fastapi.testclient import TestClient

from backend.app.core import origin_guard
from backend.app.main import app

EVIL = "https://evil.example"
# A path no route serves: a blocked request gets 403 from the guard, an allowed one falls through to 404, so the
# tests never trigger a real action.
POST_PATH = "/api/v1/__origin_guard_probe"


@pytest.fixture
def client():
    return TestClient(app)


def test_evil_post_is_rejected(client):
    r = client.post(POST_PATH, json={"path": "x"}, headers={"Origin": EVIL})
    assert r.status_code == 403
    assert "access-control-allow-origin" not in r.headers


@pytest.mark.parametrize("method", ["put", "patch", "delete"])
def test_evil_unsafe_methods_are_rejected(client, method):
    r = client.request(method.upper(), POST_PATH, headers={"Origin": EVIL})
    assert r.status_code == 403


def test_null_origin_is_not_trusted(client):
    # Sandboxed iframes on any page send "Origin: null".
    r = client.post(POST_PATH, json={}, headers={"Origin": "null"})
    assert r.status_code == 403
    r = client.get("/health", headers={"Origin": "null"})
    assert "access-control-allow-origin" not in r.headers


def test_evil_get_gets_no_cors_headers(client):
    r = client.get("/health", headers={"Origin": EVIL})
    assert r.status_code == 200
    assert "access-control-allow-origin" not in r.headers


def test_evil_preflight_gets_no_cors_headers(client):
    r = client.options(POST_PATH, headers={"Origin": EVIL, "Access-Control-Request-Method": "POST",
                                           "Access-Control-Request-Headers": "content-type"})
    assert "access-control-allow-origin" not in r.headers


@pytest.mark.parametrize("origin", ["http://localhost:5173", "http://127.0.0.1:5173"])
def test_vite_dev_origins_are_allowed(client, origin):
    r = client.get("/health", headers={"Origin": origin})
    assert r.headers["access-control-allow-origin"] == origin
    assert "access-control-allow-credentials" not in r.headers
    pre = client.options(POST_PATH, headers={"Origin": origin, "Access-Control-Request-Method": "POST",
                                             "Access-Control-Request-Headers": "content-type"})
    assert pre.status_code == 200
    assert pre.headers["access-control-allow-origin"] == origin
    r = client.post(POST_PATH, json={}, headers={"Origin": origin})
    assert r.status_code == 404


def test_no_origin_keeps_working(client):
    # Packaged Electron renderer (file://), Electron main process, curl.
    r = client.post(POST_PATH, json={})
    assert r.status_code == 404
    assert client.get("/health").status_code == 200


def test_same_origin_post_is_allowed(client):
    # Docker build: the page is served by the backend itself, Origin host equals Host.
    r = client.post(POST_PATH, json={}, headers={"Origin": "http://testserver"})
    assert r.status_code == 404
    r = client.post(POST_PATH, json={}, headers={"Origin": "https://testserver"})  # behind a TLS proxy
    assert r.status_code == 404


def test_origin_host_mismatch_is_rejected(client):
    r = client.post(POST_PATH, json={}, headers={"Origin": "http://testserver:9999"})
    assert r.status_code == 403
    r = client.post(POST_PATH, json={}, headers={"Origin": "ftp://testserver"})
    assert r.status_code == 403


@pytest.mark.parametrize("host", ["evil.example", "evil.example:8000", "192.168.1.20:8000"])
def test_desktop_rejects_non_loopback_host(client, host, monkeypatch):
    # DNS rebinding: evil.example re-pointed at 127.0.0.1 would otherwise look same-origin.
    monkeypatch.setattr(origin_guard, "RESTRICT_HOST", True)
    r = client.get("/health", headers={"Host": host})
    assert r.status_code == 400
    r = client.post(POST_PATH, json={}, headers={"Host": host, "Origin": f"http://{host}"})
    assert r.status_code == 400


@pytest.mark.parametrize("host", ["127.0.0.1:8000", "localhost:8000", "[::1]:8000"])
def test_desktop_accepts_loopback_host(client, host, monkeypatch):
    monkeypatch.setattr(origin_guard, "RESTRICT_HOST", True)
    assert client.get("/health", headers={"Host": host}).status_code == 200
    r = client.post(POST_PATH, json={}, headers={"Host": host, "Origin": f"http://{host}"})
    assert r.status_code == 404


def test_docker_mode_accepts_any_host(client, monkeypatch):
    monkeypatch.setattr(origin_guard, "RESTRICT_HOST", False)
    r = client.post(POST_PATH, json={}, headers={"Host": "10.0.0.5:8000", "Origin": "http://10.0.0.5:8000"})
    assert r.status_code == 404


def test_origin_allowed_unit():
    assert origin_guard.origin_allowed("http://localhost:5173/", "127.0.0.1:8000")
    assert origin_guard.origin_allowed("http://127.0.0.1:8000", "127.0.0.1:8000")
    assert not origin_guard.origin_allowed("http://localhost:5174", "127.0.0.1:8000")
    assert not origin_guard.origin_allowed("null", "127.0.0.1:8000")
    assert not origin_guard.origin_allowed("file://", "127.0.0.1:8000")
    assert not origin_guard.origin_allowed("http://127.0.0.1:8000", "")
