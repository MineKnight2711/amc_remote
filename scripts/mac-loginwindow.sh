#!/bin/bash
# FalconDesk login-window agent for macOS.
#
# Without it, SwiftDesk only starts after someone logs in, so after a restart the Mac is unreachable.
# This installs a LaunchAgent limited to the LoginWindow session: macOS starts it (as root) whenever
# the login screen is shown, so you can connect with the same Cloud ID and type the Mac's password
# remotely. As soon as a user logs in it exits and that user's own SwiftDesk takes over (the viewer
# reconnects by itself).
#
#   sudo bash scripts/mac-loginwindow.sh install     # or: npm run mac:loginwindow
#   sudo bash scripts/mac-loginwindow.sh uninstall
#   sudo bash scripts/mac-loginwindow.sh power       # optional: auto power-on after a power cut, wake on LAN
set -euo pipefail

BUNDLE_ID="com.swiftdesk.remote"
LABEL="${BUNDLE_ID}.loginwindow"
PLIST="/Library/LaunchAgents/${LABEL}.plist"
APP_DEST="/Applications/FalconDesk.app"
LEGACY_APP="/Applications/SwiftDesk.app"
REPO_DIR="$(cd "$(dirname "$0")/.." && pwd)"
APP_SRC="${REPO_DIR}/dist/mac/FalconDesk.app"

die() { echo "✖ $*" >&2; exit 1; }
xml_escape() { sed -e 's/&/\&amp;/g' -e 's/</\&lt;/g' -e 's/>/\&gt;/g'; }

[[ "$(uname)" == "Darwin" ]] || die "Chỉ dùng trên macOS."
[[ $EUID -eq 0 ]] || die "Cần quyền admin: sudo bash scripts/mac-loginwindow.sh ${1:-install}"
TARGET_USER="${SUDO_USER:-}"
[[ -n "$TARGET_USER" && "$TARGET_USER" != "root" ]] || die "Hãy chạy bằng sudo từ tài khoản của bạn (không phải root)."
USER_HOME="$(dscl . -read "/Users/${TARGET_USER}" NFSHomeDirectory | awk '{print $2}')"
CONFIG_FILE="${USER_HOME}/Library/Application Support/SwiftDesk/swiftdesk-config.json"

check_filevault() {
  if fdesetup status 2>/dev/null | grep -q "FileVault is On"; then
    cat <<'TXT'

⚠ FileVault đang BẬT.
  Sau khi khởi động lại/tắt nguồn, ổ đĩa bị khoá và màn hình mở khoá FileVault xuất hiện TRƯỚC khi macOS
  chạy: không phần mềm nào (kể cả SwiftDesk) có thể chạy ở bước đó để điều khiển từ xa.
  Lựa chọn:
   • Khi tự khởi động lại máy: dùng  sudo fdesetup authrestart  (lần khởi động kế tiếp tự mở khoá FileVault
     và dừng ở màn hình đăng nhập, nơi SwiftDesk hoạt động).
   • Hoặc tắt FileVault (System Settings › Privacy & Security › FileVault) nếu chấp nhận đánh đổi bảo mật.
TXT
  else
    cat <<'TXT'
✓ FileVault đang tắt.
  LƯU Ý QUAN TRỌNG: gõ mật khẩu từ xa NGAY TẠI màn hình đăng nhập của macOS hiện không hoạt động.
  Ô mật khẩu đó dùng Secure Event Input; một app như SwiftDesk không gửi phím vào đó được (chỉ xem
  màn hình và điều khiển chuột được). RustDesk làm được vì nó cài kèm một dịch vụ hệ thống (daemon)
  biên dịch riêng — một thành phần nằm ngoài phạm vi SwiftDesk hiện tại.

  CÁCH DÙNG THỰC TẾ (vì FileVault đã tắt): bật TỰ ĐỘNG ĐĂNG NHẬP để sau khi khởi động lại, máy vào
  thẳng phiên làm việc — nơi bàn phím, chuột của SwiftDesk hoạt động đầy đủ — mà không dừng ở màn
  hình đăng nhập. Làm trên máy Mac:
    System Settings › Users & Groups › (Automatically log in as...) › chọn tài khoản của bạn.
    System Settings › Lock Screen › "Require password after..." › chọn Never (để khi ngủ dậy không
      hiện màn hình khoá cần mật khẩu).
  Sau đó: khởi động lại → máy tự đăng nhập → SwiftDesk trong phiên tự chạy → điều khiển được ngay,
  gõ phím bình thường. Không cần nhập mật khẩu ở màn hình đăng nhập nữa.
TXT
  fi
}

