# Đổ dầu qua Zalo — kế hoạch thay đổi ngày 17/12/2026

Mỗi lượt có **một người gửi phiếu** (Quản lý hoặc Điều phối, còn gọi là Điều độ) và **Bảo vệ báo thực tế**. Bỏ vai trò Tài xế trong module đổ dầu. Giữ nguyên các chức năng tài xế ở module khác.

**Chỉ ghi vào báo cáo sau khi người dùng duyệt thủ công từng lượt.** Khi Bảo vệ gửi xác nhận, hệ thống lưu ngay bản nháp, kể cả khi hệ thống chưa từng thấy phiếu Quản lý hoặc Điều phối. Ảnh gửi duyệt là dữ liệu bổ sung.

## Luồng đề xuất

```mermaid
flowchart TD
    A["Quản lý HOẶC Điều phối gửi 1 ảnh phiếu<br/>Nhóm chung hoặc tin riêng"] --> B["Ghi người gửi và giờ Zalo<br/>Xem việc gửi phiếu là duyệt cho đổ"]
    B --> C["Tiến hành đổ dầu"]
    B --> D{"Mẫu phiếu nào?"}
    D -->|App mới| E["Bật thông báo một lần<br/>Chưa tạo phiếu thủ công"]
    E --> F["Người dùng tự tạo phiếu trên app cũ"]
    F --> G["Đánh dấu Đã tạo phiếu thủ công"]
    D -->|App cũ| H["Không cần nhắc"]
    D -->|Chưa rõ| I["Cho xem ảnh và chọn lại mẫu"]
    I --> D
    C --> J["Bảo vệ gửi nhóm 4 ảnh<br/>Phiếu · Biển số · Trụ bơm · ODO"]
    J --> P["Tạo hoặc cập nhật bản nháp<br/>Chưa tính vào báo cáo"]
    P --> K["Đọc tin và ảnh Bảo vệ<br/>Số phiếu · ODO · Lít thực tế · Giờ Zalo"]
    K --> L{"Bộ ảnh và số liệu Bảo vệ đầy đủ, nhất quán?"}
    L -->|Có| M["Chờ duyệt · Chưa tính vào báo cáo"]
    M --> Q{"Người dùng kiểm tra ảnh và số liệu"}
    Q -->|Cần sửa| N
    Q -->|Bấm Duyệt và ghi vào báo cáo| R["Đã duyệt · Tính vào báo cáo và thống kê"]
    L -->|Thiếu hoặc mâu thuẫn| N["Giữ bản nháp, chỉ rõ phần cần kiểm tra"]
    N -->|Bổ sung hoặc sửa| K
    O["Quản lý hoặc Điều phối gửi riêng<br/>Hệ thống không thấy phiếu"] --> C
```

Hai việc chạy song song. Có thể chốt số liệu thực tế khi việc nhập app cũ còn tồn. Tạo xong trên app cũ cũng không tự chốt lượt đổ. Cuối tháng lọc các phiếu app mới còn **Chưa tạo phiếu thủ công** để xử lý trước khi đối soát.

## Quy tắc đề xuất cần thống nhất khi triển khai

