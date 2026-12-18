# SwiftDesk — Cách setup & các vấn đề cần lưu ý

Tài liệu ngắn gọn để cài đặt và những điểm cần xử lý/ghi nhớ về sau.

## 1. Cài đặt nhanh

Yêu cầu chung: Node.js, và chạy `npm install` một lần trong thư mục dự án.
`npm start` sẽ tự build (`tsc` + copy assets) rồi mở app.

### Máy Windows (thường là máy điều khiển)

```bash
npm start
```

- Lần đầu chạy sẽ tạo shortcut **SwiftDesk** trên Desktop và Start Menu → sau này mở bằng shortcut, không cần terminal.
- Mở lại khi app đang chạy: app tự khởi động lại vào bản build mới nhất.
- **Bắt toàn bộ bàn phím** bật sẵn: Win, Alt+Tab, Win+C… được gửi sang máy đích. Bấm chuột ra ngoài cửa sổ để nhả. Tắt trong menu ⌨ nếu cần.
- **Chế độ Admin (nên bật trên máy Windows được điều khiển):** Windows chặn chuột/phím của app thường khi cửa sổ phía trước chạy quyền Administrator (Legion Zone, Command Prompt "Run as administrator", Task Manager…) → màn hình như bị đơ. Bật một lần, **ngay tại máy đó** (cần bấm Yes trên hộp thoại UAC):

  ```bash
  npm run win:admin
  ```

  SwiftDesk sẽ luôn chạy quyền Admin (tự khởi động khi đăng nhập, `npm start` và shortcut cũng mở bản Admin, không hỏi UAC nữa). Xem trạng thái: `npm run win:admin:status`; gỡ: `npm run win:admin:uninstall`. Khi chưa bật mà gặp cửa sổ Admin, máy điều khiển sẽ hiện thông báo nêu tên cửa sổ đang chắn.

### Máy Mac (thường là máy được điều khiển)

```bash
npm start
```

Để điều khiển được **cả khi chưa đăng nhập / màn hình khoá**, cài thêm 2 thành phần (mỗi cái 1 lần):

**a) Agent màn hình đăng nhập** — để FalconDesk tự chạy ở màn hình đăng nhập sau khi khởi động lại:

```bash
npm run mac:loginwindow
```

Agent dùng `/Applications/FalconDesk.app`. Nếu đã cài từ DMG, cài phiên bản mới bằng cách thay app trong Applications. Nếu dùng bản từ mã nguồn, `npm start` cập nhật bản đã cài. Để chuyển agent từ tên SwiftDesk cũ, thoát hẳn app, chạy lại `npm run mac:loginwindow` rồi mở FalconDesk trong Applications.

**b) Helper gõ phím (quan trọng cho màn hình khoá/đăng nhập)** — tiến trình native quyền root, giống cơ chế RustDesk:

```bash
npm run mac:helper            # build (cần Xcode CLT: xcode-select --install) + cài LaunchDaemon
```

Rồi **cấp quyền** (một lần):

```bash
open "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility"
```

- macOS mới gọi mục này là **"Device Control and Data Access"**.
- Bấm **＋** cuối danh sách → `Cmd+Shift+G` → dán `/Library/Application Support/SwiftDesk/swiftdesk-input-helper` → Open → **bật công tắc**.
- Áp dụng: `npm run mac:helper:restart`

Lệnh tiện ích: `npm run mac:helper:status`, `npm run mac:helper:uninstall`, `npm run mac:loginwindow:uninstall`.

## 2. Dùng app

Màn hình chính chỉ có 3 khối: **Máy này** (Mã ID, mật khẩu, IP LAN), **Kết nối** (nhập Mã ID/IP, chọn chất lượng 🚀/⚡/⚖/🍃) và **Thiết bị của bạn** (bấm vào thẻ để kết nối 1 chạm, rê chuột vào thẻ để đổi tên/xoá). Cài đặt nằm ở nút **⚙**, mọi giải thích nằm ở nút **?** (Hướng dẫn sử dụng, có ô tìm kiếm); dấu **?** nhỏ trên mỗi khối mở đúng mục liên quan.

