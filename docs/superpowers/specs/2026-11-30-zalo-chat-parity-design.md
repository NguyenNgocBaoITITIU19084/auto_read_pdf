# Zalo chat: cuộc gọi, đã xem, mention, menu tin nhắn, reaction, thu hồi

Ngày: 2026-11-30 · Nhánh: `feat/ai-chatbot` · Tham khảo: `~/Developer/minara-cskh` (`apps/api/src/gateway/adapters/zalo.ts`, `zaloSync.ts`, `services/messageMapper.ts`).

## Phạm vi đã chốt

| # | Tính năng | Chốt |
|---|-----------|------|
| 1 | Tin cuộc gọi | `msg_type='call'`, `call_json` có cấu trúc, bubble giữa khung chat, dịch vi/en |
| 2 | Đã gửi / đã nhận / đã xem | Kiểu Zalo: chỉ dưới tin gửi đi cuối cùng; nhóm hover thấy tên người đã xem. **Có gửi** `sendSeenEvent` về Zalo |
| 3 | Mention | Danh sách thành viên nhóm lấy từ Zalo (`getGroupInfo` + `getGroupMembersInfo`, cache trong bridge), có "@Tất cả" (uid `-1`) |
| 4 | Menu chuột phải từng tin | Trả lời (quote), Sao chép, Thả cảm xúc, Thu hồi (tin của mình), Chuyển tiếp (chỉ văn bản) |
| 5 | Reaction | Gửi qua `addReaction`; bấm lại emoji của mình để gỡ. Nhận/hiển thị đã có sẵn |
| 6 | Thu hồi | `recalled_at`, giữ nguyên nội dung gốc, bubble ghi "Đã thu hồi" |

Không làm: "Xoá phía tôi", chuyển tiếp ảnh/tệp, tính năng AI.

## 0. Dữ liệu nền

Cột mới trên `zalo_messages` (ALTER có kiểm tra cột, như `media_checksum`; **không** thêm vào `_MSG_COLS`):

- `cli_msg_id TEXT ''`
- `zalo_msg_type TEXT ''` — loại gốc của Zalo (`webchat`, `chat.photo`, …), cần cho quote và seen
- `raw_meta TEXT ''` — JSON `{uidFrom, idTo, ts, ttl, st, at, cmd, propertyExt}`
- `quote_json TEXT ''` — `{msg_id, cli_msg_id, sender_id, sender_name, text}`
- `mentions_json TEXT ''` — `[{uid, pos, len}]`, vị trí theo UTF‑16 (backend không kiểm tra, chỉ lưu)
- `call_json TEXT ''` — `{video, missed, group, duration}`
- `recalled_at TEXT ''`

Bảng mới `zalo_receipts (account_uid, thread_id, uid, name, delivered_msg_id, seen_msg_id, updated_at, PK(account_uid, thread_id, uid))`.

Tin trùng: `_merge_duplicate` thêm bước `_fill_meta` — điền từng cột mới **chỉ khi đang rỗng** (echo `selfListen` của tin gửi từ app mang `cliMsgId`, quote, mentions). Luồng `zalo_pc` (`status`) giữ nguyên; thu hồi không đụng `status`.

`msg_type='call'` không được coi là ảnh/tệp ở preview, `_fill_missing_media`, `messageHasImage`, panel media, quét booking (các chỗ này đã lọc theo `image`/`file`, chỉ cần preview).

## 1. Cuộc gọi

Bridge: `describeCall(payload, params, rawType)` (port từ minara) trả `{video, missed, group, duration, text}` hoặc `null`; gọi **đầu tiên** trong `parseObjectPayload` → `{msgType:'call', call, content:text}`. `parseSyncedMessage` bắt thêm câu chữ "Cuộc gọi nhóm đã kết thúc / Bạn bị nhỡ cuộc gọi…". Bỏ nhánh `[Cuộc gọi • Ns]` cũ.

Frontend: `CallBubble` căn giữa, icon `Phone`/`Video`/`PhoneMissed`, "Cuộc gọi thoại · 2 phút 5 giây" (en: "Voice call · 2 min 5 s"). `formatCallDuration` trong `zaloCall.ts`. Preview hội thoại dùng `content` (tiếng Việt).

## 2. Đã nhận / đã xem

