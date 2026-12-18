import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { execFile } from 'child_process';
import {
  app,
  BrowserWindow,
  ipcMain,
  clipboard,
  powerSaveBlocker,
  session,
  desktopCapturer,
  screen,
  utilityProcess,
  MessageChannelMain,
  UtilityProcess,
} from 'electron';
import { ConfigStore, generateRandomPassword, sanitizeViewerHotkeys } from './store';
import { AutoStartManager } from './autostart';
import { getLocalNetworkInterfaces, probeRemoteHost } from './network';
import { InputController } from './input-controller';
import { HostSignalingServer, isDeviceIdFormat } from './signaling-server';
import { TrayManager } from './tray';
import { UpnpPortMapper } from './upnp';
import { GlobalIpv6Bridge } from './ipv6-bridge';
import { KeyboardCapture } from './keyboard-capture';
import { HostClipboardWatcher, clipboardChangeToken } from './clipboard-watch';
import { initFileLogger, writeLine } from './logger';
import { QualityPreset, RemoteInputEvent, SavedDevice, ViewerHotkeys } from '../shared/types';
import { setProcessPowerThrottling } from './win-power';
import { MacVirtualDisplay, parseViewerDisplay } from './mac-virtual-display';
import { ImePauser, KEY_HOOK_IMES } from './ime-pause';

app.setName('FalconDesk');
// Keep the existing profile so an upgrade retains the Cloud ID, trusted devices and settings.
const userDataPath = path.join(app.getPath('appData'), 'SwiftDesk');
app.setPath('userData', userDataPath);
app.setAppLogsPath(
  process.platform === 'darwin'
    ? path.join(app.getPath('home'), 'Library', 'Logs', 'SwiftDesk')
    : path.join(userDataPath, 'logs')
);
if (process.platform === 'win32') {
  app.setAppUserModelId('com.swiftdesk.remote');
}

// --- Ultra-Low-Latency WebRTC & Background Streaming Flags ---
app.commandLine.appendSwitch('disable-features', 'WebRtcHideLocalIpsWithMdns');
app.commandLine.appendSwitch('enable-gpu-rasterization');
app.commandLine.appendSwitch('enable-zero-copy');
app.commandLine.appendSwitch('disable-renderer-backgrounding');
app.commandLine.appendSwitch('disable-background-timer-throttling');
app.commandLine.appendSwitch('disable-backgrounding-occluded-windows');
app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');
// Electron version: stay on 36 (Chromium 136). From Electron 37 (Chromium 138), screen capture on
// Windows 11 24H2 and later always goes through Windows Graphics Capture: Chromium decides it from the
// Windows version alone (IsWgcEnabledForScreenCapture), and no switch turns it off (AllowWgcScreenCapturer
// no longer does, checked in 156). WGC refuses an elevated process (CreateForMonitor E_ACCESSDENIED,
// 0x80070005), so "Chế độ Admin" got no picture at all on Electron 45: every viewer stayed on "Đang thiết
// lập...". 36 still captures with the classic DXGI / GDI capturers, elevated or not, and has the same
// hardware H.264 encoder below. See also electron/electron#55088.
// Windows: hardware video encoding (NVIDIA NVENC / Intel Quick Sync / AMD through Media Foundation) only
// shows up with the GPU process unsandboxed: with the sandbox on, WebRTC and WebCodecs list no hardware
// encoder at all, so streams are encoded in software, on the CPU the game needs. Measured on the Legion
// (i9-14900HX + RTX 5070), 1080p60 at 40 Mbps: H.264 on Quick Sync 4.9 ms/frame vs VP8 ~10 ms,
// 1080p120 holds at 4.4 ms, and the whole loop takes ~1.6% of the CPU instead of ~8.4% (Electron 45;
// alternating 36 / 45 runs gave the same 60 FPS and encode time within 0.5 ms, QP ~3 higher on 36).
// Chromium then also encodes VP9 on the GPU when it has a VP9 encoder (Intel: Balanced / Low). The
// trade-off: the GPU process (which also decodes video received from a host) runs without the sandbox's
// extra layer. Set SWIFTDESK_GPU_SANDBOX=1 to keep it (software encoding again).
if (process.platform === 'win32' && process.env.SWIFTDESK_GPU_SANDBOX !== '1') {
  app.commandLine.appendSwitch('disable-gpu-sandbox');
}
// Show each remote frame as soon as it's decoded (what cloud gaming does) instead of holding it in a
// smoothing jitter buffer. Measured on 1080p: frame-ready latency ~100 ms -> ~17 ms. The cost is that
// network jitter shows as uneven frame pacing rather than as added delay. Over a lossy internet path the
// viewer adds a small fixed delay per connection when it sees trouble (updateViewerSmoothing in app.ts,
// which relies on this trial pinning the max at 0).
// WebRTC-Video-QualityScaling: WebRTC's defaults (29,95,...,1) with VP8's two triggers turned off: the
// high QP threshold raised to 127 (VP8's maximum, never exceeded) and frame-drop scaling off (last 0).
// With them, a busy game at 1080p dropped to 720p within seconds and never came back (it waits for QP
// < 29), so the picture stayed blurry. The host now picks the VP8 resolution itself from the frames the
// encoder really drops (createSharpnessController in app.ts). H.264 (the hardware encoder, Ultimate /
// Ultra on Windows) gets the same rule: its high threshold goes from 37 to 51, H.264's maximum. Quick
// Sync at 2.5 Mbps (average QP 38) kept 1080p with either value in tests, so this only guards against
// WebRTC scaling it on other GPUs or versions. VP9 / AV1 keep WebRTC's values.
app.commandLine.appendSwitch(
  'force-fieldtrials',
  'WebRTC-ForcePlayoutDelay/min_ms:0,max_ms:0/' +
    'WebRTC-Video-QualityScaling/Enabled-29,127,149,205,24,51,26,36,0.9995,0.9999,0/'
);