- **Đường truyền:** chọn **P2P (IPv6 + IPv4)** (mặc định) hoặc **Relay** trước khi kết nối, kể cả khi mở một thiết bị đã lưu. Chế độ P2P tự động thử cả IPv6 Public (kèm cầu nối UDPv6 khi Windows có nhiều địa chỉ ULA) và IPv4 (LAN, VPN, UPnP, STUN). SwiftDesk tự chuyển sang Relay nếu không nối trực tiếp được. Chọn Relay để dùng ngay đường truyền khung hình qua MQTT (Mã ID) hoặc WebSocket (IP LAN).

### Khi điều khiển Mac từ Windows

- **Ctrl trái** = ⌘ (copy/dán/undo). **Ctrl phải** = Control thật (dừng lệnh Terminal: Ctrl phải + C). Có nút "Dừng lệnh Terminal" trong menu ⌨.
- **Clipboard hai chiều:** copy ở máy nào cũng dán được ở máy kia (Ctrl trái + V trên Mac, Ctrl + V trên Windows). Nút clipboard trên toolbar nháy xanh khi vừa nhận nội dung từ máy đích. Máy đích phải bật **⚙ Cài đặt → Đồng bộ clipboard**. Nếu macOS hỏi quyền cho SwiftDesk dán từ app khác, chọn Cho phép.
- **Gõ tiếng Việt:** khuyến nghị chỉ bật bộ gõ ở **một** máy. Bật EVKey trên máy điều khiển cũng được: SwiftDesk gửi đúng ký tự đã ghép ("â", "ệ"…) sang máy đích. Nếu vẫn thấy lỗi dấu khi bật cả hai máy, tắt bộ gõ trên máy đích.
- **Độ phân giải:** chọn **"Vừa khung xem"** (mặc định). Máy đích sẽ gửi đúng bằng số pixel thật của khung xem, nên hình hiển thị 1:1, chữ nét nhất, và tự đổi theo khi bạn kéo to/nhỏ cửa sổ.
- **Vị trí thanh công cụ:** nút riêng cạnh nút toàn màn hình (biểu tượng = cạnh đang đặt) → trên / trái / phải / dưới (được lưu lại); dự phòng: ⚙ Cài đặt → Thanh công cụ. Cửa sổ thấp thì thanh dọc tự thu gọn (ẩn thông số, rồi ẩn 3 ô chọn màn hình/chất lượng/độ phân giải) để các nút cuối không bị mất. Trên macOS, khi toàn màn hình nên đặt trái/phải/dưới vì thanh menu của macOS hiện ở mép trên. Khi ở trên, thanh công cụ cũng là thanh tiêu đề của cửa sổ (kéo để di chuyển).
- **Muốn thấy đúng 2560×1440:** bấm **Toàn màn hình**. Toolbar tự ẩn để màn hình Mac chiếm trọn màn hình; đưa chuột sát mép trên để hiện lại. Ở chế độ cửa sổ, thanh tiêu đề + toolbar + taskbar chiếm chỗ nên khung xem luôn nhỏ hơn màn hình (vd 2218×1248 trên màn 2560×1440 scale 150%), và có viền đen hai bên do tỉ lệ khung khác 16:9.
- **Chẩn đoán:** bấm vào thanh FPS/ping trên toolbar để copy một dòng thông tin (path P2P/Relay, FPS, helper=…, v.v.).

### Chất lượng hình: 🚀 Ultimate / ⚡ Ultra / ⚖ Cân bằng / 🍃 Tiết kiệm

