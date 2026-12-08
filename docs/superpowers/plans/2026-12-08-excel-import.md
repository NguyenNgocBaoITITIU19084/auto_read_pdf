# Nhập dữ liệu bằng Excel cho các module hiện có — Kế hoạch triển khai

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Mục tiêu:** Người dùng tải lên một file `.xlsx` để thêm hoặc cập nhật hàng loạt dữ liệu vào mọi tab dữ liệu: Booking, Lịch tàu, Tra cứu Cont, Đầu kéo, Xe tải, Tài xế, Rơ moóc. Luồng làm việc: tải file → **xem trước** từng dòng (Mới / Cập nhật / Bỏ qua / Lỗi) → bấm **Nhập**. Không có gì được ghi vào DB lúc tải file lên.

**Kiến trúc:** Tạo một module backend dùng chung tên `backend/app/services/excel_import.py`. Module này đọc file bằng openpyxl, ánh xạ tiêu đề sang khoá cột, chuẩn hoá giá trị ô, rồi chuyển cho một "importer" riêng của từng tab. Importer **gọi lại đúng hàm nghiệp vụ đang có**, gồm `normalize_manual_booking`, `insert_booking`, `update_booking`, `fleet.create_*`, `fleet.update_*`, `add_*_watchlist_batch`. Nhờ vậy mọi quy tắc sẵn có tự áp dụng: biển số không trùng (kể cả xe trong thùng rác), tự chuyển `not_ready` khi giấy tờ hết hạn, tự móc moóc theo `trailer_plate`, chống trùng Booking No.

Frontend có một `ImportModal` dùng chung, đặt cạnh nút "Xuất Excel" ở mỗi tab.

**Không dùng AI:** ánh xạ cột theo quy tắc cố định. Không gọi Gemini hay LLM nào (xem memory *no-new-ai-features*).

**Tech Stack:** FastAPI + openpyxl 3.1.2 (đã có), SQLite; React + TypeScript + Vitest.

**Tham chiếu:** `docs/excel-export-spec.md`. Tính năng nhập phải "đi ngược" được với tính năng xuất.

---

## Trạng thái (2026-12-08)

Đã làm xong Task 1–7, trừ release note (viết khi ra phiên bản). Đặc tả: `docs/excel-import-spec.md`.
Khác với kế hoạch ban đầu:
- Thông báo thay đổi từ dữ liệu nhập dùng nguồn `manual` (có sẵn), không thêm nhãn `excel`.
- Danh sách lỗi tải về được dựng bằng `/export/excel` sẵn có, không cần route riêng.

## Phạm vi theo module (đã chốt 2026-12-08)

Anh chốt: **mọi tab dữ liệu đều có nhập Excel**, gồm Booking, Lịch tàu, Tra cứu Cont (lịch cont / container), Đầu kéo, Xe tải, Tài xế, và Rơ moóc (giữ lại vì gần như không tốn thêm công).

| Tab giao diện | Tab (`EXPORT_TABS`) | Nhập nghĩa là | Khoá chống trùng | Ghi bằng |
|---|---|---|---|---|
| Booking | `booking` | Thêm hoặc cập nhật booking vào **bộ sưu tập đang chọn** (`collection_id` bắt buộc) | Booking No (không phân biệt hoa thường, khoảng trắng) | `normalize_manual_booking` → `insert_booking` / `update_booking` (giống `/bookings/manual-save`) |
| Lịch tàu | `vessel` | **Nhập dòng lịch tàu** vào bộ sưu tập; có tuỳ chọn đưa luôn vào danh sách theo dõi | (Cảng, Tên tàu, Chuyến), đúng UNIQUE của `vessel_schedules` | `insert_vessel_schedules(col_id, rows, source="excel")` (+ `add_vessel_watchlist_batch`) |
| Tra cứu Cont | `container` | **Nhập dòng container** vào bộ sưu tập; có tuỳ chọn đưa luôn vào danh sách theo dõi | (Số cont, Thời gian sự kiện, Loại sự kiện), đúng UNIQUE của `containers` | `insert_containers(col_id, rows, source="excel")` (+ `add_container_watchlist_batch`) |
| Đầu kéo / Xe tải | `fleet_vehicle` / `fleet_truck` | Thêm hoặc cập nhật xe | `plate_key(plate)` | `fleet.create_vehicle` / `fleet.update_vehicle` |
| Tài xế | `fleet_driver` | Thêm hoặc cập nhật tài xế | SĐT (`phone_key`), không có SĐT thì dùng CCCD | `fleet.create_driver` / `fleet.update_driver` |
| Rơ moóc | `fleet_trailer` | Thêm hoặc cập nhật moóc | `plate_key(plate)` | `fleet_trailers.create_trailer` / `update_trailer` |
| — | `fleet_history`, `fleet_hitch` | **Không hỗ trợ.** Đây là nhật ký do hệ thống ghi. | — | — |

