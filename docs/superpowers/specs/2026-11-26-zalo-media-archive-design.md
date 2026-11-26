# Zalo Media Archive Design

**Date:** 2026-11-26
**Status:** Approved by user (design); spec awaiting review

## 1. Goal

Every photo and file that passes through the Zalo tab is saved once, permanently, to a folder the user can open
in File Explorer and reuse. These are business records (EIR, EDO, booking photos, container photos) and must
never be lost.

Why now: Zalo's CDN deletes photos after roughly three weeks (old links return 404), and the app today only
keeps a photo after someone opens it, in the OS temp folder (`storage.zalo_media_cache_dir()`), which the OS or
the Dashboard clean-up can empty at any time. Booking-scan copies in `zalo-files/` cover only watched chats.

### User decisions

| Question | Decision |
|---|---|
| Where | A folder the user chooses. Default: `Zalo Archive` next to the database. Can be moved to another drive, OneDrive or a network share. |
| What | Every photo and file, including video and voice, from every chat, incoming and outgoing. |
| Layout | By chat, then by month. |

### Out of scope

- Recovering photos Zalo has already deleted. A later, separate piece may import them from Zalo PC's local
  data on Windows once its folder layout is known.
- Previews or a gallery screen for the archive. The user browses it with File Explorer.
- A second mirror copy. Durability beyond one disk comes from pointing the archive at OneDrive or a network share.

## 2. What gets archived

A message is archivable when `media_url` is set and its host is a Zalo file host (`.zdn.vn`, `.zadn.vn`,
`.dlfl.vn`, `.zaloapp.com`), and `msg_type` is `image` or `file`.

Skipped for good (row stored with status `skipped`, never retried): links to other sites and Official Account
cards whose `media_url` is a web page (`baomoi.com`, `zalo.me/s/...`, `zalo.me/v/video/...`), and `.zalo.me`
links in general, since those are pages, not files.

JPEG XL photos (`.jxl`) are saved as JPEG via `zalo_booking.jpeg_variant()`, so they open everywhere. If the
JPEG copy is unavailable, the original `.jxl` bytes are saved; a file that only some viewers can open is
better than no file.

## 3. Folder layout

```
<archive root>\
  <chat name>\
    <YYYY-MM>\
      <YYYY-MM-DD HH-MM-SS> <label>.<ext>
```

- **chat name**: the conversation's `display_name` when its first file is archived (fall back to `thread_id`).
  The folder name is stored per chat in the database and reused, so renaming a chat in Zalo does not split
  its files across two folders.
- **date/time**: the message's `created_at` (Vietnam time, as stored).
- **label**: the file's own name for documents (`EIR_TCLU123.pdf` gives `... EIR_TCLU123.pdf`). For photos,
  the sender name (`sender_name`, or `Tôi` for outgoing).
- **ext**: from the file name, else from the bytes (`detect_file_kind`, JPEG/PNG/PDF magic), else from the URL,
  else `.bin`.

Name rules (Windows is the target):
- Remove `<>:"/\|?*` and control characters; trim trailing dots and spaces; replace reserved names
  (`CON`, `PRN`, `AUX`, `NUL`, `COM1`…`LPT9`) with `_<name>`.
- Keep the full path under 240 characters by shortening the label, then the chat folder name (max 80).
- On a name clash with a different file, add ` (2)`, ` (3)`…

## 4. Data model

New table `zalo_media_archive`, created in `init_db()` beside the other Zalo tables:

| Column | Notes |
|---|---|
| `message_id` | PK, `zalo_messages.id` |
| `account_uid` | as on the message |
| `status` | `pending`, `saved`, `failed`, `expired`, `skipped` |
| `rel_path` | path relative to the archive root, so moving the root needs no rewrite |
| `sha256`, `size` | of the saved bytes |
| `attempts` | download tries so far |
| `next_try_at` | when a `failed` row is tried again |
| `error` | last error, shown in the UI |
| `created_at`, `updated_at` | |

New table `zalo_archive_folders (account_uid, thread_id, folder)` holds the folder name fixed for each chat.

Settings (`system_settings`): `zalo_archive_dir` (empty means the default next to the database).

## 5. Components

### `backend/app/services/zalo_archive.py` (new)

One module with one job: put files into the archive and find them again.

- `archive_root() -> Path`: the setting, or `<data dir>/Zalo Archive`; created on demand.
- `enqueue(message_id)`: insert a `pending` row if none exists, then wake the worker. Cheap; safe to call twice.
- `store_bytes(message_id, data, file_name)`: write already-known bytes (files sent from the app,
  `attach_local_copy`) without downloading.
- `local_path(message_id) -> Optional[Path]`: the saved file, if it exists on disk.
- `local_path_for_url(media_url) -> Optional[Path]`: the same, looked up by link, for the media proxy.
- `stats()`: counts and bytes by status, the root path and free disk space.
- `retry_failed()`: set all `failed` rows to retry now.
- `move_root(new_dir)`: see section 7.

**Worker.** A single daemon thread, started on first use like the booking-scan worker. It repeats:

1. **Sweep:** find messages that are archivable and have no archive row, and insert `pending` rows. This
   catches every way a message can arrive (live listener, outgoing, phone history batch, media filled in
   later by `_fill_missing_media`) without hooking each path. It runs at start-up, after each wake-up and
   every 5 minutes.
2. **Work:** take `pending` rows, plus `failed` rows whose `next_try_at` has passed, newest
   messages first. Newest first because those links are the ones still alive.
