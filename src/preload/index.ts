import { contextBridge, ipcRenderer } from 'electron';
import { RemoteInputEvent, SavedDevice } from '../shared/types';

// Direct channel to the Windows input service (null until the main process sends one, and on macOS)
let hostInputPort: MessagePort | null = null;
// Events sent with applyHostInputEvent, waiting for the service to report them injected
let hostInputAckSeq = 0;
const hostInputAckWaiters = new Map<number, () => void>();

/** A port that goes away will never ack: release its waiters so the sender doesn't stall. */
function releaseHostInputAckWaiters(): void {
  for (const resolve of hostInputAckWaiters.values()) resolve();
  hostInputAckWaiters.clear();
}

ipcRenderer.on('host:input-port', (event) => {
  hostInputPort?.close();
  releaseHostInputAckWaiters();
  hostInputPort = event.ports[0] || null;
  if (hostInputPort) {
    hostInputPort.onmessage = (e) => {
      if (e.data?.type !== '__ack') return;
      hostInputAckWaiters.get(e.data.id)?.();
      hostInputAckWaiters.delete(e.data.id);
    };
  }
  hostInputPort?.start();
});
ipcRenderer.on('host:input-port-closed', () => {
  hostInputPort?.close();
  hostInputPort = null; // fall back to the main process until a new port arrives
  releaseHostInputAckWaiters();
});