let mainWindow: BrowserWindow | null = null;
let isQuitting = false;
let store: ConfigStore;
let inputController: InputController;
let signalingServer: HostSignalingServer;
let trayManager: TrayManager;
let powerSaveId: number | null = null;
const upnpMapper = new UpnpPortMapper();
const ipv6Bridge = new GlobalIpv6Bridge();

// Windows keyboard pass-through state. Capture suppresses keys only when all three hold, so the user
// can always release by clicking another window (the mouse is never captured).
let kbCapture: KeyboardCapture | null = null;
// macOS host: virtual screen with the viewer's resolution / refresh rate (setting syncDisplayToViewer)
let virtualDisplay: MacVirtualDisplay | null = null;
// After the last viewer leaves, the virtual screen stays this long: a reconnect finds it unchanged
const VIRTUAL_DISPLAY_GRACE_MS = 15_000;
let captureEnabled = true; // user toggle (viewer config)
let viewerOverlayOpen = false;
let windowFocused = false;

function refreshKeyboardCapture(): void {
  kbCapture?.setCapturing(captureEnabled && viewerOverlayOpen && windowFocused);
}

// --- Windows input service (see input-service.ts) ---
// Remote input is injected by a utility process, fed straight from the host renderer over a
// MessagePort, so a modal loop on SwiftDesk's own window (title-bar buttons, system menu) can't freeze it.
let inputService: UtilityProcess | null = null;
let inputServiceFailures = 0;
let inputServiceDiagSeq = 0;
const inputServiceDiagWaiters = new Map<number, (diag: Record<string, unknown> | null) => void>();

function serviceDisplays() {
  const primaryId = screen.getPrimaryDisplay().id;
  return screen.getAllDisplays().map((d) => ({
    id: String(d.id),
    primary: d.id === primaryId,
    physical: screen.dipToScreenRect(null, d.bounds),
  }));
}

function pushServiceDisplays(): void {
  try {
    inputService?.postMessage({ type: 'displays', displays: serviceDisplays() });
  } catch {}
}

/** Gives the host renderer a fresh direct channel to the input service (on each page load / restart). */
function connectInputPort(): void {
  if (!inputService || !mainWindow || mainWindow.isDestroyed()) return;
  const { port1, port2 } = new MessageChannelMain();
  inputService.postMessage({ type: 'port' }, [port1]);
  mainWindow.webContents.postMessage('host:input-port', null, [port2]);
}

function startInputService(): void {
  if (process.platform !== 'win32' || isQuitting || inputService) return;
  const child = utilityProcess.fork(path.join(__dirname, 'input-service.js'), [], {
    serviceName: 'FalconDesk Input',
    stdio: 'pipe',
  });
  inputService = child;
  child.stdout?.on('data', (d) => console.log(String(d).trimEnd()));
  child.stderr?.on('data', (d) => console.error(`[InputService] ${String(d).trimEnd()}`));
  child.on('spawn', () => {
    pushServiceDisplays();
    connectInputPort();
    inputController.setRemoteInjector((msg) => child.postMessage(msg));
  });
  child.on('message', (msg: { type?: string; id?: number; text?: string; diag?: Record<string, unknown> }) => {
    if (msg?.type === 'clipboard-set' && typeof msg.text === 'string') {
      inputController.handleEvent({ type: 'clipboard-set', text: msg.text }, store.get().allowClipboardSync);
      // The service holds the input that follows (Ctrl+V) until the text is really on the clipboard
      void inputController.clipboardSettled().then(() => {
        if (inputService === child) child.postMessage({ type: 'clipboard-done', id: msg.id });
      });
    } else if (msg?.type === 'diag' && typeof msg.id === 'number') {
      inputServiceDiagWaiters.get(msg.id)?.(msg.diag || null);
      inputServiceDiagWaiters.delete(msg.id);
    }
  });
  child.on('exit', (code) => {
    if (inputService !== child) return;
    inputService = null;
    inputController.setRemoteInjector(null); // inject from here again until the service is back
    mainWindow?.webContents.send('host:input-port-closed');
    if (isQuitting) return;
    inputServiceFailures++;
    console.warn(`[InputService] exited (code ${code}), failures=${inputServiceFailures}`);
    // A service that keeps dying (e.g. native module won't load) is given up: main-thread injection
    if (inputServiceFailures <= 5) setTimeout(startInputService, 1000 * inputServiceFailures);
  });
}

function inputServiceDiagnostics(): Promise<Record<string, unknown> | null> {
  if (!inputService) return Promise.resolve(null);
  const id = ++inputServiceDiagSeq;
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      inputServiceDiagWaiters.delete(id);
      resolve(null);
    }, 400);
    inputServiceDiagWaiters.set(id, (diag) => {
      clearTimeout(timer);
      resolve(diag);
    });
    inputService!.postMessage({ type: 'diag', id });
  });
}

// Vietnamese input methods that hook every key on the machine (KEY_HOOK_IMES). EVKey was seen stalling
// each injected key for ~1.3 s (the game froze with it), so a stall report names it; see ime-pause.ts.
let keyHookTools = '';
let keyHookToolsCheckedAt = 0;
let keyHookToolsChecking = false;