**Lưu ý khi nhập Lịch tàu / Container:** khi tra cứu lại trên ePort (thủ công, auto-sync, hoặc làm mới từ booking), dòng cùng khoá sẽ bị **thay bằng dữ liệu từ cảng**, vì bảng dùng `ON CONFLICT REPLACE`. Đây là hành vi đúng (dữ liệu cảng mới hơn). Màn hình xem trước phải ghi rõ điều này. Các dòng nhập vào cũng chạy qua các bước sẵn có của hàm insert: phát hiện thay đổi, gửi thông báo (nhãn nguồn `excel`), cập nhật cut-off ePort cho booking, cập nhật trạng thái vào cổng của booking.

---

## Global Constraints

- Chỉ nhận `.xlsx` / `.xlsm`. openpyxl không đọc được `.xls`, nên báo lỗi "Hãy lưu lại dạng .xlsx". CSV để giai đoạn sau.
- Giới hạn: tối đa 5 MB và 5.000 dòng mỗi file. Đọc sheet đầu tiên, hoặc sheet người dùng chọn nếu file có nhiều sheet. Dòng tiêu đề là dòng đầu tiên có từ 2 ô trở lên khớp với cột đã biết, tìm trong 10 dòng đầu.
- **Chuẩn hoá ô (bẫy thực tế):**
  - Ô `"null"`, `"NULL"`, `"-"` hoặc rỗng → `""`. File do chính app xuất ghi chữ `null` vào ô trống. Booking đã tự bỏ `null`, còn Fleet `_text` thì không.
  - Ô kiểu `datetime`/`date` của openpyxl → Booking dùng `DD/MM/YYYY [HH:mm]`, Fleet dùng `YYYY-MM-DD`. Ô dạng chữ `DD/MM/YYYY` cũng được đổi sang `YYYY-MM-DD` cho Fleet.
  - Số điện thoại, CCCD, biển số, Booking No mà Excel lưu dạng số (`912345678.0`) → đổi thành chuỗi, bỏ `.0`. Với SĐT 9 chữ số thì thêm số `0` ở đầu. Với CCCD 11 chữ số thì thêm `0` cho đủ 12 số.
  - Trạng thái được ghi bằng nhãn tiếng Việt ("Sẵn sàng", "Đang làm", "Nghỉ phép", …) hoặc bằng mã (`ready`, …). Ánh xạ ngược qua `VEHICLE_STATUS_LABELS`, `DRIVER_STATUS_LABELS`, `TRAILER_STATUS_LABELS`, không phân biệt hoa thường hay dấu.
  - Loại xe: "Đầu kéo" → `tractor`, "Xe tải" → `truck`. Nếu nhập từ tab `fleet_truck` thì mặc định là `truck`.
