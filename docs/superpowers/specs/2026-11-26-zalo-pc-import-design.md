# Import from Zalo PC — Design

**Date:** 2026-11-26
**Status:** Decisions approved by user; spec awaiting review
**Builds on:** `2026-11-26-zalo-media-archive-design.md` (the permanent archive)

## 1. Goal

Old photos and documents that Zalo has already deleted from its servers (links older than about 3–4 weeks
return 404) still exist on the user's Windows PC, inside the folder Zalo PC stores its data in. Copy them into the
permanent archive, in the right chat and attached to the right message where possible, so the "Ảnh, file, link"
panel shows them again.

The app only **reads** Zalo PC's folder. It never changes, moves or deletes anything there, and it does not touch
Zalo PC's message databases, which are encrypted.

## 2. What Zalo PC keeps on disk (observed on the user's machine)

The user chose the Zalo PC data location `D:\Zalo Data`. Under it:

```
D:\Zalo Data\
  media\<account uid>\ZaloDownloads\
    picture\.rescache                       JSON {"data": {"<folder>": [1, bytes], ...}}: one entry per chat
    picture\<thread id>[_group]\            one folder per chat; "_group" marks a group
      .rescache                             JSON {"data": {"<file name>": [0, bytes], ...}}
      z<13 digits>_<32 hex>.jxl             one photo (JPEG XL, magic FF 0A)
    file\.rescache                          JSON {"data": {"<md5>": [0, bytes]}}
    file\<md5 of content>                   documents and some photos, no extension (PDF, JPEG, WEBP… by magic)
    fileNoise\…                             encrypted by Zalo: ignored
    fileThumb\, Cache\                      empty or thumbnails: ignored
  message\Database\…                        Zalo's message databases, encrypted: never read
```

Sizes on the user's PC: `picture` has 217,827 photos (34 GB) in a few hundred chat folders, and `file` has 217
documents (375 MB). `<account uid>` is the Zalo account id, the same value the app stores as `account_uid`.

Working assumptions, which the scan's dry run measures and reports instead of trusting:
- **A1.** The `<thread id>` folder name, without `_group`, equals the app's `thread_id`.
- **A2.** `z<digits>` is the Zalo message id, the value the app stores as `zalo_messages.msg_id`.
- **A3.** A file message's `params.checksum` (sent by Zalo with every file) is the MD5 of the file, so it equals
  the file's name in `file\` (that name was confirmed to be the content MD5).

## 3. User decisions

| Question | Decision |
|---|---|
| Which chats | **The user picks chats** from a list of every chat Zalo PC has photos for. |
| Photo format | **Convert JXL to JPEG**, so files open everywhere. Same as photos the archive downloads. |
| Photos of messages the app doesn't have | **Import them and show them in the panel**, dated by when Zalo PC saved them. |

## 4. Matching rules

**Photos** (`picture\<folder>\z<n>_<hash>.jxl`):
1. `thread_id` = the folder name without `_group`; `thread_type` = group if the suffix is present.
2. If a message exists with `(account_uid, thread_id, msg_id = n)`:
   - if it is already `saved` in the archive, skip;
   - otherwise convert and store it as that message's archived file (status `saved`).
3. If there is no such message, create a placeholder message, with `status = 'zalo_pc'` (the existing `status` column marks placeholders; there is no `source` column), and store the photo for it:
   - `msg_id = n`, `msg_type = 'image'`, `direction = 'in'`, `sender_id = ''`, `sender_name = ''`,
     `content = ''`, `media_url = ''`;
   - `created_at` = the file's modification time in Vietnam time;
   - `status = 'zalo_pc'`.
   If the conversation row is missing, create it with `display_name = "Chat <thread id>"`; a later contact sync
   renames it.
4. When a real message with the same `msg_id` later arrives through phone sync or the live listener, the
   placeholder is **upgraded in place**: its direction, sender, time, type and content are overwritten and its
   `status` is reset. The archived file stays attached because the row id does not change. This needs one change
   in `record_message` and `record_messages_batch` duplicate handling: a duplicate whose existing row has
   `status = 'zalo_pc'` is updated instead of skipped.

