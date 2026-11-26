# AI Chatbot (Internal Operations Assistant) Design

**Date:** 2026-11-26
**Branch:** `feat/ai-chatbot`
**Status:** Approved by user

## 1. Goal & Scope
Add an internal AI operations assistant ("Trợ lý nghiệp vụ") to **Auto Read PDF Pro** that runs with **$0 API cost** using Free Tier OpenAI-compatible APIs (defaulting to **Google AI Studio / Gemini Free Tier**, with optional **Groq** or custom OpenAI-compatible endpoint).

Core capabilities:
1. **Natural-language DB queries (read-only tools):** Search bookings, containers, vessel schedules, and dashboard statistics from `booking_data.db`.
2. **Multi-source cross-checking:** Query ePort / SP-ITC container status, search Gmail / Outlook cached threads/messages, and inspect recent app logs (`log_reader.py`).
3. **PDF Q&A:** Attach a PDF in chat, extract text via `pdfplumber` / `extractor.py`, and ask questions or compare against DB records.
4. **Confirmed actions (Human-in-the-loop):** Draft Zalo messages via `prepare_zalo_message` returning an interactive Action Card (`threadId`, `recipientName`, `text`, `bookingNo`) that only sends/opens Zalo draft when the user explicitly clicks confirm.

## 2. Architecture

### 2.1 Backend (`backend/app/`)
- **LLM Client (`backend/app/services/chat_llm.py`):**
  - Uses `httpx.AsyncClient` (already in `requirements.txt`) against any OpenAI-compatible `/chat/completions` endpoint with `stream=True` and `tools`.
  - Default provider: `gemini` -> `https://generativelanguage.googleapis.com/v1beta/openai/chat/completions`, reusing `gemini_api_key` and `gemini_model` from `system_settings` (`settings.py`).
  - Optional overrides in `system_settings`: `chat_provider` (`gemini` | `groq` | `custom`), `chat_api_key`, `chat_model`, `chat_base_url`.
  - Maps HTTP `401/403` to missing/invalid key guidance and `429` to Free Tier rate-limit guidance.
- **Tool Registry (`backend/app/services/chat_tools.py`):**
  - Read-only DB & service wrappers with strict row/character caps (`limit <= 20`, string truncation) to keep token usage low:
    - `search_bookings(query, carrier, status, closing_within_days, limit)`
    - `search_containers(query, status, booking_no, limit)`
    - `get_vessels(query, limit)`
    - `get_dashboard_summary(collection_id)`
    - `check_eport_container(site_id, container_no)` / `check_sp_itc_container(container_no)`
    - `search_emails(source, query, limit)` (reads local cached Gmail/Outlook tables)
    - `get_recent_logs(source, level, query, limit)` (calls `log_reader.read_entries`)
    - `prepare_zalo_message(recipient_query, message_text, booking_no)` (searches Zalo conversations and returns a `zalo_draft` action payload; never sends automatically)
- **Chat Orchestrator & Persistence (`backend/app/services/chat_service.py` & `backend/app/core/database.py`):**
  - Tables in `booking_data.db`:
    - `chat_sessions (id, title, created_at, updated_at)`
    - `chat_messages (id, session_id, role, content, tool_calls_json, actions_json, pdf_name, created_at)`
  - Tool-calling loop capped at **5 iterations** per user turn.
  - Emits SSE events (`session`, `delta`, `tool_start`, `tool_end`, `action`, `done`, `error`).
- **API Router (`backend/app/api/chat.py`, mounted under `/api/v1` in `main.py`):**
  - `POST /api/v1/chat/stream`
  - `GET /api/v1/chat/sessions`
  - `GET /api/v1/chat/sessions/{session_id}`
  - `DELETE /api/v1/chat/sessions/{session_id}`
  - `POST /api/v1/chat/upload-pdf` (extracts text from uploaded PDF using `pdfplumber`, capped at 15,000 chars)
  - Extend `/api/v1/settings/ai` (or add `/api/v1/settings/chat`) to read/save `chat_provider`, `chat_api_key`, `chat_model`, `chat_base_url`.

### 2.2 Frontend (`frontend/src/`)
- **API Client & Types (`frontend/src/services/chatApi.ts`, `frontend/src/types/chat.ts`):**
  - Fetch-based SSE stream reader (`ReadableStream`) for `/api/v1/chat/stream`, plus session CRUD and PDF upload.
- **UI (`frontend/src/components/chat/ChatDrawer.tsx`, `ChatActionCard.tsx`):**
  - Floating trigger button at bottom-right + `Ctrl+K` / `Cmd+K` shortcut in `App.tsx`.
  - Slide-over right drawer (`420px` default, expandable to `680px`) so main tables stay visible.
  - Empty-state quick prompts, tool-call status pills, lightweight Markdown/table rendering, PDF attachment chip, session history switcher, and **Zalo Action Card** (preview + "Mở & Gửi trên Zalo" / "Hủy" using `App.tsx`'s existing `setZaloDraft` + `setActiveTab('zalo')` or direct send confirmation).

## 3. Testing
- **Backend (`tests/test_chat_api.py`):**
  - Unit tests for `chat_tools` against a temporary SQLite DB.
  - Mocked `httpx` streaming & tool-calling tests for `/api/v1/chat/stream`, session persistence, PDF text extraction, and error handling (`401`, `429`, missing key).
- **Frontend (`frontend/src/components/chat/__tests__/ChatDrawer.test.tsx`):**
  - Vitest tests for opening/closing drawer (`Ctrl+K`), quick prompts, rendering assistant streaming output, and Zalo Action Card confirmation callback.