3. For each row: reuse a copy already on disk if there is one (`zalo-files/` via `zalo_booking_scans.local_path`,
   or the temp proxy cache by URL hash). Otherwise download with `_download`-style limits (30 s timeout,
   streaming). Write, verify, record.

One download at a time with a short pause between them, so a large first backfill does not flood Zalo's CDN or
the office connection.

### Hooks in existing code

- `api/zalo.py::_after_record` also calls `zalo_archive.enqueue()` for new or updated messages that have a
  `media_url`.
- `api/zalo.py::record_messages_batch` wakes the worker after inserting (the sweep finds the new rows).
- `zalo_booking.attach_local_copy` also calls `zalo_archive.store_bytes()`, for every chat, not only watched ones.
- `api/zalo.py::proxy_zalo_media` serves `local_path_for_url()` first when the file is in the archive.
- `zalo_booking.process` reads the archived copy before downloading.
- A new route `GET /zalo/messages/{id}/file` serves the archived file, so the lightbox and file links still
  work after Zalo deletes the original. The frontend uses it when the message's `archive_status` is `saved`.
- `list_messages` adds `archive_status` to each message (one joined lookup, like `booking_scan`).

## 6. Safety rules

These are the "must never be lost" guarantees:

1. **Atomic write.** Bytes go to `<archive root>/.incoming/<message id>.part` (same volume, so the final rename is atomic), are flushed and `fsync`ed, checked against
   the expected size and sha256, then renamed into place. A crash leaves at most a stray `.part`, removed on the
   next start.
2. **Nothing deletes the archive.** No clean-up target, message delete, chat hide or account switch removes
   archived files or rows. `storage.CLEAN_TARGETS` does not get an archive entry. A test asserts that every
   clean-up target leaves the archive untouched.
3. **Never overwrite.** An existing file with the same name but different content gets a new numbered name.
   Same content means the existing file is reused.
4. **Retry, don't drop.** Network errors and 5xx responses become `failed`, retried after 1 min, 5 min, 30 min,
   2 h, then every 6 h, for as long as the link may be alive. 403/404/410 become `expired`: the file is gone
   from Zalo, and the UI shows how many were lost this way.
5. **Disk full or folder unavailable** (for example a network share that is offline): the worker pauses, keeps
   rows `pending`, records the reason, and shows a warning in the Dashboard card and the Zalo tab header.
   It checks again every 5 minutes and resumes by itself.
6. **Self-check at start-up.** `saved` rows whose file is missing from disk return to `pending`, so a file
   deleted by hand is downloaded again while its link is still alive. The check runs under the archive's I/O
   lock and **keeps the row's `rel_path`** (the next successful save overwrites it), so the app never loses track
   of where a file belongs. It **never resets en masse**: when over half of the saved files (and at least 5) are
   missing at once, nothing is reset (the rows stay `saved`) and a non-blocking warning ("Kho Zalo thiếu
   n/total tệp — không tự tải lại để tránh nhầm ổ; tệp mới vẫn được lưu") is shown while new files keep being
   archived. A requeued or expired row whose file is back with the recorded sha256 is marked `saved` again
   without a download. Nothing recreates `<root>/.incoming` once any row records a path (only the first write
   ever, or a move's new root), so an offline, renamed or unmounted root can never pass for an empty one.
7. Uninstalling the Windows app does not remove its data folder (`nsis.deleteAppDataOnUninstall` is not set);
   keep it that way.

## 7. Moving the archive

`move_root(new_dir)`, from the Dashboard card's **Đổi thư mục** button (an Electron folder picker):

1. Refuse when the target cannot be written (test file write) or has less free space than the archive size
   plus 10%.
2. Pause the worker. Copy every file to the same relative path under the new root and verify each by sha256.
3. Only when every copy is verified: save the new setting, then delete the old files and empty folders.
   On any failure, keep the old setting, leave the old files untouched, and report which file failed.
4. Resume the worker. Progress is reported through `stats()` while the move runs.

## 8. UI

**Dashboard data storage card.** New item "Kho ảnh & file Zalo": the root path, saved files and size,
pending / failed / expired counts, and buttons **Mở thư mục**, **Đổi thư mục**, **Thử lại file lỗi**. No clean-up
button. The existing "Cache ảnh Zalo" item stays cleanable; its files are only a temporary display copy.

**Zalo tab.** A warning line under the header when the archive is paused (disk full or folder missing). No change
to message bubbles beyond images loading from the archive when Zalo no longer has them.

## 9. Testing

Backend unit tests (`tests/test_zalo_archive.py`), with a temp DB and temp archive root:
- Name rules: forbidden characters, reserved names, long names cut under 240, Vietnamese text kept.
- Layout: chat folder fixed at first save and reused after a rename; month folders from `created_at`.
- Clash handling: same name with different bytes gets ` (2)`; same bytes are reused.
- Atomic write: a failure before rename leaves no final file; stray `.part` files are removed at start.
- Status flow with a mocked downloader: 200 gives `saved`, 500 gives `failed` with backoff, 404 gives `expired`,
  web-page links give `skipped`.
- Sweep picks up messages from `record_messages_batch` and from `_fill_missing_media`.
- Reuse of an existing `zalo-files/` copy without downloading.
- Every `storage.clean()` target leaves archive files and rows untouched.
- `move_root`: success moves and verifies; a failed copy keeps the old root and files.

Manual check in the app: a chat with several photos and a PDF; files appear under
`Zalo Archive\<chat>\<month>\`, the Dashboard card counts them, and a photo still shows after its URL is made
unreachable.
