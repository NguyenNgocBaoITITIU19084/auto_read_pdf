# Plan: Zalo chat parity (spec `specs/2026-11-30-zalo-chat-parity-design.md`)

Mỗi task: viết test đỏ → code → test xanh → commit (không stage `tests/__pycache__`, `.superpowers/`; không ghi công Claude).

## Task 1 — Backend: cột mới + `_fill_meta`
- Test: bảng có đủ cột; `record_message` nhận `cli_msg_id, zalo_msg_type, raw_meta, quote_json, mentions_json, call_json`; tin gửi từ app (chỉ msg_id) rồi echo có cli_msg_id → cột được điền, nội dung giữ; tin zalo_pc vẫn được nâng cấp và nhận meta; batch cũng điền meta; preview `msg_type='call'` = content.
- Code: ALTER trong `create_zalo_tables`; `record_message`/`record_messages_batch` ghi cột; `_fill_meta` trong `_merge_duplicate`; Pydantic models thêm trường.

## Task 2 — Backend: thu hồi
- Test: `mark_recalled([{msg_id}|{cli_msg_id}])` đặt `recalled_at`, giữ content, idempotent; route `POST /messages/recalls` và `POST /messages/{id}/recalled`.

## Task 3 — Backend: receipts + seen target + zalo-ref
- Test: `record_receipts` tiến lên không lùi; `receipt_summary(thread)` sent/delivered/seen + seen_by; `seen_target(thread)` tin đến mới nhất có raw_meta; `message_ref(id)` trả msg_id/cli_msg_id/zalo_msg_type/raw_meta/content/thread.

## Task 4 — Bridge: parse (cuộc gọi, mentions, quote, undo)
- Test node: `describeCall` các mẫu; `parseObjectPayload` call trước ảnh; sync text call notice; `parseIncomingMessage` trả cli_msg_id/zalo_msg_type/raw_meta/mentions/quote/call; `recallItems` từ undo và chat.delete; `receiptItems`; `buildMentions`.

## Task 5 — Bridge: hành động + IPC
- `sendMessage` nhận `quoteMessageId`, `mentions`; `react`, `recall`, `forward`, `sendSeen`, `getGroupMembers`; listener `undo`, `seen_messages`, `delivered_messages`; sync gom thu hồi; main.js + preload.js.

## Task 6 — Frontend: types, i18n, helpers
- `zaloCall.ts` (formatCallDuration, callLabel), `zaloMentions.ts` (renderMentions segments, activeMentionQuery, insertMention) + vitest.

## Task 7 — Frontend: bubble cuộc gọi, quote, mention, thu hồi, receipt
- `ZaloMessageExtras.tsx`: `CallBubble`, `QuoteBlock`, `MentionText`, `RecalledTag`, `ReceiptLine` + vitest; nối vào `ZaloTab`.

## Task 8 — Frontend: menu tin nhắn, reply bar, forward dialog, mention picker, gửi seen
- `ZaloMessageMenu.tsx` + vitest (mục bị khoá khi thiếu cli_msg_id / đã thu hồi / không phải của mình); nối vào `ZaloTab`.

## Task 9 — Chạy cả 3 bộ test, sửa, commit
