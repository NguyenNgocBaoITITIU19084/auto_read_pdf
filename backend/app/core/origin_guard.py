"""Keep web pages the user happens to open in a browser from driving the local backend.

The desktop backend listens on a fixed loopback port, so any page could otherwise ``fetch`` it. Two layers:

* ``CORSMiddleware`` (configured in ``main.py`` with :data:`ALLOWED_ORIGINS`) only hands CORS headers to the
  real front ends, so other pages cannot *read* responses.
* :class:`OriginGuardMiddleware` (this module) rejects state-changing requests whose ``Origin`` is not allowed,
  because CORS does not stop a "simple" cross-site POST from *running*. It also rejects requests whose ``Host``
  is not loopback when the backend is bound to loopback, which defeats DNS rebinding
  (``evil.example`` re-pointed at 127.0.0.1 would otherwise look same-origin).

Who calls the backend and what they send:

* packaged Electron renderer (``file://``): no ``Origin`` header at all (checked on Electron 33);
* Electron main process (Zalo bridge, notifier), curl, tests: no ``Origin``;
* Vite dev server: ``http://localhost:5173`` / ``http://127.0.0.1:5173``;
* Docker build: same origin as the page (``Origin`` host equals ``Host``);
* the LAN phone app is a separate FastAPI app on its own port and is not affected.

``Origin: null`` is never allowed: any page can produce it from a sandboxed iframe.
"""
import ipaddress
import json
import os

from backend.app.core.config import BACKEND_HOST

DEV_ORIGINS = ("http://localhost:5173", "http://127.0.0.1:5173")

# Extra origins, comma separated: e.g. a reverse proxy in front of the Docker build that rewrites Host.
EXTRA_ORIGINS = tuple(o.strip().rstrip("/") for o in os.environ.get("CORS_ALLOW_ORIGINS", "").split(",") if o.strip())

ALLOWED_ORIGINS = DEV_ORIGINS + EXTRA_ORIGINS

UNSAFE_METHODS = frozenset({"POST", "PUT", "PATCH", "DELETE"})

LOOPBACK_HOSTNAMES = {"localhost", "127.0.0.1", "::1"}


def _is_loopback(host: str) -> bool:
    if host.lower() in LOOPBACK_HOSTNAMES:
        return True
    try:
        return ipaddress.ip_address(host).is_loopback
    except ValueError:
        return False


# Bound to loopback (the desktop app): only loopback Host names are accepted. Docker binds 0.0.0.0 and is reached
# by whatever name or IP the office uses, so the Host check is off there.
RESTRICT_HOST = _is_loopback(BACKEND_HOST)


def _hostname(netloc: str) -> str:
    """``127.0.0.1:8000`` -> ``127.0.0.1``; ``[::1]:8000`` -> ``::1``."""
    netloc = netloc.strip().lower()
    if netloc.startswith("["):
        return netloc[1:netloc.find("]")] if "]" in netloc else netloc
    return netloc.rsplit(":", 1)[0] if netloc.count(":") == 1 else netloc


def origin_allowed(origin: str, host: str) -> bool:
    origin = origin.strip().rstrip("/")
    if origin in ALLOWED_ORIGINS:
        return True
    # Same origin: the page was served by this backend (Docker build, /docs). Compare host[:port] only, since a
    # TLS-terminating proxy makes the scheme differ.
    scheme, sep, netloc = origin.partition("://")
    return bool(sep) and scheme in ("http", "https") and bool(host) and netloc.lower() == host.strip().lower()


class OriginGuardMiddleware:
    """Pure ASGI so streamed file responses pass through untouched."""

    def __init__(self, app):
        self.app = app

    async def __call__(self, scope, receive, send):
        if scope["type"] != "http":
            return await self.app(scope, receive, send)

        headers = {}
        for k, v in scope.get("headers", ()):
            headers.setdefault(k.decode("latin-1").lower(), v.decode("latin-1"))
        host = headers.get("host", "")

        if RESTRICT_HOST and not _is_loopback(_hostname(host)):
            return await _reject(send, 400, "Invalid Host header")

        origin = headers.get("origin")
        if (origin is not None and scope.get("method", "GET").upper() in UNSAFE_METHODS
                and not origin_allowed(origin, host)):
            return await _reject(send, 403, "Origin not allowed")

        return await self.app(scope, receive, send)


async def _reject(send, status: int, detail: str):
    body = json.dumps({"detail": detail}).encode()
    await send({"type": "http.response.start", "status": status,
                "headers": [(b"content-type", b"application/json"), (b"content-length", str(len(body)).encode())]})
    await send({"type": "http.response.body", "body": body})