- **Ánh xạ tiêu đề** (để file xuất ra rồi nhập lại vẫn khớp). Thử theo thứ tự: (1) khoá cột; (2) nhãn mặc định VI và EN trong `translations.ts`, do backend nhận lại qua một bảng alias; (3) tiêu đề đã đổi tên trong **mọi mẫu xuất** của tab đó (`list_export_templates(tab)`). So khớp sau khi đã bỏ dấu, chuyển chữ thường, gộp khoảng trắng. Cột lạ thì bỏ qua và hiện cảnh báo. Thiếu cột bắt buộc thì báo lỗi cả file trước khi đọc dòng.
- **Xem trước rồi mới ghi.** `preview` không ghi gì cả. `commit` gửi lại đúng những dòng đã xem trước (kèm quyết định của người dùng) và **ghi từng dòng**: dòng lỗi không làm hỏng dòng khác, cuối cùng trả về báo cáo. Không làm all-or-nothing, vì các hàm `fleet.create_*` tự mở connection riêng và muốn gộp transaction thì phải sửa lại chúng.
- Lỗi nghiệp vụ (`FleetError` 409 trùng biển số hoặc xe đang trong thùng rác, ngày sai, …) trở thành **lỗi của dòng đó** kèm thông báo tiếng Việt sẵn có. Không được làm sập request.
- Khi dòng đã tồn tại thì có 3 chế độ: **Bỏ qua** (mặc định), **Cập nhật** (chỉ ghi các ô có giá trị, ô trống thì giữ nguyên, dùng `partial=True`), **Ghi đè hết**. Booking dùng lại đúng logic `overwrite` của `manual-save`.
- Ghi log `logger.info("Excel import tab=… created=… updated=… skipped=… errors=…")`. Không ghi nội dung dòng vào log (vì có SĐT, CCCD).
- Test backend: `.venv/bin/python -m pytest tests/test_excel_import.py`. Test frontend: `cd frontend && npm test -- ImportModal`.
- Không thêm `Co-Authored-By` hay dòng ghi công Claude vào commit. Không stage `tests/__pycache__` hay `.superpowers/`.

## File Map

| File | Thay đổi |
|---|---|
| `backend/app/services/excel_import.py` | **Tạo mới.** Đọc workbook, tìm dòng tiêu đề, ánh xạ cột, chuẩn hoá ô, khung `preview`/`commit`, danh sách `IMPORTERS`. |
| `backend/app/services/excel_import_specs.py` | **Tạo mới.** Khai báo cột cho từng tab: khoá, alias, bắt buộc hay không, kiểu (`text`/`date`/`phone`/`plate`/`status`/`int`). |
| `backend/app/api/excel_import.py` | **Tạo mới.** Các route `/import/{tab}/template`, `/import/{tab}/preview`, `/import/{tab}/commit`. |
| `backend/app/main.py` | Đăng ký router mới. |
| `backend/app/schemas/models.py` | `ImportPreviewResponse`, `ImportCommitRequest`, `ImportCommitResponse`. |
| `frontend/src/components/common/ImportModal.tsx` (+ test) | **Tạo mới.** 3 bước: Chọn file → Xem trước → Kết quả. |
| `frontend/src/services/api.ts`, `frontend/src/types/index.ts` | Thêm các lệnh gọi API và kiểu dữ liệu cho tính năng nhập. |
| `BookingTab.tsx`, `VesselTab.tsx`, `ContainerTab.tsx`, `FleetTab.tsx` (Đầu kéo / Xe tải / Tài xế), `TrailerTab.tsx` | Thêm nút **Nhập Excel** cạnh nút Xuất Excel. |
| `backend/app/core/database.py` | Thêm nhãn nguồn `excel` cho thông báo thay đổi lịch tàu / container. |
| `frontend/src/i18n/translations.ts` | Chuỗi hiển thị VI/EN. |
| `tests/test_excel_import.py`, `tests/fixtures/import/*.xlsx` (sinh trong test) | **Tạo mới.** |
| `docs/excel-import-spec.md` | **Tạo mới** (ngắn), đặt cạnh `excel-export-spec.md`. |

---

## API

| Method | Path | Body / Query | Kết quả |
|---|---|---|---|
| GET | `/import/{tab}/template` | — | File `.xlsx` mẫu: tiêu đề đúng, cột bắt buộc tô đỏ, 1 dòng ví dụ, sheet "Hướng dẫn" liệt kê giá trị hợp lệ (trạng thái, loại xe, định dạng ngày). Dựng bằng `export_columns_to_excel`. |
| POST | `/import/{tab}/preview` | multipart `file`, `collection_id?`, `sheet?` | `{ sheets, sheet, columns: [{header, key\|null}], missing_required, rows: [{row_no, status: new\|update\|skip\|error, key, data, errors[], warnings[], existing_id?}], counts }` |
| POST | `/import/{tab}/commit` | `{ collection_id?, mode: skip\|update\|overwrite, rows: [{row_no, data}] }` | `{ created, updated, skipped, errors: [{row_no, message}] }` |