- **Phân vai** trong mục Đổ dầu → Nhóm Zalo → Thành viên. Tìm và chọn nhiều người cho mỗi vai trò. Mặc định mỗi người một vai trò trong nhóm, có thể đổi hoặc bỏ gán. Lưu theo tài khoản Zalo, ID nhóm và ID thành viên. Hiển thị người gửi phiếu và người báo thực tế riêng. Không suy vai trò từ tên hoặc quyền quản trị nhóm. Người chưa gán không tự tạo báo cáo hoặc phát thông báo.
- **Tin riêng** chỉ đọc được nếu tài khoản kết nối có tin đó. Theo dõi chat riêng của người đã gán khi được cấu hình. Nếu chỉ thấy bộ ảnh Bảo vệ, lưu ngay bản nháp. Khi đủ dữ liệu Bảo vệ, chuyển sang Chờ duyệt. “Chưa thấy ảnh gửi phiếu” chỉ là ghi chú, không tính là thiếu ảnh hay lỗi đối chiếu. Không tự suy ra mẫu app hay phát nhắc từ ảnh Bảo vệ. Khi ảnh gửi phiếu đến sau và khớp, bổ sung vào lượt cũ kể cả khi đã chốt, không cộng lại lít hoặc đổi giờ báo cáo.
- **Ngày giờ** dùng thời điểm gửi tin báo của Bảo vệ trên Zalo theo giờ Việt Nam. Nếu chỉ có ảnh, đề xuất lấy giờ gửi ảnh cuối trong bộ 4 ảnh gốc, không đổi khi đọc lại hay bổ sung sau. Lưu giờ gửi phiếu riêng.
- **Số liệu** đọc số phiếu từ tin hoặc ảnh phiếu của Bảo vệ, đối chiếu biển số, lấy lít thực tế từ trụ và ODO từ đồng hồ. Đối chiếu với chữ Bảo vệ gửi kèm. Nếu lệch, giữ cả hai để kiểm tra. Lít yêu cầu và khoảng km trên ảnh gửi phiếu không thay thế số thực tế. Thiếu ảnh hiển thị đúng loại còn thiếu. Không gom hai lượt chỉ vì cùng xe hoặc cùng số lít.
- **Mẫu mới** trong ảnh có Driver App, mục Đổ dầu, ngày, trạng thái, biển số, lượng yêu cầu và khoảng km. Nhận dạng theo tổ hợp dấu hiệu, hỗ trợ chọn lại thủ công. “Chờ duyệt” là trạng thái hiển thị trên ảnh, tách khỏi việc gửi phiếu qua Zalo và tình trạng nhập app cũ. Ví dụ 50F-22917, 400 lít, 17/12/2026 chưa thấy số phiếu. Vẫn nhắc ngay khi nhận diện được mẫu và người gửi hợp lệ. Không lấy 148.422 km làm ODO thực tế.
- **Ghép lượt** ưu tiên số phiếu chuẩn hóa trong cùng tài khoản và nhóm nghiệp vụ, kiểm tra biển số. Khi thiếu mã, gợi ý theo xe, thời gian và lít yêu cầu, cho người dùng xác nhận liên kết nếu chưa chắc. Giữ riêng mã trên từng nguồn nếu app cũ và mới dùng mã khác nhau. Cho phép ghép tin riêng với báo cáo nhóm. Không tự ghi đè lượt đã chốt.
- **Lời nhắc** ví dụ “50F-22917 · 400 lít — Cần tạo phiếu thủ công trên app cũ”. Bấm để mở ảnh gốc. Đóng thông báo vẫn giữ trạng thái chưa tạo. Chỉ người dùng chuyển sang đã tạo, có thể hoàn tác. Lưu người thao tác nếu có định danh và thời điểm. Không tự tạo phiếu hay gửi tin Zalo.

## Thứ tự sửa