/** Cached; a stale value triggers one background re-check (tasklist), never a wait. */
function runningKeyHookTools(): string {
  if (process.platform !== 'win32') return '';
  if (!keyHookToolsChecking && Date.now() - keyHookToolsCheckedAt > 30_000) {
    keyHookToolsChecking = true;
    execFile('tasklist', ['/FO', 'CSV', '/NH'], { windowsHide: true, timeout: 5000 }, (err, stdout) => {
      keyHookToolsChecking = false;
      keyHookToolsCheckedAt = Date.now();
      if (err) return;
      const names = new Set<string>();
      for (const line of String(stdout).split(/\r?\n/)) {
        const image = /^"([^"]+)"/.exec(line)?.[1];
        const tool = image && KEY_HOOK_IMES.find(([re]) => re.test(image))?.[1];
        if (tool) names.add(tool);
      }
      keyHookTools = [...names].join('+');
    });
  }
  return keyHookTools;
}

// Windows host: input methods closed while a viewer plays in game mode (see ime-pause.ts)
let imePauser: ImePauser | null = null;
let hostGameModeActive = false; // some connected viewer is in game mode (reported by the host renderer)

// Leaving game mode for a moment (Esc to the game's menu, then back) must not restart and close the
// input method each time: it comes back once game mode has stayed off this long (or at disconnect)
const IME_RESTORE_DELAY_MS = 15_000;
let imeRestoreTimer: NodeJS.Timeout | null = null;

/** Closes / brings back the host's input methods to match game mode, the setting and the sessions. */
function refreshImePause(): void {
  if (!imePauser) return;
  const sessions = signalingServer?.getActiveSessions().length ?? 0;
  const want = hostGameModeActive && store.get().pauseImeInGame !== false && sessions > 0;
  const done = (names: string[]) => {
    if (names.length) keyHookToolsCheckedAt = 0; // re-check what is running on the next diagnostics
  };
  if (want) {
    if (imeRestoreTimer) clearTimeout(imeRestoreTimer);
    imeRestoreTimer = null;
    imePauser
      .pause()
      .then((names) => {
        done(names);
        if (!hostGameModeActive) refreshImePause(); // game mode ended while it was closing them
      })
      .catch(() => {});
    return;
  }
  if (!imePauser.pausedNames()) return;
  const restoreNow = () => {
    imeRestoreTimer = null;
    imePauser?.restore().then(done).catch(() => {});
  };
  if (sessions === 0 || store.get().pauseImeInGame === false) {
    if (imeRestoreTimer) clearTimeout(imeRestoreTimer);
    restoreNow();
  } else if (!imeRestoreTimer) {
    imeRestoreTimer = setTimeout(restoreNow, IME_RESTORE_DELAY_MS);
  }
}

// A single injection call blocked this long means something on the host held the keyboard / mouse
// queue (a key hook, a hung app): logged so a "1 fps while I press keys" report can be traced
const INJECT_STALL_LOG_MS = 400;

const isMultiInstanceAllowed = process.argv.includes('--multi-instance');
// Build this process started from; compared when a second instance is launched (see buildStamp)
const startupBuildStamp = buildStamp();
const isAutoStarted =
  process.argv.includes('--autostart') ||
  (process.platform === 'darwin' &&
    (() => {
      try {
        const s = app.getLoginItemSettings();
        return !!(s.wasOpenedAtLogin || s.wasOpenedAsHidden);
      } catch {
        return false;
      }
    })());

// macOS pre-login instance, started at the login window (after a restart, or after logging out) by
// /Library/LaunchAgents/com.swiftdesk.remote.loginwindow.plist. It runs as root, so it gets its own
// Chromium profile and log folder, but reuses the user's config (same Cloud ID / password).
const isLoginWindowMode = process.platform === 'darwin' && process.argv.includes('--login-window');
const configFileArg = process.argv.find((a) => a.startsWith('--config-file='))?.slice('--config-file='.length);
if (isLoginWindowMode) {
  app.setPath('userData', '/Library/Application Support/SwiftDesk/loginwindow');
  app.setAppLogsPath('/Library/Logs/SwiftDesk');
}

/** At the login window /dev/console belongs to root; once someone logs in it belongs to that user. */
function isUserLoggedIn(): boolean {
  try {
    return fs.statSync('/dev/console').uid !== 0;
  } catch {
    return false;
  }
}

// A second launch hands its arguments to the running instance (second-instance below) and must then
// quit without initializing anything: no logger, no MQTT client with the same Cloud ID, no server
const hasInstanceLock = isMultiInstanceAllowed || app.requestSingleInstanceLock();

if (!isMultiInstanceAllowed) {
  if (!hasInstanceLock) {
    app.quit();
  } else {
    app.on('second-instance', (_event, argv) => {
      // `npm start` while SwiftDesk already runs (e.g. in the tray) only reaches this handler, so the
      // new build would never load: if the code on disk changed since we started, restart into it
      if (buildStamp() !== startupBuildStamp) {
        console.log('[Main] Newer build detected on launch, restarting into it');
        app.relaunch();
        app.quit();
        return;
      }
      // A duplicate login-item launch must not pop the window open; a user launch (shortcut) should
      if (argv.includes('--autostart')) return;
      showMainWindow();
    });
  }
}

/** Modification times of the compiled main + renderer code: changes whenever `npm run build` runs. */
function buildStamp(): string {
  try {
    return [
      path.join(__dirname, 'index.js'),
      path.join(__dirname, '..', 'renderer', 'app.js'),
      path.join(__dirname, '..', 'renderer', 'index.html'),
    ]
      .map((f) => fs.statSync(f).mtimeMs)
      .join('|');
  } catch {
    return '';
  }
}