`tab` phải thuộc tập `IMPORT_TABS = EXPORT_TABS − {fleet_history, fleet_hitch}`. Không đúng thì trả 400.

---

### Task 1: Lõi đọc và chuẩn hoá file

**Files:** Tạo `excel_import.py` và `excel_import_specs.py`. Test trong `tests/test_excel_import.py`.

- [ ] Viết test trước (TDD), cho các trường hợp: ô `"null"` → `""`; ô `datetime` → chuỗi ngày đúng định dạng của tab; SĐT `912345678.0` → `0912345678`; tiêu đề có dấu, viết hoa hoặc có khoảng trắng thừa vẫn khớp; dòng tiêu đề nằm ở dòng 3 (phía trên có tiêu đề báo cáo); thiếu cột bắt buộc → lỗi cả file; file `.xls` hoặc file hỏng → 400 kèm thông báo tiếng Việt.
- [ ] `read_workbook(bytes, sheet=None) -> (sheet_names, header_row, rows)`. Dùng `load_workbook(read_only=True, data_only=True)` để công thức trả về giá trị đã tính.
- [ ] `map_headers(tab, headers) -> {col_idx: key}`. Nguồn alias gồm spec, nhãn VI/EN và tiêu đề trong các mẫu xuất của tab.
- [ ] `normalize_cell(kind, value)` cho các kiểu `text/date_dmy/date_iso/phone/id_number/plate/status/int`.
- [ ] Bỏ qua dòng trống hoàn toàn. Dừng đọc khi đã quá `MAX_ROWS`.

### Task 2: Importer Booking

- [ ] Spec cột lấy theo các trường mà `normalize_manual_booking` nhận: Booking No, Carrier, Vessel, ETD, POD, Place of Delivery, Block, TS Port, Equipment Type, Q'ty, Empty Pickup CY, Full Return CY, Port Cargo Cut-off, Ghi chú, Trạng thái. Bắt buộc phải có **Booking No hoặc Vessel**, giống quy tắc hiện tại.
- [ ] Bước preview: với mỗi dòng gọi `normalize_manual_booking`. Có lỗi thì đánh dấu `error`. Nếu `find_duplicate_booking_ids(collection_id, no)` tìm thấy thì đánh dấu `update`/`skip` tuỳ chế độ, ngược lại là `new`. Hai dòng trong **cùng file** trùng Booking No thì dòng sau bị đánh dấu `error` với thông báo "trùng dòng X".
- [ ] Bước commit: `insert_booking` / `update_booking` (giữ nguyên ghi chú, trạng thái và `created_at` khi cập nhật, như `manual-save` đang làm). Trạng thái nhập vào phải nằm trong danh sách `/bookings/statuses`.
- [ ] Test vòng tròn: xuất các booking của một bộ sưu tập bằng mẫu "Tất cả cột" → nhập vào bộ sưu tập rỗng → dữ liệu phải giống nhau.

### Task 3: Importer Đội xe (đầu kéo, xe tải, moóc, tài xế)

- [ ] Spec cột lấy theo `VehicleIn`, `TrailerIn`, `DriverIn` trong `api/fleet.py`. Cột bắt buộc: biển số (xe, moóc) và họ tên (tài xế).
- [ ] Preview gọi `_clean_vehicle/_clean_driver/...` để kiểm tra mà không ghi. Có thể tách thêm một hàm `validate_*` công khai bao lấy chúng, để tránh gọi hàm private. Sau đó tra trùng theo `plate_key` / `phone_key`. Xe trùng biển với một xe **đang trong thùng rác** thì báo lỗi "khôi phục xe đó hoặc xoá hẳn", giữ nguyên câu chữ đang có.
- [ ] Cột "Biển số moóc" trên dòng đầu kéo: khi commit để `create_vehicle` tự móc. Nếu moóc đang móc vào xe khác thì báo lỗi cho dòng đó.
- [ ] Cột tuỳ chọn "Xe phụ trách" (biển số) trên dòng tài xế: **chưa làm ở giai đoạn 1** vì việc gán tài xế còn liên quan đến lịch sử phân công và quy tắc hạng bằng. Ghi nhận vào backlog.
- [ ] Ảnh và giấy tờ scan **không** nhập qua Excel.
- [ ] Test: chuyển `not_ready` khi giấy tờ hết hạn; trùng biển số; SĐT số; ngày `DD/MM/YYYY` → `YYYY-MM-DD`; nhãn trạng thái tiếng Việt.