- **🚀 Ultimate** (cho game, mạng dây nhanh): quay màn hình 120 FPS, codec VP8, tối đa ~1080p (2560×1440 được thu về 1920×1080), bitrate tối đa 25 Mbps (Chế độ game: tới 40 Mbps), gói tin hình được ưu tiên. Ngoài game, bitrate cao hơn không có lợi dù mạng 1 Gbps: đo 1080p chuyển động toàn màn hình, 25 Mbps ≈ 110 FPS / trễ ~24 ms, còn 60 Mbps chỉ 96 FPS / ~38 ms vì bộ mã hoá CPU phải xử lý nhiều dữ liệu hơn. Game thật (cỏ, lá cây) khó nén hơn nhiều: ở 25 Mbps bộ mã hoá phải bỏ khung, nên Chế độ game cho phép tới 40 Mbps nếu mạng chở được. Cần **cả hai máy cập nhật bản này** (máy đích bản cũ không biết Ultimate) và màn hình máy đích chạy **≥120 Hz** (màn 60 Hz chỉ cho 60 khung/giây). Bộ mã hoá chạy bằng CPU (Electron không mã hoá bằng GPU) nên FPS thực tế phụ thuộc CPU máy đích: Legion i9-14900HX đạt ~90–115 FPS tuỳ máy đang bận game tới đâu.
- **⚡ Ultra**: 60 FPS, VP9, độ phân giải gốc, 25 Mbps — chữ nét nhất (làm việc, đọc code).
- **⚖ Cân bằng**: 60 FPS, 10 Mbps. **🍃 Tiết kiệm**: 30 FPS, ≤1080p, 3,5 Mbps.
- Đổi chất lượng ngay trong phiên (ô chọn trên toolbar): máy đích tự quay lại màn hình ở FPS mới và đổi codec mà không ngắt kết nối.
- Mọi chế độ: máy xem hiện khung hình ngay khi giải mã xong (không giữ thêm trong bộ đệm chống giật — bớt ~75 ms độ trễ). Qua Internet mà mạng mất gói / đứng hình lặp lại (≥2 lần trong 10 giây), máy xem tự giữ mỗi khung hình thêm cố định ~RTT + 6 ms (20–60 ms) để gói gửi lại kịp tới và hình chạy đều, hết 30 giây mạng sạch thì quay về 0; tắt ở ⚙ **Tự làm mượt khi mạng chập chờn**. Dấu chấm xanh cạnh FPS = đang làm mượt. Thông tin chẩn đoán (bấm ô FPS) có thêm `loss=` (% mất gói giây vừa qua), `freezes=`, `jb=`, `smooth=`, và từ máy đích `bwe=` (băng thông ước lượng), `qp=` (độ nén: VP8 kéo dài trên ~95 là hình vỡ khối, WebRTC sẽ hạ độ phân giải, báo `limit=bandwidth`); trên Windows, trong lúc stream SwiftDesk xin Windows không đưa tiến trình về chế độ tiết kiệm điện EcoQoS (lõi E, hẹn giờ thô) — thêm ~20% FPS; chuột gửi theo tần số thật của chuột (`pointerrawupdate`) thay vì theo khung hình màn hình.

### Mac không màn hình: màn hình ảo theo máy điều khiển (tới 120 Hz)

macOS chỉ chụp được màn hình nhanh bằng tần số quét của nó. Mac mini/Studio chạy không màn hình dùng màn hình ảo của BetterDisplay bản miễn phí bị khoá 60 Hz, nên mọi luồng hình bị giới hạn 60 FPS.

- Bật trên **máy Mac**: ⚙ Cài đặt → **Màn hình ảo theo máy điều khiển**. Áp dụng từ lần kết nối sau.
- Khi có người kết nối, SwiftDesk tạo một màn hình ảo bằng đúng số pixel và tần số quét màn hình của máy điều khiển. Tối đa 120 Hz và 3840×2160; ví dụ G2718Q1 2560×1440 @ 210 Hz cho ra 2560×1440 @ 120 Hz. Màn hình này được đặt làm màn hình chính, các màn hình khác (màn hình ảo BetterDisplay) phản chiếu nó nên mọi cửa sổ vẫn hiện.
- Máy điều khiển Windows ở 125–175% → Mac dùng độ phân giải gốc 1x (giao diện Mac nhỏ hơn "1920×1080 HiDPI" một chút nhưng nét và nhẹ nhất). Máy điều khiển Retina (2x) → Mac dùng HiDPI.
- Ngắt kết nối 15 giây là màn hình ảo tự gỡ. Thay đổi màn hình chỉ tồn tại khi tiến trình `swiftdesk-vdisplay` còn chạy, nên SwiftDesk thoát hay crash thì macOS tự trả lại như cũ.
- Cần Xcode Command Line Tools (`xcode-select --install`): `npm run build`/`npm run start` tự build `native/mac-virtual-display` vào `dist/native/swiftdesk-vdisplay`. Log: dòng `[VirtualDisplay] Ready: ... @ 120.00 Hz` trong log SwiftDesk trên Mac; `HostHealth capture=` cho biết FPS chụp thật.
- Dùng API ẩn `CGVirtualDisplay` của macOS (giống BetterDisplay/DeskPad). Tác giả BetterDisplay lưu ý màn hình ảo trên 60 Hz có thể không ổn định trên một số máy: nếu `capture=` vẫn ~60, tắt tuỳ chọn này.

