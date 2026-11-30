# Zalo: quản lý nhóm

Ngày: 2026-11-30 · Nhánh `feat/ai-chatbot` · Tham khảo `minara-cskh` (`gateway/adapters/zalo.ts`: createGroup, renameGroup, leaveGroup, deputies).

## Phạm vi (đã chốt với người dùng)

- **Panel bên phải** "Quản lý nhóm" (nút trên đầu hội thoại nhóm, thay chỗ panel booking như panel Ảnh/file).
- Tạo nhóm mới · Đổi tên nhóm · Thêm thành viên · Xoá thành viên · Bổ nhiệm / bỏ phó nhóm · Rời nhóm.
- Chọn người từ **hội thoại 1-1 trong app + danh sách bạn bè Zalo** (`getAllFriends`), gộp theo uid, tìm theo tên / sđt / biển số.
- Rời nhóm: **giữ lịch sử**, hội thoại đánh dấu `left_at`, ô soạn tin khoá với dòng "Bạn đã rời nhóm này".
- Không làm: chuyển trưởng nhóm, giải tán nhóm, đổi ảnh nhóm, duyệt yêu cầu tham gia.

## Quyền (theo vai của mình trong nhóm, lấy từ `getGroupInfo`: `creatorId`, `adminIds`)

| Hành động | Trưởng nhóm | Phó nhóm | Thành viên |
|---|---|---|---|
| Thêm thành viên | ✓ | ✓ | ✓ |
| Đổi tên nhóm | ✓ | ✓ | — |
| Xoá thành viên | mọi người trừ mình | thành viên thường | — |
| Bổ nhiệm / bỏ phó nhóm | ✓ | — | — |
| Rời nhóm | ✓ (Zalo yêu cầu trưởng nhóm chuyển quyền trước; báo lỗi của Zalo) | ✓ | ✓ |

Zalo vẫn là bên quyết định; lỗi từ Zalo hiện nguyên văn trong toast.

## Backend

- `zalo_conversations.left_at TEXT ''` (ALTER có kiểm tra, không vào `_CONV_COLS`).
- `set_group_left(thread_id, left)` + `POST /conversations/{id}/left {left}`.
- Tạo nhóm dùng `POST /conversations` sẵn có (thread_type `group`); đổi tên dùng `PATCH display_name` sẵn có.
- Ghi tin đến/đi vào nhóm đã rời không tự mở lại; chỉ sự kiện `join` của chính mình mới bỏ `left_at`.

## Bridge

Hàm thuần (test node): `groupInfoFromResponse(res, groupId, ownId, profiles)` → `{groupId, name, avatar, ownerId, deputyIds, myRole, members[{uid,name,avatar,role}]}`; `groupEventEffect(event, ownId)` → `{threadId, left: true|false|null, refresh}`; `mergePeople(friends, conversations)`.

Hành động (IPC): `zaloGroupInfo`, `zaloCreateGroup`, `zaloRenameGroup`, `zaloAddGroupMembers`, `zaloRemoveGroupMembers`, `zaloSetGroupDeputy`, `zaloLeaveGroup`, `zaloListFriends`. Mỗi thay đổi xoá cache thành viên (dùng chung với mention) và báo renderer.
Listener `group_event`: xoá cache nhóm; mình bị xoá / tự rời → `left`; mình được thêm lại → bỏ `left`; đổi tên (`update` có `groupName`) → cập nhật `display_name`.

## Frontend

- `zaloGroups.ts` (thuần, vitest): `groupPermissions(myRole)`, `canRemoveMember(myRole, target)`, `filterPeople(people, q)`.
- `ZaloGroupPanel.tsx`: tên + đổi tên, vai của mình, danh sách thành viên (badge Trưởng nhóm / Phó nhóm), menu từng người (Bổ nhiệm phó nhóm / Bỏ phó nhóm / Xoá khỏi nhóm, theo quyền), nút Thêm thành viên (mở `PeoplePicker`), nút Rời nhóm (xác nhận).
- `PeoplePicker.tsx`: tìm + chọn nhiều, gộp bạn bè Zalo và chat 1-1.
- `CreateGroupDialog.tsx`: tên nhóm + `PeoplePicker` (ít nhất 1 người; zca-js từ chối danh sách rỗng).
- Nút "Tạo nhóm" ở đầu danh sách hội thoại; nút "Quản lý nhóm" trên đầu hội thoại nhóm.
- Bản dịch vi/en trong `zaloGroup`.

## Kiểm thử

pytest (`left_at`, route), node (`groupInfoFromResponse`, `groupEventEffect`, `mergePeople`), vitest (`zaloGroups.ts`, panel: badge, quyền theo vai, xác nhận rời nhóm, picker).
