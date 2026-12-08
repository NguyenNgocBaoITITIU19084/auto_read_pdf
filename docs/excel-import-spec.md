# Đặc tả tính năng Nhập Excel

Tính năng ngược chiều với [Xuất Excel](excel-export-spec.md): người dùng tải lên một file `.xlsx` để thêm hoặc cập nhật hàng loạt dữ liệu cho 7 tab. File do chính app xuất ra nhập lại được ngay, không cần sửa.

Mã nguồn:
- Backend: `backend/app/services/excel_import.py` (bộ máy nhập), `backend/app/services/excel_import_specs.py` (khai báo cột của từng tab), `backend/app/api/excel_import.py` (API).
- Frontend: `frontend/src/components/common/ImportModal.tsx`.
- Test: `tests/test_excel_import.py`, `frontend/src/components/common/ImportModal.test.tsx`.

## Luồng sử dụng

1. Bấm **Nhập Excel** trên tab. Tab Booking, Lịch tàu và Tra cứu Cont cần chọn bộ sưu tập trước.
2. Chọn hoặc kéo thả file. App **xem trước** từng dòng và gắn nhãn Mới / Cập nhật / Bỏ qua / Lỗi kèm lý do. Lúc này chưa ghi gì.
3. Chọn cách xử lý dòng đã có:
   - **Bỏ qua** (mặc định): giữ nguyên dữ liệu đang có.
   - **Cập nhật ô có giá trị**: ô trống trong file giữ giá trị cũ.
   - **Ghi đè toàn bộ**: ô trống trong file xoá giá trị cũ.
4. Bỏ tick những dòng không muốn nhập, rồi bấm **Nhập N dòng**.
5. Xem kết quả. Nếu có lỗi, bấm **Tải danh sách lỗi** để lấy file Excel các dòng lỗi kèm cột "Lý do lỗi", sửa xong nhập lại.

## Từng tab

| Tab | Nhận biết dòng đã có | Ghi bằng |
|---|---|---|
| Booking | Booking No (không phân biệt hoa thường, khoảng trắng) | `normalize_manual_booking` → `insert_booking` / `update_booking` / `set_booking_status` |
| Lịch tàu | Cảng + Tên tàu + Chuyến | `insert_vessel_schedules` |
| Tra cứu Cont | Số cont + Thời gian tác nghiệp + Loại tác nghiệp | `insert_containers` |
| Đầu kéo / Xe tải | Biển số (`plate_key`) | `fleet.create_vehicle` / `update_vehicle` |
| Tài xế | SĐT (`phone_key`), không khớp SĐT thì dùng CCCD; SĐT mới mà CCCD là của một tài xế đã có SĐT khác thì báo lỗi dòng | `fleet.create_driver` / `update_driver` |
| Rơ moóc | Biển số | `fleet_trailers.create_trailer` / `update_trailer` |

Vì đi qua đúng các hàm mà form nhập tay đang dùng, mọi quy tắc sẵn có đều áp dụng:
- Biển số không được trùng, kể cả với xe đang trong thùng rác.
- Giấy tờ đã hết hạn thì xe hoặc tài xế tự chuyển sang "Không sẵn sàng".
- Cột "Moóc" của đầu kéo tự móc moóc theo biển số.
- Lịch tàu tự cập nhật cut-off cho booking; container tự cập nhật trạng thái "Đã hạ bãi".

**Lịch tàu / Tra cứu Cont:** mỗi dòng được ghi trọn cả dòng (bảng dùng `INSERT OR REPLACE`).
- Các cột không có trong file, như `item_key` của ePort, được giữ nguyên.
- Số Booking của container không bao giờ bị xoá trắng.
- Khi tra lại trên ePort, dữ liệu của cảng sẽ thay dòng đã nhập.
- Bước xem trước có 2 ô tick: "Đưa vào danh sách theo dõi" và "Tra lại trên ePort ngay". Hai ô này dùng các API danh sách theo dõi sẵn có.

Đầu kéo khác xe tải: nhập biển số của một xe tải vào tab Đầu kéo sẽ báo lỗi dòng, và ngược lại.

## Đọc file

- Chỉ nhận `.xlsx` và `.xlsm`. File `.xls` bị từ chối kèm hướng dẫn lưu lại thành `.xlsx`.
- Tối đa 5 MB và 5.000 dòng. Có thể chọn sheet khi file có nhiều sheet.
- **Dòng tiêu đề** là dòng khớp nhiều cột nhất trong 10 dòng đầu, nên phía trên có thể có dòng tên báo cáo.
- **Khớp tên cột** sau khi bỏ dấu, chuyển chữ thường và gộp khoảng trắng. Một cột được nhận nếu tên khớp với một trong các tên sau:
  - khoá cột;
  - nhãn tiếng Việt hoặc tiếng Anh của bảng;
  - tên gọi khác khai báo trong `excel_import_specs.py`;
  - tên cột đã đổi trong **mẫu xuất** của tab.
- Cột lạ bị bỏ qua kèm cảnh báo. Cột chỉ có lúc xuất (STT, Giấy tờ, Ngày thêm, …) bị bỏ qua không cảnh báo.
- **Chuẩn hoá ô:**
  - `null`, `-` và ô rỗng được coi là trống.
  - Ô ngày của Excel được đổi theo định dạng app lưu cho từng tab:
    - Booking: `DD/MM/YYYY [HH:mm]`.
    - Đội xe: `YYYY-MM-DD`.
    - Lịch tàu: `HH:mm DD/MM/YYYY`.
    - Container: `YYYY-MM-DD HH:MM:SS`.
  - SĐT bị Excel lưu dạng số được thêm lại số 0 đầu. CCCD 11 số được thêm số 0 cho đủ 12 số.
  - Trạng thái nhận cả chữ tiếng Việt, tiếng Anh lẫn mã (`ready`, …).
  - Cảng nhận cả mã (`CTL`) lẫn tên (`Cát Lái (CTL)`).
  - Trọng lượng nhận cả `12,5` lẫn `12.345,6`.
  - Số container sai số kiểm tra ISO 6346 chỉ bị cảnh báo, không bị chặn.
- Bước nhập đọc lại từng ô và kiểm tra lại từng dòng, không tin dữ liệu gửi lên từ bước xem trước. Dòng lỗi không làm hỏng các dòng khác.

## API (`/api/v1`)

| Method | Path | Vào | Ra |
|---|---|---|---|
| GET | `/import/{tab}/template` | — | File mẫu `.xlsx`: cột bắt buộc tô đỏ, có sheet "Hướng dẫn" |
| POST | `/import/{tab}/preview` | multipart `file`, `mode`, `collection_id?`, `sheet?` | `{sheets, sheet, header_row, columns, warnings, mode, counts, rows[{row_no, status, data, errors, warnings, existing_id}]}` |
| POST | `/import/{tab}/commit` | `{mode, collection_id?, rows[{row_no, data}]}` | `{created, updated, skipped, errors[{row_no, message}]}` |
| GET | `/import/tabs` | — | Các cột nhập được của từng tab |

`tab` là một trong: `booking`, `vessel`, `container`, `fleet_vehicle`, `fleet_truck`, `fleet_driver`, `fleet_trailer`. Tab khác hoặc file hỏng trả về 400 kèm `detail` tiếng Việt.

## Chưa làm

- Gán tài xế với xe phụ trách qua Excel.
- Nhập ảnh và giấy tờ scan.
- Nhập file CSV.
- Lịch sử phân công và lịch sử móc moóc là nhật ký do hệ thống ghi, nên không nhập.