const api = {
  getBootstrap: () => ipcRenderer.invoke('app:get-bootstrap'),
  getNetworks: () => ipcRenderer.invoke('app:get-networks'),
  getDisplays: () => ipcRenderer.invoke('app:get-displays'),
  getViewerDisplay: () => ipcRenderer.invoke('app:viewer-display'),
  checkMacPermissions: (promptUser: boolean) =>
    ipcRenderer.invoke('app:check-mac-permissions', promptUser),

  setPassword: (newPassword: string) => ipcRenderer.invoke('app:set-password', newPassword),
  generatePassword: () => ipcRenderer.invoke('app:generate-password'),
  updateSettings: (partial: Record<string, unknown>) =>
    ipcRenderer.invoke('app:update-settings', partial),

  upsertSavedDevice: (device: Omit<SavedDevice, 'lastConnectedAt'>) =>
    ipcRenderer.invoke('app:upsert-saved-device', device),
  renameSavedDevice: (id: string, name: string) =>
    ipcRenderer.invoke('app:rename-saved-device', { id, name }),
  removeSavedDevice: (id: string) => ipcRenderer.invoke('app:remove-saved-device', id),
  probeSavedDevices: () => ipcRenderer.invoke('app:probe-saved-devices'),
  probeHost: (ip: string, port: number) => ipcRenderer.invoke('app:probe-host', { ip, port }),

  disconnectSession: (sessionId: string) => ipcRenderer.invoke('app:disconnect-session', sessionId),
  revokeTrustedController: (controllerId: string) =>
    ipcRenderer.invoke('app:revoke-trusted-controller', controllerId),

  readClipboard: () => ipcRenderer.invoke('app:read-clipboard'),
  writeClipboard: (text: string) => ipcRenderer.invoke('app:write-clipboard', text),
  // Changes whenever something is copied (null: no native counter); lets callers skip reading the clipboard
  getClipboardToken: () => ipcRenderer.invoke('app:clipboard-token'),
  // Host: text copied on this machine while a viewer is connected
  onHostLocalClipboard: (callback: (text: string) => void) => {
    ipcRenderer.on('host:local-clipboard', (_e, text) => callback(text));
  },

  // High-speed fire-and-forget channels for Host WebRTC & Input
  // Windows: viewer input goes straight to the input service process over its own port, never through
  // the main process, whose thread a modal loop on SwiftDesk's own window can stall (see input-service.ts)
  sendHostInputEvent: (ev: RemoteInputEvent) => {
    if (hostInputPort) {
      hostInputPort.postMessage(ev);
      return;
    }
    ipcRenderer.send('host:input-event', ev);
  },
  // Same route, but resolves once the event has been injected (flow control for mouse moves / wheel)
  applyHostInputEvent: (ev: RemoteInputEvent): Promise<unknown> => {
    if (hostInputPort) {
      const id = ++hostInputAckSeq;
      const acked = new Promise<void>((resolve) => hostInputAckWaiters.set(id, resolve));
      hostInputPort.postMessage({ type: '__acked', id, event: ev });
      return acked;
    }
    return ipcRenderer.invoke('host:input-event-acked', ev);
  },
  // Viewer: run window.__swiftdeskGestureAction as a user gesture (a shortcut from the Windows key hook)
  runWithUserGesture: () => ipcRenderer.send('viewer:run-with-gesture'),
  // Host: whether any connected viewer is in game mode (the main process pauses EVKey & co. meanwhile)
  setHostGameMode: (active: boolean) => ipcRenderer.send('host:game-mode-active', active),
  releaseHostInputs: () => {
    hostInputPort?.postMessage({ type: '__release' });
    ipcRenderer.send('host:release-inputs');
  },
  getInputDiagnostics: () => ipcRenderer.invoke('app:get-input-diagnostics'),

  // Windows keyboard pass-through (capture)
  isCaptureAvailable: () => ipcRenderer.invoke('viewer:capture-available'),
  // Height of the app-drawn title bar (native caption buttons / traffic lights follow it)
  setTitleBarHeight: (height: number) => ipcRenderer.send('window:titlebar-height', height),
  setCaptureState: (state: { enabled?: boolean; overlayOpen?: boolean }) =>
    ipcRenderer.send('viewer:capture-state', state),
  onCapturedKey: (callback: (key: { code: string; keyCode: number; isDown: boolean }) => void) => {
    ipcRenderer.on('viewer:captured-key', (_e, key) => callback(key));
  },
  onCaptureReleased: (callback: () => void) => {
    ipcRenderer.on('viewer:capture-released', () => callback());
  },
  sendSignalToClient: (sessionId: string, payload: Record<string, unknown>) =>
    ipcRenderer.send('host:signal-to-client', { sessionId, payload }),

  // UPnP port forwarding for WebRTC host candidates (resolves null when no public UPnP gateway)
  mapUdpPort: (owner: string, ip: string, port: number) =>
    ipcRenderer.invoke('nat:map-udp', { owner, ip, port }),
  releaseUdpMappings: (owner: string) => ipcRenderer.send('nat:release', owner),

  // Global IPv6 UDP bridge fallback when Chromium misses global IPv6 (kMaxIPv6Networks=5 on Windows)
  ensureIpv6Bridge: (owner: string, localIp: string, localPort: number) =>
    ipcRenderer.invoke('ipv6:ensure-bridge', { owner, localIp, localPort }),
  mapRemoteIpv6: (owner: string, remoteIp: string, remotePort: number) =>
    ipcRenderer.invoke('ipv6:map-remote', { owner, remoteIp, remotePort }),
  releaseIpv6Bridge: (owner: string) => ipcRenderer.send('ipv6:release', owner),

  // Client Cloud ID Session IPC
  startClientCloudSession: (sessionId: string) =>
    ipcRenderer.send('client:start-cloud-session', sessionId),
  stopClientCloudSession: (targetDeviceId?: string, sessionId?: string) =>
    ipcRenderer.send('client:stop-cloud-session', { targetDeviceId, sessionId }),
  sendClientCloudMessage: (targetDeviceId: string, payload: Record<string, unknown>) =>
    ipcRenderer.send('client:send-cloud-msg', { targetDeviceId, payload }),

  // Event listeners from Main -> Renderer
  onStartHostWebRTC: (callback: (data: any) => void) => {
    ipcRenderer.on('host:start-webrtc', (_e, data) => callback(data));
  },
  onSignalFromClient: (callback: (data: any) => void) => {
    ipcRenderer.on('host:signal-from-client', (_e, data) => callback(data));
  },
  onPeerDisconnected: (callback: (data: { sessionId: string }) => void) => {
    ipcRenderer.on('host:peer-disconnected', (_e, data) => callback(data));
  },
  onSessionsUpdated: (callback: (data: any) => void) => {
    ipcRenderer.on('host:sessions-updated', (_e, data) => callback(data));
  },
  onConfigUpdated: (callback: (config: any) => void) => {
    ipcRenderer.on('app:config-updated', (_e, config) => callback(config));
  },
  onClientCloudMessage: (callback: (msg: any) => void) => {
    ipcRenderer.on('client:cloud-message', (_e, msg) => callback(msg));
  },
  onCloudStatus: (callback: (status: { online: boolean; deviceId: string }) => void) => {
    ipcRenderer.on('app:cloud-status', (_e, status) => callback(status));
  },
};

contextBridge.exposeInMainWorld('swiftdesk', api);