### Âm thanh

- Máy đích **Windows** gửi âm thanh của máy (mọi ứng dụng, như nghe ở loa) sang máy điều khiển: stereo, Opus ~128 kbps, trễ thêm khoảng 50 ms. Loa của máy đích vẫn phát bình thường.
- Nút **loa 🔊** trên thanh công cụ bật / tắt âm thanh (phím tắt **Ctrl+Alt+M**, Mac ⌃⌥M; đổi trong Cài đặt → Phím tắt khi điều khiển). Tắt là máy đích ngừng gửi hẳn, không tốn băng thông; lựa chọn được nhớ cho lần sau. Nút mờ đi khi máy đích không gửi âm thanh, rê chuột lên để xem lý do.
- Máy đích tắt gửi âm thanh: ⚙ Cài đặt → **Gửi âm thanh máy này** (chỉ có trên Windows). Có hiệu lực ngay, cả khi đang kết nối.
- **Máy đích Mac chưa có âm thanh:** Electron 33 (bản SwiftDesk đang dùng) chưa lấy được âm thanh hệ thống của macOS; Electron 39+ mới có (macOS 14.2+, cần quyền "System Audio Recording"). Cần cả hai máy cập nhật bản này; máy cũ thì không có âm thanh, hình vẫn chạy như trước.
- Cách làm: Chromium chỉ quay âm thanh desktop kèm hình, nên máy đích mở thêm một luồng hình 160×120 @ 1 FPS rồi tắt ngay, giữ lại âm thanh. Âm thanh đi trong luồng riêng (không chung với hình), để máy điều khiển không giữ hình lại cho khớp tiếng — hình vẫn trễ thấp như cũ. Log máy đích: `[HostAudio] ... on`.

### Chơi game (điều khiển camera)