function showMainWindow(): void {
  if (!mainWindow) {
    createMainWindow();
    return;
  }
  if (mainWindow.isMinimized()) {
    mainWindow.restore();
  }
  mainWindow.show();
  mainWindow.focus();
}

// The app draws its own title bar (the main screen's top bar, or the viewer toolbar when docked on
// top). Windows/Linux keep the native caption buttons — and Snap Layouts — as a transparent overlay on
// it; macOS keeps its traffic lights inset in it. The renderer changes the bar height per layout.
const TITLEBAR_HEIGHT = 48;
const TITLEBAR_SYMBOL_COLOR = '#cbd5f5';
const appIconPath = path.join(__dirname, '..', 'renderer', 'app-icon.png');

function titleBarOptions(): Electron.BrowserWindowConstructorOptions {
  if (process.platform === 'darwin') {
    return {
      titleBarStyle: 'hiddenInset',
      titleBarOverlay: true,
      trafficLightPosition: { x: 18, y: (TITLEBAR_HEIGHT - 16) / 2 },
    };
  }
  return {
    titleBarStyle: 'hidden',
    titleBarOverlay: { color: '#00000000', symbolColor: TITLEBAR_SYMBOL_COLOR, height: TITLEBAR_HEIGHT },
  };
}

function setTitleBarHeight(height: number): void {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  const h = Math.max(28, Math.min(64, Math.round(height)));
  try {
    if (process.platform === 'darwin') {
      mainWindow.setWindowButtonPosition({ x: 18, y: Math.round((h - 16) / 2) });
    } else {
      mainWindow.setTitleBarOverlay({ color: '#00000000', symbolColor: TITLEBAR_SYMBOL_COLOR, height: h });
    }
  } catch (err) {
    console.warn('[Main] Could not resize the title bar:', (err as Error).message);
  }
}

function createMainWindow(): void {
  mainWindow = new BrowserWindow({
    width: 1180,
    height: 780,
    minWidth: 940,
    minHeight: 620,
    title: 'FalconDesk Remote Desktop',
    icon: appIconPath,
    backgroundColor: '#070a14',
    autoHideMenuBar: true,
    ...titleBarOptions(),
    show: !isAutoStarted && !isLoginWindowMode,
    webPreferences: {
      preload: path.join(__dirname, '..', 'preload', 'index.js'),
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: false,
    },
  });

  // No menu bar on Windows/Linux: with our own title bar, Alt would otherwise pop it into the layout
  if (process.platform !== 'darwin') mainWindow.removeMenu();
  mainWindow.webContents.setBackgroundThrottling(false);
  // Gather ICE only on the default-route interfaces (LAN IPv4 + public IPv6). With "default",
  // Chromium's 5-network IPv6 cap gets filled by VPN/ULA/Teredo addresses (Radmin, Tailscale...)
  // and the real public IPv6 — the only NAT-free direct path — is never offered to the peer.
  mainWindow.webContents.setWebRTCIPHandlingPolicy('default_public_and_private_interfaces');
  mainWindow.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'));
  // Each page load gets its own direct channel to the input service
  mainWindow.webContents.on('did-finish-load', () => connectInputPort());

  // Renderer diagnostics ([HostWebRTC] / [ClientViewer] lines, warnings, errors) go to the log file too
  mainWindow.webContents.on('console-message', ({ level, message }) => {
    if (level === 'warning' || level === 'error' || message.startsWith('[')) {
      writeLine(level === 'error' ? 'RENDERER-ERROR' : 'RENDERER', message);
    }
  });

  // The host is usually unattended: if its renderer (capture + WebRTC) dies, end the sessions so
  // viewers can reconnect, then reload instead of leaving a blank window
  mainWindow.webContents.on('render-process-gone', (_e, details) => {
    console.error(`[Main] Renderer process gone: reason=${details.reason} exitCode=${details.exitCode}`);
    inputController?.releaseAllInputs();
    signalingServer?.disconnectAllSessions();
    if (details.reason !== 'clean-exit') {
      setTimeout(() => {
        if (mainWindow && !mainWindow.isDestroyed()) mainWindow.reload();
      }, 1000);
    }
  });

  let unresponsiveTimer: NodeJS.Timeout | null = null;
  mainWindow.on('unresponsive', () => {
    console.warn('[Main] Renderer unresponsive');
    if (unresponsiveTimer) return;
    unresponsiveTimer = setTimeout(() => {
      unresponsiveTimer = null;
      console.error('[Main] Renderer hung for 15s, restarting it');
      mainWindow?.webContents.forcefullyCrashRenderer();
    }, 15000);
  });
  mainWindow.on('responsive', () => {
    if (unresponsiveTimer) {
      clearTimeout(unresponsiveTimer);
      unresponsiveTimer = null;
      console.log('[Main] Renderer responsive again');
    }
  });

  // Keyboard capture must follow the window's real focus: blur (user clicked away) releases it at once
  mainWindow.on('focus', () => {
    windowFocused = true;
    refreshKeyboardCapture();
  });
  mainWindow.on('blur', () => {
    windowFocused = false;
    refreshKeyboardCapture();
    // Keys held under capture would otherwise stay down on the remote
    mainWindow?.webContents.send('viewer:capture-released');
  });

  mainWindow.on('close', (e) => {
    if (!isQuitting && store.get().minimizeToTray) {
      e.preventDefault();
      mainWindow?.hide();
    }
  });

  mainWindow.on('closed', () => {
    mainWindow = null;
    windowFocused = false;
    refreshKeyboardCapture();
  });
}