### Task 4a: Importer Lịch tàu

- [ ] Spec cột lấy theo bảng `vessel_schedules` (khoá thường, `_insert_vessel_rows` nhận được): Cảng (`site_id`), Hãng/Đại lý (`agent`), Tên tàu (`vessel_name`), Chuyến (`in_out_voyage`), Giờ cập (`actual_berth_time`), Giờ rời (`actual_departure_time`), Cắt máng (`closing_time`), Cắt máng ICD (`closing_time_icd`), Mở cổng (`open_ts`, `reefer_open_ts`, `oog_open_ts`, `haz_open_ts`), `in_gate`, Ghi chú (`remarks`). Cột bắt buộc: **Cảng, Tên tàu, Chuyến**.
- [ ] Cảng: nhận cả mã lẫn tên trong `utils/ports.ts`. Backend cần một bản sao danh sách cảng, đặt trong `excel_import_specs.py`. Ô ngày giờ được đổi sang đúng định dạng ePort đang lưu; cần kiểm tra định dạng thực tế trong DB trước khi viết.
- [ ] Preview: dòng trùng khoá với dòng đã có thì đánh dấu `update`, có hiện giá trị cũ và mới của các cột thay đổi. Dòng trùng khoá trong cùng file thì đánh dấu lỗi.
- [ ] Commit: gọi `insert_vessel_schedules(col_id, rows, source="excel")` **một lần** cho cả lô. Trước đó phải thêm `"excel"` vào danh sách nhãn nguồn của thông báo. Nếu tick "Đưa vào danh sách theo dõi" thì gọi thêm `add_vessel_watchlist_batch`; nếu tick "Tra lại trên ePort ngay" thì gọi `/vessels/watchlist/sync`.
- [ ] Chế độ "Bỏ qua dòng đã có": lọc bỏ các dòng đó trước khi insert, vì bảng tự REPLACE.
- [ ] Test: vòng tròn xuất rồi nhập; trùng khoá; cut-off của booking liên kết được cập nhật sau khi nhập.

### Task 4b: Importer Tra cứu Cont

- [ ] Spec cột lấy theo bảng `containers` (danh sách `CONTAINER_SEARCH_COLUMNS`): Số cont (`containerno`, bắt buộc), Cảng (`site_id`), Thời gian sự kiện (`event_time`), Loại sự kiện (`event_type`), Hãng khai thác (`line_oper`), Nhập/Xuất (`im_exp`), Bill/Booking (`bill_book`), Seal (`item_seal_no`), ISO, F/E (`fel`), các cột trọng lượng (`gross`, `tare_wt`, `vgm`, …), Vị trí, Tàu, Cắt máng (`vessel_cutoff`), Ghi chú, …
- [ ] Số cont: viết hoa, bỏ khoảng trắng và gạch, kiểm tra ISO 6346 cùng số kiểm tra; sai thì chỉ cảnh báo, không chặn. Cột trọng lượng dạng `REAL`: nhận `"12.345,6"` và `"12345.6"`; không đọc được thì báo lỗi dòng.
- [ ] Bỏ qua các cột tính sẵn như `customs_status` (suy ra bằng SQL) và `queried_at` (hệ thống tự ghi).
- [ ] Commit: gọi `insert_containers(col_id, rows, source="excel")`, nhờ đó tự chạy `_sync_booking_gate_status` để booking có container vào cổng được đánh dấu. Có thêm 2 tuỳ chọn: "Đưa vào danh sách theo dõi" (`add_container_watchlist_batch`, khoá Cảng + Số cont + Loại sự kiện) và "Tra lại trên ePort ngay".
- [ ] Test: vòng tròn; số cont sai số kiểm tra chỉ ra cảnh báo; trạng thái vào cổng của booking được cập nhật.

