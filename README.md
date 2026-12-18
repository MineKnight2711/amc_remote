# FalconDesk — Remote Desktop 60FPS Qua Mã ID & IP (Windows & macOS)

Ứng dụng điều khiển máy tính từ xa 2 chiều tốc độ cao được xây dựng bằng **Electron + TypeScript + Cloud ID Signaling + WebRTC P2P/TURN Hardware Acceleration** kết hợp với **Native C FFI (`koffi` -> `user32.dll` trên Windows & `CoreGraphics/Quartz` trên macOS)** cho độ trễ thao tác chuột/phím dưới `0.1ms`.

---

## ✨ Tính năng nổi bật

1. **Kết nối xuyên mạng Internet bằng Mã ID 9 số (`XXX-XXX-XXX` — Không cần cài VPN/Tailscale)**:
   - Mỗi máy được cấp một **Mã ID 9 số cố định** (ví dụ: `482-910-375`).
   - Chỉ cần nhập **Mã ID 9 số** + **Mật khẩu** của máy đích là kết nối điều khiển được từ **bất kỳ mạng Internet nào** (khác Wi-Fi, khác thành phố, 4G) mà không cần cài Tailscale hay mở Port Modem.
   - Tích hợp sẵn **WebRTC P2P + STUN/TURN Relay** cùng chế độ **Cloud Frame Stream Fallback** tự động khi gặp tường lửa chặn UDP.
2. **Khởi động tự động cùng Windows & macOS**:
   - Tự động đăng ký vào **Windows Registry (`HKCU\...\Run`)**, **macOS LaunchAgents (`~/Library/LaunchAgents`)** và Login Items của hệ điều hành.
   - Chạy ngầm ở **System Tray (Khay hệ thống / Menu Bar)** ngay khi mở máy, luôn sẵn sàng nhận kết nối 24/7.
3. **Cài đặt mật khẩu & Lưu thiết bị kết nối 1-Chạm**:
   - Khi bạn nhập đúng mật khẩu ở lần kết nối đầu tiên, máy chủ sẽ cấp một **Trusted Device Token** (lưu bảo mật bằng `SHA-256`).
   - Từ lần thứ 2 trở đi, chỉ cần nhấn **⚡ Kết nối ngay** tại mục **Thiết bị đã lưu** mà không cần nhập lại mật khẩu.
   - Tự động kiểm tra trạng thái **Online / Offline** và độ trễ (`ms`) của các máy đã lưu qua Cloud ID và LAN.

---

## Bộ cài macOS và Windows

Chạy `npm ci` trong thư mục dự án, sau đó build trên hệ điều hành tương ứng.

| Máy build | Lệnh | Kết quả trong `release/` |
|---|---|---|
| macOS có Xcode Command Line Tools | `npm run package:mac` | `FalconDesk-1.1.0-mac-arm64.dmg` trên Apple Silicon hoặc `FalconDesk-1.1.0-mac-x64.dmg` trên Mac Intel |
| Windows x64 | `npm run package:win` | `FalconDesk-1.1.0-win-x64.exe` |

Thoát bản SwiftDesk đang chạy trước khi mở FalconDesk. FalconDesk tiếp tục dùng thư mục dữ liệu SwiftDesk để giữ Mã ID, mật khẩu và các thiết bị tin cậy. Bản DMG ký ad-hoc và chưa notarize. Bản Windows mặc định không có chữ ký Authenticode.

Trên Windows, nếu đã cài tác vụ Admin cho bản chạy từ repo, dùng `npm run win:admin:uninstall` để gỡ tác vụ cũ trước khi chuyển sang bộ cài. Sau khi cài FalconDesk vào thư mục mặc định, có thể bật lại bằng `npm run win:admin -- -Installed` trong repo. Nếu dùng đường dẫn cài riêng, thêm `-ExecutablePath` và đường dẫn đầy đủ của `FalconDesk.exe`. Nếu cần cài lại rule tường lửa, chọn `FalconDesk.exe` trong thư mục đã cài.

Nếu **Login Items & Extensions** trên Mac còn hiện **SwiftDesk** do đã cài agent màn hình đăng nhập, thoát app rồi chạy lại `npm run mac:loginwindow` trong repo và nhập mật khẩu quản trị. Lệnh chuyển agent sang `/Applications/FalconDesk.app` và giữ bản cũ làm dự phòng. Mở FalconDesk từ Applications sau khi chạy xong. Có thể cần cấp lại quyền Ghi màn hình và Trợ năng.

## 🚀 Chạy và cập nhật từ mã nguồn

### Nếu mới tải lần đầu:
```bash
git clone https://github.com/MineKnight2711/amc_remote.git
cd amc_remote
npm install
npm start
```

### Nếu đã clone trước đó (Cập nhật bản mới nhất):
```bash
git pull origin main
npm install
npm start
```

---

## 🌐 Cách kết nối giữa 2 máy (Windows ↔ macOS)

1. Mở ứng dụng trên cả 2 máy.
2. Ở cột bên trái (**Máy tính của bạn**), xem ô **🌐 MÃ ID KẾT NỐI QUA INTERNET** (dạng `XXX-XXX-XXX`) và **Mật khẩu cố định**.
3. Trên máy điều khiển, nhập **Mã ID 9 số** đó (ví dụ: `482-910-375`) và **Mật khẩu** vào ô **Điều khiển thiết bị khác** → Nhấn **Kết nối & Điều khiển ngay**.
4. Từ lần sau, máy đó sẽ nằm sẵn trong mục **Thiết bị đã lưu (Kết nối 1-Chạm)** — chỉ cần nhấn **⚡ Kết nối ngay** là vào thẳng màn hình từ xa.