function registerIpcHandlers(): void {
  // Fast fire-and-forget IPC for WebRTC DataChannel input events
  ipcMain.on('host:input-event', (_event, inputEvent: RemoteInputEvent) => {
    inputController.handleEvent(inputEvent, store.get().allowClipboardSync);
  });

  ipcMain.handle('host:input-event-acked', (_event, inputEvent: RemoteInputEvent) => {
    inputController.handleEvent(inputEvent, store.get().allowClipboardSync);
  });

  // A viewer shortcut caught by the Windows key hook reaches the page over IPC, without the user gesture
  // fullscreen and pointer lock need: run the page's pending action again as one
  ipcMain.on('viewer:run-with-gesture', (event) => {
    event.sender
      .executeJavaScript('window.__swiftdeskGestureAction && window.__swiftdeskGestureAction()', true)
      .catch(() => {});
  });

  ipcMain.on('host:game-mode-active', (_event, active: boolean) => {
    if (hostGameModeActive === !!active) return;
    hostGameModeActive = !!active;
    refreshImePause();
  });

  ipcMain.on('host:release-inputs', () => {
    inputController.releaseAllInputs();
  });

  // Viewer tells us when its overlay opens/closes and whether the user enabled keyboard pass-through
  ipcMain.on('viewer:capture-state', (_event, state: { enabled?: boolean; overlayOpen?: boolean }) => {
    if (typeof state.enabled === 'boolean') captureEnabled = state.enabled;
    if (typeof state.overlayOpen === 'boolean') viewerOverlayOpen = state.overlayOpen;
    refreshKeyboardCapture();
  });

  ipcMain.handle('viewer:capture-available', () => !!kbCapture?.isAvailable());

  ipcMain.on('window:titlebar-height', (_event, height: number) => setTitleBarHeight(Number(height) || TITLEBAR_HEIGHT));

  ipcMain.handle('app:get-input-diagnostics', async () => {
    const local: Record<string, unknown> = {
      ...inputController.getDiagnostics(),
      keyHookTools: runningKeyHookTools(),
      imePaused: imePauser?.pausedNames() ?? '',
    };
    if (!inputController.hasRemoteInjector()) return local;
    // Key counters and mouse mapping live in the input service; elevation info is the same either way
    const remote = await inputServiceDiagnostics();
    // perf* are then the service's; keep the main thread's own stall too
    const diag: Record<string, unknown> = remote
      ? { ...local, ...remote, mainLoopLagMs: local.perfLoopLagMs, inputService: 'on' }
      : { ...local, inputService: 'no-reply' };
    const stallMs = Number(diag.perfMaxMs) || 0;
    if (stallMs >= INJECT_STALL_LOG_MS) {
      console.warn(
        `[InputService] Injection stalled ${stallMs} ms (${diag.perfEvents} events, main loop lag ${diag.mainLoopLagMs ?? '?'} ms` +
          `, keys ${diag.keysPosted ?? '?'}/${diag.keysReceived ?? '?'}, hooks: ${local.keyHookTools || 'none seen'})`
      );
    }
    return diag;
  });

  // Host WebRTC signaling back to connected client (works for both WS and Cloud ID)
  ipcMain.on('host:signal-to-client', (_event, data: { sessionId: string; payload: Record<string, unknown> }) => {
    signalingServer.sendSignalToClient(data.sessionId, data.payload);
  });

  // Client Cloud ID session controls
  ipcMain.on('client:start-cloud-session', (_event, sessionId: string) => {
    signalingServer.startClientCloudSession(sessionId);
  });

  ipcMain.on('client:stop-cloud-session', (_event, data: { targetDeviceId?: string; sessionId?: string }) => {
    signalingServer.stopClientCloudSession(data?.targetDeviceId, data?.sessionId);
  });

  ipcMain.on('client:send-cloud-msg', (_event, data: { targetDeviceId: string; payload: Record<string, unknown> }) => {
    signalingServer.sendClientCloudMessage(data.targetDeviceId, data.payload);
  });

  // UPnP: forward the router's UDP port to a WebRTC host candidate so the peer can reach us directly
  ipcMain.handle('nat:map-udp', (_event, data: { owner: string; ip: string; port: number }) => {
    return upnpMapper.mapUdp(data.owner, data.ip, data.port).catch(() => null);
  });

  ipcMain.on('nat:release', (_event, owner: string) => {
    upnpMapper.releaseOwner(owner).catch(() => {});
  });

  // Global IPv6 UDP bridge when Chromium hits kMaxIPv6Networks=5 on Windows (ULA/Teredo hiding 2xxx::)
  ipcMain.handle(
    'ipv6:ensure-bridge',
    (_event, data: { owner: string; localIp: string; localPort: number }) => {
      return ipv6Bridge.ensureBridge(data.owner, data.localIp, data.localPort).catch(() => null);
    }
  );
  ipcMain.handle(
    'ipv6:map-remote',
    (_event, data: { owner: string; remoteIp: string; remotePort: number }) => {
      return ipv6Bridge.mapRemote(data.owner, data.remoteIp, data.remotePort).catch(() => null);
    }
  );
  ipcMain.on('ipv6:release', (_event, owner: string) => {
    ipv6Bridge.releaseOwner(owner);
  });

  ipcMain.handle('app:get-bootstrap', () => {
    const cfg = store.get();
    const nets = getLocalNetworkInterfaces();
    const macPermissions = inputController.checkMacPermissions(false);

    return {
      config: cfg,
      platform: process.platform,
      networks: nets,
      activeSessions: signalingServer.getActiveSessions(),
      macPermissions,
      cloudOnline: signalingServer.isCloudOnline(),
    };
  });

  ipcMain.handle('app:get-networks', () => {
    return getLocalNetworkInterfaces();
  });

  ipcMain.handle('app:get-displays', async () => {
    return signalingServer.getDisplaySources();
  });

  ipcMain.handle('app:check-mac-permissions', (_event, promptUser: boolean) => {
    return inputController.checkMacPermissions(promptUser);
  });

  ipcMain.handle('app:set-password', (_event, newPassword: string) => {
    const updated = store.setPassword(newPassword);
    return { success: true, config: updated };
  });

  ipcMain.handle('app:generate-password', () => {
    const newPass = generateRandomPassword(8);
    const updated = store.setPassword(newPass);
    return { success: true, password: newPass, config: updated };
  });

  ipcMain.handle('app:update-settings', async (_event, partial: {
    deviceName?: string;
    listenPort?: number;
    autoStart?: boolean;
    minimizeToTray?: boolean;
    defaultQuality?: QualityPreset;
    allowClipboardSync?: boolean;
    mapCtrlToCmd?: boolean;
    viewerResolution?: string;
    viewerCursor?: 'dot' | 'arrow' | 'none';
    keyboardCapture?: boolean;
    gameMouseSensitivity?: number;
    viewerToolbarDock?: 'top' | 'left' | 'right' | 'bottom';
    syncDisplayToViewer?: boolean;
    adaptiveSmoothing?: boolean;
    pauseImeInGame?: boolean;
    viewerHotkeys?: ViewerHotkeys;
    escToRemote?: boolean;
    shareAudio?: boolean;
    viewerAudio?: boolean;
  }) => {
    const current = store.get();
    if (partial.viewerHotkeys !== undefined) {
      partial.viewerHotkeys = sanitizeViewerHotkeys(partial.viewerHotkeys, current.viewerHotkeys);
    }
    const portChanged = partial.listenPort !== undefined && partial.listenPort !== current.listenPort;
    const autoStartChanged = partial.autoStart !== undefined && partial.autoStart !== current.autoStart;

    if (autoStartChanged && partial.autoStart !== undefined) {
      await AutoStartManager.setAutoStart(partial.autoStart);
    }

    const updated = store.save(partial);

    let serverResult: { success: boolean; port: number; error?: string } = {
      success: true,
      port: updated.listenPort,
    };
    if (portChanged && partial.listenPort) {
      serverResult = await signalingServer.start(partial.listenPort);
    }

    trayManager?.refreshMenu();
    refreshHostClipboardWatch(); // the clipboard-sync setting may have changed
    refreshImePause(); // the pause-IME setting may have changed
    if (partial.syncDisplayToViewer === false && signalingServer.getActiveSessions().length === 0) {
      void virtualDisplay?.stopNow();
    }
    return {
      success: serverResult.success,
      error: serverResult.error,
      config: updated,
    };
  });

  ipcMain.handle('app:upsert-saved-device', (_event, device: Omit<SavedDevice, 'lastConnectedAt'>) => {
    const list = store.upsertSavedDevice(device);
    return list;
  });

  ipcMain.handle('app:rename-saved-device', (_event, { id, name }: { id: string; name: string }) => {
    return store.renameSavedDevice(id, name);
  });

  ipcMain.handle('app:remove-saved-device', (_event, id: string) => {
    return store.removeSavedDevice(id);
  });

  ipcMain.handle('app:probe-saved-devices', async () => {
    const saved = store.get().savedDevices;
    return Promise.all(
      saved.map(async (dev) => {
        if (dev.connectionMode === 'cloud-id' || isDeviceIdFormat(dev.ip) || isDeviceIdFormat(dev.id)) {
          const targetId = isDeviceIdFormat(dev.ip) ? dev.ip : dev.id;
          const res = await signalingServer.probeCloudDeviceId(targetId, 2000);
          return {
            ...dev,
            online: res.online,
            latencyMs: res.latencyMs,
            name: res.info?.deviceName || dev.name,
            platform: res.info?.platform || dev.platform,
          };
        } else {
          const res = await probeRemoteHost(dev.ip, dev.port, 1600);
          return {
            ...dev,
            online: res.online,
            latencyMs: res.latencyMs,
            name: res.info?.deviceName || dev.name,
            platform: res.info?.platform || dev.platform,
          };
        }
      })
    );
  });

  ipcMain.handle('app:probe-host', async (_event, { ip, port }: { ip: string; port: number }) => {
    if (isDeviceIdFormat(ip)) {
      return signalingServer.probeCloudDeviceId(ip, 2200);
    }
    return probeRemoteHost(ip, port);
  });

  ipcMain.handle('app:disconnect-session', (_event, sessionId: string) => {
    signalingServer.disconnectSession(sessionId);
    return signalingServer.getActiveSessions();
  });

  ipcMain.handle('app:revoke-trusted-controller', (_event, controllerId: string) => {
    const updated = store.revokeTrustedController(controllerId);
    return updated.trustedControllers;
  });

  ipcMain.handle('app:read-clipboard', () => clipboard.readText());

  ipcMain.handle('app:clipboard-token', () => clipboardChangeToken());

  // The screen this viewer window is on, in physical pixels: sent to the host when connecting, so a
  // host that supports it can match its resolution and refresh rate
  ipcMain.handle('app:viewer-display', () => {
    const d =
      mainWindow && !mainWindow.isDestroyed()
        ? screen.getDisplayMatching(mainWindow.getBounds())
        : screen.getPrimaryDisplay();
    const scale = d.scaleFactor || 1;
    return {
      // Windows at 150% reports 2561 for a 2560 screen (1707 DIP); the host rounds down to even
      width: Math.round(d.size.width * scale),
      height: Math.round(d.size.height * scale),
      refreshRate: d.displayFrequency || 60,
      scaleFactor: scale,
    };
  });

  ipcMain.handle('app:write-clipboard', async (_event, text: string) => {
    await clipboard.writeText(text || '');
    return true;
  });
}

