import io
import json
import logging
from typing import Any, AsyncIterator, Optional

import pdfplumber

from backend.app.core.chat import (
    append_chat_message,
    create_chat_session,
    get_chat_session,
    update_chat_session_title,
)
from backend.app.core.timezone import now_vn_str
from backend.app.services.chat_llm import ChatLLMError, stream_chat_completion
from backend.app.services.chat_tools import TOOL_DEFINITIONS, execute_tool

logger = logging.getLogger("backend.services.chat_service")

MAX_TOOL_ITERATIONS = 5
MAX_HISTORY_MESSAGES = 10
MAX_PDF_CHARS = 15000


def _build_system_prompt() -> str:
    today = now_vn_str()[:10]
    return (
        f"Bạn là Trợ lý nghiệp vụ nội bộ của ứng dụng Auto Read PDF Pro (logistics, booking tàu, container, cảng ePort/SP-ITC, Zalo, Gmail).\n"
        f"Ngày hiện tại (giờ Việt Nam): {today}.\n"
        "Nguyên tắc trả lời:\n"
        "1. Trả lời bằng tiếng Việt ngắn gọn, rõ ràng, ưu tiên bảng Markdown khi liệt kê nhiều booking/container/tàu.\n"
        "2. Luôn gọi tool phù hợp để tra cứu dữ liệu thực tế trong hệ thống trước khi trả lời; tuyệt đối không bịa số booking, số container hay lịch tàu.\n"
        "3. Khi người dùng nhờ nhắn Zalo, hãy gọi tool prepare_zalo_message để tạo thẻ xác nhận cho người dùng kiểm tra và bấm gửi.\n"
        "4. Nếu kết quả từ tool rỗng, hãy nói rõ là không tìm thấy dữ liệu phù hợp trong hệ thống."
    )


def extract_pdf_text_for_chat(file_bytes: bytes, filename: str) -> dict[str, Any]:
    """Extract plain text from a PDF for chat Q&A, capped at MAX_PDF_CHARS."""
    pages_text: list[str] = []
    total_pages = 0
    with pdfplumber.open(io.BytesIO(file_bytes)) as pdf:
        total_pages = len(pdf.pages)
        for idx, page in enumerate(pdf.pages, start=1):
            text = (page.extract_text() or "").strip()
            if text:
                pages_text.append(f"--- Trang {idx} ---\n{text}")
            if sum(len(p) for p in pages_text) >= MAX_PDF_CHARS:
                break

    combined = "\n\n".join(pages_text)
    truncated = len(combined) > MAX_PDF_CHARS
    if truncated:
        combined = combined[:MAX_PDF_CHARS]

    return {
        "filename": filename,
        "pages": total_pages,
        "text": combined,
        "truncated": truncated,
    }


async def run_chat_turn(
    user_message: str,
    session_id: Optional[str] = None,
    pdf_name: Optional[str] = None,
    pdf_text: Optional[str] = None,
) -> AsyncIterator[dict[str, Any]]:
    """Run a full assistant turn (with tool-calling loop) and yield SSE event dicts."""
    clean_msg = (user_message or "").strip()
    if not clean_msg:
        yield {"event": "error", "data": {"code": "empty_message", "message": "Nội dung tin nhắn trống."}}
        return

    session = get_chat_session(session_id) if session_id else None
    if not session:
        title = clean_msg[:60] + ("..." if len(clean_msg) > 60 else "")
        created = create_chat_session(title=title)
        session = {**created, "messages": []}
    elif not session.get("messages"):
        title = clean_msg[:60] + ("..." if len(clean_msg) > 60 else "")
        update_chat_session_title(session["id"], title)
        session["title"] = title

    sid = session["id"]
    yield {"event": "session", "data": {"id": sid, "title": session["title"]}}

    append_chat_message(sid, "user", clean_msg, pdf_name=pdf_name)

    history = (session.get("messages") or [])[-MAX_HISTORY_MESSAGES:]
    llm_messages: list[dict[str, Any]] = [{"role": "system", "content": _build_system_prompt()}]
    for msg in history:
        if msg["role"] in ("user", "assistant") and msg.get("content"):
            llm_messages.append({"role": msg["role"], "content": msg["content"]})

    current_user_content = clean_msg
    if pdf_text:
        snippet = pdf_text[:MAX_PDF_CHARS]
        label = pdf_name or "attached.pdf"
        current_user_content = (
            f"{clean_msg}\n\n[Nội dung file PDF đính kèm: {label}]\n```\n{snippet}\n```"
        )
    llm_messages.append({"role": "user", "content": current_user_content})

    full_text = ""
    recorded_tools: list[dict[str, Any]] = []
    recorded_actions: list[dict[str, Any]] = []

    try:
        for _ in range(MAX_TOOL_ITERATIONS):
            pending_tool_calls: list[dict[str, Any]] = []
            round_text = ""

            async for ev in stream_chat_completion(llm_messages, tools=TOOL_DEFINITIONS):
                if ev["type"] == "delta":
                    round_text += ev["content"]
                    full_text += ev["content"]
                    yield {"event": "delta", "data": {"content": ev["content"]}}
                elif ev["type"] == "tool_calls":
                    pending_tool_calls = ev["tool_calls"]

            if not pending_tool_calls:
                break

            llm_messages.append(
                {
                    "role": "assistant",
                    "content": round_text or None,
                    "tool_calls": pending_tool_calls,
                }
            )

            for tc in pending_tool_calls:
                fn_name = (tc.get("function") or {}).get("name", "")
                fn_args = (tc.get("function") or {}).get("arguments", "{}")
                yield {"event": "tool_start", "data": {"name": fn_name}}

                result, action = execute_tool(fn_name, fn_args)
                recorded_tools.append({"name": fn_name, "arguments": fn_args})

                if action:
                    recorded_actions.append(action)
                    yield {"event": "action", "data": action}

                yield {"event": "tool_end", "data": {"name": fn_name, "ok": "error" not in result}}
                llm_messages.append(
                    {
                        "role": "tool",
                        "tool_call_id": tc.get("id") or fn_name,
                        "content": json.dumps(result, ensure_ascii=False),
                    }
                )

        append_chat_message(
            sid,
            "assistant",
            full_text,
            tool_calls=recorded_tools or None,
            actions=recorded_actions or None,
        )
        yield {"event": "done", "data": {"session_id": sid}}
    except ChatLLMError as exc:
        yield {"event": "error", "data": {"code": exc.code, "message": exc.message}}
    except Exception as exc:
        logger.exception("Unexpected error during chat turn")
        yield {"event": "error", "data": {"code": "internal_error", "message": f"Lỗi hệ thống: {exc}"}}
