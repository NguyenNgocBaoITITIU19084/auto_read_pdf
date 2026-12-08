"""Excel import for the data tabs: a blank template, a preview that writes nothing, and the commit.
Errors answer {"detail": "<Vietnamese message>"}."""
import logging
from typing import Any, List, Optional
from urllib.parse import quote

from fastapi import APIRouter, File, Form, HTTPException, UploadFile
from fastapi.concurrency import run_in_threadpool
from fastapi.responses import StreamingResponse
from pydantic import BaseModel

from backend.app.services import excel_import as ei
from backend.app.services.excel_import_specs import IMPORT_TABS, SPECS

logger = logging.getLogger("backend.api.excel_import")

router = APIRouter(prefix="/import", tags=["Excel import"])


class ImportRow(BaseModel):
    row_no: int
    data: dict[str, Any]


class ImportCommitRequest(BaseModel):
    mode: str = "skip"
    collection_id: Optional[int] = None
    rows: List[ImportRow]


def _tab(tab: str) -> str:
    if tab not in IMPORT_TABS:
        raise HTTPException(status_code=400, detail="Tab không hỗ trợ nhập Excel")
    return tab


@router.get("/{tab}/template")
def import_template(tab: str):
    buf = ei.template_workbook(_tab(tab))
    name = f"mau_nhap_{tab}.xlsx"
    return StreamingResponse(
        buf, media_type="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        headers={"Content-Disposition": f"attachment; filename={name}; filename*=UTF-8''{quote(name)}"},
    )


@router.post("/{tab}/preview")
async def import_preview(tab: str, file: UploadFile = File(...), mode: str = Form("skip"),
                         collection_id: Optional[int] = Form(None), sheet: Optional[str] = Form(None)):
    _tab(tab)
    content = await file.read(ei.MAX_BYTES + 1)
    if len(content) > ei.MAX_BYTES:
        raise HTTPException(status_code=400, detail=f"File quá lớn (tối đa {ei.MAX_BYTES // (1024 * 1024)} MB)")
    try:
        result = await run_in_threadpool(ei.preview, tab, content, mode, collection_id, sheet or None)
    except ei.ImportFileError as e:
        raise HTTPException(status_code=400, detail=str(e))
    logger.info(f"Excel import preview tab={tab} file={file.filename!r} counts={result['counts']}")
    return result


@router.post("/{tab}/commit")
async def import_commit(tab: str, payload: ImportCommitRequest):
    _tab(tab)
    try:
        return await run_in_threadpool(ei.commit, tab, [r.model_dump() for r in payload.rows], payload.mode,
                                       payload.collection_id)
    except ei.ImportFileError as e:
        raise HTTPException(status_code=400, detail=str(e))


@router.get("/tabs")
def import_tabs():
    """Each tab's importable columns (for the modal's help text)."""
    return {tab: {"name": name, "columns": [{"key": c.key, "label": c.labels[0], "required": c.required}
                                            for c in cols]}
            for tab, (cols, _, name) in SPECS.items()}
