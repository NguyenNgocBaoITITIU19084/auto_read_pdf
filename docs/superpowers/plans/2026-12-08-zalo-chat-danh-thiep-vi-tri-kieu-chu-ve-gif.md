# Kế hoạch: Danh thiếp, Vị trí, Kiểu chữ, Vẽ, GIF cho chat Zalo

Ngày lập: 08/12/2026 · Nhánh hiện tại: `feat/excel-import`

## Hiện trạng

| Tính năng | Gửi đi | Nhận về (đang hiển thị) | zca-js 2.4.0 có sẵn |
|---|---|---|---|
| Danh thiếp | Chưa có | Sai: avatar người trong danh thiếp hiện như một **ảnh** | `sendCard({ userId, phoneNumber })` |
| Vị trí | Chưa có | Chỉ hiện chữ "tiêu đề — mô tả", **mất toạ độ** (msgType 18) | Không có, phải tự gọi `forward` với msgType 7 qua `api.custom` (Minara đã làm, cùng zca-js 2.4.0) |
| Kiểu chữ | Chưa có | Chỉ hiện chữ thường, mất in đậm, màu… | `sendMessage` nhận `styles` (đậm, nghiêng, gạch chân, gạch ngang, 4 màu, chữ nhỏ/to, danh sách) |
| GIF | Chưa có | Hiện như ảnh (cần kiểm tra có động không) | `searchGiphyGif`, `getGiphyGifTrending` (Zalo tự gọi Giphy, app không thêm dịch vụ ngoài) |
| Vẽ | Chưa có | Hiện như ảnh (đúng) | Không cần API riêng, gửi ảnh PNG như đính kèm thường |

Tham khảo Minara CSKH: `apps/api/src/gateway/adapters/zalo.ts` (`sendCard`, `sendLocation`, `searchGifs`, `sendGif`)
và `apps/web/src/pages/chat/components/modals/` (`LocationModal`, `GifModal`, `TextStyleModal`, `DrawingModal`).

## Giao diện chung: nút "Tính năng" (+) trong ô soạn tin

Ô soạn tin đã có đính kèm, biểu tượng cảm xúc, ghi âm. Thêm 5 nút nữa sẽ không vừa cửa sổ chat 380px, nên gom vào
**một nút "+"** mở lưới nhỏ giống bảng "Tính năng" của Zalo: Danh thiếp · Vị trí · Vẽ hình · Kiểu chữ.
GIF đi vào bảng biểu tượng cảm xúc thành **tab thứ ba** (Biểu tượng · Nhãn dán · GIF), như Zalo.

## Đợt 1: GIF và Vẽ (nhỏ, chỉ gửi dưới dạng ảnh)

**GIF**
- Bridge: `searchGifs({ keyword })` gọi `getGiphyGifTrending(0, 24)` khi chưa gõ gì, `searchGiphyGif(keyword, 0, 24)` khi có từ khoá;
  trả `{ id, url, previewUrl, width, height }`.
- Bridge: `sendGif({ threadId, threadType, url })` tải GIF (chỉ chấp nhận host của Giphy, giới hạn dung lượng) rồi gửi như
  ảnh đính kèm; ghi vào kho tin như các tin gửi đi khác.
- Giao diện: tab "GIF" trong `ZaloExpressionPanel`: ô tìm kiếm (trễ 300 ms), lưới 2 cột, bấm là gửi, nhớ GIF dùng gần đây.
- Nhận về: kiểm tra tin `chat.gif` có phát động không; nếu đang lấy ảnh thumb tĩnh thì ưu tiên link `.gif`/`.mp4`.

**Vẽ hình**
- Modal canvas: 6 màu, 3 độ dày nét, tẩy, hoàn tác/làm lại, xoá hết; nền trắng.
- "Gửi" xuất PNG rồi đi qua đường gửi ảnh có sẵn (`zaloSendFiles`), không cần thay đổi Electron.
- Mở rộng (tuỳ chọn): **vẽ lên ảnh** có sẵn: khoanh, đánh dấu trên ảnh phiếu, booking rồi gửi lại.
  Có ích cho việc chỉ chỗ sai trên chứng từ.

## Đợt 2: Danh thiếp và Vị trí (cần sửa cả phần nhận về)

