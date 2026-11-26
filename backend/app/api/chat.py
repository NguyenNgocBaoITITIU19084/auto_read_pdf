import json
from typing import Optional

from fastapi import APIRouter, File, HTTPException, UploadFile
from fastapi.responses import StreamingResponse
from pydantic import BaseModel

from backend.app.core.chat import (
    delete_chat_session,
    get_chat_session,
    list_chat_sessions,
)
from backend.app.services.chat_service import extract_pdf_text_for_chat, run_chat_turn

router = APIRouter(prefix="/chat", tags=["Chat"])

MAX_UPLOAD_BYTES = 20 * 1024 * 1024


class ChatStreamRequest(BaseModel):
    message: str
    session_id: Optional[str] = None
    pdf_name: Optional[str] = None
    pdf_text: Optional[str] = None


def _format_sse(event: str, data: dict) -> str:
    return f"event: {event}\ndata: {json.dumps(data, ensure_ascii=False)}\n\n"


@router.post("/stream")
async def stream_chat(req: ChatStreamRequest):
    async def event_generator():
        async for item in run_chat_turn(
            user_message=req.message,
            session_id=req.session_id,
            pdf_name=req.pdf_name,
            pdf_text=req.pdf_text,
        ):
            yield _format_sse(item["event"], item["data"])

    return StreamingResponse(
        event_generator(),
        media_type="text/event-stream",
        headers={
            "Cache-Control": "no-cache",
            "Connection": "keep-alive",
            "X-Accel-Buffering": "no",
        },
    )


@router.get("/sessions")
def get_sessions(limit: int = 30):
    return {"sessions": list_chat_sessions(limit=limit)}


@router.get("/sessions/{session_id}")
def get_session_detail(session_id: str):
    session = get_chat_session(session_id)
    if not session:
        raise HTTPException(status_code=404, detail="Không tìm thấy cuộc trò chuyện")
    return session


@router.delete("/sessions/{session_id}")
def remove_session(session_id: str):
    deleted = delete_chat_session(session_id)
    if not deleted:
        raise HTTPException(status_code=404, detail="Không tìm thấy cuộc trò chuyện")
    return {"status": "deleted", "id": session_id}


@router.post("/upload-pdf")
async def upload_pdf_for_chat(file: UploadFile = File(...)):
    filename = file.filename or "document.pdf"
    if not filename.lower().endswith(".pdf"):
        raise HTTPException(status_code=400, detail="Chỉ hỗ trợ tệp PDF")

    raw = await file.read()
    if not raw:
        raise HTTPException(status_code=400, detail="Tệp PDF rỗng")
    if len(raw) > MAX_UPLOAD_BYTES:
        raise HTTPException(status_code=400, detail="Tệp PDF vượt quá 20MB")

    try:
        return extract_pdf_text_for_chat(raw, filename)
    except Exception as exc:
        raise HTTPException(status_code=400, detail=f"Không thể đọc tệp PDF: {exc}") from exc