case "${1:-install}" in
  install)
    [[ -f "$CONFIG_FILE" ]] || die "Chưa có cấu hình của ${TARGET_USER}. Mở FalconDesk một lần trước."
    if pgrep -f '^/Applications/SwiftDesk\.app/Contents/MacOS/' >/dev/null; then
      die "Thoát hẳn FalconDesk hoặc SwiftDesk cũ (⌘Q) trước khi chuyển agent sang tên mới."
    fi

    [[ ! -L "$APP_DEST" ]] || die "${APP_DEST} là liên kết. Hãy cài FalconDesk vào Applications trước."
    if [[ ! -e "$APP_DEST" ]]; then
      [[ -d "$APP_SRC" ]] || die "Chưa có FalconDesk.app. Cài từ DMG hoặc chạy 'npm start' một lần."
      echo "→ Cài FalconDesk vào ${APP_DEST}"
      codesign --verify --deep --strict "$APP_SRC"
      ditto "$APP_SRC" "$APP_DEST"
      # A source build can still be updated by the user with npm start.
      chown -R "${TARGET_USER}:admin" "$APP_DEST"
    fi
    installed_id="$(/usr/libexec/PlistBuddy -c 'Print :CFBundleIdentifier' "${APP_DEST}/Contents/Info.plist")"
    [[ "$installed_id" == "$BUNDLE_ID" ]] || die "${APP_DEST} không phải FalconDesk."
    codesign --verify --deep --strict "$APP_DEST"
    EXEC_NAME="$(/usr/libexec/PlistBuddy -c 'Print :CFBundleExecutable' "${APP_DEST}/Contents/Info.plist")"
    [[ -n "$EXEC_NAME" && "$EXEC_NAME" != */* && -x "${APP_DEST}/Contents/MacOS/${EXEC_NAME}" ]] ||
      die "Không tìm thấy chương trình chạy của FalconDesk."

    mkdir -p "/Library/Logs/SwiftDesk" "/Library/Application Support/SwiftDesk/loginwindow"

    echo "→ Tạo ${PLIST}"
    plist_temp="$(mktemp "${PLIST}.XXXXXX")"
    trap 'rm -f "$plist_temp"' EXIT
    cat > "$plist_temp" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${LABEL}</string>
  <key>AssociatedBundleIdentifiers</key>
  <array>
    <string>${BUNDLE_ID}</string>
  </array>
  <key>LimitLoadToSessionType</key>
  <array>
    <string>LoginWindow</string>
  </array>
  <key>ProgramArguments</key>
  <array>
    <string>$(printf '%s' "${APP_DEST}/Contents/MacOS/${EXEC_NAME}" | xml_escape)</string>
    <string>--login-window</string>
    <string>--no-sandbox</string>
    <string>--config-file=$(printf '%s' "$CONFIG_FILE" | xml_escape)</string>
  </array>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <dict>
    <key>SuccessfulExit</key>
    <false/>
  </dict>
  <key>ProcessType</key>
  <string>Interactive</string>
  <key>StandardOutPath</key>
  <string>/Library/Logs/SwiftDesk/loginwindow.stdout.log</string>
  <key>StandardErrorPath</key>
  <string>/Library/Logs/SwiftDesk/loginwindow.stderr.log</string>
</dict>
</plist>
EOF
    chown root:wheel "$plist_temp"
    chmod 644 "$plist_temp"
    plutil -lint "$plist_temp" >/dev/null || die "plist không hợp lệ"
    mv -f "$plist_temp" "$PLIST"
    trap - EXIT

    # Keep the old bundle as a rollback copy outside Applications once the agent points to FalconDesk.
    if [[ -d "$LEGACY_APP" && ! -L "$LEGACY_APP" ]]; then
      legacy_id="$(/usr/libexec/PlistBuddy -c 'Print :CFBundleIdentifier' "${LEGACY_APP}/Contents/Info.plist" 2>/dev/null || true)"
      if [[ "$legacy_id" == "$BUNDLE_ID" ]]; then
        backup_dir="$(mktemp -d '/Library/Application Support/SwiftDesk/legacy-app.XXXXXX')"
        mv "$LEGACY_APP" "$backup_dir/SwiftDesk.app.backup"
        echo "→ Đã giữ bản cũ tại ${backup_dir}/SwiftDesk.app.backup"
      fi
    fi

    echo "✓ Đã cài. Agent tự chạy mỗi khi màn hình đăng nhập xuất hiện (sau khi khởi động lại hoặc Log Out)."
    check_filevault
    cat <<TXT

Mở FalconDesk trong Applications để cập nhật mục tự khởi động khi bạn đăng nhập.
Thử ngay: Apple menu › Log Out (không cần khởi động lại), rồi từ Windows kết nối Mã ID như bình thường,
gõ mật khẩu Mac để đăng nhập; viewer sẽ tự kết nối lại vào phiên của bạn.
Log ở màn hình đăng nhập: /Library/Logs/SwiftDesk/swiftdesk.log
TXT
    ;;

  uninstall)
    launchctl bootout loginwindow "$PLIST" 2>/dev/null || true
    rm -f "$PLIST"
    echo "✓ Đã gỡ agent màn hình đăng nhập (giữ nguyên ${APP_DEST})."
    ;;

  power)
    # A shut-down Mac cannot be reached by any software: the only way back is power. These make the
    # Mac turn itself on when power returns (pair with a smart plug) and wake from sleep over the network.
    pmset -a autorestart 1
    pmset -a womp 1
    echo "✓ Bật: tự khởi động khi có điện trở lại, đánh thức qua mạng (Wake on LAN)."
    echo "  Mẹo: đừng Shut Down máy cần điều khiển. Khi SwiftDesk đang chạy, máy không tự ngủ nên luôn kết nối được."
    check_filevault
    ;;

  *)
    die "Dùng: sudo bash scripts/mac-loginwindow.sh [install|uninstall|power]"
    ;;
esac