- Bấm nút **tay cầm 🎮** trên toolbar để bật **Chế độ game**: chuột được khoá vào màn hình máy đích và gửi chuyển động tương đối, nên xoay camera trong game được (chế độ thường chỉ rê con trỏ).
- Chỉ có khi máy đích là **Windows** (Mac → Win, Win → Win). Khi điều khiển máy Mac, nút 🎮 và mục độ nhạy được ẩn.
- **Phím tắt của SwiftDesk** (⚙ Cài đặt → **Phím tắt khi điều khiển**): **Ctrl+Alt+G** bật/tắt Chế độ game, **Ctrl+Alt+F** bật/tắt toàn màn hình (Mac: ⌃⌥G / ⌃⌥F). Bấm vào ô rồi nhấn tổ hợp mới để đổi, Delete để bỏ, "Mặc định" để trả lại. Tổ hợp phải kèm Ctrl / Alt / ⌘ (hoặc là một phím F1–F12) để không trùng phím trong game. Phím chữ của phím tắt không gửi sang máy đích; Ctrl/Alt nhấn trước nó thì có (như Ctrl+Shift+= đổi độ nhạy).
- **Esc khi toàn màn hình:** trước đây Esc vừa mở menu game vừa làm SwiftDesk thoát toàn màn hình và nhả chuột. Giờ với **Esc chỉ gửi cho máy đích** (bật sẵn), Esc chỉ tới máy đích; thoát toàn màn hình bằng phím tắt, nút trên thanh công cụ, hoặc giữ Esc khoảng 2 giây (máy điều khiển Mac). SwiftDesk khoá riêng phím Esc của Chromium (Keyboard Lock) khi toàn màn hình. Ở cửa sổ thường trên Mac, Esc vẫn nhả chuột (Chromium không cho khoá Esc ngoài toàn màn hình) và vẫn được gửi vào game. Tắt công tắc này để Esc hoạt động như trước.
- Nhả chuột: nhấn rồi thả **Ctrl+Alt** (Mac: ⌃⌥) mà không bấm thêm phím nào — nhả ra mới tính, để Ctrl+Alt+G / Ctrl+Alt+F không nhả chuột trước. Bấm vào màn hình để khoá lại — cú bấm đó không bị gửi vào game. Trên máy điều khiển Windows có "bắt phím hệ thống", Esc không nhả chuột khi "Esc chỉ gửi cho máy đích" đang bật.
- Độ nhạy camera: **Ctrl+Shift+=** / **Ctrl+Shift+−** ngay trong game (không cần nhả chuột), hoặc menu ⌨ → **Độ nhạy chuột (game)**. Dải 0,25× → 8×, được lưu lại. 1× đã quy đổi theo mật độ điểm ảnh màn hình máy điều khiển (Retina không còn bị chậm một nửa).
- Khi bật Chế độ game, máy đích chuyển sang ưu tiên **giữ khung hình** thay vì giữ độ nét chữ, để camera mượt hơn.
- **Độ nét trong game (🚀 Ultimate):** hình giữ nguyên 1080p. Máy đích chỉ hạ xuống 720p khi bộ mã hoá thật sự phải bỏ khung (mã hoá dưới 80% số khung quay được trong 4 giây — lúc đó hình sẽ giật), rồi tự thử lại 1080p sau 30 giây ổn định; lần thử nào lại giật thì lần sau chờ gấp đôi (tối đa 5 phút). Trước đây WebRTC tự hạ xuống 720p chỉ vì cảnh khó nén và gần như không bao giờ lên lại, nên hình mờ suốt phiên. Log máy đích: `[HostSharpness]` mỗi lần đổi, và `sharp=` / `sent=` (bitrate thật) trong `[HostHealth]`.
- Trong lúc có người điều khiển, mọi tiến trình SwiftDesk trên máy đích chạy ở độ ưu tiên **Above Normal**, để game không chiếm hết CPU của khâu quay/mã hoá hình. Nếu bạn cài Chế độ Admin trước bản này, chạy lại `npm run win:admin` một lần để task cũng chạy ở mức Normal.
- Nên: để game ở chế độ **Borderless / Windowed fullscreen** (fullscreen độc quyền đôi khi không quay màn hình được), chọn chất lượng "Cân bằng" hoặc độ phân giải thấp hơn để giảm độ trễ, và bật **Chế độ Admin** trên máy Windows nếu game/launcher chạy quyền Admin.
- **Bấm phím di chuyển (W/A/S/D) là game đứng, FPS tụt còn ~1:** thường do **bộ gõ tiếng Việt trên máy đích** (EVKey, UniKey, OpenKey đang ở chế độ V). Bộ gõ móc vào mọi phím của Windows, kể cả phím SwiftDesk gửi tới, và giữ lại ~1 giây mỗi lần; game đứng hình theo. Đã xác nhận ngày 11/12 bằng chính hai lần chơi: tắt EVKey thì không đứng lần nào, mở EVKey thì đứng 10 lần trong 2 phút. Từ bản này máy đích Windows **tự tạm tắt EVKey / UniKey / OpenKey khi có người chơi ở Chế độ game**, rồi tự bật lại khi Chế độ game tắt được 15 giây hoặc khi ngắt kết nối. Tự bật lại cả khi SwiftDesk bị thoát / crash giữa chừng (ở lần mở sau). Công tắc: ⚙ Cài đặt → **Tạm tắt bộ gõ khi chơi game từ xa** (bật sẵn). Gõ tiếng Việt từ máy điều khiển vẫn được vì bộ gõ của máy điều khiển ghép chữ. Muốn EVKey không bao giờ chen vào game (kể cả khi chơi trực tiếp trên máy): trong EVKey tắt **Tích hợp IME** (và Dùng IME cho trình duyệt / Metro), hoặc gỡ "EVKey Vietnamese" khỏi Settings → Time & language → Language & region → English (United States) → Language options → Keyboards. SwiftDesk tự báo khi thấy máy đích bị giữ phím như vậy; dòng chẩn đoán có `hooks=EVKey` và `perf=…/1281max`. Trong Chế độ game, phím giữ (đi bộ) chỉ còn gửi một lần nhấn và một lần nhả, không gửi lặp ~30 lần/giây như khi gõ chữ.
- Giới hạn: game có anti-cheat cấp kernel (Valorant, một số game online) có thể bỏ qua chuột/phím giả lập.