| Bước | Phạm vi và kết quả |
| --- | --- |
| 1. Dữ liệu và thành viên | Tận dụng `zaloGroupMembers` trong `electron/preload.js`. Thêm API đọc/ghi phân vai trong `backend/app/api/fuel.py` và bảng theo nhóm trong `core/fuel.py`. Bảng `fuel_photo_roles` hiện chỉ theo tài khoản và người gửi. Giữ nhãn lịch sử, không đổi driver thành điều phối. Cố định vai trò lúc nhận tin. Giữ số liệu đã chốt và tránh tính lại lịch sử theo điều kiện mới. |
| 2. Tiếp nhận | Tách đường xử lý tin chữ, chú thích và ảnh theo vai trò ở `core/fuel.py`, `services/fuel_photos.py`. Áp dụng đồng nhất khi nhận trực tiếp, đồng bộ và đọc lại. Thêm nhận dạng mẫu vào `services/fuel_photo_parser.py` và bộ đọc Gemini. Lưu ảnh gửi phiếu kể cả khi chưa có mã. |
| 3. Đối chiếu | Sửa `core/fuel_reconciliation.py`, `_confirm_figures`, `_derived` và bộ lọc thống kê. Thay yêu cầu 1+4+4 bằng một ô gửi phiếu dùng chung và bốn ô Bảo vệ. Bỏ phụ thuộc vào biển số ảnh Quản lý và giờ trụ bơm. Phân biệt nhiều người cùng vai trong nhóm với nhiều người gửi ảnh lẫn trong một lượt. Kiểm tra tại backend để chỉ thao tác duyệt thủ công mới chuyển lượt Zalo sang `confirmed`. Dùng `_counts_as_fill` để loại lượt chưa duyệt khỏi báo cáo, tổng lít và tính tiêu hao. |
| 4. Nhắc nhập app cũ | Lưu loại mẫu mới/cũ/chưa rõ, trạng thái nhập thủ công chỉ áp dụng mẫu mới, thời điểm đã nhắc và nhật ký thay đổi. Tách khỏi trạng thái chốt báo cáo. Chống nhắc lặp theo ID tin, mã phiếu hoặc ảnh trùng trong cùng lượt. Khi quét lịch sử chỉ cập nhật danh sách tồn. Thông báo trong app và qua Electron khi chạy nền, kể cả khi chưa mở tab Đổ dầu. |
| 5. Giao diện | Sửa kiểu dữ liệu API, `FuelTab.tsx`, `FuelReconciliation.tsx`, `FuelReviewPanel.tsx`. Trong danh sách Chờ duyệt, cho xem ảnh gốc, kiểm tra và sửa số liệu. Tách nút **Duyệt và ghi vào báo cáo** khỏi **Lưu nháp** và **Đã tạo phiếu thủ công**. Nếu thấy ảnh duyệt, hiện tên và vai trò người gửi. Hiển thị số ảnh thực nhận của Bảo vệ (0/4 đến 4/4), giờ Zalo, số yêu cầu và thực tế riêng. Thêm bộ lọc theo người, vai trò, tháng và trạng thái nhập app cũ. Phiếu chưa ghép vẫn xuất hiện trong danh sách cần nhập. |
| 6. Kiểm thử | Cập nhật các test fuel ở backend, frontend và test thông báo Electron. So sánh báo cáo trước và sau chuyển đổi trên bản sao dữ liệu. |

## Các tình huống nghiệm thu

1. Gán hai Quản lý, ba Điều phối và nhiều Bảo vệ cùng nhóm. Bất kỳ một Quản lý hoặc Điều phối nào gửi một ảnh đều đủ bước gửi phiếu. Hai người trùng tên vẫn theo dõi riêng.
2. Phiếu cũ gửi nhóm và phiếu mới gửi riêng đều ghép được với bộ 4 ảnh nhóm. Chỉ phiếu mới nhắc. Gửi lại cùng ảnh, đồng bộ lại, khởi động lại không làm mất trạng thái hoặc tạo thêm lượt.
3. Phiếu mới chưa có mã vẫn nhắc. Hai lượt cùng xe trong ngày không tự ghép nhầm. Tin Bảo vệ đến trước ảnh phiếu vẫn xử lý được.
4. Bảo vệ gửi thiếu ảnh, ảnh mờ, tin chữ lệch với ảnh, hoặc hai xe gửi xen kẽ đều có đường kiểm tra. Không tính trùng tin chữ và ảnh. Giờ trụ bơm và giờ Zalo khác tháng thì báo cáo theo giờ Zalo.
5. Chốt trước khi nhập app cũ và nhập app cũ trước khi chốt đều đúng. Đóng thông báo không đánh dấu đã tạo. Bộ lọc cuối tháng tìm được phiếu còn tồn.
6. Chỉ có 4 ảnh hợp lệ của Bảo vệ trong nhóm, không có tin duyệt ở bất kỳ chat nào. Lưu một bản nháp BV 4/4, chờ người dùng duyệt thủ công rồi mới tính đủ lít đúng một lần. Ảnh duyệt đến sau không tạo dòng thứ hai.
7. Không yêu cầu ảnh Tài xế cho lượt mới. Dữ liệu cũ có nhãn driver vẫn mở được, tổng lít lịch sử và các dòng nhập tay được bảo toàn.
8. Thử cả hai trường hợp có và không có ảnh Quản lý hoặc Điều phối. Dù dữ liệu khớp, lưu nháp, đọc lại tin, khởi động lại hay đánh dấu đã tạo phiếu app cũ đều không thêm lượt vào báo cáo hoặc thống kê. Bấm **Duyệt và ghi vào báo cáo** mới tính lượt đó. Bấm lặp không nhân đôi số lít.
