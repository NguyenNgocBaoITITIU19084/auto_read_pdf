import logging
import os
import sys
import uvicorn
from contextlib import asynccontextmanager
from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware
from fastapi.staticfiles import StaticFiles

from pathlib import Path

# Ensure project root is in sys.path (needed for standalone PyInstaller builds and direct module execution)
project_root = Path(__file__).resolve().parent.parent.parent
if str(project_root) not in sys.path:
    sys.path.insert(0, str(project_root))

from backend.app.core.logging_setup import configure_logging
configure_logging()
logger = logging.getLogger("backend.main")

from backend.app.core.request_logging import RequestLoggingMiddleware
from backend.app.core.origin_guard import ALLOWED_ORIGINS, OriginGuardMiddleware
from backend.app.core.config import BACKEND_HOST, BACKEND_PORT
from backend.app.core.database import init_db, get_collections, create_collection
from backend.app.core.version import APP_VERSION
from backend.app.services.background_tasks import (
    restore_auto_sync, shutdown_scheduler, register_log_retention_job, register_reminder_job,
    register_auto_import_job,
)
from backend.app.api.collections import router as collections_router
from backend.app.api.bookings import router as bookings_router
from backend.app.api.vessels import router as vessels_router
from backend.app.api.containers import router as containers_router
from backend.app.api.export_backup import router as export_backup_router
from backend.app.api.color_rules import router as color_rules_router
from backend.app.api.dashboard import router as dashboard_router
from backend.app.api.settings import router as settings_router
from backend.app.api.logs import router as logs_router
from backend.app.api.mobile import router as mobile_router
from backend.app.api.system import router as system_router
from backend.app.api.notifications import router as notifications_router
from backend.app.api.auto_import import router as auto_import_router
from backend.app.api.fleet import router as fleet_router
from backend.app.api.fuel import router as fuel_router
from backend.app.api.zalo import router as zalo_router
from backend.app.api.gmail import router as gmail_router
from backend.app.api.outlook import router as outlook_router
from backend.app.api.chat import router as chat_router
from backend.app.api.excel_import import router as excel_import_router
from backend.app.services.mobile_bridge import bridge
from backend.app.services.lan_server import lan_server

@asynccontextmanager
async def lifespan(app: FastAPI):
    # Startup
    init_db()
    collections = get_collections()
    if not collections:
        create_collection("Default Collection")
    # Permanent Zalo photo/file archive: sweeps for files not saved yet and downloads them in the background
    from backend.app.services import zalo_archive
    zalo_archive.wake()
    from backend.app.services import zalo_pc_import
    zalo_pc_import.resume()
    # Fuel report photos left half read by the last run (services/fuel_photos.py)
    from backend.app.services import fuel_photos
    fuel_photos.resume()
    # Restore persisted auto-sync schedule (first run is delayed so startup stays fast)
    await restore_auto_sync()
    # Daily log retention (deletes/trims logs older than 3 days); first run is delayed too
    register_log_retention_job()
    # Cut-off reminders (24h / 6h / 2h) and the morning brief, checked every few minutes
    register_reminder_job()
    # PDFs saved into the watched folder are read every minute (idle while the auto import is off)
    register_auto_import_job()
    yield
    # Shutdown
    bridge.stop()
    lan_server.stop()
    shutdown_scheduler()

app = FastAPI(
    title="Auto Read PDF Backend API",
    version=APP_VERSION,
    lifespan=lifespan
)

# CORS only for the real front ends (the packaged Electron renderer sends no Origin and needs none).
app.add_middleware(
    CORSMiddleware,
    allow_origins=list(ALLOWED_ORIGINS),
    allow_credentials=False,
    allow_methods=["*"],
    allow_headers=["*"],
    expose_headers=["X-Request-ID", "Content-Disposition"],
)

# Outside CORS: 403 for POST/PUT/PATCH/DELETE from any other Origin, and no non-loopback Host on the desktop.
app.add_middleware(OriginGuardMiddleware)

# Per-request log line, X-Request-ID header, and JSON lookup code on unhandled 500s.
app.add_middleware(RequestLoggingMiddleware)

# Healthcheck accepting both GET and HEAD
@app.api_route("/health", methods=["GET", "HEAD"])
def health_check():
    return {"status": "ok", "app": "Auto Read PDF", "version": APP_VERSION}

# Register API routers under /api/v1
app.include_router(collections_router, prefix="/api/v1")
app.include_router(bookings_router, prefix="/api/v1")
app.include_router(vessels_router, prefix="/api/v1")
app.include_router(containers_router, prefix="/api/v1")
app.include_router(export_backup_router, prefix="/api/v1")
app.include_router(color_rules_router, prefix="/api/v1")
app.include_router(dashboard_router, prefix="/api/v1")
app.include_router(settings_router, prefix="/api/v1")
app.include_router(logs_router, prefix="/api/v1")
app.include_router(mobile_router, prefix="/api/v1")
app.include_router(system_router, prefix="/api/v1")
app.include_router(notifications_router, prefix="/api/v1")
app.include_router(auto_import_router, prefix="/api/v1")
app.include_router(fleet_router, prefix="/api/v1")
app.include_router(fuel_router, prefix="/api/v1")
app.include_router(zalo_router, prefix="/api/v1")
app.include_router(gmail_router, prefix="/api/v1")
app.include_router(outlook_router, prefix="/api/v1")
app.include_router(chat_router, prefix="/api/v1")
app.include_router(excel_import_router, prefix="/api/v1")

# Docker: serve the built React app from the same origin. Mounted last so API routes win.
FRONTEND_DIST = os.environ.get("FRONTEND_DIST", "")
if FRONTEND_DIST and Path(FRONTEND_DIST).is_dir():
    app.mount("/", StaticFiles(directory=FRONTEND_DIST, html=True), name="frontend")

if __name__ == "__main__":
    import multiprocessing
    multiprocessing.freeze_support()
    
    is_frozen = getattr(sys, "frozen", False)
    logger.info(f"Starting backend server (frozen={is_frozen}) on {BACKEND_HOST}:{BACKEND_PORT}")
    
    uvicorn.run(app, host=BACKEND_HOST, port=BACKEND_PORT, reload=False, log_level="info", access_log=False)