Bridge nghe `delivered_messages`, `seen_messages` → `receiptItems(events, ownId)`:
- user: `{thread_id, uid: threadId, kind, msg_ids:[msgId, realMsgId]}`
- group: một item cho mỗi uid trong `seenUids`/`deliveredUids` trừ chính mình (không bỏ cả sự kiện vì `isSelf`).
Tên người trong nhóm lấy từ cache thành viên nếu có. Log tối đa 5 mẫu sự kiện thô.

Backend `record_receipts(items)`: tìm tin theo `msg_id` hoặc `cli_msg_id`; chỉ tiến lên (tin mới hơn theo `created_at,id`). `list_messages` trả kèm; route mới `GET /conversations/{id}/receipts` → `{last_out_id, status: 'sent'|'delivered'|'seen', seen_by:[names]}` tính cho tin gửi đi cuối.

Gửi seen: route `GET /conversations/{id}/seen-target` trả tin đến mới nhất có `raw_meta`; renderer gọi `zaloSendSeen` khi mở hội thoại có `unread_count>0` hoặc có tin đến mới trong lúc đang mở và app focus; throttle theo `msg_id` đã gửi.

## 3. Mention

Bridge: `getGroupMembers(groupId)` → `[{uid, name, avatar}]`, cache 10 phút. `buildMentions(text, mentions)` dò tuần tự `@name` từ con trỏ, ưu tiên tên dài hơn; trả `[{pos, uid, len}]` trên **văn bản cuối** (sau trim). `@Tất cả` → uid `-1`.

Nhận: `parseIncomingMessage` lấy `data.mentions` → `mentions` (lọc khoảng hợp lệ).

Frontend: ô soạn tin nhóm, gõ `@` + chữ → popup lọc thành viên (↑↓ Enter Esc); chọn chèn `@Tên ` và nhớ `{uid,name}`. `renderMentions(content, mentions)` tô xanh đậm các khoảng.

## 4. Menu tin nhắn

Chuột phải bubble → menu: hàng emoji (👍 ❤️ 😆 😮 😭 😡) · Trả lời · Sao chép · Chuyển tiếp · Thu hồi. Thiếu `cli_msg_id` → Trả lời/Thu hồi/Thả cảm xúc mờ, tooltip "Tin đồng bộ từ điện thoại, không thao tác được trên Zalo". Tin đã thu hồi chỉ còn Sao chép. Chuyển tiếp chỉ với `msg_type='text'`.

- Trả lời: thanh trích dẫn trên ô soạn; `zaloSendMessage({..., quoteMessageId})`; bridge dựng `quote` từ dòng DB (`/messages/{id}/zalo-ref`). Bubble hiện khối quote từ `quote_json` (tin đến lấy từ `data.quote`: `ownerId, msg, fromD, globalMsgId, cliMsgId`).
- Chuyển tiếp: hộp chọn hội thoại (tìm kiếm), bridge gọi `forwardMessage` tách nhóm/user, ghi tin đi cho mỗi đích thành công.
- Thu hồi: xác nhận → `api.undo` → `POST /messages/{id}/recalled`.

## 5. Reaction

`zaloReact({messageId, icon})` → bridge lấy ref, `addReaction(icon, {data:{msgId, cliMsgId||msgId}, threadId, type})`, rồi ghi `record_reactions` cho chính mình (icon rỗng = gỡ). Frontend cập nhật lạc quan rồi refresh.

## 6. Thu hồi

Bridge: `listener.on('undo')` → `{msg_id: globalMsgId, cli_msg_id}`; `parseIncomingMessage` gặp `msgType` `chat.undo`/`chat.delete` trả `{recall: [...]}` thay vì tin. Đồng bộ điện thoại: gom các tin thu hồi, gửi **sau** batch. Backend `mark_recalled(items)` idempotent, theo `msg_id` hoặc `cli_msg_id`, giữ nội dung. Bubble: nội dung mờ + gạch nhẹ, nhãn "Đã thu hồi"; reaction ẩn.

## Kiểm thử

- pytest `tests/test_zalo_chat_features.py`: migration cột, `_fill_meta` khi echo, zalo_pc vẫn nâng cấp, `mark_recalled`, `record_receipts` + tổng hợp trạng thái, `seen-target`, `zalo-ref`, call preview.
- node `electron/zalo_bridge.test.js`: `describeCall`, parse call live/sync, mentions vào/ra (`buildMentions` tên trùng/tiền tố/emoji), quote incoming, undo/delete items, receipt items.
- vitest: `zaloCall.test.ts`, `zaloMentions.test.ts`, `ZaloMessageMenu.test.tsx`, `ZaloReceipt.test.tsx`.