**Documents** (`file\<md5>`):
1. The bridge starts saving `params.checksum` for file messages into a new column `zalo_messages.media_checksum`.
   A history re-sync ("Đồng bộ tin nhắn", 1 year) fills it for old messages, through the same duplicate-update path,
   which fills an empty checksum.
2. A file whose name equals some message's `media_checksum` is stored as that message's archived file.
3. Unmatched documents are copied to `<archive>\Zalo PC - chưa rõ chat\<YYYY-MM>\<date time> <md5 prefix><ext>`, with
   the extension from the file's magic bytes. They are not shown in the panel because there is no chat to show them
   in. They are counted in the import summary.

**Never twice:** an import item is keyed by its source path and recorded with its outcome, so re-running the
import, or importing another chat later, never duplicates a file. The archive's own same-content reuse in `_place`
is the second guard.

## 5. Components

### 5.1 `backend/app/services/zalo_pc_import.py` (new)

- `scan(root: str) -> dict`.
  - **Validation.** `root` may be `D:\Zalo Data` itself or any folder inside it. Find
    `media\<active account uid>\ZaloDownloads`. Refuse with a clear message:
    - when the active Zalo account has no folder there;
    - when no Zalo account is connected in the app.
    List the other account ids found, so the user knows that Zalo PC holds another account.
  - **Chat list.** Read `picture\.rescache` (fast, with no directory walk) to list every chat folder with its byte
    size. For each chat, count photos from the folder's `.rescache`, and give:
    - a display name from `zalo_conversations` when known, else "Chat <id>";
    - whether it is a group;
    - whether the app already has the chat;
    - how many of its photos are already saved in the archive.
  - Also returns the document count and size from `file\.rescache`.
  - If a `.rescache` is missing or unreadable, fall back to listing the folder.
- `dry_run(root, thread_folders: list[str]) -> dict`. Without writing anything, reports for the chosen chats:
  photos in total, photos that match a message (A2), photos already saved, photos that would get a placeholder,
  documents matched by checksum (A3), documents unmatched, estimated GB after conversion (JXL size × 1.8), and
  free space on the archive's drive.
- `start(root, thread_folders, include_documents: bool) -> dict`. Records the job and its items, then wakes the
  import worker. Returns the job state.
- `stats() -> dict`. Job state: `idle` / `running` / `paused` / `done` / `failed`, done/total, current chat,
  per-outcome counts, last error.
- `cancel()`. Stops after the current file. Already imported files stay.
- **Worker.** One daemon thread, separate from the download worker, one file at a time.
  1. Read the source file. Zalo PC may hold it open, so open it read-only and shared.
  2. Convert JXL to JPEG (quality 92, EXIF kept when present).
  3. Store the bytes through the archive, under the archive's `_io_lock` per file:
     - for a message, `zalo_archive.store_bytes(message_id, jpeg)`;
     - for an unmatched document, a new `zalo_archive.store_loose(rel_dir, name, data)`.
  4. Record the outcome on the item.

  It honours the archive's offline and disk-full gates: on an OSError from the archive it pauses the job and keeps
  the item pending. A corrupt or undecodable file is marked `failed` and the job moves on. It pauses 20 ms between
  files so the app stays responsive.
- **Tables.**
  - `zalo_pc_import_jobs (id, root, account_uid, state, created_at, updated_at, error)`.
  - `zalo_pc_import_items (account_uid, source_rel, job_id, kind, thread_id, msg_id, size, status, message_id,
    error)`, primary key `(account_uid, source_rel)`. `source_rel` is the path relative to `ZaloDownloads`; per
    account it is unique across jobs, which gives "never twice" while a second Zalo account can still import the
    same file names. A start that would add nothing (every file already imported) creates no job and says so.
  - Statuses: `pending`, `saved`, `skipped_existing`, `placeholder_saved`, `loose_saved`, `failed`.
- **Resume.** A job left `running` at shutdown resumes on the next start, from its pending items.

### 5.2 JPEG XL decoding

- Add the `pillow-jxl-plugin` dependency (pip; ships wheels for Windows x64 and macOS), imported lazily.
- `zalo_pc_import.jxl_to_jpeg(data: bytes) -> bytes`.
- The PyInstaller spec needs the plugin's native module listed in `hiddenimports`/`binaries`. Verifying the Windows
  build is part of this work, not a follow-up.