app.on('child-process-gone', (_e, details) => {
  console.error(
    `[Main] ${details.type} process gone: reason=${details.reason} exitCode=${details.exitCode} ${details.name || ''}`
  );
});

let displayAwakeId: number | null = null;
// Host side of two-way clipboard: text copied here goes to the connected viewer(s)
let hostClipboard: HostClipboardWatcher | null = null;

function refreshHostClipboardWatch(): void {
  hostClipboard?.setActive(signalingServer.getActiveSessions().length > 0 && store.get().allowClipboardSync);
}
let lastSessionCount = 0;

/**
 * While someone is connected keep the host's display on, and wake it when a session starts:
 * a sleeping display streams black, and a locked Mac couldn't be unlocked remotely.
 */
// --- Process priority while streaming ---
// Capture + encode compete with whatever runs on the host, e.g. a game holding the GPU at 99%. Started
// by Task Scheduler (admin mode) every SwiftDesk process ran Below Normal, so a game starved capture
// and encode down to ~32 FPS. While someone is connected, all SwiftDesk processes run Above Normal;
// otherwise Normal. Child processes start later (renderer, input service, capture), so it's re-applied.
let streamingPriorityTimer: NodeJS.Timeout | null = null;
const raisedPriorityPids = new Set<number>();
const fullSpeedPids = new Set<number>();

