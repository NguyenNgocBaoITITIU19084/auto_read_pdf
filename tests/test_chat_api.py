import json
from unittest.mock import patch

import pytest
from fastapi.testclient import TestClient

from backend.app.core.database import create_collection, get_collections, get_connection, init_db
from backend.app.main import app
from backend.app.services.chat_llm import ChatLLMError
from backend.app.services.chat_tools import execute_tool


@pytest.fixture(autouse=True)
def setup_database(tmp_path, monkeypatch):
    db_file = tmp_path / "test_chat.db"
    monkeypatch.setenv("DB_PATH", str(db_file))
    init_db()
    if not get_collections():
        create_collection("Default Collection")


client = TestClient(app)


def test_chat_settings_fallback_and_update():
    # Initially no key
    res = client.get("/api/v1/settings/chat")
    assert res.status_code == 200
    assert res.json()["provider"] == "gemini"
    assert res.json()["has_key"] is False

    # Saving gemini_api_key should be picked up by chat settings automatically
    client.post("/api/v1/settings/ai", json={"gemini_api_key": "AIzaTestKey123456"})
    res2 = client.get("/api/v1/settings/chat")
    assert res2.status_code == 200
    assert res2.json()["has_key"] is True
    assert res2.json()["using_gemini_key"] is True

    # Switching to groq with its own key
    res3 = client.post(
        "/api/v1/settings/chat",
        json={"provider": "groq", "api_key": "gsk_test_123456", "model": "llama-3.3-70b-versatile"},
    )
    assert res3.status_code == 200
    res4 = client.get("/api/v1/settings/chat")
    assert res4.json()["provider"] == "groq"
    assert res4.json()["using_gemini_key"] is False
    assert res4.json()["model"] == "llama-3.3-70b-versatile"


def test_chat_tools_search_and_zalo_draft():
    col_id = get_collections()[0]["id"]
    with get_connection() as conn:
        conn.execute(
            """
            INSERT INTO bookings (collection_id, booking_no, carrier, vessel, etd, cutoff_time, status)
            VALUES (?, 'BK999001', 'ONE', 'ONE EAGLE 012E', '30/11/2026', '29/11/2026 17:00', 'Confirmed')
            """,
            (col_id,),
        )
        conn.execute(
            """
            INSERT INTO containers (collection_id, site_id, containerno, bill_book, event_type, in_yard)
            VALUES (?, 'CTL', 'MSCU1234567', 'BK999001', 'GATE_IN', 'Y')
            """,
            (col_id,),
        )

    res_bk, act_bk = execute_tool("search_bookings", {"query": "BK999001"})
    assert act_bk is None
    assert res_bk["count"] == 1
    assert res_bk["bookings"][0]["carrier"] == "ONE"

    res_cnt, _ = execute_tool("search_containers", {"query": "MSCU1234567"})
    assert res_cnt["count"] == 1
    assert res_cnt["containers"][0]["bill_book"] == "BK999001"

    res_sum, _ = execute_tool("get_dashboard_summary", {})
    assert res_sum["total_bookings"] >= 1
    assert res_sum["total_containers"] >= 1

    res_zalo, action = execute_tool(
        "prepare_zalo_message",
        {"recipient_query": "Tài xế Hùng", "message_text": "Lấy cont rỗng BK999001", "booking_no": "BK999001"},
    )
    assert res_zalo["status"] == "draft_ready"
    assert action is not None
    assert action["type"] == "zalo_draft"
    assert action["text"] == "Lấy cont rỗng BK999001"


def test_chat_stream_tool_loop_and_session_history():
    async def fake_stream(messages, tools=None, config=None):
        # First round: model asks to call get_dashboard_summary
        has_tool_result = any(m.get("role") == "tool" for m in messages)
        if not has_tool_result:
            yield {
                "type": "tool_calls",
                "tool_calls": [
                    {
                        "id": "call_1",
                        "type": "function",
                        "function": {"name": "get_dashboard_summary", "arguments": "{}"},
                    }
                ],
            }
            yield {"type": "done"}
        else:
            yield {"type": "delta", "content": "Hiện có "}
            yield {"type": "delta", "content": "0 booking."}
            yield {"type": "done"}

    with patch("backend.app.services.chat_service.stream_chat_completion", side_effect=fake_stream):
        res = client.post("/api/v1/chat/stream", json={"message": "Thống kê giúp tôi"})
        assert res.status_code == 200
        body = res.text
        assert "event: session" in body
        assert "event: tool_start" in body
        assert "event: tool_end" in body
        assert "Hiện có " in body
        assert "event: done" in body

    sessions = client.get("/api/v1/chat/sessions").json()["sessions"]
    assert len(sessions) == 1
    sid = sessions[0]["id"]

    detail = client.get(f"/api/v1/chat/sessions/{sid}").json()
    assert len(detail["messages"]) == 2
    assert detail["messages"][0]["role"] == "user"
    assert detail["messages"][1]["role"] == "assistant"
    assert detail["messages"][1]["content"] == "Hiện có 0 booking."

    del_res = client.delete(f"/api/v1/chat/sessions/{sid}")
    assert del_res.status_code == 200


def test_chat_stream_missing_key_error():
    async def fake_err(messages, tools=None, config=None):
        raise ChatLLMError("missing_key", "Chưa có API Key")
        yield  # pragma: no cover

    with patch("backend.app.services.chat_service.stream_chat_completion", side_effect=fake_err):
        res = client.post("/api/v1/chat/stream", json={"message": "Xin chào"})
        assert res.status_code == 200
        assert "event: error" in res.text
        assert "missing_key" in res.text


def test_chat_llm_fallback_on_503():
    import asyncio
    from backend.app.services.chat_llm import ChatConfig, stream_chat_completion

    called_models = []

    async def fake_single(model, messages, tools, cfg):
        called_models.append(model)
        if model == "gemini-3.8-flash":
            raise ChatLLMError("overloaded", "503")
        yield {"type": "delta", "content": "OK fallback"}
        yield {"type": "done"}

    async def run():
        cfg = ChatConfig(provider="gemini", api_key="test-key", model="gemini-3.8-flash", base_url="https://example.com")
        out = []
        with patch("backend.app.services.chat_llm._stream_single_model", side_effect=fake_single):
            async for ev in stream_chat_completion([{"role": "user", "content": "hi"}], config=cfg):
                out.append(ev)
        return out

    events = asyncio.run(run())
    assert called_models[:2] == ["gemini-3.8-flash", "gemini-3.1-flash-lite"]
    assert any(e.get("content") == "OK fallback" for e in events)