**Danh thiếp**
- Bridge: `sendCard({ threadId, threadType, userId, phone })` gọi `api.sendCard`.
- Chọn người: danh sách hội thoại 1-1 + danh bạ bạn bè Zalo (`zaloListFriends` đã có), có tìm kiếm và avatar
  (dùng lại `ConvAvatar`). Ưu tiên tài xế đã gắn: gửi danh thiếp tài xế cho khách / điều phối là trường hợp hay dùng.
- Nhận về: nhận diện tin danh thiếp (`chat.recommended` kiểu `recommened.user`), lưu `msg_type = 'contact'` cùng userId, tên,
  avatar, SĐT nếu có. Hiển thị thẻ: avatar + tên + nút **Nhắn tin** (mở hội thoại nếu đã có) và **Sao chép SĐT**.
- Backend: thêm `'contact'` vào các chỗ lọc `msg_type`; tin cũ đã lưu thành ảnh sẽ được sửa khi đồng bộ lại.

**Vị trí**
- Bridge: `sendLocation({ threadId, threadType, lat, lon, title, desc })` qua `api.custom`, `forward` msgType 7
  (giống `sendVoice` đã làm).
- Chọn vị trí, 3 cách:
  1. **Dán link Google Maps hoặc toạ độ** (`10.76, 106.66`): tách lat/lon ngay trong app, không gọi dịch vụ ngoài.
  2. **Địa điểm hay dùng**: danh sách lưu sẵn (cảng Cát Lái, ICD Tân Cảng Sóng Thần, kho khách…) có thể thêm, sửa, xoá.
     Lưu trong backend để mọi máy dùng chung.
  3. **Vị trí hiện tại** (tuỳ chọn): trên máy bàn thường kém chính xác và macOS phải xin quyền vị trí, nên làm sau cùng.
- Nhận về: lưu `msg_type = 'location'` kèm lat/lon; thẻ hiển thị tiêu đề, địa chỉ, nút **Mở Google Maps**
  (mở trình duyệt). Không nhúng bản đồ để tránh tải ô bản đồ từ dịch vụ ngoài.

## Đợt 3: Kiểu chữ (phức tạp nhất)

- Gửi: thanh định dạng "Aa" trên ô soạn tin. Bôi đen chữ rồi bấm **B / I / U / S**, 4 màu, chữ nhỏ/to, danh sách.
  App giữ danh sách vùng định dạng `{ start, len, st }` và tự dời các vùng khi người dùng sửa chữ.
  Ô soạn tin là textarea nên không tô được màu trực tiếp, cần thêm **dòng xem trước** ngay trên ô soạn tin.
  Cách đơn giản hơn cần chốt: chọn kiểu cho **cả tin nhắn**, như modal của Minara.
- Bridge: `sendMessage` truyền thêm `styles` (đã có tham số trong zca-js), kiểm tra start/len nằm trong độ dài tin.
- Nhận về: lưu `styles` từ tin nhận (trong `raw_meta`) và hiển thị đúng đậm, nghiêng, màu trong bong bóng chat.
- Chú ý: vùng định dạng phải chạy đúng cùng `@nhắc tên` và mẫu tin nhắn nhanh đang có.

## Kiểm thử mỗi đợt

- Vitest cho phần giao diện mới (modal, tab GIF, tách toạ độ từ link Google Maps, dời vùng định dạng).
- `node --test` cho bridge: nhận diện tin danh thiếp, vị trí, GIF; chặn host GIF lạ.
- Thử thật trên điện thoại: gửi từng loại sang một hội thoại test, xem hiển thị trên Zalo điện thoại. Nhận từng loại từ điện
  thoại, xem hiển thị trong app.
- Sau mỗi đợt có sửa Electron (bridge, main, preload), cần chạy lại `npm run dev`.

## Ước lượng

| Đợt | Nội dung | Khối lượng |
|---|---|---|
| 1 | GIF + Vẽ | nhỏ, khoảng 1 buổi |
| 2 | Danh thiếp + Vị trí (gửi và nhận) | vừa, khoảng 1–1,5 ngày |
| 3 | Kiểu chữ (gửi và nhận) | vừa đến lớn, khoảng 1 ngày |