## 3. Các vấn đề / việc cần xử lý về sau

- **Cấp lại quyền helper sau khi build lại:** helper ký ad-hoc, mỗi lần `npm run mac:helper` (biên dịch lại) đổi chữ ký → quyền trong "Device Control and Data Access" có thể mất → phải xoá dòng cũ và **thêm + bật lại**. (Hướng giải quyết lâu dài: ký bằng Developer ID để quyền giữ nguyên qua các bản build.)
- **FileVault:** đang TẮT trên máy này. Nếu bật, sau khi **khởi động lại** sẽ có màn hình mở khoá FileVault TRƯỚC khi hệ thống chạy → không phần mềm nào vào được ở bước đó (dùng `sudo fdesetup authrestart` khi cần restart).
- **Tắt nguồn hẳn = không vào được từ xa.** Nên dùng Sleep thay vì Shut Down. `sudo bash scripts/mac-loginwindow.sh power` bật tự khởi động lại khi có điện + Wake-on-LAN.
- **P2P IPv6 chuyển sang Relay qua Mã ID (~3–6 FPS):** bấm ô FPS/ping để sao chép chẩn đoán. `host6` hoặc `srflx6` cho biết bên đó đã thu được ứng viên IPv6. Trong `signaling`, `sdp6` là số ứng viên IPv6 nhận kèm mô tả kết nối và `trickle6` là số nhận qua gói riêng. `host-mode=confirmed` cho biết máy đích đã xác nhận chế độ kết nối. Nếu đã có ứng viên từ cả hai đầu, ICE vẫn có thể thất bại khi đường mạng chặn lưu lượng trực tiếp.
- **Hộp thoại UAC và màn hình khoá của Windows** vẫn không điều khiển được kể cả ở Chế độ Admin (chúng chạy trên "secure desktop"). Muốn qua được cần một service quyền SYSTEM giống helper trên Mac — việc để sau.
- **Alt+Tab** gửi sang Mac ở dạng phím thô (không phải trình chuyển app của macOS là ⌘Tab) — dùng nút trên toolbar để chuyển app.
- **Bảo mật:** giữ mật khẩu khoá màn hình + KHÔNG bật tự động đăng nhập; socket của helper mở quyền 0666 (chấp nhận được với máy cá nhân, nhưng là điểm cần cân nhắc nếu nhiều người dùng chung máy).
- **Electron trên Node mới (v26):** script tự tải binary Electron nếu thiếu.

## 4. Kiến trúc (tóm tắt)

- Truyền hình: WebRTC P2P (codec VP9; Ultimate: VP8 120 FPS), tự hạ xuống Relay (JPEG qua MQTT) khi P2P fail.
- Kết nối: Mã ID 9 số qua MQTT broker công cộng (không cần VPN), hoặc IP LAN trực tiếp.
- Input: `src/main/input-controller.ts` (koffi FFI → user32 trên Windows, CoreGraphics trên macOS).
- Bắt bàn phím Windows: `src/main/keyboard-capture.ts` (SetWindowsHookEx WH_KEYBOARD_LL).
- Helper macOS: `native/mac-input-helper/main.swift` (root LaunchDaemon) + `src/main/input-helper-client.ts`.
- Màn hình ảo macOS: `native/mac-virtual-display/main.swift` (tiến trình con của SwiftDesk, chạy theo phiên) + `src/main/mac-virtual-display.ts`.
- Log: Windows `%APPDATA%\SwiftDesk\logs`, macOS `~/Library/Logs/SwiftDesk` và `/Library/Logs/SwiftDesk` (helper + login-window).
