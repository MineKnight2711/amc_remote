// ultimate: 120 FPS / lowest latency (≤1080p, needs a strong link); ultra: sharpest at 60 FPS
export type QualityPreset = 'ultimate' | 'ultra' | 'balanced' | 'low';

export interface NetworkInterfaceInfo {
  name: string;
  address: string;
  type: 'vpn' | 'lan' | 'other';
  label: string; // e.g. "Tailscale VPN", "ZeroTier", "Wi-Fi / LAN"
}

export interface SavedDevice {
  id: string; // Remote device unique ID (e.g. "482-910-375" or "ip:port")
  deviceId?: string; // 9-digit Cloud Device ID (XXX-XXX-XXX)
  name: string; // Remote device hostname or custom alias
  ip: string; // Can be IP or Device ID (XXX-XXX-XXX)
  port: number;
  connectionMode?: 'cloud-id' | 'direct-ip';
  platform: string; // 'win32' | 'darwin' | 'linux'
  trustToken: string; // Issued by host upon first successful password authentication
  savedPassword?: string; // Optional saved password fallback
  lastConnectedAt: number;
  online?: boolean;
  latencyMs?: number;
}

export interface TrustedController {
  controllerId: string;
  controllerName: string;
  platform: string;
  tokenHash: string;
  createdAt: number;
  lastUsedAt: number;
}

// Viewer: SwiftDesk's own shortcuts while controlling another machine. Physical keys, modifiers first
// ("Ctrl+Alt+KeyF"), so they work whatever the keyboard layout; '' = no shortcut.
export interface ViewerHotkeys {
  fullscreen: string;
  gameMode: string;
  audio: string;
}

export interface AppConfig {
  deviceId: string;
  deviceName: string;
  listenPort: number;
  password: string; // Viewable/editable password on host machine
  passwordHash: string;
  hostSecret: string;
  autoStart: boolean;
  minimizeToTray: boolean;
  defaultQuality: QualityPreset;
  allowClipboardSync: boolean;
  mapCtrlToCmd: boolean; // Viewer on Windows/Linux controlling a Mac: Ctrl acts as ⌘ (and Win as Control)
  viewerResolution: string; // Max stream resolution: 'window' | 'display' | 'native' | 'WIDTHxHEIGHT'
  viewerCursor: 'dot' | 'arrow' | 'none'; // How the local cursor is drawn over the remote video
  keyboardCapture: boolean; // Windows: capture OS-reserved key combos (Win, Alt+Tab) for the remote
  gameMouseSensitivity: number; // Game mode: multiplier on relative mouse motion (camera speed)
  viewerToolbarDock: 'top' | 'left' | 'right' | 'bottom'; // Where the viewer toolbar sits
  // macOS host: while someone is connected, stream a virtual screen with the viewer's resolution and
  // refresh rate (up to 120 Hz) instead of the existing screens
  syncDisplayToViewer: boolean;
  // Viewer: when the stream loses packets / freezes, hold frames a few tens of ms so resends and
  // bursts are absorbed (smooth) instead of showing each frame the instant it's decoded (lowest delay)
  adaptiveSmoothing: boolean;
  // Windows host: close EVKey / UniKey / OpenKey while a viewer plays in game mode (they held every
  // injected key ~1 s and froze the game), and start them again afterwards
  pauseImeInGame: boolean;
  viewerHotkeys: ViewerHotkeys;
  // Viewer in fullscreen: Esc goes to the remote only (a game's menu) instead of also leaving
  // fullscreen and freeing the mouse; fullscreen is left with its shortcut, or by holding Esc ~2 s
  escToRemote: boolean;
  // Host (Windows): send this machine's sound to the viewer. Electron 33 can't capture a Mac's sound.
  shareAudio: boolean;
  // Viewer: play the remote machine's sound (the 🔊 button); off also asks the host to stop sending it
  viewerAudio: boolean;
  savedDevices: SavedDevice[];
  trustedControllers: TrustedController[];
}

/** The screen a viewer window is on, sent when connecting (physical pixels). */
export interface ViewerDisplayInfo {
  width: number;
  height: number;
  refreshRate: number; // Hz
  scaleFactor: number;
}

export interface DisplaySourceInfo {
  id: string; // desktopCapturer source id e.g. 'screen:0:0'
  displayId: string;
  name: string;
  width: number;
  height: number;
  scaleFactor: number;
  bounds: { x: number; y: number; width: number; height: number };
  isPrimary: boolean;
}

export type RemoteInputEvent =
  | {
      type: 'mousemove';
      x: number; // Normalized 0.0 -> 1.0 within active display
      y: number; // Normalized 0.0 -> 1.0 within active display
      displayId?: string;
      seq?: number; // Monotonic pointer sequence, used to drop reordered DataChannel moves
    }
  | {
      // Game mode: relative motion (pointer-locked viewer). Games read this as raw mouse input to turn
      // the camera; an absolute cursor position never moves it. Deltas add up, so order doesn't matter.
      type: 'mousemove-rel';
      dx: number;
      dy: number;
      displayId?: string;
    }
  | {
      type: 'mousedown' | 'mouseup';
      button: 'left' | 'middle' | 'right';
      x: number;
      y: number;
      displayId?: string;
      seq?: number;
      clickCount?: number; // 1 = single, 2 = second click of a double-click (MouseEvent.detail)
      rel?: boolean; // game mode: press where the cursor is, without moving it to x / y
      ctrlKey?: boolean;
      shiftKey?: boolean;
      altKey?: boolean;
      metaKey?: boolean;
    }
  | {
      type: 'wheel';
      deltaX: number;
      deltaY: number;
      x?: number;
      y?: number;
    }
  | {
      type: 'keydown' | 'keyup';
      key: string;
      code: string;
      keyCode: number;
      ctrlKey?: boolean;
      shiftKey?: boolean;
      altKey?: boolean;
      metaKey?: boolean;
    }
  | {
      // Characters with no physical key behind them (e.g. "â" injected by EVKey/Unikey as a Unicode packet)
      type: 'text';
      text: string;
    }
  | {
      type: 'special-combo';
      combo: 'ctrl-alt-del' | 'alt-tab' | 'win-key' | 'cmd-space' | 'task-manager';
    }
  | {
      type: 'clipboard-set';
      text: string;
    };

export interface HostPublicInfo {
  deviceId: string;
  deviceName: string;
  platform: string;
  port: number;
  version: string;
}

export interface ActiveSessionInfo {
  sessionId: string;
  controllerId: string;
  controllerName: string;
  remoteIp: string;
  connectedAt: number;
  authMethod: 'password' | 'trust-token';
}