function applyProcessPriority(streaming: boolean): void {
  // os priorities: a lower number is a higher priority (ABOVE_NORMAL -7, NORMAL 0, BELOW_NORMAL 10)
  const { PRIORITY_ABOVE_NORMAL, PRIORITY_NORMAL } = os.constants.priority;
  const pids = new Set<number>([process.pid]);
  try {
    for (const m of app.getAppMetrics()) pids.add(m.pid);
  } catch {}
  for (const pid of pids) {
    // Windows: also keep the processes off EcoQoS / timer throttling (see win-power.ts)
    if (process.platform === 'win32') {
      if (streaming && !fullSpeedPids.has(pid)) {
        if (setProcessPowerThrottling(pid, true)) fullSpeedPids.add(pid);
      } else if (!streaming && fullSpeedPids.has(pid)) {
        setProcessPowerThrottling(pid, false);
        fullSpeedPids.delete(pid);
      }
    }
    try {
      const current = os.getPriority(pid);
      if (streaming) {
        if (current > PRIORITY_ABOVE_NORMAL) {
          os.setPriority(pid, PRIORITY_ABOVE_NORMAL);
          raisedPriorityPids.add(pid);
        }
      } else if (raisedPriorityPids.has(pid) || current > PRIORITY_NORMAL) {
        // Back to Normal: what we raised, and anything started Below Normal. Chromium's own choices
        // (its GPU process runs Above Normal) are left alone.
        os.setPriority(pid, PRIORITY_NORMAL);
        raisedPriorityPids.delete(pid);
      }
    } catch {}
  }
  if (!streaming) fullSpeedPids.clear(); // processes that have exited
}

function setStreamingPriority(streaming: boolean): void {
  applyProcessPriority(streaming);
  if (streaming && !streamingPriorityTimer) {
    streamingPriorityTimer = setInterval(() => applyProcessPriority(true), 15_000);
  } else if (!streaming && streamingPriorityTimer) {
    clearInterval(streamingPriorityTimer);
    streamingPriorityTimer = null;
  }
}

function onSessionsChanged(): void {
  trayManager?.refreshMenu();
  const count = signalingServer.getActiveSessions().length;
  if (count > lastSessionCount && process.platform === 'darwin') {
    // -u declares user activity: turns a sleeping display back on
    execFile('/usr/bin/caffeinate', ['-u', '-t', '5'], () => {});
  }
  if (count > 0 && displayAwakeId === null) {
    displayAwakeId = powerSaveBlocker.start('prevent-display-sleep');
  } else if (count === 0 && displayAwakeId !== null) {
    powerSaveBlocker.stop(displayAwakeId);
    displayAwakeId = null;
  }
  lastSessionCount = count;
  refreshHostClipboardWatch();
  setStreamingPriority(count > 0);
  if (count === 0) {
    hostGameModeActive = false; // nobody left to play: bring the input methods back
    virtualDisplay?.scheduleStop(VIRTUAL_DISPLAY_GRACE_MS);
  }
  refreshImePause();
}

/** macOS host: before a viewer's screens are listed, give it a virtual screen shaped like its own. */
function setupVirtualDisplaySync(): void {
  if (process.platform !== 'darwin' || isLoginWindowMode) return;
  const vd = new MacVirtualDisplay();
  virtualDisplay = vd;
  let reportedMissing = false;
  signalingServer.setDisplayPreparer({
    prepare: async (sessionId, raw) => {
      const othersConnected = signalingServer.getActiveSessions().some((s) => s.sessionId !== sessionId);
      if (!store.get().syncDisplayToViewer) {
        if (!othersConnected) await vd.stopNow(); // turned off since the last session
        return null;
      }
      if (!vd.isAvailable()) {
        if (!reportedMissing) console.warn('[VirtualDisplay] Helper not built (needs swiftc): streaming the existing screens');
        reportedMissing = true;
        return null;
      }
      const viewer = parseViewerDisplay(raw);
      if (!viewer) {
        console.log('[VirtualDisplay] The viewer sent no screen info (older SwiftDesk?): streaming the existing screens');
        return null;
      }
      // Another viewer is already watching the virtual screen: share it rather than reshape it under them
      const id = await vd.ensure(viewer, othersConnected);
      return id === null ? null : String(id);
    },
    hiddenDisplayIds: () => vd.mirroredDisplayIds(),
  });
}