### Task 5: API + file mẫu

- [ ] Tạo `api/excel_import.py` gồm 3 route, đăng ký trong `main.py`. Giới hạn kích thước upload. Trả lỗi 400 kèm `detail` tiếng Việt.
- [ ] Route `template`: tạo file từ spec (tiêu đề VI, cột bắt buộc tô màu đỏ) cộng sheet "Hướng dẫn".
- [ ] Test API bằng `TestClient`: preview không ghi gì (đếm số dòng DB trước và sau phải bằng nhau); commit ghi đúng số dòng; tab không hợp lệ trả 400.

### Task 6: Giao diện `ImportModal`

- [ ] **Bước 1 – Chọn file:** kéo thả hoặc chọn file, có nút "Tải file mẫu". Nếu file có nhiều sheet thì cho chọn sheet. Với Booking thì hiện bộ sưu tập đích.
- [ ] **Bước 2 – Xem trước:** bảng ảo hoá (`useVirtualRows`) với huy hiệu Mới / Cập nhật / Bỏ qua / Lỗi, bộ lọc theo trạng thái, tooltip giải thích lỗi; danh sách cột đã khớp và cột bị bỏ qua; nút chọn chế độ khi trùng (Bỏ qua / Cập nhật / Ghi đè); có thể bỏ tick từng dòng.
- [ ] **Bước 3 – Kết quả:** số dòng đã thêm, cập nhật, bỏ qua và lỗi. Có nút "Tải danh sách lỗi" (file Excel các dòng lỗi kèm cột "Lý do", để sửa xong nhập lại). Sau khi đóng thì làm mới bảng (`useServerTable` refresh).
- [ ] Gắn nút **Nhập Excel** vào cả 7 tab: Booking, Lịch tàu, Tra cứu Cont, Đầu kéo, Xe tải, Tài xế, Rơ moóc. Với Lịch tàu và Tra cứu Cont, bước 1 có thêm 2 ô tick: "Đưa vào danh sách theo dõi" và "Tra lại trên ePort ngay". Thêm chuỗi i18n.
- [ ] Test Vitest cho modal: render, đủ 3 bước, gọi API được mock.

### Task 7: Kiểm tra cuối & đóng gói

- [ ] Toàn bộ pytest và vitest đều đạt.
- [ ] Chạy app thật (`/run`): với mỗi tab, xuất Excel → sửa vài ô → nhập lại → kiểm tra kết quả.
- [ ] Thêm `docs/excel-import-spec.md` và release note cho phiên bản kế tiếp.
- [ ] Build Windows/mac: openpyxl đã có sẵn trong bản đóng gói, không cần thêm `hiddenimports`.

---

## Thứ tự làm gợi ý

1. Task 1 → Task 3 (Đầu kéo, Xe tải, Tài xế, Rơ moóc).
2. Task 5 + Task 6: ra bản dùng được sớm cho Đội xe.
3. Task 2 (Booking) → Task 4a (Lịch tàu) → Task 4b (Tra cứu Cont). Lõi đã có sẵn nên mỗi tab chủ yếu là khai báo spec cột, importer và test.
4. Task 7.

Ước lượng: lõi + Đội xe + UI khoảng 2–3 ngày; Booking khoảng 1 ngày; Lịch tàu khoảng 1 ngày; Tra cứu Cont khoảng 1 ngày. Tổng khoảng 5–6 ngày.

## Câu hỏi mở

1. **Đội xe:** có cần gán "Tài xế ↔ Xe phụ trách" ngay trong file Excel ở giai đoạn 1 không? (Mặc định: chưa.)
2. **Mặc định khi trùng:** để "Bỏ qua" (an toàn, đang chọn làm mặc định) hay "Cập nhật ô có giá trị"?
