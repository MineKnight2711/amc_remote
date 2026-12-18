const fs = require('fs');
const path = require('path');
const { execSync, execFileSync, spawn } = require('child_process');

const rootDir = path.join(__dirname, '..');

// Resolve the Electron binary before the admin task or the macOS bundle below use
// node_modules/electron/dist directly. `npm install` (and the build's copy-assets.js, if that failed)
// downloads it; this throws a clear error if it is still missing. (Electron 42+ would download it here.)
const electronBinary = require('electron');

if (process.platform !== 'darwin') {
  // Windows "Chế độ Admin" (scripts/win-admin.ps1): start the elevated copy through its scheduled task.
  // Extra arguments (e.g. --multi-instance for testing) or SWIFTDESK_NO_ADMIN=1 skip it.
  if (process.platform === 'win32' && process.argv.length <= 2 && !process.env.SWIFTDESK_NO_ADMIN) {
    const adminTask = '\\SwiftDesk\\Open';
    let adminMode = false;
    try {
      execSync(`schtasks /query /tn "${adminTask}"`, { stdio: 'ignore' });
      adminMode = true;
    } catch {}
    if (adminMode) {
      try {
        execSync(`schtasks /run /tn "${adminTask}"`, { stdio: 'ignore' });
        console.log('[SwiftDesk] Chế độ Admin: đã mở SwiftDesk với quyền Administrator.');
        console.log(`[SwiftDesk] Log: ${path.join(process.env.APPDATA || '', 'SwiftDesk', 'logs')}`);
        process.exit(0);
      } catch (err) {
        console.warn('[SwiftDesk] Không mở được bản quyền Admin, chạy bản thường:', err.message);
      }
    }
  }
  // On Windows / Linux: launch Electron normally
  const child = spawn(electronBinary, [rootDir, ...process.argv.slice(2)], {
    stdio: 'inherit',
  });
  child.on('close', (code) => {
    process.exit(code || 0);
  });
} else {
  // On macOS: Build & launch a standalone FalconDesk.app via LaunchServices (`open -a`)
  // so macOS TCC (Accessibility & Screen Recording) attributes permissions to FalconDesk
  // instead of "Visual Studio Code" or "Terminal"!
  const electronDistApp = path.join(rootDir, 'node_modules', 'electron', 'dist', 'Electron.app');
  const macBuildDir = path.join(rootDir, 'dist', 'mac');
  const falconDeskApp = path.join(macBuildDir, 'FalconDesk.app');
  const resourcesDir = path.join(falconDeskApp, 'Contents', 'Resources');
  const appBundleDir = path.join(resourcesDir, 'app');
  const infoPlist = path.join(falconDeskApp, 'Contents', 'Info.plist');

  if (!fs.existsSync(electronDistApp)) {
    console.error('[SwiftDesk] Electron.app not found. Run npm run build first.');
    process.exit(1);
  }

  fs.mkdirSync(macBuildDir, { recursive: true });

  // After an Electron upgrade the bundle is built again from the new Electron.app (its framework is only
  // copied on the first build). Bundles from before this check have no version file: rebuilt once.
  const electronVersion = require(path.join(rootDir, 'node_modules', 'electron', 'package.json')).version;
  const versionFile = path.join(resourcesDir, 'swiftdesk-electron-version');
  const bundledVersion = fs.existsSync(versionFile) ? fs.readFileSync(versionFile, 'utf8').trim() : '';
  if (fs.existsSync(falconDeskApp) && bundledVersion !== electronVersion) {
    console.log(`[FalconDesk macOS] Electron ${bundledVersion || '(cũ)'} -> ${electronVersion}: tạo lại FalconDesk.app...`);
    console.log('[SwiftDesk macOS] Nếu máy Mac này làm máy đích: có thể phải bật lại quyền Ghi màn hình / Trợ năng cho SwiftDesk.');
    fs.rmSync(falconDeskApp, { recursive: true, force: true });
  }

  const isFirstBuild = !fs.existsSync(falconDeskApp);
  if (isFirstBuild) {
    console.log('[FalconDesk macOS] Creating standalone FalconDesk.app bundle...');
    execFileSync('ditto', [electronDistApp, falconDeskApp], { stdio: 'inherit' });

    const defaultAsar = path.join(resourcesDir, 'default_app.asar');
    if (fs.existsSync(defaultAsar)) {
      fs.unlinkSync(defaultAsar);
    }
    fs.writeFileSync(versionFile, electronVersion);
  }

  fs.mkdirSync(appBundleDir, { recursive: true });

  // Copy package.json and compiled dist/{main,preload,renderer,shared}
  fs.copyFileSync(path.join(rootDir, 'package.json'), path.join(appBundleDir, 'package.json'));

  const distTarget = path.join(appBundleDir, 'dist');
  fs.mkdirSync(distTarget, { recursive: true });
  for (const sub of ['main', 'preload', 'renderer', 'shared', 'native']) {
    const srcSub = path.join(rootDir, 'dist', sub);
    const destSub = path.join(distTarget, sub);
    if (fs.existsSync(srcSub)) {
      execSync(`rsync -a --delete "${srcSub}/" "${destSub}/"`);
    }
  }

  // Copy the installed runtime dependency tree, excluding Electron and packaging tools.
  const nmTarget = path.join(appBundleDir, 'node_modules');
  const nmSource = path.join(rootDir, 'node_modules');
  const runtimePackages = execFileSync('npm', ['ls', '--omit=dev', '--all', '--parseable'], { cwd: rootDir, encoding: 'utf8' })
    .split(/\r?\n/)
    .filter((location) => location.startsWith(nmSource + path.sep))
    .map((location) => path.relative(nmSource, location) + '/');
  fs.mkdirSync(nmTarget, { recursive: true });
  execFileSync('rsync', ['-ar', '--delete', '--files-from=-', nmSource + '/', nmTarget + '/'], {
    input: runtimePackages.join('\n') + '\n',
  });

  // Keep the bundle ID used by earlier releases and by the login-window agent.
  const setPlistString = (key, value) => {
    try {
      execFileSync('/usr/libexec/PlistBuddy', ['-c', `Set :${key} ${value}`, infoPlist], { stdio: 'ignore' });
    } catch {
      execFileSync('/usr/libexec/PlistBuddy', ['-c', `Add :${key} string ${value}`, infoPlist]);
    }
  };
  setPlistString('CFBundleName', 'FalconDesk');
  setPlistString('CFBundleDisplayName', 'FalconDesk');
  setPlistString('CFBundleIdentifier', 'com.swiftdesk.remote');
  setPlistString('CFBundleIconFile', 'FalconDesk.icns');
  setPlistString('NSScreenCaptureUsageDescription', 'FalconDesk cần quyền Ghi màn hình để truyền hình ảnh khi điều khiển từ xa.');
  setPlistString('NSAppleEventsUsageDescription', 'FalconDesk cần quyền Trợ năng để điều khiển chuột và bàn phím từ xa.');
  fs.copyFileSync(path.join(rootDir, 'build', 'icon.icns'), path.join(resourcesDir, 'FalconDesk.icns'));

  console.log('[FalconDesk macOS] Signing FalconDesk.app bundle...');
  execFileSync('codesign', ['--force', '--deep', '--sign', '-', falconDeskApp], { stdio: 'inherit' });

  if (process.argv.includes('--bundle-only')) process.exit(0);

  // Stop any previously running instance of SwiftDesk.app so updated code is loaded cleanly
  try {
    execSync('pkill -f "(SwiftDesk|FalconDesk).app/Contents/MacOS" || true', { stdio: 'ignore' });
  } catch {}

  // Keep the installed source bundle current when it also serves the login-window agent.
  // A copy installed from the DMG has a different executable and is updated by replacing the app.
  let appToLaunch = falconDeskApp;
  const installedApp = '/Applications/FalconDesk.app';
  if (fs.existsSync(path.join(installedApp, 'Contents', 'Resources', 'app', 'package.json'))) {
    try {
      execSync(`rsync -a --delete "${falconDeskApp}/" "${installedApp}/"`);
      appToLaunch = installedApp;
      console.log('[FalconDesk macOS] Updated /Applications/FalconDesk.app');
    } catch (err) {
      console.warn('[FalconDesk macOS] Could not update /Applications/FalconDesk.app:', err.message);
    }
  }

  try {
    const loginWindowProgram = execFileSync('/usr/libexec/PlistBuddy', [
      '-c', 'Print :ProgramArguments:0', '/Library/LaunchAgents/com.swiftdesk.remote.loginwindow.plist',
    ], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    if (loginWindowProgram.startsWith('/Applications/SwiftDesk.app/')) {
      console.log('[FalconDesk macOS] Agent màn hình đăng nhập còn dùng tên SwiftDesk. Thoát app rồi chạy npm run mac:loginwindow để cập nhật.');
    }
  } catch {} // The login-window agent is optional.

  console.log('[FalconDesk macOS] Launching FalconDesk.app via macOS LaunchServices...');
  execFileSync('open', ['-n', '-a', appToLaunch], { stdio: 'inherit' });
}