- If the decoder cannot be loaded, `scan` reports it and photo import is disabled, so the app never silently stores
  undecodable files. Documents still import.

### 5.3 Changes to existing code

- `zalo_archive.store_loose(rel_dir, name, data) -> str`. The same atomic, no-clobber write as `store_bytes`, but not
  tied to a message.
- `core/zalo.py`:
  - add the `media_checksum` column (placeholders use `status = 'zalo_pc'`, with no `source` column; migration in `create_zalo_tables`, `ALTER TABLE ... ADD COLUMN`
    guarded);
  - make the duplicate handling in `record_message` and `record_messages_batch` upgrade `zalo_pc` placeholders and
    fill an empty `media_checksum`.
- `electron/zalo_bridge.js`: carry `params.checksum` as `media_checksum` in `parseObjectPayload` and
  `parseSyncedMessage` output, plus the batch and incoming payloads. The API models accept the new field.
- `zalo_media.list_media`: unchanged. Placeholders are ordinary image messages, so they show up. Their sender shows
  as "Không rõ" until upgraded.
- API (`api/zalo.py`):
  - `POST /zalo/pc-import/scan {root}`;
  - `POST /zalo/pc-import/dry-run {root, threads}`;
  - `POST /zalo/pc-import/start {root, threads, include_documents}`;
  - `GET /zalo/pc-import`;
  - `POST /zalo/pc-import/cancel`.

### 5.4 UI

A **"Nhập từ Zalo PC"** button in the Dashboard storage card's Zalo archive row opens a modal. It only appears in
the Windows/Electron app; on other systems it says it's for Windows.

1. **Chọn thư mục.** An Electron folder picker, pre-filled with `D:\Zalo Data` when that exists, and remembered
   afterwards. Then the scan runs.
2. **Chọn chat.**
   - A list sorted by size: checkbox, name, group badge, photo count, size, and "đã lưu X" when some are already
     archived.
   - Search box, "Chọn tất cả", and a running total of the selected GB.
   - A separate checkbox for "Tài liệu (217 file)".
3. **Kiểm tra.** The dry-run summary: matched to messages, new placeholders, documents matched or unmatched, GB
   needed vs free space. "Nhập" is disabled when space is short.
4. **Đang nhập.** A progress bar, current chat, counts per outcome, and Cancel. The modal can be closed: progress
   also shows in the storage card row, and the job continues in the background and survives a restart.

## 6. Safety

- Read-only on Zalo PC's folder. Files are opened shared and read-only, and nothing is written there.
- Never read Zalo's encrypted databases or `fileNoise`.
- All writes go through the archive's atomic, never-overwrite path and its offline and disk-full gates.
- Account check: import only from the folder of the account currently connected in the app, so one account's
  photos never land in another account's chats.
- Placeholders are marked (`status = 'zalo_pc'`) and are only ever upgraded, never deleted.

## 7. Testing

Backend unit tests build a fake `ZaloDownloads` tree in a temp folder:
- small JXL files produced by the plugin from a tiny JPEG;
- `.rescache` JSON files;
- `file\<md5>` documents.

They cover:
- scan validation: wrong account, missing folder, no session;
- chat list from `.rescache`, and the fallback when it is missing;
- dry-run counts;
- photo matched to an existing message (saved, opens as JPEG), and already-saved photos skipped;
- placeholder creation and its later upgrade by phone-sync batch and live message, keeping the archived file;
- document matched by checksum, and unmatched documents going to the loose folder;
- re-running never duplicates;
- an undecodable file is marked failed and the job continues;
- archive offline pauses the job;
- resume after restart.

Bridge: checksum carried into the payloads.

Frontend: modal steps, the selection total, disabled "Nhập" when space is short, progress.

Manual: a Windows build reading the real `D:\Zalo Data` with a few small chats first, then the dry-run numbers
compared with Zalo PC.

## 8. Out of scope

- Reading Zalo PC's message databases, which are encrypted, to recover old text or exact senders and times.
- `fileNoise`, which is encrypted.
- Videos and voice notes. None seen as plain files.
- Importing from a Zalo PC folder of a different account than the connected one.