app.whenReady().then(async () => {
  applyProcessPriority(false); // a Task Scheduler start is Below Normal: back to Normal right away
  if (!hasInstanceLock) return; // another SwiftDesk already runs; it was notified, we are quitting
  const logPath = initFileLogger();
  console.log(`[Main] Writing log to ${logPath}`);

  if (isLoginWindowMode) {
    if (isUserLoggedIn()) {
      // A user session is active: that session's own SwiftDesk instance serves it
      console.log('[Main] Login-window instance started while a user is logged in, exiting');
      app.exit(0);
      return;
    }
    console.log(`[Main] Login-window mode (before login), config: ${configFileArg || '(default)'}`);
  } else {
    app.dock?.setIcon(appIconPath);
  }

  powerSaveId = powerSaveBlocker.start('prevent-app-suspension');

  session.defaultSession.setDisplayMediaRequestHandler((_request, callback) => {
    desktopCapturer.getSources({ types: ['screen'] }).then((sources) => {
      callback({ video: sources[0] });
    });
  });

  store = new ConfigStore(configFileArg);
  inputController = new InputController(isLoginWindowMode, {
    // Login-window keyboard injection is experimental and off unless explicitly enabled
    allowKeyInject: process.argv.includes('--enable-loginwindow-keys'),
    // Route keys through the privileged helper even in a normal session, for testing it while logged in
    forceHelper: process.argv.includes('--force-helper'),
    crashGuardFile: isLoginWindowMode
      ? path.join(app.getPath('userData'), 'loginwindow-keyinject.crashguard')
      : undefined,
  });
  if (isLoginWindowMode) {
    console.log(`[Main] Input diagnostics: ${JSON.stringify(inputController.getDiagnostics())}`);
  }

  signalingServer = new HostSignalingServer(store, inputController, () => mainWindow, onSessionsChanged);
  setupVirtualDisplaySync();
  if (process.platform === 'win32' && !isLoginWindowMode) {
    imePauser = new ImePauser(path.join(app.getPath('userData'), 'paused-imes.json'));
    // A previous run that quit or crashed during game mode left them closed
    void imePauser.restoreLeftovers().then((names) => {
      if (names.length) console.log(`[ImePause] Started again after the last run: ${names.join(', ')}`);
    });
  }

  // Captured keys are fed to the viewer renderer, which forwards them exactly like DOM key events
  if (!isLoginWindowMode) {
    // The host renderer owns the peer connections, so it relays the text to each viewer
    hostClipboard = new HostClipboardWatcher((text) => {
      mainWindow?.webContents.send('host:local-clipboard', text);
    });
    kbCapture = new KeyboardCapture((key) => {
      mainWindow?.webContents.send('viewer:captured-key', key);
    });
  }

  registerIpcHandlers();
  createMainWindow();
  startInputService();
  for (const ev of ['display-added', 'display-removed', 'display-metrics-changed'] as const) {
    screen.on(ev as any, () => pushServiceDisplays());
  }

  if (isLoginWindowMode) {
    // Hand over to the user's own instance (started by their LaunchAgent) as soon as someone logs in.
    // Quitting sends "session-closed" with reconnect=true, so the viewer reconnects to the new instance.
    setInterval(() => {
      if (isUserLoggedIn() && !isQuitting) {
        console.log('[Main] User logged in, login-window instance handing over and exiting');
        app.quit();
      }
    }, 1500);
  } else {
    trayManager = new TrayManager(
      () => showMainWindow(),
      () => {
        isQuitting = true;
      },
      () => ({
        port: store.get().listenPort,
        activeCount: signalingServer.getActiveSessions().length,
        autoStart: store.get().autoStart,
      }),
      async (enabled) => {
        await AutoStartManager.setAutoStart(enabled);
        store.save({ autoStart: enabled });
        trayManager.refreshMenu();
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.webContents.send('app:config-updated', store.get());
        }
      }
    );
    trayManager.init();
    await AutoStartManager.setAutoStart(store.get().autoStart);
    AutoStartManager.ensureWindowsShortcuts();
  }

  await signalingServer.start(store.get().listenPort);
  trayManager?.refreshMenu();
  upnpMapper.warmUp();

  app.on('activate', () => {
    showMainWindow();
  });
});

let quitCleanupDone = false;
app.on('before-quit', (e) => {
  isQuitting = true;
  if (quitCleanupDone || !hasInstanceLock) return; // a refused second instance has nothing to clean up
  console.log('[Main] Quit requested (tray, ⌘Q / app menu, or system shutdown)');
  // Hold the quit until router port mappings are removed (some routers only support permanent leases)
  e.preventDefault();
  quitCleanupDone = true;
  if (powerSaveId !== null && powerSaveBlocker.isStarted(powerSaveId)) {
    powerSaveBlocker.stop(powerSaveId);
  }
  kbCapture?.dispose();
  hostClipboard?.setActive(false);
  inputService?.kill();
  inputController?.dispose();
  const cleanup = Promise.all([
    signalingServer?.stop(),
    upnpMapper.releaseAll(),
    Promise.resolve(ipv6Bridge.releaseAll()),
    virtualDisplay?.stopNow(),
    imePauser?.pausedNames() ? imePauser.restore() : null, // started detached: they outlive this process
  ]);
  Promise.race([cleanup, new Promise((r) => setTimeout(r, 2000))])
    .catch(() => {})
    .finally(() => app.quit());
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin' && isQuitting) {
    app.quit();
  }
});
