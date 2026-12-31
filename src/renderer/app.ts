/// <reference lib="dom" />

(() => {
  // ultimate: 120 FPS / lowest latency (≤1080p, needs a strong link); ultra: sharpest at 60 FPS
  type Quality = 'ultimate' | 'ultra' | 'balanced' | 'low';
  type ConnectionPath = 'p2p' | 'p2p-ipv6' | 'relay';
  const QUALITIES: readonly Quality[] = ['ultimate', 'ultra', 'balanced', 'low'];
  const QUALITY_LABEL: Record<Quality, string> = {
    ultimate: 'Ultimate · 120 FPS, độ trễ thấp nhất',
    ultra: 'Ultra · 60 FPS, nét nhất',
    balanced: 'Cân bằng · 60 FPS',
    low: 'Tiết kiệm · 30 FPS',
  };

  interface NetworkInterfaceInfo {
    name: string;
    address: string;
    type: 'vpn' | 'lan' | 'other';
    label: string;
  }

  interface SavedDevice {
    id: string;
    deviceId?: string;
    name: string;
    ip: string;
    port: number;
    connectionMode?: 'cloud-id' | 'direct-ip';
    platform: string;
    trustToken: string;
    savedPassword?: string;
    lastConnectedAt: number;
    online?: boolean;
    latencyMs?: number;
  }

  interface TrustedController {
    controllerId: string;
    controllerName: string;
    platform: string;
    tokenHash: string;
    createdAt: number;
    lastUsedAt: number;
  }

  interface AppConfig {
    deviceId: string;
    deviceName: string;
    listenPort: number;
    password: string;
    autoStart: boolean;
    minimizeToTray: boolean;
    defaultQuality: Quality;
    allowClipboardSync: boolean;
    syncDisplayToViewer?: boolean;
    adaptiveSmoothing?: boolean;
    pauseImeInGame?: boolean;
    viewerHotkeys?: { fullscreen: string; gameMode: string; audio?: string };
    escToRemote?: boolean;
    shareAudio?: boolean;
    viewerAudio?: boolean;
    mapCtrlToCmd: boolean;
    viewerResolution: string;
    viewerCursor: 'dot' | 'arrow' | 'none';
    keyboardCapture: boolean;
    gameMouseSensitivity: number;
    viewerToolbarDock: 'top' | 'left' | 'right' | 'bottom';
    savedDevices: SavedDevice[];
    trustedControllers: TrustedController[];
  }

  interface DisplaySourceInfo {
    id: string;
    displayId: string;
    name: string;
    width: number;
    height: number;
    scaleFactor: number;
    isPrimary: boolean;
  }

  const swiftdesk = (window as any).swiftdesk;

  // --- State ---
  let currentConfig: AppConfig;
  let currentPlatform = 'win32';
  let localNetworks: NetworkInterfaceInfo[] = [];

  // Host sessions (when other machines control this computer)
  interface HostPeerSession {
    sessionId: string;
    pc: RTCPeerConnection | null;
    ipv6Only: boolean;
    ipv6Bridge: Ipv6BridgeController | null;
    stream: MediaStream | null;
    videoSender: RTCRtpSender | null;
    fastChannel: RTCDataChannel | null;
    reliableChannel: RTCDataChannel | null;
    pendingIce: RTCIceCandidateInit[];
    remoteDescSet: boolean;
    offeredQuality?: Quality;
    qualityOfferInProgress?: boolean;
    activeDisplayId: string;
    sourceId: string; // desktop capture source being streamed
    quality: Quality;
    frameRelayTimer: number | null;
    relayInFlight: number;
    relayLastAckAt: number;
    relayLastSentAt: number;
    relayLastDataUrl: string;
    relayFrameId: number;
    relayVideoEl: HTMLVideoElement | null;
    relayCanvas: HTMLCanvasElement | null;
    lastPointerSeq: number;
    statsTimer: number | null;
    maxResolution: MaxResolution | null;
    gameMode?: boolean; // viewer is in game mode: favour frame rate and latency over sharpness
    sharpLevel?: number; // VP8: index into SHARP_STEPS, set by the sharpness controller (0 = full size)
    // Sound (viewers that play it): this machine's sound track, its sender (null for an older viewer),
    // whether the viewer has it on, and the state it was last told (see syncHostAudio)
    audioTrack?: MediaStreamTrack | null;
    audioSender?: RTCRtpSender | null;
    audioCapturing?: boolean;
    audioOn?: boolean;
    audioState?: string;
  }

  interface MaxResolution {
    width: number;
    height: number;
  }
  const hostPeers = new Map<string, HostPeerSession>();
  const startingHostSessions = new Map<string, AbortController>();

  // Client Viewer State (when this computer controls a remote machine)
  let clientTransport: 'ws' | 'cloud' = 'cloud';
  let clientConnectionPath: ConnectionPath = 'p2p';
  let clientSessionId = '';
  let clientTargetDeviceId = '';
  let clientWs: WebSocket | null = null;
  let clientPc: RTCPeerConnection | null = null;
  let clientIpv6Bridge: Ipv6BridgeController | null = null;
  let clientNatOwner = '';
  let clientFastChannel: RTCDataChannel | null = null;
  let clientReliableChannel: RTCDataChannel | null = null;
  let clientPendingIce: RTCIceCandidateInit[] = [];
  let clientRemoteDescSet = false;
  let clientHostPathConfirmed = false;
  let clientRemoteIce = { sdp: 0, trickled: 0, rejected: 0 };
  let clientUsedPassword = '';
  let clientQuality: Quality = 'ultra';
  let clientConnectTimer: number | null = null;
  let clientWebRtcFallbackTimer: number | null = null;
  let clientHasWebRtcVideo = false;
  let lastHostStats: {
    fps: number;
    quality?: Quality;
    bitrateCapKbps?: number;
    sentKbps?: number;
    width: number;
    height: number;
    srcWidth?: number;
    srcHeight?: number;
    captureFps?: number;
    encodeMs?: number;
    limit: string;
    encoder: string;
    codec: string;
    bweKbps?: number; // the host's bandwidth estimate toward this viewer
    qp?: number; // average encoder QP over the last stats tick (VP8 0-127: higher = blockier)
    coalesced?: number;
    input?: Record<string, unknown> | null;
  } | null = null;
  let lastDiagnostics = '';
  // Viewer smoothing (updateViewerSmoothing): the video receiver, its current extra delay, and when the
  // stream last lost packets or froze
  let clientVideoReceiver: RTCRtpReceiver | null = null;
  let smoothingMs = 0;
  let smoothingTroubleAt: number[] = [];
  let smoothingLastTroubleAt = 0;
  // Previous cumulative inbound-rtp counters, for per-tick deltas
  let rxPrev = { lost: 0, packets: 0, freezes: 0, jbDelay: 0, jbEmitted: 0 };
  // Viewer health timeline: tells a frozen video apart from a stuck host or a dead input path
  let viewerSessionStartedAt = 0;
  let lastPongAt = 0;
  let lastHostStatsAt = 0;
  let lastBytesReceived = 0;
  let lastFramesReceived = 0;
  let inputsSentSinceSample = 0;

  /** e.g. "input[loginWindow ax=1 post=1 secure=1 keys=12/12 unmapped=0 viaHidSrc=12 src=hid mouse=cg 1920x1080]" */
  function formatInputDiagnostics(input: Record<string, unknown> | null | undefined): string {
    if (!input) return 'input[?]';
    const b = (v: unknown) => (v === true ? '1' : v === false ? '0' : '?');
    return (
      `input[${input.loginWindow ? 'loginWindow ' : ''}ax=${b(input.accessibility)} ` +
      `post=${b(input.postEventAccess)} secure=${b(input.secureInput)} ` +
      `keys=${input.keysPosted}/${input.keysReceived} unmapped=${input.keysUnmapped} ` +
      `viaHidSrc=${input.keysViaHidSource ?? '?'} src=${input.eventSource ?? '?'} ` +
      `helper=${input.helper ?? '?'} viaHelper=${input.keysViaHelper ?? '?'} ` +
      `inject=${input.keyInject ?? '?'} mouse=${input.mouse ?? '?'}` +
      (input.admin !== undefined ? ` admin=${b(input.admin)} blockedBy=${input.inputBlockedBy || 'none'}` : '') +
      ` perf=${input.perfEvents ?? '?'}ev/${input.perfAvgMs ?? '?'}avg/${input.perfMaxMs ?? '?'}max/${input.perfLoopLagMs ?? '?'}lag` +
      (input.mainLoopLagMs !== undefined ? ` mainLag=${input.mainLoopLagMs}` : '') +
      (input.keyHookTools !== undefined ? ` hooks=${input.keyHookTools || 'none'}` : '') +
      (input.imePaused ? ` imePaused=${input.imePaused}` : '') +
      ']'
    );
  }

  // Windows host: it closed its Vietnamese input method for game mode (see main/ime-pause.ts). Said once
  // per change, so the user knows why EVKey's icon left the host's taskbar and that it comes back.
  let hostImePaused = '';
  function noteHostImePaused(input: Record<string, unknown> | null | undefined): void {
    if (!input || input.imePaused === undefined) return;
    const now = typeof input.imePaused === 'string' ? input.imePaused : '';
    if (now === hostImePaused) return;
    const was = hostImePaused;
    hostImePaused = now;
    if (now) {
      showToast(
        `Máy đích: đã tạm tắt ${now} trong lúc chơi game (bộ gõ giữ mỗi phím gửi tới ~1 giây làm game đứng). ` +
          `${now} tự bật lại khi bạn thoát Chế độ game hoặc ngắt kết nối.`,
        'info',
        9000
      );
    } else if (was) {
      showToast(`Máy đích: đã bật lại ${was}`, 'info');
    }
  }

  // Windows host: one injected key / click held up for seconds (a key hook such as a Vietnamese IME
  // on the host). The game freezes with it, so the stream drops to ~1 fps while keys are pressed.
  // Warned once per session, after it happened on two stats ticks within 20 s.
  const HOST_INPUT_STALL_MS = 400;
  let hostInputStallAt: number[] = [];
  let hostInputStallWarned = false;
  function noteHostInputStall(input: Record<string, unknown> | null | undefined): void {
    const stallMs = Number(input?.perfMaxMs) || 0;
    if (hostInputStallWarned || stallMs < HOST_INPUT_STALL_MS) return;
    const now = Date.now();
    hostInputStallAt = [...hostInputStallAt.filter((t) => now - t < 20_000), now];
    if (hostInputStallAt.length < 2) return;
    hostInputStallWarned = true;
    const secs = (stallMs / 1000).toFixed(1).replace('.', ',');
    const tools = typeof input?.keyHookTools === 'string' ? input.keyHookTools : '';
    console.warn(`[ClientViewer] Host input stalled ${stallMs} ms (hooks: ${tools || 'none seen'})`);
    showToast(
      tools
        ? `Máy đích bị đứng ~${secs} s mỗi lần nhận phím, game đứng hình theo. ${tools} (bộ gõ) đang chạy trên ` +
            `máy đích và giữ phím lại: bấm biểu tượng ${tools} ở khay hệ thống máy đích để chuyển sang E (tiếng Anh) ` +
            `khi chơi, hoặc thoát hẳn ${tools}.`
        : `Máy đích bị đứng ~${secs} s mỗi lần nhận phím, game đứng hình theo. Thường do phần mềm bắt phím ` +
            '(bộ gõ, macro, phần mềm chuột/bàn phím) trên máy đích: tắt thử từng cái khi chơi.',
      'error',
      16000
    );
  }

  // Windows host: an "as administrator" window in front makes Windows drop all of FalconDesk's input
  // (UIPI), so the remote looks frozen. Say why, once per change, instead of leaving it a mystery.
  let hostInputBlockedBy: string | null = null;
  function noteHostInputState(input: Record<string, unknown> | null | undefined): void {
    if (!input || input.inputBlockedBy === undefined) return;
    const by = typeof input.inputBlockedBy === 'string' && input.inputBlockedBy ? input.inputBlockedBy : null;
    if (by === hostInputBlockedBy) return;
    hostInputBlockedBy = by;
    if (by) {
      showToast(
        `Máy đích: cửa sổ "${by}" chạy quyền Administrator nên Windows chặn chuột/phím từ FalconDesk. ` +
          'Bật Chế độ Admin cho FalconDesk trên máy đích (một lần: npm run win:admin) để điều khiển được cả cửa sổ này.',
        'error',
        12000
      );
    } else {
      showToast('Máy đích: đã nhận chuột/phím trở lại', 'success');
    }
  }

  // Host-side WebRTC/input state sent over signaling while P2P is down (relay), so the diagnostic
  // line still explains what is happening on the host
  let lastHostDiag: { ice?: string; gathering?: string; localCands?: string; input?: Record<string, unknown> } | null =
    null;

  let activeRemoteDisplayId = '';
  let activeRemoteDisplays: DisplaySourceInfo[] = [];
  let activeRemotePlatform = '';
  let activeRemoteTargetLabel = '';
  let activeRemoteIp = '';
  let activeRemotePort = 9876;
  let clientPingTimer: number | null = null;
  let clientStatsTimer: number | null = null;
  let currentPingMs = 1;
  let lastFramesDecoded = 0;
  let lastStatsTime = performance.now();
  let relayFramesCount = 0;
  let isOriginalScale = false;
  let captureAvailable = false; // Windows global keyboard hook loaded (asked at init)

  // RTC Configuration with STUN only. The free openrelay.metered.ca TURN no longer issues relay
  // candidates; when P2P is impossible (symmetric NAT / CGNAT) the session falls back to frame relay.
  const RTC_CONFIG: RTCConfiguration = {
    iceServers: [
      { urls: 'stun:stun.l.google.com:19302' },
      { urls: 'stun:stun1.l.google.com:19302' },
      { urls: 'stun:stun.cloudflare.com:3478' },
    ],
    bundlePolicy: 'max-bundle',
    rtcpMuxPolicy: 'require',
  };

  /**
   * RTCSessionDescription / RTCIceCandidate expose their fields as prototype getters, so passing
   * them through contextBridge / IPC yields an empty `{}`. Always convert to plain objects first!
   */
  function toPlainSdp(desc: RTCSessionDescription | null, ipv6Only: boolean): RTCSessionDescriptionInit | null {
    return desc ? { type: desc.type, sdp: ipv6Only ? filterIpv6Sdp(desc.sdp) : desc.sdp } : null;
  }

  function isDirectIpv6Candidate(candidate: unknown): candidate is string {
    if (typeof candidate !== 'string') return false;
    // ICE candidate grammar: foundation, component, protocol, priority, address, port, typ, type.
    const fields = candidate.trim().split(/\s+/);
    const address = fields[4]?.toLowerCase();
    return !!address?.includes(':') && !address.startsWith('::ffff:') && fields[7] !== 'relay';
  }

  function isGlobalUnicastIpv6(rawIp: string): boolean {
    const ip = rawIp.trim().toLowerCase().replace(/^\[|\]$/g, '').split('%')[0];
    if (!ip.includes(':') || ip.startsWith('::ffff:')) return false;
    const first = parseInt(ip.split(':')[0] || '0', 16);
    if (Number.isNaN(first) || first < 0x2000 || first > 0x3fff) return false;
    if (first === 0x2002) return false;
    if (first === 0x2001) {
      const second = ip.split(':')[1] || '';
      if (second === '' || second === '0' || second === '0000' || second === 'db8' || second === '0db8') {
        return false;
      }
    }
    return true;
  }

  function parseUdpGlobalIpv6Candidate(candidateLine: string): { ip: string; port: number } | null {
    const clean = candidateLine.trim().replace(/^a=/, '');
    const fields = clean.split(/\s+/);
    if (fields.length < 8) return null;
    if (fields[2]?.toLowerCase() !== 'udp' || fields[7] === 'relay') return null;
    const ip = fields[4]?.replace(/^\[|\]$/g, '') || '';
    const port = parseInt(fields[5] || '0', 10);
    if (!port || !isGlobalUnicastIpv6(ip)) return null;
    return { ip, port };
  }

  function filterIpv6Sdp(sdp: string): string {
    // Candidates can also be embedded in SDP if gathering has already started.
    return sdp.split(/\r?\n/)
      .filter((line) => !line.startsWith('a=candidate:') || isDirectIpv6Candidate(line.slice(2)))
      .join('\r\n');
  }

  interface Ipv6BridgeController {
    onLocalCandidate(cand: RTCIceCandidate): void;
    onRemoteSdp(sdp: string): void;
    onRemoteCandidate(candLine: string): void;
    activateIfNeeded(): Promise<void>;
    dispose(): void;
  }

  /**
   * Works around Chromium's hardcoded kMaxIPv6Networks=5 limit on Windows: when ULA (fd00::),
   * VPN (fdfd::), and Teredo (2001:0::) fill all 5 IPv6 slots, Chromium never binds the machine's
   * real ISP Global IPv6 (e.g. 2405:...). This controller opens a transparent UDPv6 bridge in the
   * main process between Chromium's local ULA UDPv6 host socket and the real Global IPv6 address.
   */
  function createIpv6BridgeController(
    owner: string,
    pc: RTCPeerConnection,
    sendToPeer: (cand: RTCIceCandidateInit) => void
  ): Ipv6BridgeController {
    let disposed = false;
    let sawGlobalIpv6Host = false;
    let fallbackLocal: {
      ip: string;
      port: number;
      sdpMid: string | null;
      sdpMLineIndex: number | null;
      usernameFragment: string | null;
    } | null = null;
    let bridgeActivated = false;
    let bridgeActive = false;
    const remoteTargets = new Map<string, { ip: string; port: number }>();
    const mappedRemotes = new Set<string>();

    const mapOneRemote = async (ip: string, port: number) => {
      if (disposed || !bridgeActive) return;
      const key = `${ip.toLowerCase()}|${port}`;
      if (mappedRemotes.has(key)) return;
      mappedRemotes.add(key);
      const mapped: { proxyIp: string; proxyPort: number } | null = await swiftdesk
        .mapRemoteIpv6(owner, ip, port)
        .catch(() => null);
      if (disposed || !mapped || pc.signalingState === 'closed') return;
      const foundation = String(Math.floor(Math.random() * 1e9));
      const priority = 126 * 2 ** 24 + 65535 * 2 ** 8 + 255;
      try {
        await pc.addIceCandidate({
          candidate: `candidate:${foundation} 1 udp ${priority} ${mapped.proxyIp} ${mapped.proxyPort} typ host generation 0`,
          sdpMLineIndex: 0,
        });
      } catch {}
    };

    const activateIfNeeded = async () => {
      if (disposed || bridgeActivated || sawGlobalIpv6Host || !fallbackLocal) return;
      bridgeActivated = true;
      const res: { globalIp: string; globalPort: number } | null = await swiftdesk
        .ensureIpv6Bridge(owner, fallbackLocal.ip, fallbackLocal.port)
        .catch(() => null);
      if (disposed || !res || pc.signalingState === 'closed') return;
      bridgeActive = true;
      const foundation = String(Math.floor(Math.random() * 1e9));
      const priority = 126 * 2 ** 24 + 65535 * 2 ** 8 + 255;
      sendToPeer({
        candidate: `candidate:${foundation} 1 udp ${priority} ${res.globalIp} ${res.globalPort} typ host generation 0`,
        sdpMid: fallbackLocal.sdpMid,
        sdpMLineIndex: fallbackLocal.sdpMLineIndex ?? 0,
        usernameFragment: fallbackLocal.usernameFragment,
      });
      for (const t of remoteTargets.values()) {
        void mapOneRemote(t.ip, t.port);
      }
    };

    return {
      onLocalCandidate(cand: RTCIceCandidate) {
        if (disposed || cand.type !== 'host' || cand.protocol !== 'udp' || !cand.address || !cand.port) return;
        const addr = cand.address.replace(/^\[|\]$/g, '');
        if (!addr.includes(':')) return;
        if (isGlobalUnicastIpv6(addr)) {
          sawGlobalIpv6Host = true;
          return;
        }
        const isUla = addr.toLowerCase().startsWith('fd') || addr.toLowerCase().startsWith('fc');
        if (!fallbackLocal || (isUla && !fallbackLocal.ip.toLowerCase().startsWith('fd'))) {
          fallbackLocal = {
            ip: addr,
            port: cand.port,
            sdpMid: cand.sdpMid,
            sdpMLineIndex: cand.sdpMLineIndex,
            usernameFragment: cand.usernameFragment,
          };
        }
      },
      onRemoteSdp(sdp: string) {
        for (const line of sdp.split(/\r?\n/)) {
          if (!line.startsWith('a=candidate:')) continue;
          const parsed = parseUdpGlobalIpv6Candidate(line);
          if (!parsed) continue;
          const key = `${parsed.ip.toLowerCase()}|${parsed.port}`;
          if (!remoteTargets.has(key)) {
            remoteTargets.set(key, parsed);
            if (bridgeActive) void mapOneRemote(parsed.ip, parsed.port);
          }
        }
      },
      onRemoteCandidate(candLine: string) {
        const parsed = parseUdpGlobalIpv6Candidate(candLine);
        if (!parsed) return;
        const key = `${parsed.ip.toLowerCase()}|${parsed.port}`;
        if (!remoteTargets.has(key)) {
          remoteTargets.set(key, parsed);
          if (bridgeActive) void mapOneRemote(parsed.ip, parsed.port);
        }
      },
      activateIfNeeded,
      dispose() {
        if (disposed) return;
        disposed = true;
        bridgeActive = false;
        swiftdesk.releaseIpv6Bridge(owner);
      },
    };
  }

  /** Send gathered candidates with the initial SDP so losing a trickle message cannot strand ICE. */
  async function collectInitialSdp(
    pc: RTCPeerConnection,
    ipv6Only: boolean,
    sendLateCandidate: (candidate: RTCIceCandidateInit) => void
  ): Promise<RTCSessionDescriptionInit | null> {
    if (pc.iceGatheringState !== 'complete') {
      await new Promise<void>((resolve) => {
        const finish = () => {
          clearTimeout(timer);
          pc.removeEventListener('icegatheringstatechange', onGatheringChange);
          resolve();
        };
        const onGatheringChange = () => {
          if (pc.iceGatheringState === 'complete') finish();
        };
        const timer = window.setTimeout(finish, 1800);
        pc.addEventListener('icegatheringstatechange', onGatheringChange);
      });
    }
    const description = toPlainSdp(pc.localDescription, ipv6Only);
    if (!description?.sdp || pc.iceGatheringState === 'complete') return description;

    const bundledCandidates = new Set(description.sdp.split(/\r?\n/).filter((line) => line.startsWith('a=candidate:')));
    pc.addEventListener('icecandidate', ({ candidate }) => {
      if (!candidate) return;
      if (ipv6Only && !isDirectIpv6Candidate(candidate.candidate)) return;
      if (!bundledCandidates.has(`a=${candidate.candidate}`)) {
        sendLateCandidate(candidate.toJSON());
      }
    });
    return description;
  }

  function isValidSdp(sdp: any): sdp is RTCSessionDescriptionInit {
    return !!sdp && typeof sdp.type === 'string' && typeof sdp.sdp === 'string' && sdp.sdp.length > 0;
  }

  /**
   * If our router supports UPnP and has a public IPv4, forward the UDP port of the LAN host candidate
   * and advertise publicIP:port as an extra candidate. One reachable side is enough for P2P, even when
   * the other side is behind a symmetric / carrier-grade NAT where STUN hole punching cannot work.
   */
  async function advertiseUpnpCandidate(
    owner: string,
    cand: RTCIceCandidate,
    send: (init: RTCIceCandidateInit) => void
  ): Promise<void> {
    if (cand.type !== 'host' || cand.protocol !== 'udp' || !cand.address || !cand.port) return;
    if (cand.address.includes(':')) return; // IPv6 needs no NAT mapping
    const mapping: { externalIp: string; externalPort: number } | null = await swiftdesk
      .mapUdpPort(owner, cand.address, cand.port)
      .catch(() => null);
    if (!mapping) return;

    const priority = 100 * 2 ** 24 + 65535 * 2 ** 8 + 255; // srflx type preference, component 1
    const foundation = String(Math.floor(Math.random() * 1e9));
    send({
      candidate:
        `candidate:${foundation} 1 udp ${priority} ${mapping.externalIp} ${mapping.externalPort} ` +
        `typ srflx raddr ${cand.address} rport ${cand.port} generation 0`,
      sdpMid: cand.sdpMid,
      sdpMLineIndex: cand.sdpMLineIndex,
      usernameFragment: cand.usernameFragment,
    });
  }

  /** Human-readable path of the selected ICE candidate pair, e.g. "P2P IPv6". */
  function describeIcePath(local: any, remote: any): string {
    if (!local || !remote) return 'P2P';
    if (local.candidateType === 'relay' || remote.candidateType === 'relay') return 'TURN';
    if (String(remote.address || '').includes(':')) return 'P2P IPv6';
    if (local.candidateType === 'host' && remote.candidateType === 'host') return 'P2P LAN';
    return 'P2P IPv4';
  }

  /** e.g. "host4 host6 srflx4" — tells at a glance whether a side offered IPv6 / public candidates. */
  function summarizeCandidates(reports: Map<string, any>, type: 'local-candidate' | 'remote-candidate'): string {
    const kinds = new Set<string>();
    for (const r of reports.values()) {
      if (r.type !== type) continue;
      kinds.add(`${r.candidateType}${String(r.address || '').includes(':') ? '6' : '4'}`);
    }
    return [...kinds].sort().join(' ') || 'none';
  }

  // Smoothing turns on after this many 1 s stats ticks with packet loss or a freeze within the window,
  // and off again after a clean stretch. The target counts from a frame's expected arrival and already
  // includes decode time + WebRTC's 10 ms render allowance: measured in Electron 33 (loopback, 60 FPS),
  // the frame reaches the screen target - ~19 ms later than with zero delay (30 -> +12, 45 -> +26,
  // 80 -> +62 ms). RTT + 25 leaves about one resend of slack.
  const SMOOTH_TROUBLE_TICKS = 2;
  const SMOOTH_TROUBLE_WINDOW_MS = 10_000;
  const SMOOTH_CLEAN_OFF_MS = 30_000;
  const SMOOTH_RTT_MARGIN_MS = 25;
  const SMOOTH_MIN_MS = 35;
  const SMOOTH_MAX_MS = 80;
  const SMOOTH_ALREADY_SPENT_MS = 19; // part of the target a zero-delay frame already spends (measured above)

  /**
   * The viewer shows each frame the moment it is decoded (field trial WebRTC-ForcePlayoutDelay 0/0 in
   * main): lowest delay, right for a LAN. Over the internet a lost packet holds its frame until the resend
   * arrives (~1 RTT) and the frames behind it then land together, so with zero delay every loss shows as
   * a hitch followed by a skip. While the stream keeps losing packets or freezing, this holds every frame
   * a fixed ~RTT + 25 ms past its expected arrival (≈ RTT + 6 ms more than now), so resends and bursts land
   * in time and motion stays even; after 30 s without trouble it goes back to zero delay.
   *
   * Mechanism (checked in the WebRTC M130 source Electron 33 ships): jitterBufferTarget sets the base
   * minimum playout delay; with the trial pinning the max at 0, VCMTiming renders at
   * expected-arrival + max(min, min(current, max)) = exactly that minimum: a fixed delay, never the
   * adaptive jitter estimate (which is what added ~75 ms before the trial). WebRTC logs min > max as
   * "undefined behaviour", so re-check this after an Electron major upgrade.
   */
  function updateViewerSmoothing(troubled: boolean, rttMs: number): void {
    const now = Date.now();
    if (troubled) {
      smoothingTroubleAt.push(now);
      smoothingLastTroubleAt = now;
    }
    smoothingTroubleAt = smoothingTroubleAt.filter((t) => now - t <= SMOOTH_TROUBLE_WINDOW_MS);

    let want = smoothingMs;
    if (currentConfig?.adaptiveSmoothing === false) {
      want = 0;
    } else if (smoothingTroubleAt.length >= SMOOTH_TROUBLE_TICKS) {
      const target = Math.round(Math.min(SMOOTH_MAX_MS, Math.max(SMOOTH_MIN_MS, rttMs + SMOOTH_RTT_MARGIN_MS)));
      // Follow a changed RTT, but don't retarget on every small wobble
      if (smoothingMs === 0 || Math.abs(target - smoothingMs) >= 10) want = target;
    } else if (smoothingMs > 0 && now - smoothingLastTroubleAt > SMOOTH_CLEAN_OFF_MS) {
      want = 0;
    }
    if (want !== smoothingMs) setViewerPlayoutDelay(want);
  }

  function setViewerPlayoutDelay(ms: number): void {
    const receiver = clientVideoReceiver as any;
    if (!receiver) return;
    try {
      if ('jitterBufferTarget' in receiver) receiver.jitterBufferTarget = ms;
      if ('playoutDelayHint' in receiver) receiver.playoutDelayHint = ms / 1000;
    } catch (err) {
      console.warn('[ClientViewer] Could not set the playout delay:', err);
      return;
    }
    console.log(`[ClientViewer] Smoothing ${ms ? `on: target ${ms} ms` : 'off'} (was ${smoothingMs ? `${smoothingMs} ms` : 'off'})`);
    smoothingMs = ms;
    elViewerStats.classList.toggle('smoothing', ms > 0);
  }

  /**
   * Boosts WebRTC SDP video bitrate so Chromium immediately encodes at full sharpness
   * (12–25 Mbps start/max bitrate instead of WebRTC's default 300 kbps ramp-up).
   * The sender reads these from the REMOTE description, so only the host applies it to the answer.
   * The sound's codec (Opus) gets them too: these limits are one setting for the whole connection, and
   * each stream sets it from its own codec, so a sound stream without them reset it to WebRTC's
   * defaults; the picture then started near 300 kbps and topped out around 5 Mbps (blurry 1080p).
   */
  function boostSdpVideoBitrate(sdp: string, quality: Quality): string {
    // A high floor forces congestion + packet loss on slower links, which collapses FPS
    const { minKbps, startKbps, maxKbps } = QUALITY_PROFILES[quality];

    const boost = `x-google-min-bitrate=${minKbps};x-google-start-bitrate=${startKbps};x-google-max-bitrate=${maxKbps}`;
    const lines = sdp.split('\r\n');
    // Payload types of the real codecs (not RTX / RED / FEC / comfort noise)
    const codecPts = new Set<string>();
    for (const line of lines) {
      const m = /^a=rtpmap:(\d+) (VP8|VP9|AV1|H264|H265|opus)\//i.exec(line);
      if (m) codecPts.add(m[1]);
    }
    const hasFmtp = new Set<string>();
    const boosted = lines.map((line) => {
      const m = /^a=fmtp:(\d+) /.exec(line);
      if (!m || !codecPts.has(m[1])) return line;
      hasFmtp.add(m[1]);
      const prefix = m[0];
      const params = line.slice(prefix.length).split(';').map((param) => param.trim())
        .filter((param) => param && !/^x-google-(min|start|max)-bitrate\s*=/i.test(param));
      return `${prefix}${[...params, boost].join(';')}`;
    });
    // VP8 has no fmtp line of its own: without one it would start at WebRTC's 300 kbps and crawl up
    return boosted
      .flatMap((line) => {
        const m = /^a=rtpmap:(\d+) /.exec(line);
        return m && codecPts.has(m[1]) && !hasFmtp.has(m[1]) ? [line, `a=fmtp:${m[1]} ${boost}`] : [line];
      })
      .join('\r\n');
  }

  /**
   * Sound in stereo at up to 128 kbps instead of WebRTC's voice default (mono, ~32 kbps). Applied to the
   * viewer's answer: an endpoint's fmtp says how it wants to receive, and the host's encoder follows it.
   */
  function stereoOpusSdp(sdp: string): string {
    const pt = /a=rtpmap:(\d+) opus\/48000\/2/i.exec(sdp)?.[1];
    if (!pt) return sdp;
    return sdp.replace(new RegExp(`a=fmtp:${pt} ([^\\r\\n]*)`), (line, params: string) =>
      /stereo=1/.test(params) ? line : `a=fmtp:${pt} ${params};stereo=1;sprop-stereo=1;maxaveragebitrate=128000`
    );
  }

  // --- DOM Elements ---
  const elCloudStatusText = document.getElementById('cloud-status-text')!;
  const elOsBadgeText = document.getElementById('os-badge-text')!;
  const elMacBanner = document.getElementById('mac-permission-banner')!;
  const elBtnMacPermissions = document.getElementById('btn-mac-permissions')!;
  const elIncomingBanner = document.getElementById('incoming-session-banner')!;
  const elIncomingTitle = document.getElementById('incoming-title')!;
  const elIncomingSubtitle = document.getElementById('incoming-subtitle')!;
  const elIncomingActions = document.getElementById('incoming-session-actions')!;

  const elBtnCopyCloudId = document.getElementById('btn-copy-cloud-id')!;
  const elHostCloudId = document.getElementById('host-cloud-id')!;
  const elHostDeviceName = document.getElementById('host-device-name')!;
  const elHostPortDisplay = document.getElementById('host-port-display')!;
  const elNetworkList = document.getElementById('network-list')!;
  const elBtnRefreshNet = document.getElementById('btn-refresh-net')!;

  const elHostPassInput = document.getElementById('host-password-input') as HTMLInputElement;
  const elBtnTogglePass = document.getElementById('btn-toggle-pass')!;
  const elBtnRandomPass = document.getElementById('btn-random-pass')!;
  const elBtnSavePass = document.getElementById('btn-save-pass')!;

  const elChkAutostart = document.getElementById('chk-autostart') as HTMLInputElement;
  const elChkMinimizeTray = document.getElementById('chk-minimize-tray') as HTMLInputElement;
  const elChkClipboardSync = document.getElementById('chk-clipboard-sync') as HTMLInputElement;
  const elRowSyncDisplay = document.getElementById('row-sync-display')!;
  const elChkSyncDisplay = document.getElementById('chk-sync-display') as HTMLInputElement;
  const elChkSmoothing = document.getElementById('chk-smoothing') as HTMLInputElement;
  const elRowPauseIme = document.getElementById('row-pause-ime')!;
  const elChkEscRemote = document.getElementById('chk-esc-remote') as HTMLInputElement;
  const elRowShareAudio = document.getElementById('row-share-audio')!;
  const elChkShareAudio = document.getElementById('chk-share-audio') as HTMLInputElement;
  const elRemoteAudio = document.getElementById('remote-audio') as HTMLAudioElement;
  const elBtnViewerAudio = document.getElementById('btn-viewer-audio')!;
  const elHotkeyBtns = Array.from(document.querySelectorAll<HTMLButtonElement>('[data-hotkey]'));
  const elBtnHotkeysReset = document.getElementById('btn-hotkeys-reset')!;
  const elChkPauseIme = document.getElementById('chk-pause-ime') as HTMLInputElement;
  const elInputDeviceName = document.getElementById('input-device-name') as HTMLInputElement;
  const elInputListenPort = document.getElementById('input-listen-port') as HTMLInputElement;
  const elBtnSaveHostCfg = document.getElementById('btn-save-host-cfg')!;

  const elConnectForm = document.getElementById('connect-form') as HTMLFormElement;
  const elRemoteIpInput = document.getElementById('remote-ip-input') as HTMLInputElement;
  const elRemotePassInput = document.getElementById('remote-password-input') as HTMLInputElement;
  const elRemoteQualitySelect = document.getElementById('remote-quality-select') as HTMLSelectElement;
  const elConnectViaRelay = document.getElementById('connect-via-relay') as HTMLInputElement;
  const elConnectStatusMsg = document.getElementById('connect-status-msg')!;
  const elBtnConnectNow = document.getElementById('btn-connect-now') as HTMLButtonElement;

  const elSavedDevicesGrid = document.getElementById('saved-devices-grid')!;
  const elBtnPingSaved = document.getElementById('btn-ping-saved')!;
  const elTrustedList = document.getElementById('trusted-controllers-list')!;
  const elTrustedCount = document.getElementById('trusted-count')!;
  const elBtnTrustedSummary = document.getElementById('btn-trusted-summary')!;
  const elCloudStatusPill = document.getElementById('cloud-status-pill')!;
  const elQualitySeg = document.getElementById('quality-seg')!;
  const elBtnOpenGuide = document.getElementById('btn-open-guide')!;
  const elBtnOpenSettings = document.getElementById('btn-open-settings')!;
  const elSettingsDrawer = document.getElementById('settings-drawer')!;
  const elGuideDrawer = document.getElementById('guide-drawer')!;
  const elDrawerScrim = document.getElementById('drawer-scrim')!;
  const elGuideSearch = document.getElementById('guide-search') as HTMLInputElement;
  const elGuideBody = document.getElementById('guide-body')!;

  // Viewer Overlay Elements
  const elViewerOverlay = document.getElementById('viewer-overlay')!;
  const elViewerHostName = document.getElementById('viewer-host-name')!;
  const elViewerHostIp = document.getElementById('viewer-host-ip')!;
  const elViewerStats = document.getElementById('viewer-stats')!;
  const elStatFps = document.getElementById('stat-fps')!;
  const elStatPing = document.getElementById('stat-ping')!;
  const elStatRes = document.getElementById('stat-res')!;
  const elViewerDisplaySelect = document.getElementById('viewer-display-select') as HTMLSelectElement;
  const elViewerQualitySelect = document.getElementById('viewer-quality-select') as HTMLSelectElement;
  const elBtnViewerScale = document.getElementById('btn-viewer-scale')!;
  const elBtnViewerClipboard = document.getElementById('btn-viewer-clipboard')!;
  const elBtnViewerAltTab = document.getElementById('btn-viewer-alttab')!;
  const elBtnViewerWinKey = document.getElementById('btn-viewer-winkey')!;
  const elBtnViewerCtrlCmd = document.getElementById('btn-viewer-ctrlcmd')!;
  const elBtnViewerKeys = document.getElementById('btn-viewer-keys')!;
  const elViewerKeysMenu = document.getElementById('viewer-keys-menu')!;
  const elBtnViewerDock = document.getElementById('btn-viewer-dock')!;
  const elViewerDockMenu = document.getElementById('viewer-dock-menu')!;
  const elKbdAltTab = document.getElementById('kbd-alttab')!;
  const elKbdWinKey = document.getElementById('kbd-winkey')!;
  const elBtnViewerCursor = document.getElementById('btn-viewer-cursor')!;
  const elBtnViewerCtrlC = document.getElementById('btn-viewer-ctrlc')!;
  const elBtnViewerCapture = document.getElementById('btn-viewer-capture')!;
  const elBtnViewerGame = document.getElementById('btn-viewer-game')!;
  const elBtnViewerGameSens = document.getElementById('btn-viewer-game-sens')!;
  const elKbdGameSens = document.getElementById('kbd-game-sens')!;
  const elKbdCursor = document.getElementById('kbd-cursor')!;
  const elStatPath = document.getElementById('stat-path')!;
  const elViewerResSelect = document.getElementById('viewer-res-select') as HTMLSelectElement;
  const elResPopover = document.getElementById('viewer-res-popover')!;
  const elResCustomW = document.getElementById('res-custom-w') as HTMLInputElement;
  const elResCustomH = document.getElementById('res-custom-h') as HTMLInputElement;
  const elBtnResCustomApply = document.getElementById('btn-res-custom-apply')!;
  const elBtnResCustomCancel = document.getElementById('btn-res-custom-cancel')!;
  const elBtnViewerFullscreen = document.getElementById('btn-viewer-fullscreen')!;
  const elBtnViewerDisconnect = document.getElementById('btn-viewer-disconnect')!;
  const elViewerStage = document.getElementById('viewer-stage')!;
  const elViewerToolbar = document.getElementById('viewer-toolbar')!;
  const elViewerToolbarTab = document.getElementById('viewer-toolbar-tab')!;
  const elRemoteVideo = document.getElementById('remote-video') as HTMLVideoElement;
  const elRemoteCanvas = document.getElementById('remote-canvas') as HTMLCanvasElement;
  const elViewerLoading = document.getElementById('viewer-loading')!;
  const elViewerLoadingText = document.getElementById('viewer-loading-text')!;

  // --- Helpers ---
  function showToast(message: string, type: 'info' | 'success' | 'error' = 'info', durationMs = 3400): void {
    const container = document.getElementById('toast-container')!;
    const toast = document.createElement('div');
    toast.className = `toast ${type}`;
    toast.textContent = message;
    container.appendChild(toast);
    setTimeout(() => {
      toast.remove();
    }, durationMs);
  }

  function formatPlatform(platform: string): string {
    if (platform === 'win32') return 'Windows';
    if (platform === 'darwin') return 'macOS';
    if (platform === 'linux') return 'Linux';
    return platform;
  }

  function isCloudDeviceId(raw: string): boolean {
    const trimmed = raw.trim();
    return /^\d{3}[-\s]?\d{3}[-\s]?\d{3}$/.test(trimmed);
  }

  function formatDeviceIdDisplay(raw: string): string {
    const digits = raw.replace(/\D/g, '');
    if (digits.length === 9) {
      return `${digits.slice(0, 3)}-${digits.slice(3, 6)}-${digits.slice(6, 9)}`;
    }
    return raw.trim();
  }

  function parseIpPort(raw: string, fallbackPort = 9876): { ip: string; port: number } {
    const trimmed = raw.trim().replace(/^ws:\/\//i, '').replace(/^http:\/\//i, '');
    const parts = trimmed.split(':');
    if (parts.length === 2 && /^\d+$/.test(parts[1])) {
      return { ip: parts[0].trim(), port: parseInt(parts[1], 10) };
    }
    return { ip: trimmed, port: fallbackPort };
  }

  // --- Render UI Functions ---
  function renderConfigUI(): void {
    if (!currentConfig) return;
    elHostCloudId.textContent = formatIdForDisplay(currentConfig.deviceId);
    elOsBadgeText.textContent = formatPlatform(currentPlatform);

    elHostDeviceName.textContent = currentConfig.deviceName;
    elHostPortDisplay.textContent = String(currentConfig.listenPort);
    elHostPassInput.value = currentConfig.password;
    updatePassDirty();

    elChkAutostart.checked = currentConfig.autoStart;
    elChkMinimizeTray.checked = currentConfig.minimizeToTray;
    elChkClipboardSync.checked = currentConfig.allowClipboardSync;
    // A Mac host's virtual screen (src/main/mac-virtual-display.ts): only macOS has the option
    elRowSyncDisplay.classList.toggle('hidden', currentPlatform !== 'darwin');
    elChkSyncDisplay.checked = !!currentConfig.syncDisplayToViewer;
    elChkSmoothing.checked = currentConfig.adaptiveSmoothing !== false;
    elRowPauseIme.classList.toggle('hidden', currentPlatform !== 'win32');
    elChkPauseIme.checked = currentConfig.pauseImeInGame !== false;
    // Electron 33 captures a machine's sound on Windows only
    elRowShareAudio.classList.toggle('hidden', currentPlatform !== 'win32');
    elChkShareAudio.checked = currentConfig.shareAudio !== false;
    renderHotkeys();
    elInputDeviceName.value = currentConfig.deviceName;
    elInputListenPort.value = String(currentConfig.listenPort);
    elRemoteQualitySelect.value = currentConfig.defaultQuality || 'ultra';
    renderQualitySeg();

    renderNetworks();
    renderSavedDevices(currentConfig.savedDevices);
    renderTrustedControllers(currentConfig.trustedControllers);
  }

  function renderNetworks(): void {
    elNetworkList.innerHTML = '';
    const port = currentConfig?.listenPort || 9876;

    if (!localNetworks || localNetworks.length === 0) {
      elNetworkList.innerHTML = `<span class="chip-empty">Không có mạng LAN</span>`;
      return;
    }

    for (const net of localNetworks) {
      const fullAddr = `${net.address}:${port}`;
      const chip = document.createElement('button');
      chip.className = 'chip';
      chip.title = `${net.label || 'LAN'} · ${fullAddr} · bấm để sao chép`;
      chip.innerHTML =
        `<svg class="ic"><use href="#i-wifi" /></svg>${escapeHtml(net.address)}` +
        (net.type === 'vpn' ? '<span class="tag">VPN</span>' : '');
      chip.addEventListener('click', async () => {
        await swiftdesk.writeClipboard(fullAddr);
        showToast(`Đã sao chép ${fullAddr}`, 'success');
      });
      elNetworkList.appendChild(chip);
    }
  }

  function osIconId(platform: string | undefined): string {
    return platform === 'darwin' ? 'i-apple' : platform === 'win32' ? 'i-windows' : 'i-monitor';
  }

  function renderSavedDevices(devices: SavedDevice[]): void {
    elSavedDevicesGrid.innerHTML = '';

    for (const dev of devices || []) {
      const isOnline = dev.online === true;
      const isCloud =
        dev.connectionMode === 'cloud-id' || isCloudDeviceId(dev.ip) || isCloudDeviceId(dev.id);
      const addr = isCloud ? formatIdForDisplay(dev.deviceId || dev.ip) : `${dev.ip}:${dev.port}`;
      const lastDate = new Date(dev.lastConnectedAt).toLocaleString('vi-VN', {
        hour: '2-digit',
        minute: '2-digit',
        day: '2-digit',
        month: '2-digit',
      });

      const tile = document.createElement('div');
      tile.className = `tile${isOnline ? ' online' : ''}`;
      tile.tabIndex = 0;
      tile.setAttribute('role', 'button');
      tile.title =
        `${dev.name} · ${isOnline ? `Online${dev.latencyMs ? ` · ${dev.latencyMs} ms` : ''}` : 'Offline'}` +
        ` · lần cuối ${lastDate}`;
      tile.innerHTML = `
        <div class="tile-top">
          <div class="tile-os"><svg class="ic"><use href="#${osIconId(dev.platform)}" /></svg><span class="tile-dot"></span></div>
          <div class="tile-actions">
            <button class="tile-act btn-rename-saved" title="Đổi tên"><svg class="ic"><use href="#i-pencil" /></svg></button>
            <button class="tile-act danger btn-delete-saved" title="Xoá"><svg class="ic"><use href="#i-trash" /></svg></button>
          </div>
          <span class="tile-go"><svg class="ic"><use href="#i-play" /></svg></span>
        </div>
        <div class="tile-name">${escapeHtml(dev.name)}</div>
        <div class="tile-id">${escapeHtml(addr)}</div>
      `;

      const connect = (): void => {
        if (isCloud) {
          connectViaCloudId({
            targetDeviceId: dev.deviceId || dev.ip || dev.id,
            password: dev.savedPassword || '',
            trustToken: dev.trustToken || '',
          });
        } else {
          connectViaDirectIp({
            ip: dev.ip,
            port: dev.port,
            password: dev.savedPassword || '',
            trustToken: dev.trustToken || '',
          });
        }
      };
      tile.addEventListener('click', (e) => {
        if ((e.target as Element).closest('.tile-actions, input')) return;
        connect();
      });
      tile.addEventListener('keydown', (e) => {
        if (e.target !== tile) return;
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          connect();
        }
      });

      // Rename in place (window.prompt does not exist in Electron)
      tile.querySelector('.btn-rename-saved')!.addEventListener('click', (e) => {
        e.stopPropagation();
        const nameEl = tile.querySelector('.tile-name') as HTMLElement;
        const input = document.createElement('input');
        input.className = 'tile-rename';
        input.value = dev.name;
        nameEl.replaceWith(input);
        input.focus();
        input.select();
        let done = false;
        const finish = async (save: boolean): Promise<void> => {
          if (done) return;
          done = true;
          const newName = input.value.trim();
          if (save && newName && newName !== dev.name) {
            const updated = await swiftdesk.renameSavedDevice(dev.id, newName);
            currentConfig.savedDevices = updated;
            renderSavedDevices(updated);
            showToast('Đã đổi tên thiết bị', 'success');
          } else {
            renderSavedDevices(currentConfig.savedDevices);
          }
        };
        input.addEventListener('keydown', (ev) => {
          ev.stopPropagation();
          if (ev.key === 'Enter') finish(true);
          if (ev.key === 'Escape') finish(false);
        });
        input.addEventListener('blur', () => finish(true));
      });

      tile.querySelector('.btn-delete-saved')!.addEventListener('click', async (e) => {
        e.stopPropagation();
        const updated = await swiftdesk.removeSavedDevice(dev.id);
        currentConfig.savedDevices = updated;
        renderSavedDevices(updated);
        showToast(`Đã xoá ${dev.name}`, 'info');
      });

      elSavedDevicesGrid.appendChild(tile);
    }

    // "+" always last: start a new connection
    const add = document.createElement('button');
    add.className = 'tile tile-add';
    add.title = devices?.length ? 'Kết nối máy mới' : 'Máy bạn kết nối sẽ được lưu ở đây';
    add.innerHTML = `<svg class="ic"><use href="#i-plus" /></svg>`;
    add.addEventListener('click', () => elRemoteIpInput.focus());
    elSavedDevicesGrid.appendChild(add);
  }

  function renderTrustedControllers(controllers: TrustedController[]): void {
    elTrustedList.innerHTML = '';
    elTrustedCount.textContent = String(controllers?.length || 0);
    if (!controllers || controllers.length === 0) {
      elTrustedList.innerHTML = `<div class="empty-note">Chưa có thiết bị nào</div>`;
      return;
    }

    for (const c of controllers) {
      const row = document.createElement('div');
      row.className = 'trusted-item';
      const lastUsed = new Date(c.lastUsedAt).toLocaleString('vi-VN', {
        hour: '2-digit',
        minute: '2-digit',
        day: '2-digit',
        month: '2-digit',
      });
      row.innerHTML = `
        <svg class="ic"><use href="#${osIconId(c.platform)}" /></svg>
        <div class="trusted-name">${escapeHtml(c.controllerName)}
          <span class="trusted-meta">${formatPlatform(c.platform)} · ${lastUsed}</span>
        </div>
        <button class="icon-btn sm" title="Thu hồi quyền"><svg class="ic"><use href="#i-trash" /></svg></button>
      `;
      row.querySelector('button')!.addEventListener('click', async () => {
        const updated = await swiftdesk.revokeTrustedController(c.controllerId);
        currentConfig.trustedControllers = updated;
        renderTrustedControllers(updated);
        showToast(`Đã thu hồi quyền của ${c.controllerName}`, 'info');
      });
      elTrustedList.appendChild(row);
    }
  }

  function renderActiveIncomingSessions(sessions: any[]): void {
    hostingActive = !!sessions && sessions.length > 0;
    updateCalm();
    if (!hostingActive) {
      elIncomingBanner.classList.add('hidden');
      return;
    }
    elIncomingBanner.classList.remove('hidden');
    const first = sessions[0];
    elIncomingTitle.textContent =
      sessions.length > 1 ? `${sessions.length} thiết bị đang điều khiển máy này` : `${first.controllerName} đang điều khiển máy này`;
    elIncomingSubtitle.textContent = `${first.remoteIp} · ${
      first.authMethod === 'trust-token' ? 'thiết bị tin cậy' : 'mật khẩu'
    }`;
    elIncomingActions.innerHTML = '';

    for (const s of sessions) {
      const btn = document.createElement('button');
      btn.className = 'pill-btn danger';
      btn.title = `Ngắt kết nối ${s.controllerName}`;
      btn.textContent = sessions.length > 1 ? `Ngắt · ${s.controllerName}` : 'Ngắt kết nối';
      btn.addEventListener('click', async () => {
        const remaining = await swiftdesk.disconnectSession(s.sessionId);
        renderActiveIncomingSessions(remaining);
      });
      elIncomingActions.appendChild(btn);
    }
  }

  function escapeHtml(str: string): string {
    return String(str || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  // ============================================================================
  // PART 1: HOST WEBRTC 60FPS NATIVE RESOLUTION ENGINE
  // ============================================================================

  /**
   * What each quality streams. On a Windows host with a GPU encoder, the 60/120 FPS profiles send H.264 High
   * from it (hardwareH264, see usesHardwareH264): the frame rate then no longer depends on CPU time the
   * game also needs. Without one, software encoders are the ceiling:
   * measured on an i9-14900HX, full-motion 1080p takes ~7 ms/frame with VP8 vs ~9-12 ms with AV1 / VP9,
   * and 1440p tops out at ~70 FPS whatever the codec. So "ultimate" caps the picture at ~1080p worth of
   * pixels to reach 120 FPS and uses VP8. Its bitrate stays at 25 Mbps even on a gigabit link: every bit
   * costs software encode time and packets to reassemble. Measured 1080p full motion, ceiling -> FPS /
   * capture-to-screen latency / avg QP: 20 Mbps 112 / 22 ms / 42, 25 Mbps 110 / 24 ms / 36,
   * 30 Mbps 102 / 27 ms / 31, 45 Mbps 96 / 30 ms / 22, 60 Mbps 96 / 38 ms. The others keep VP9,
   * the best software screen codec at 60 FPS.
   * A real game is far harder to encode than that test: Far Cry Primal at 1080p over the internet
   * (2026-12-11) had the encoder dropping 10-45% of frames at 25 Mbps with the network estimate sitting at
   * that ceiling, so game mode may go up to 40 Mbps (the game runs at ~60 FPS, so the extra encode time
   * is not the limit there). The network estimate still decides what is actually sent.
   */
  interface QualityProfile {
    fps: number;
    maxBitrate: number; // bps
    gameMaxBitrate?: number; // bps, while the viewer is in game mode (defaults to maxBitrate)
    minKbps: number; // SDP x-google-* hints: floor / start / ceiling of the bandwidth estimate
    startKbps: number;
    maxKbps: number;
    maxPixels: number; // per frame, on top of the viewer's own resolution limit
    captureMax: { width: number; height: number };
    codecs: readonly string[]; // preference order (software encoders)
    hardwareH264?: boolean; // H.264 High on the GPU encoder first, when the host has one
  }

  const SCREEN_CODEC_ORDER = ['video/vp9', 'video/av1', 'video/vp8', 'video/h264'];
  const CAPTURE_4K = { width: 3840, height: 2160 };

  const QUALITY_PROFILES: Record<Quality, QualityProfile> = {
    ultimate: {
      fps: 120,
      maxBitrate: 25_000_000,
      gameMaxBitrate: 40_000_000,
      minKbps: 2000,
      startKbps: 15000,
      maxKbps: 40000, // the estimate's ceiling must allow gameMaxBitrate; outside game mode the encoder caps at 25
      maxPixels: 1920 * 1080,
      captureMax: CAPTURE_4K,
      codecs: ['video/vp8', 'video/av1', 'video/vp9', 'video/h264'],
      hardwareH264: true,
    },
    ultra: { fps: 60, maxBitrate: 25_000_000, minKbps: 1000, startKbps: 12000, maxKbps: 25000, maxPixels: Infinity, captureMax: CAPTURE_4K, codecs: SCREEN_CODEC_ORDER, hardwareH264: true },
    balanced: { fps: 60, maxBitrate: 10_000_000, minKbps: 600, startKbps: 6000, maxKbps: 10000, maxPixels: Infinity, captureMax: CAPTURE_4K, codecs: SCREEN_CODEC_ORDER, hardwareH264: true },
    low: { fps: 30, maxBitrate: 3_500_000, minKbps: 300, startKbps: 2500, maxKbps: 4000, maxPixels: Infinity, captureMax: { width: 1920, height: 1080 }, codecs: SCREEN_CODEC_ORDER },
  };

  function isQuality(value: unknown): value is Quality {
    return QUALITIES.includes(value as Quality);
  }

  /** Same capture settings (switching between such qualities needs no new screen capture). */
  function captureKey(quality: Quality): string {
    const p = QUALITY_PROFILES[quality];
    return `${p.fps}|${p.captureMax.width}x${p.captureMax.height}`;
  }

  /**
   * The screen at the quality's capture size and frame rate (with this machine's sound if asked).
   * Every capture of one screen shares a single Chromium capturer, sized by whichever request opened it:
   * so anything else that captures the screen (the sound, see captureSystemAudio) asks exactly this too.
   */
  async function captureDesktop(sourceId: string, quality: Quality, withAudio: boolean): Promise<MediaStream> {
    const profile = QUALITY_PROFILES[quality];
    const capture = (maxFps: number) =>
      navigator.mediaDevices.getUserMedia({
        audio: withAudio ? ({ mandatory: { chromeMediaSource: 'desktop' } } as any) : false,
        video: {
          mandatory: {
            chromeMediaSource: 'desktop',
            chromeMediaSourceId: sourceId,
            minFrameRate: 30,
            maxFrameRate: maxFps,
            maxWidth: profile.captureMax.width,
            maxHeight: profile.captureMax.height,
          },
        } as any,
      });
    try {
      return await capture(profile.fps);
    } catch (err) {
      if (profile.fps <= 60) throw err;
      // A capturer that refuses the high frame rate still streams, at 60
      console.warn(`[HostWebRTC] ${profile.fps} FPS capture refused, using 60: ${errorText(err)}`);
      return await capture(60);
    }
  }

  async function captureDisplayStream(
    sourceId: string,
    quality: Quality
  ): Promise<MediaStream> {
    const stream = await captureDesktop(sourceId, quality, false);
    const videoTrack = stream.getVideoTracks()[0];
    if (videoTrack) {
      applyContentHint(videoTrack, quality);
    }
    return stream;
  }

  /**
   * Windows: this machine's sound (every app, as heard on its speakers), stereo 48 kHz and without the
   * microphone clean-up (echo cancelling / noise / gain). Chromium captures desktop sound only together
   * with a desktop picture (asked alone it never answers), so a picture comes along and is stopped at
   * once; the sound keeps running. That picture is asked exactly like the streamed one, and only once the
   * streamed one runs: the screen's capturer is shared, and a small picture that opened it first (as a
   * 160x120 one did) left the stream stuck at 160x90, through quality changes and reconnects.
   */
  async function captureSystemAudio(sourceId: string, quality: Quality): Promise<MediaStreamTrack | null> {
    let timedOut = false;
    const capture = captureDesktop(sourceId, quality, true);
    capture.then((s) => timedOut && s.getTracks().forEach((t) => t.stop())).catch(() => {});
    const stream = await Promise.race([
      capture,
      new Promise<never>((_, reject) =>
        window.setTimeout(() => {
          timedOut = true;
          reject(new Error('no answer in 8 s'));
        }, 8000)
      ),
    ]);
    stream.getVideoTracks().forEach((t) => t.stop());
    return stream.getAudioTracks()[0] ?? null;
  }

  /** What the viewer is told about this machine's sound ('pending': still capturing). */
  function hostAudioState(peer: HostPeerSession): string {
    if (currentPlatform !== 'win32') return 'unsupported';
    if (currentConfig?.shareAudio === false) return 'off';
    if (peer.audioCapturing) return 'pending';
    return peer.audioTrack?.readyState === 'live' ? 'on' : 'failed';
  }

  /** Sends the sound when allowed here and wanted there (nothing at all otherwise), and tells the viewer. */
  async function syncHostAudio(peer: HostPeerSession): Promise<void> {
    if (!peer.audioSender) return; // an older viewer: it was offered no sound
    const state = hostAudioState(peer);
    const send = state === 'on' && peer.audioOn !== false ? peer.audioTrack ?? null : null;
    if (peer.audioSender.track !== send) {
      await peer.audioSender.replaceTrack(send).catch((err) => console.warn('[HostAudio] replaceTrack failed:', err));
    }
    if (peer.audioState !== state) {
      peer.audioState = state;
      swiftdesk.sendSignalToClient(peer.sessionId, { type: 'audio-state', state });
      console.log(`[HostAudio] ${peer.sessionId} ${state}${send ? '' : ' (not sending)'}`);
    }
  }

  /** The sound device went away (headphones unplugged...): capture the new one. */
  function watchHostAudioTrack(peer: HostPeerSession): void {
    const track = peer.audioTrack;
    if (!track) return;
    track.addEventListener('ended', () => {
      if (hostPeers.get(peer.sessionId) !== peer || peer.audioTrack !== track) return;
      peer.audioCapturing = true;
      window.setTimeout(async () => {
        const next = await captureSystemAudio(peer.sourceId, peer.quality).catch(() => null);
        peer.audioCapturing = false;
        if (hostPeers.get(peer.sessionId) !== peer) {
          next?.stop();
          return;
        }
        peer.audioTrack = next;
        watchHostAudioTrack(peer);
        void syncHostAudio(peer);
      }, 1000);
    });
  }

  function applyContentHint(track: MediaStreamTrack, quality: Quality, gameMode = false): void {
    if ('contentHint' in track) {
      // Windows desktop sessions also need steady motion to show the cursor smoothly. Ultra on
      // other hosts still prioritizes sharp text when the viewer is using the desktop.
      track.contentHint = quality === 'ultra' && !gameMode && currentPlatform !== 'win32' ? 'detail' : 'motion';
    }
  }

  /**
   * Windows host with a GPU video encoder (NVIDIA NVENC, Intel Quick Sync, AMD; through Media Foundation,
   * which needs the GPU process unsandboxed, see main/index.ts). Chromium offers H.264 High (profile 64)
   * as a send codec only when such an encoder is there, so that is the test. Measured on the Legion,
   * full-motion 1080p at 40 Mbps: Quick Sync 60 FPS at 4.9 ms/frame and 120 FPS at 4.4 ms, VP8 ~10 ms on
   * the CPU cores the game needs too. A Mac host keeps the software codecs (VideoToolbox untested here).
   */
  function isH264High(codec: RTCRtpCodec): boolean {
    const fmtp = codec.sdpFmtpLine || '';
    return codec.mimeType.toLowerCase() === 'video/h264' && /profile-level-id=64/i.test(fmtp) && /packetization-mode=1/.test(fmtp);
  }

  function usesHardwareH264(quality: Quality): boolean {
    if (currentPlatform !== 'win32' || !QUALITY_PROFILES[quality].hardwareH264) return false;
    // Not cached: the list can be incomplete while the GPU process is still starting
    return (RTCRtpSender.getCapabilities?.('video')?.codecs || []).some(isH264High);
  }

  /** The codec a quality asks for first: switching to a quality with another one needs a new offer. */
  function firstCodecChoice(quality: Quality): string {
    return usesHardwareH264(quality) ? 'h264-high-hw' : QUALITY_PROFILES[quality].codecs[0];
  }

  /**
   * The H.264 High encoder on the GPU when the quality uses it (usesHardwareH264). Otherwise, and as the
   * fallback for a viewer that can't decode H.264 High, the fastest software codec for the quality.
   * Measured on 2560x1600 screen content at 60 FPS: VP9 ~56 FPS, AV1 ~57, VP8 ~35-45, H.264 (OpenH264)
   * only ~15 FPS; VP9 is preferred over AV1 since it is mature and hardware-decoded almost everywhere.
   * Ultimate (1080p, 120 FPS, motion): VP8 ~117 FPS, AV1 ~107, VP9 ~80.
   */
  function preferFastScreenCodec(pc: RTCPeerConnection, sender: RTCRtpSender, quality: Quality): void {
    const order = QUALITY_PROFILES[quality].codecs;
    const transceiver = pc.getTransceivers().find((t) => t.sender === sender);
    const capabilities = RTCRtpReceiver.getCapabilities('video');
    if (!transceiver || !capabilities || typeof transceiver.setCodecPreferences !== 'function') return;
    const hardwareH264 = usesHardwareH264(quality);

    const rank = (codec: RTCRtpCodec): number => {
      if (hardwareH264 && isH264High(codec)) return -1;
      const idx = order.indexOf(codec.mimeType.toLowerCase());
      // RTX / RED / FEC keep their relative order after the media codecs
      return idx === -1 ? order.length : idx;
    };
    const sorted = capabilities.codecs
      .map((codec, idx) => ({ codec, idx }))
      .sort((a, b) => rank(a.codec) - rank(b.codec) || a.idx - b.idx)
      .map((entry) => entry.codec);
    try {
      transceiver.setCodecPreferences(sorted);
    } catch (err) {
      console.warn('[HostWebRTC] Could not set codec preferences:', err);
    }
  }

  /**
   * Downscale factor that fits the captured frame inside the viewer's max resolution, keeping the
   * aspect ratio and never upscaling. HiDPI screens are captured in physical pixels (a Mac "looking
   * like 2560x1440" on a 4K panel streams 3840x2160), which is often far more than the viewer needs.
   */
  function resolutionScale(track: MediaStreamTrack | undefined, maxRes: MaxResolution | null): number {
    if (!track || !maxRes) return 1;
    const { width, height } = track.getSettings();
    if (!width || !height) return 1;
    return Math.max(1, width / maxRes.width, height / maxRes.height);
  }

  /** Downscale for a peer: the viewer's resolution limit, and the quality's pixel budget (ultimate). */
  function senderScale(peer: HostPeerSession): number {
    const track = peer.stream?.getVideoTracks()[0];
    let scale = resolutionScale(track, peer.maxResolution);
    const maxPixels = QUALITY_PROFILES[peer.quality].maxPixels;
    const { width, height } = track?.getSettings() || {};
    if (width && height && Number.isFinite(maxPixels)) {
      scale = Math.max(scale, Math.sqrt((width * height) / maxPixels));
    }
    return scale * (SHARP_STEPS[peer.sharpLevel ?? 0] ?? 1);
  }

  /**
   * VP8 / H.264 resolution, picked by the host instead of WebRTC (whose QP scaling is off for both, see
   * the field trial in main/index.ts). WebRTC shrank a busy game from 1080p to 720p as soon as its QP passed
   * 95 and only went back below QP 29, which a game never reaches: the stream stayed blurry for good.
   * Here the picture stays full size unless the encoder really drops frames (it encodes fewer than 80% of
   * the captured ones for 4 s: what the viewer would see as stutter). Then it steps down one size, and
   * tries the size above again after 10 s without drops; a try that fails within 15 s doubles the wait
   * (30 s -> 5 min), so a link that can't carry it isn't probed over and over.
   * The first step is small (1080p -> 900p: 69% of the pixels, ~30% fewer bits): a game that overflows
   * Ultimate's 40 Mbps at 1080p usually fits there, instead of dropping straight to a blurry 720p.
   */
  const SHARP_STEPS = [1, 1.2, 1.5, 2]; // full size -> 1/1.2 (1080p -> 900p) -> 2/3 (720p) -> 1/2
  const SHARP_WARMUP_MS = 8000; // the first seconds of a session ramp up: not judged
  const SHARP_SETTLE_MS = 3000; // after a change (new size = keyframe burst)
  const SHARP_MIN_CAPTURE_FPS = 20; // a still screen captures few frames: nothing to judge
  const SHARP_STARVED_RATIO = 0.8;
  const SHARP_HEALTHY_RATIO = 0.95;
  const SHARP_STARVED_TICKS = 2;
  const SHARP_HEALTHY_TICKS = 5;
  const SHARP_RETRY_MS = 30_000;
  const SHARP_RETRY_MAX_MS = 300_000;
  const SHARP_PROBE_MS = 15_000;

  function createSharpnessController(startedAt: number) {
    let lastLevel = 0;
    let starved = 0;
    let healthy = 0;
    let holdUntil = startedAt + SHARP_WARMUP_MS;
    let backoffMs = SHARP_RETRY_MS;
    let nextUpAt = 0;
    let probeUntil = 0; // a step up is on trial until then
    return {
      /** One stats tick (2 s): returns the level to use. */
      tick(s: { level: number; encFps: number; captureFps: number; now: number }): number {
        const { level, encFps, captureFps, now } = s;
        if (level !== lastLevel) {
          // Reset from outside (new quality, resolution, display, game mode): start over at that level
          lastLevel = level;
          starved = healthy = 0;
          backoffMs = SHARP_RETRY_MS;
          nextUpAt = probeUntil = 0;
          holdUntil = Math.max(holdUntil, now + SHARP_SETTLE_MS);
        }
        if (now < holdUntil) return level;
        const busy = captureFps >= SHARP_MIN_CAPTURE_FPS;
        starved = busy && encFps < captureFps * SHARP_STARVED_RATIO ? starved + 1 : 0;
        healthy = busy && encFps >= captureFps * SHARP_HEALTHY_RATIO ? healthy + 1 : 0;
        if (probeUntil && now >= probeUntil) {
          probeUntil = 0; // the step up held
          backoffMs = SHARP_RETRY_MS;
        }
        let next = level;
        if (starved >= SHARP_STARVED_TICKS && level < SHARP_STEPS.length - 1) {
          if (probeUntil) backoffMs = Math.min(backoffMs * 2, SHARP_RETRY_MAX_MS); // the step up didn't hold
          probeUntil = 0;
          nextUpAt = now + backoffMs;
          next = level + 1;
        } else if (level > 0 && healthy >= SHARP_HEALTHY_TICKS && now >= nextUpAt) {
          probeUntil = now + SHARP_PROBE_MS;
          next = level - 1;
        }
        if (next !== level) {
          lastLevel = next;
          starved = healthy = 0;
          holdUntil = now + SHARP_SETTLE_MS;
        }
        return next;
      },
    };
  }

  /**
   * Re-applies sender settings if negotiation reset the cap or the capture size changes. Chromium
   * reports the capture constraints (3840x2160) as the track size, so a 1920x1080 host would otherwise
   * keep streaming at half the requested resolution; the host's screen resolution can also change.
   */
  async function reconcileSenderEncoding(peer: HostPeerSession): Promise<void> {
    const sender = peer.videoSender;
    if (!sender) return;
    const want = senderScale(peer);
    const encoding = sender.getParameters().encodings?.[0];
    const have = encoding?.scaleResolutionDownBy || 1;
    if (encoding?.maxBitrate !== senderBitrateCap(peer) || Math.abs(want - have) / have > 0.01) {
      await tuneSenderEncoding(peer);
    }
  }

  function senderBitrateCap(peer: HostPeerSession): number {
    const profile = QUALITY_PROFILES[peer.quality];
    return peer.gameMode ? profile.gameMaxBitrate ?? profile.maxBitrate : profile.maxBitrate;
  }

  async function tuneSenderEncoding(peer: HostPeerSession): Promise<void> {
    const sender = peer.videoSender;
    if (!sender) return;
    try {
      const params = sender.getParameters();
      if (!params.encodings || params.encodings.length === 0) {
        params.encodings = [{}];
      }
      const profile = QUALITY_PROFILES[peer.quality];
      const encoding = params.encodings[0];
      encoding.maxBitrate = senderBitrateCap(peer);
      encoding.maxFramerate = peer.quality === 'low' ? (peer.gameMode ? 60 : 30) : profile.fps;
      encoding.scaleResolutionDownBy = senderScale(peer);
      if (currentPlatform === 'win32') params.degradationPreference = 'maintain-framerate';
      // Ultimate: this stream's packets go first, on the host and (DSCP) on networks that honour it
      encoding.priority = peer.quality === 'ultimate' ? 'high' : 'low';
      encoding.networkPriority = peer.quality === 'ultimate' ? 'high' : 'low';
      await sender.setParameters(params);
    } catch (err) {
      console.warn(`[HostWebRTC] Could not apply ${peer.quality} sender parameters: ${errorText(err)}`);
    }
  }

  /**
   * Feeds remote input to the injector (the Windows input service, else the main process) without ever
   * building a backlog. Applying a mouse move is a synchronous native call (SetCursorPos on Windows);
   * when moves arrive faster than that, an unbounded queue leaves the remote cursor seconds behind.
   * So one move / wheel is in flight at a time and newer ones replace (or add up with) the waiting one;
   * game-mode relative moves add up, so no motion is lost. Every other event keeps its exact order,
   * after whatever motion was still waiting.
   */
  function createHostInputPump(
    send: (ev: any) => void,
    applyAcked: (ev: any) => Promise<unknown>
  ): { push: (ev: any) => void; clear: () => void; takeCoalesced: () => number } {
    let inFlight = false;
    let pendingMove: any = null;
    let pendingRel: any = null;
    let pendingWheel: any = null;
    let coalesced = 0;

    const pump = (): void => {
      if (inFlight) return;
      const next = pendingMove || pendingRel || pendingWheel;
      if (!next) return;
      if (next === pendingMove) pendingMove = null;
      else if (next === pendingRel) pendingRel = null;
      else pendingWheel = null;
      inFlight = true;
      applyAcked(next)
        .catch(() => {})
        .then(() => {
          inFlight = false;
          pump();
        });
    };

    return {
      push(ev: any): void {
        if (ev.type === 'mousemove') {
          if (pendingMove) coalesced++;
          pendingMove = ev;
          pump();
        } else if (ev.type === 'mousemove-rel') {
          if (pendingRel) {
            pendingRel.dx += ev.dx;
            pendingRel.dy += ev.dy;
            coalesced++;
          } else {
            pendingRel = ev;
          }
          pump();
        } else if (ev.type === 'wheel') {
          if (pendingWheel) {
            pendingWheel.deltaX += ev.deltaX;
            pendingWheel.deltaY += ev.deltaY;
            coalesced++;
          } else {
            pendingWheel = ev;
          }
          pump();
        } else {
          if (pendingMove) send(pendingMove);
          if (pendingRel) send(pendingRel);
          if (pendingWheel) send(pendingWheel);
          pendingMove = null;
          pendingRel = null;
          pendingWheel = null;
          send(ev);
        }
      },
      clear(): void {
        pendingMove = null;
        pendingRel = null;
        pendingWheel = null;
      },
      takeCoalesced(): number {
        const n = coalesced;
        coalesced = 0;
        return n;
      },
    };
  }

  const hostInputPump = createHostInputPump(
    (ev) => swiftdesk.sendHostInputEvent(ev),
    (ev) => swiftdesk.applyHostInputEvent(ev)
  );

  function bindHostDataChannel(channel: RTCDataChannel, sessionId: string): void {
    // Viewer vanished without a clean disconnect (network drop, crash): never leave keys held down
    channel.onclose = () => {
      hostInputPump.clear();
      swiftdesk.releaseHostInputs();
    };
    channel.onmessage = (ev) => {
      try {
        const msg = JSON.parse(ev.data);
        if (msg.type === 'dc-ping') {
          if (channel.readyState === 'open') {
            channel.send(JSON.stringify({ type: 'dc-pong', ts: msg.ts }));
          }
          return;
        }
        if (msg.type === 'input' && msg.event) {
          const peer = hostPeers.get(sessionId);
          // 'input-fast' is unordered: drop a mousemove older than the last pointer event applied,
          // otherwise a late packet yanks the cursor back to a stale position
          if (peer && typeof msg.event.seq === 'number') {
            if (msg.event.type === 'mousemove' && msg.event.seq <= peer.lastPointerSeq) return;
            peer.lastPointerSeq = Math.max(peer.lastPointerSeq, msg.event.seq);
          }
          msg.event.displayId = peer?.activeDisplayId || msg.event.displayId;
          hostInputPump.push(msg.event);
        }
      } catch {}
    };
  }

  // Frame relay uses the signaling link. Keep a few frames in flight so FPS isn't capped at 1 / RTT.
  const RELAY_MAX_IN_FLIGHT = 3;
  const RELAY_ACK_TIMEOUT_MS = 1500;
  const RELAY_REFRESH_MS = 1000;

  function startHostFrameRelay(peer: HostPeerSession): void {
    if (peer.frameRelayTimer || !peer.stream) return;

    const video = document.createElement('video');
    video.muted = true;
    video.playsInline = true;
    video.srcObject = peer.stream;
    video.play().catch(() => {});

    const canvas = document.createElement('canvas');
    const ctx = canvas.getContext('2d', { alpha: false });

    peer.relayVideoEl = video;
    peer.relayCanvas = canvas;
    peer.relayInFlight = 0;
    peer.relayLastAckAt = performance.now();
    peer.relayLastDataUrl = '';

    peer.frameRelayTimer = window.setInterval(() => {
      if (!video.videoWidth || !video.videoHeight || !ctx) return;
      const now = performance.now();
      if (peer.relayInFlight >= RELAY_MAX_IN_FLIGHT) {
        // Flow-control: never queue up frames or lag ping, but recover if an ack was lost (QoS 0)
        if (now - peer.relayLastAckAt < RELAY_ACK_TIMEOUT_MS) return;
        peer.relayInFlight = 0;
      }

      // JPEG relay is bandwidth-bound: cap at 1920 (1280 for low), and at the viewer's max resolution
      const targetW = Math.min(peer.quality === 'low' ? 1280 : 1920, peer.maxResolution?.width ?? Infinity);
      const targetH = peer.maxResolution?.height ?? Infinity;
      const scale = Math.min(1, targetW / video.videoWidth, targetH / video.videoHeight);
      const w = Math.round(video.videoWidth * scale);
      const h = Math.round(video.videoHeight * scale);

      if (canvas.width !== w || canvas.height !== h) {
        canvas.width = w;
        canvas.height = h;
      }
      ctx.drawImage(video, 0, 0, w, h);
      const jpegQuality = peer.quality === 'ultra' || peer.quality === 'ultimate' ? 0.7 : peer.quality === 'balanced' ? 0.6 : 0.5;
      const dataUrl = canvas.toDataURL('image/jpeg', jpegQuality);

      // Static screen: skip identical frames so bandwidth goes to frames that actually changed
      if (dataUrl === peer.relayLastDataUrl && now - peer.relayLastSentAt < RELAY_REFRESH_MS) return;
      peer.relayLastDataUrl = dataUrl;
      peer.relayLastSentAt = now;
      peer.relayInFlight++;
      swiftdesk.sendSignalToClient(peer.sessionId, {
        type: 'video-frame',
        frameId: ++peer.relayFrameId,
        dataUrl,
        width: w,
        height: h,
      });
    }, 50);
  }

  function stopHostFrameRelay(peer: HostPeerSession): void {
    if (peer.frameRelayTimer) {
      clearInterval(peer.frameRelayTimer);
      peer.frameRelayTimer = null;
    }
    if (peer.relayVideoEl) {
      peer.relayVideoEl.srcObject = null;
      peer.relayVideoEl = null;
    }
    peer.relayCanvas = null;
    peer.relayLastDataUrl = '';
  }

  // Both sides write a per-sample health line to the log for this long after connecting
  const HEALTH_LOG_WINDOW_MS = 45_000;

  async function startHostSession(data: {
    sessionId: string;
    sourceId: string;
    displayId: string;
    quality: Quality;
    connectionPath?: ConnectionPath;
    maxResolution?: MaxResolution | null;
    audio?: boolean; // the viewer plays sound
    audioOn?: boolean; // ...and has it on
  }): Promise<void> {
    const { sessionId, sourceId, displayId, quality } = data;
    cleanupHostSession(sessionId);
    const startup = new AbortController();
    startingHostSessions.set(sessionId, startup);

    let step = 'screen capture'; // where it failed, for the log
    try {
      const stream = await captureDisplayStream(sourceId, quality);
      if (startup.signal.aborted) {
        stream.getTracks().forEach((track) => track.stop());
        return;
      }
      step = 'peer connection';
      const ipv6Only = data.connectionPath === 'p2p-ipv6';
      const pc = data.connectionPath === 'relay' ? null : new RTCPeerConnection(RTC_CONFIG);

      // Host MUST create DataChannels BEFORE createOffer so SDP includes m=application SCTP!
      const fastChannel = pc?.createDataChannel('input-fast', {
        ordered: false,
        maxRetransmits: 0,
      }) ?? null;
      const reliableChannel = pc?.createDataChannel('input-reliable', {
        ordered: true,
      }) ?? null;
      if (fastChannel) bindHostDataChannel(fastChannel, sessionId);
      if (reliableChannel) bindHostDataChannel(reliableChannel, sessionId);

      const gatheredKinds = new Set<string>(); // for diagnostics, e.g. "host6 srflx4"
      const sendIce = (candidate: RTCIceCandidateInit) => {
        if (hostPeers.get(sessionId)?.pc === pc) swiftdesk.sendSignalToClient(sessionId, { type: 'webrtc-ice', candidate });
      };
      const ipv6Bridge = pc ? createIpv6BridgeController(`host:${sessionId}`, pc, sendIce) : null;
      if (pc) {
        pc.ondatachannel = (event) => bindHostDataChannel(event.channel, sessionId);
        pc.onicecandidate = ({ candidate }) => {
          if (!candidate) return;
          ipv6Bridge?.onLocalCandidate(candidate);
          if (ipv6Only && !isDirectIpv6Candidate(candidate.candidate)) return;
          gatheredKinds.add(`${candidate.type}${String(candidate.address || '').includes(':') ? '6' : '4'}`);
          if (!ipv6Only) {
            void advertiseUpnpCandidate(`host:${sessionId}`, candidate, sendIce);
          }
        };
      }

      const videoTrack = stream.getVideoTracks()[0];
      const videoSender = pc?.addTrack(videoTrack, stream) ?? null;
      // Sound in a stream of its own: in the picture's stream the viewer would hold frames back for lip sync
      const audioSender = pc && data.audio
        ? pc.addTransceiver('audio', { direction: 'sendonly', streams: [new MediaStream()] }).sender
        : null;

      const peerSession: HostPeerSession = {
        sessionId,
        pc,
        ipv6Only,
        ipv6Bridge,
        stream,
        videoSender,
        fastChannel,
        reliableChannel,
        pendingIce: [],
        remoteDescSet: false,
        activeDisplayId: displayId,
        sourceId,
        quality,
        frameRelayTimer: null,
        relayInFlight: 0,
        relayLastAckAt: 0,
        relayLastSentAt: 0,
        relayLastDataUrl: '',
        relayFrameId: 0,
        relayVideoEl: null,
        relayCanvas: null,
        lastPointerSeq: 0,
        statsTimer: null,
        maxResolution: data.maxResolution || null,
        audioSender,
        audioTrack: null,
        audioCapturing: !!audioSender && currentPlatform === 'win32',
        audioOn: data.audioOn !== false,
      };
      hostPeers.set(sessionId, peerSession);
      const pending = pendingHostSettings.get(sessionId);
      if (pending) {
        pendingHostSettings.delete(sessionId);
        if (pending.maxResolution !== undefined) peerSession.maxResolution = pending.maxResolution;
        if (pending.quality) peerSession.quality = pending.quality;
        if (pending.gameMode !== undefined) peerSession.gameMode = pending.gameMode;
        if (pending.audioOn !== undefined) peerSession.audioOn = pending.audioOn;
        if (pending.quality && captureKey(pending.quality) !== captureKey(quality)) {
          await replaceHostCapture(peerSession, sourceId); // e.g. 120 FPS asked for while capture started
          if (startup.signal.aborted) return;
        }
        if (pending.quality || pending.gameMode !== undefined) {
          applyContentHint(peerSession.stream?.getVideoTracks()[0] || videoTrack, peerSession.quality, peerSession.gameMode);
        }
      }
      if (peerSession.gameMode) reportHostGameMode(); // game mode asked for before the session was set up
      void syncHostAudio(peerSession); // a Mac / "off" says so now; the capture below says the rest
      if (peerSession.audioCapturing) {
        // Only now that the picture's own capture runs (see captureSystemAudio)
        void captureSystemAudio(peerSession.sourceId, peerSession.quality)
          .catch((err) => {
            console.warn('[HostAudio] Could not capture this machine\'s sound:', err);
            return null;
          })
          .then((track) => {
            if (hostPeers.get(sessionId) !== peerSession) {
              track?.stop();
              return;
            }
            peerSession.audioTrack = track;
            peerSession.audioCapturing = false;
            watchHostAudioTrack(peerSession);
            void syncHostAudio(peerSession);
          });
      }
      await tuneSenderEncoding(peerSession);
      if (startup.signal.aborted) return;

      // Share encoder health with the viewer so it can tell CPU/bandwidth limits from network issues
      const hostSessionStartedAt = Date.now();
      let prevQpSum = 0;
      let prevFramesEncoded = 0;
      let prevEncodeTime = 0;
      let prevLimit = 'none';
      let prevEncoder = '';
      let prevQuality: Quality | undefined;
      let lastLimitedLogAt = 0;
      const sharpness = createSharpnessController(hostSessionStartedAt);
      let prevBytesSent = 0;
      let prevBytesAt = 0;
      peerSession.statsTimer = window.setInterval(async () => {
        void reconcileSenderEncoding(peerSession);
        const input = await swiftdesk.getInputDiagnostics().catch(() => null);
        if (hostPeers.get(sessionId) !== peerSession) return;
        if (!pc || reliableChannel?.readyState !== 'open') {
          // P2P is down (frame relay): report over the signaling path instead
          swiftdesk.sendSignalToClient(sessionId, {
            type: 'host-diag',
            ice: pc?.iceConnectionState ?? 'none',
            gathering: pc?.iceGatheringState ?? 'none',
            localCands: [...gatheredKinds].sort().join(' ') || 'none',
            input,
          });
          return;
        }
        try {
          const stats = await pc.getStats();
          let bweKbps = 0;
          let reportedCaptureFps: number | undefined;
          stats.forEach((r: any) => {
            if (r.type === 'candidate-pair' && r.nominated && r.availableOutgoingBitrate) {
              bweKbps = Math.round(r.availableOutgoingBitrate / 1000);
            }
            if (r.type === 'media-source' && r.kind === 'video') reportedCaptureFps = r.framesPerSecond;
          });
          const coalesced = hostInputPump.takeCoalesced();
          const bitrateCap = peerSession.videoSender?.getParameters().encodings?.[0]?.maxBitrate;
          const bitrateCapKbps = bitrateCap === undefined ? undefined : Math.round(bitrateCap / 1000);
          stats.forEach((r: any) => {
            if (r.type !== 'outbound-rtp' || r.kind !== 'video') return;
            const codec = r.codecId ? (stats as any).get(r.codecId) : null;
            const capture = r.mediaSourceId ? (stats as any).get(r.mediaSourceId) : null;
            const captureFps = capture?.framesPerSecond ?? reportedCaptureFps;
            const src = peerSession.stream?.getVideoTracks()[0]?.getSettings();
            // Average QP of the frames encoded this tick: how hard the bitrate squeezes the picture
            // (VP8 0-127, H.264 0-51; WebRTC drops the resolution when it stays high, reported as limit=bandwidth)
            const framesEncoded = r.framesEncoded || 0;
            const encodedSinceSample = framesEncoded - prevFramesEncoded;
            const qp =
              encodedSinceSample > 0 && r.qpSum !== undefined
                ? Math.round((r.qpSum - prevQpSum) / encodedSinceSample)
                : undefined;
            const encodeMs = encodedSinceSample > 0 && r.totalEncodeTime >= prevEncodeTime
              ? Math.round((r.totalEncodeTime - prevEncodeTime) * 10_000 / encodedSinceSample) / 10
              : undefined;
            prevQpSum = r.qpSum || 0;
            prevFramesEncoded = framesEncoded;
            prevEncodeTime = r.totalEncodeTime || 0;
            const now = Date.now();
            // What the encoder really sent this tick (bwe= is only what the network estimate allows)
            const sentKbps =
              prevBytesAt && r.bytesSent >= prevBytesSent
                ? Math.round(((r.bytesSent - prevBytesSent) * 8) / (now - prevBytesAt))
                : undefined;
            prevBytesSent = r.bytesSent || 0;
            prevBytesAt = now;
            // The encoder in use, once per change: "MediaFoundationVideoEncodeAccelerator (...)" = on the GPU
            const encoder = `${codec?.mimeType || '?'} ${r.encoderImplementation || '?'}`;
            if (encoder !== prevEncoder) {
              prevEncoder = encoder;
              console.log(`[HostWebRTC] ${sessionId} video encoder: ${encoder}${r.powerEfficientEncoder ? ' (hardware)' : ''}`);
            }
            // VP8 / H.264: the host picks the resolution from the frames the encoder drops (see SHARP_STEPS)
            const sharpBefore = peerSession.sharpLevel ?? 0;
            if (/vp8|h264/i.test(codec?.mimeType || '')) {
              const level = sharpness.tick({ level: sharpBefore, encFps: r.framesPerSecond || 0, captureFps: captureFps ?? 0, now });
              if (level !== sharpBefore) {
                console.log(
                  `[HostSharpness] ${r.frameWidth}x${r.frameHeight} ${level > sharpBefore ? 'down' : 'up'} to step ${level} ` +
                    `(1/${SHARP_STEPS[level]}): encoded ${Math.round(r.framesPerSecond || 0)} of ${captureFps} captured fps`
                );
                peerSession.sharpLevel = level;
                void tuneSenderEncoding(peerSession);
              }
            } else if (sharpBefore) {
              peerSession.sharpLevel = 0; // codec changed to VP9 / AV1: WebRTC adapts those itself
              void tuneSenderEncoding(peerSession);
            }
            // Logged right after connecting, whenever the encoder's limit changes, and every 10 s while it
            // stays limited (bandwidth = the picture is being shrunk / blurred to fit the network). A host
            // step down counts as bandwidth too: the encoder was dropping frames for lack of bits.
            const webrtcLimit = r.qualityLimitationReason || 'none';
            const limit = webrtcLimit === 'none' && peerSession.sharpLevel ? 'bandwidth' : webrtcLimit;
            const logIt =
              now - hostSessionStartedAt < HEALTH_LOG_WINDOW_MS ||
              peerSession.quality !== prevQuality ||
              limit !== prevLimit ||
              (peerSession.sharpLevel ?? 0) !== sharpBefore ||
              (limit !== 'none' && now - lastLimitedLogAt >= 10_000);
            prevLimit = limit;
            prevQuality = peerSession.quality;
            if (logIt) {
              if (limit !== 'none') lastLimitedLogAt = now;
              console.log(
                `[HostHealth] fps=${Math.round(r.framesPerSecond || 0)} capture=${captureFps ?? '?'} ${r.frameWidth}x${r.frameHeight} ` +
                `limit=${limit} quality=${peerSession.quality} cap=${bitrateCapKbps ?? '?'}kbps ` +
                `bwe=${bweKbps}kbps sent=${sentKbps ?? '?'}kbps qp=${qp ?? '?'} sharp=${peerSession.sharpLevel ?? 0} ` +
                  `game=${peerSession.gameMode ? 1 : 0} ` +
                  `encode=${encodeMs ?? '?'}ms coalesced=${coalesced} ` +
                  formatInputDiagnostics(input)
              );
            }
            reliableChannel.send(
              JSON.stringify({
                type: 'host-stats',
                fps: r.framesPerSecond || 0,
                quality: peerSession.quality,
                bitrateCapKbps,
                sentKbps,
                captureFps,
                encodeMs,
                width: r.frameWidth || 0,
                height: r.frameHeight || 0,
                srcWidth: src?.width || 0,
                srcHeight: src?.height || 0,
                limit,
                encoder: r.encoderImplementation || '',
                codec: codec?.mimeType || '',
                bweKbps,
                qp,
                coalesced,
                input,
              })
            );
          });
        } catch {}
      }, 2000);

      if (!pc || pending?.frameRelay) startHostFrameRelay(peerSession);
      if (!pc) return;

      pc.onconnectionstatechange = () => {
        console.log(`[HostWebRTC] ${sessionId} connection state: ${pc.connectionState}`);
        if (pc.connectionState === 'connected') {
          stopHostFrameRelay(peerSession);
        }
      };

      step = 'offer';
      const offeredQuality = peerSession.quality;
      if (videoSender) preferFastScreenCodec(pc, videoSender, offeredQuality);
      const offer = await pc.createOffer({
        offerToReceiveAudio: false,
        offerToReceiveVideo: false,
      });
      await pc.setLocalDescription(offer);
      peerSession.offeredQuality = offeredQuality;
      const sdp = await collectInitialSdp(pc, ipv6Only, sendIce);
      if (startup.signal.aborted) return;

      swiftdesk.sendSignalToClient(sessionId, {
        type: 'webrtc-offer',
        sdp,
        displayId,
      });
      void ipv6Bridge?.activateIfNeeded();
    } catch (err) {
      if (!startup.signal.aborted) {
        cleanupHostSession(sessionId);
        // The log file only gets the message text: a DOMException object alone shows as "[object DOMException]"
        console.error(`[HostWebRTC] ${sessionId} could not start (${step}, source ${sourceId}, ${quality}): ${errorText(err)}`);
        // Tell the viewer, which otherwise waits on "Đang thiết lập..." forever
        swiftdesk.sendSignalToClient(sessionId, { type: 'stream-error', step, error: errorText(err) });
      }
    } finally {
      if (startingHostSessions.get(sessionId) === startup) startingHostSessions.delete(sessionId);
    }
  }

  function errorText(err: unknown): string {
    if (err && typeof err === 'object' && 'name' in err && 'message' in err) {
      const e = err as { name: string; message: string; constraint?: string };
      return `${e.name}: ${e.message}${e.constraint ? ` (constraint ${e.constraint})` : ''}`;
    }
    return String(err);
  }

  /** Captures the source again with the peer's current quality and swaps it into the running stream. */
  async function replaceHostCapture(peer: HostPeerSession, sourceId: string): Promise<void> {
    const newStream = await captureDisplayStream(sourceId, peer.quality);
    if (hostPeers.get(peer.sessionId) !== peer) {
      newStream.getTracks().forEach((track) => track.stop());
      return;
    }
    const newTrack = newStream.getVideoTracks()[0];
    if (newTrack) applyContentHint(newTrack, peer.quality, peer.gameMode);
    if (peer.videoSender && newTrack) {
      await peer.videoSender.replaceTrack(newTrack);
    }
    peer.relayLastDataUrl = '';
    if (peer.relayVideoEl) {
      peer.relayVideoEl.srcObject = newStream;
    }
    if (peer.stream) {
      peer.stream.getTracks().forEach((t) => t.stop());
    }
    peer.stream = newStream;
    peer.sourceId = sourceId;
  }

  /** Refresh the SDP bitrate bounds even if the new quality uses the same codec. */
  async function renegotiateHostQuality(peer: HostPeerSession): Promise<void> {
    const { pc, videoSender, quality } = peer;
    if (!pc || !videoSender || !peer.remoteDescSet || pc.signalingState !== 'stable' ||
        peer.qualityOfferInProgress || peer.offeredQuality === quality) return;
    peer.qualityOfferInProgress = true;
    try {
      if (!peer.offeredQuality || firstCodecChoice(peer.offeredQuality) !== firstCodecChoice(quality)) {
        preferFastScreenCodec(pc, videoSender, quality);
      }
      await pc.setLocalDescription(await pc.createOffer());
      peer.offeredQuality = quality;
      swiftdesk.sendSignalToClient(peer.sessionId, {
        type: 'webrtc-offer',
        sdp: toPlainSdp(pc.localDescription, peer.ipv6Only),
        displayId: peer.activeDisplayId,
      });
    } catch (err) {
      console.warn(`[HostWebRTC] Could not renegotiate ${quality}: ${errorText(err)}`);
    } finally {
      peer.qualityOfferInProgress = false;
    }
  }

  // Viewer settings that arrive while the host session is still starting (screen capture takes a moment
  // before the peer exists) are kept and applied when it's created; dropping them streamed the full
  // native resolution although the viewer had asked for less.
  const pendingHostSettings = new Map<
    string,
    { maxResolution?: MaxResolution | null; quality?: Quality; gameMode?: boolean; audioOn?: boolean; frameRelay?: boolean }
  >();

  async function handleHostSignalFromClient(msg: any): Promise<void> {
    const peer = hostPeers.get(msg.sessionId);
    if (!peer) {
      const pending = pendingHostSettings.get(msg.sessionId) || {};
      if (msg.type === 'change-resolution') pending.maxResolution = msg.maxResolution || null;
      else if (msg.type === 'change-quality' && isQuality(msg.quality)) pending.quality = msg.quality;
      else if (msg.type === 'game-mode') pending.gameMode = !!msg.on;
      else if (msg.type === 'audio') pending.audioOn = !!msg.on;
      else if (msg.type === 'request-frame-relay') pending.frameRelay = true;
      else return;
      pendingHostSettings.set(msg.sessionId, pending);
      return;
    }

    if (msg.type === 'webrtc-answer' && peer.pc) {
      if (!isValidSdp(msg.sdp)) {
        console.error('[HostWebRTC] Received empty/invalid answer SDP:', msg.sdp);
        return;
      }
      try {
        const answerSdp = peer.ipv6Only ? filterIpv6Sdp(msg.sdp.sdp) : msg.sdp.sdp;
        peer.ipv6Bridge?.onRemoteSdp(answerSdp);
        await peer.pc.setRemoteDescription({
          type: msg.sdp.type,
          sdp: boostSdpVideoBitrate(answerSdp, peer.quality),
        });
      } catch (err) {
        console.error('[HostWebRTC] setRemoteDescription(answer) failed:', err);
        return;
      }
      peer.remoteDescSet = true;
      const pc = peer.pc;
      await Promise.all(peer.pendingIce.splice(0).map((candidate) => pc.addIceCandidate(candidate).catch(() => {})));
      await tuneSenderEncoding(peer);
      // A newer selection may have arrived while waiting for this answer.
      await renegotiateHostQuality(peer);
    } else if (msg.type === 'webrtc-ice' && peer.pc && msg.candidate) {
      if (peer.ipv6Only && !isDirectIpv6Candidate(msg.candidate.candidate || '')) return;
      peer.ipv6Bridge?.onRemoteCandidate(msg.candidate.candidate || '');
      if (!peer.remoteDescSet) {
        peer.pendingIce.push(msg.candidate);
      } else {
        try {
          await peer.pc.addIceCandidate(new RTCIceCandidate(msg.candidate));
        } catch {}
      }
    } else if (msg.type === 'frame-ack') {
      peer.relayInFlight = Math.max(0, peer.relayInFlight - 1);
      peer.relayLastAckAt = performance.now();
    } else if (msg.type === 'request-frame-relay') {
      startHostFrameRelay(peer);
    } else if (msg.type === 'switch-display' && msg.sourceId) {
      try {
        await replaceHostCapture(peer, msg.sourceId);
        peer.activeDisplayId = String(msg.displayId || '');
        peer.sharpLevel = 0; // judged again from full size
        // The new display may have a different capture size: recompute the downscale
        await tuneSenderEncoding(peer);
      } catch (err) {
        console.error('[HostWebRTC] Error switching display:', err);
      }
    } else if (msg.type === 'change-quality' && isQuality(msg.quality)) {
      const previous = peer.quality;
      peer.quality = msg.quality;
      try {
        // 120 FPS needs the screen captured at 120 (and back to 60 to save CPU)
        if (captureKey(previous) !== captureKey(peer.quality) && peer.sourceId) await replaceHostCapture(peer, peer.sourceId);
      } catch (err) {
        console.error('[HostWebRTC] Could not capture again for the new quality:', err);
      }
      const track = peer.stream?.getVideoTracks()[0];
      if (track) {
        applyContentHint(track, peer.quality, peer.gameMode);
      }
      peer.sharpLevel = 0;
      await tuneSenderEncoding(peer);
      await renegotiateHostQuality(peer);
    } else if (msg.type === 'game-mode') {
      peer.gameMode = !!msg.on;
      const track = peer.stream?.getVideoTracks()[0];
      if (track) applyContentHint(track, peer.quality, peer.gameMode);
      peer.sharpLevel = 0; // game mode has its own bitrate: try full size again
      reportHostGameMode();
      await tuneSenderEncoding(peer);
      console.log(`[HostWebRTC] ${msg.sessionId} game mode ${peer.gameMode ? 'on' : 'off'}`);
    } else if (msg.type === 'audio') {
      peer.audioOn = !!msg.on; // the viewer's 🔊: nothing is sent while it's off
      await syncHostAudio(peer);
    } else if (msg.type === 'change-resolution') {
      peer.maxResolution = msg.maxResolution || null;
      peer.relayLastDataUrl = '';
      peer.sharpLevel = 0;
      await tuneSenderEncoding(peer);
    }
  }

  function cleanupHostSession(sessionId: string): void {
    startingHostSessions.get(sessionId)?.abort();
    startingHostSessions.delete(sessionId);
    const peer = hostPeers.get(sessionId);
    if (!peer) return;
    stopHostFrameRelay(peer);
    if (peer.statsTimer) {
      clearInterval(peer.statsTimer);
      peer.statsTimer = null;
    }
    swiftdesk.releaseUdpMappings(`host:${sessionId}`);
    peer.ipv6Bridge?.dispose();
    peer.ipv6Bridge = null;
    if (peer.stream) {
      peer.stream.getTracks().forEach((t) => t.stop());
    }
    peer.audioTrack?.stop();
    try {
      peer.pc?.close();
    } catch {}
    hostPeers.delete(sessionId);
    reportHostGameMode();
  }

  /** Main process: is anyone playing (it pauses the host's Vietnamese input method meanwhile)? */
  function reportHostGameMode(): void {
    swiftdesk.setHostGameMode([...hostPeers.values()].some((p) => p.gameMode));
  }

  // ============================================================================
  // PART 2: CLIENT VIEWER ENGINE (Cloud ID Over Internet & Direct IP)
  // ============================================================================

  function generateUuid(): string {
    return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
      const r = (Math.random() * 16) | 0;
      const v = c === 'x' ? r : (r & 0x3) | 0x8;
      return v.toString(16);
    });
  }

  // --- Auto-reconnect ---
  // The host app restarting (e.g. the macOS login-window instance handing over to the user's own
  // instance right after a remote login), a host crash or a network drop must not leave the viewer
  // frozen on the last frame: keep retrying the last target for a while.
  const RECONNECT_WINDOW_MS = 120_000;
  const HOST_SILENCE_TIMEOUT_MS = 10_000;
  let lastConnect: ((isRetry: boolean) => void) | null = null;
  let reconnectUntil = 0;
  let reconnectTimer: number | null = null;
  let sessionEstablished = false;
  let lastHostActivityAt = 0;

  function isReconnecting(): boolean {
    return reconnectUntil > Date.now();
  }

  function cancelReconnect(): void {
    reconnectUntil = 0;
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
  }

  function showReconnectingOverlay(text: string): void {
    elViewerOverlay.classList.remove('hidden');
    elViewerLoading.classList.remove('hidden');
    elViewerLoadingText.textContent = text;
  }

  function startReconnect(reason: string): void {
    if (!lastConnect || isReconnecting()) return;
    console.log(`[ClientViewer] Connection lost (${reason}), reconnecting`);
    disconnectClientViewer(false);
    reconnectUntil = Date.now() + RECONNECT_WINDOW_MS;
    showReconnectingOverlay(`${reason} — đang tự kết nối lại...`);
    scheduleReconnect(1500);
  }

  function scheduleReconnect(delayMs: number): void {
    if (reconnectTimer) clearTimeout(reconnectTimer);
    if (!isReconnecting() || !lastConnect) {
      cancelReconnect();
      disconnectClientViewer(false);
      elConnectStatusMsg.textContent = 'Không thể kết nối lại với máy đích. Hãy thử kết nối lại sau.';
      showToast('Không thể kết nối lại với máy đích', 'error');
      return;
    }
    const retry = lastConnect;
    reconnectTimer = window.setTimeout(() => {
      reconnectTimer = null;
      retry(true);
    }, delayMs);
  }

  function noteHostActivity(): void {
    lastHostActivityAt = Date.now();
  }

  function selectedConnectionPath(): ConnectionPath {
    return elConnectViaRelay.checked ? 'relay' : 'p2p';
  }

  function connectViaCloudId(
    options: {
      targetDeviceId: string;
      password?: string;
      trustToken?: string;
    },
    path = selectedConnectionPath(),
    isRetry = false
  ): void {
    if (!isRetry) cancelReconnect(); // a user-initiated connect replaces any pending retry
    disconnectClientViewer(false);
    lastConnect = (retry) => connectViaCloudId(options, path, retry);
    if (isRetry) showReconnectingOverlay('Đang kết nối lại với máy đích...');

    const formattedId = formatDeviceIdDisplay(options.targetDeviceId);
    clientTransport = 'cloud';
    clientConnectionPath = path;
    clientTargetDeviceId = formattedId;
    clientSessionId = generateUuid();
    clientQuality = (elRemoteQualitySelect.value as Quality) || 'ultra';
    activeRemoteTargetLabel = `ID: ${formattedId}`;
    activeRemoteIp = formattedId;
    activeRemotePort = 0;

    const existingSaved = currentConfig.savedDevices.find(
      (d) =>
        d.id === formattedId ||
        d.deviceId === formattedId ||
        d.ip === formattedId
    );
    const trustTokenToUse = options.trustToken || existingSaved?.trustToken || '';
    const passwordToUse = options.password || existingSaved?.savedPassword || '';
    clientUsedPassword = passwordToUse;

    elConnectStatusMsg.textContent = `Đang kết nối tới Mã ID ${formattedId}...`;
    elBtnConnectNow.disabled = true;

    swiftdesk.startClientCloudSession(clientSessionId);

    if (clientConnectTimer) clearTimeout(clientConnectTimer);
    clientConnectTimer = window.setTimeout(() => {
      elBtnConnectNow.disabled = false;
      swiftdesk.stopClientCloudSession(clientTargetDeviceId, clientSessionId);
      if (isReconnecting()) {
        // Host still restarting (e.g. user session starting after login): keep trying
        scheduleReconnect(1500);
        return;
      }
      elConnectStatusMsg.textContent = `Không tìm thấy thiết bị ${formattedId}. Hãy chắc chắn máy đích đang mở FalconDesk.`;
      showToast(`Thiết bị ${formattedId} hiện không phản hồi`, 'error');
    }, isRetry ? 4000 : 7500); // retries poll faster so the session resumes soon after the host is back

    const authRequest = {
      type: 'auth-request',
      sessionId: clientSessionId,
      controllerId: currentConfig.deviceId,
      controllerName: currentConfig.deviceName,
      platform: currentPlatform,
      password: passwordToUse,
      trustToken: trustTokenToUse,
      quality: clientQuality,
      connectionPath: path,
      // This viewer plays the host's sound. Said here, not only in client-webrtc-ready: over the broker
      // that one can arrive after the host has already started the stream (without sound)
      audio: path !== 'relay',
      audioOn: viewerAudioOn(),
    };
    void getViewerDisplay().then((viewerDisplay) => {
      if (clientTransport !== 'cloud' || clientSessionId !== authRequest.sessionId) return;
      swiftdesk.sendClientCloudMessage(formattedId, { ...authRequest, viewerDisplay });
    });
  }

  /** The screen this window is on (physical px, Hz): a Mac host can stream a screen shaped just like it. */
  async function getViewerDisplay(): Promise<unknown> {
    try {
      return await swiftdesk.getViewerDisplay();
    } catch {
      return null;
    }
  }

  function connectViaDirectIp(
    options: {
      ip: string;
      port: number;
      password?: string;
      trustToken?: string;
    },
    path = selectedConnectionPath(),
    isRetry = false
  ): void {
    if (!isRetry) cancelReconnect();
    disconnectClientViewer(false);
    lastConnect = (retry) => connectViaDirectIp(options, path, retry);
    if (isRetry) showReconnectingOverlay('Đang kết nối lại với máy đích...');

    const { ip, port } = options;
    clientTransport = 'ws';
    clientConnectionPath = path;
    clientQuality = (elRemoteQualitySelect.value as Quality) || 'ultra';
    activeRemoteIp = ip;
    activeRemotePort = port;
    activeRemoteTargetLabel = `${ip}:${port}`;

    const existingSaved = currentConfig.savedDevices.find(
      (d) => d.ip === ip && d.port === port
    );
    const trustTokenToUse = options.trustToken || existingSaved?.trustToken || '';
    const passwordToUse = options.password || existingSaved?.savedPassword || '';
    clientUsedPassword = passwordToUse;

    elConnectStatusMsg.textContent = `Đang kết nối tới ${ip}:${port}...`;
    elBtnConnectNow.disabled = true;

    const ws = new WebSocket(`ws://${ip}:${port}`);
    clientWs = ws;

    if (clientConnectTimer) clearTimeout(clientConnectTimer);
    clientConnectTimer = window.setTimeout(() => {
      if (ws.readyState !== WebSocket.OPEN) {
        const retrying = isReconnecting();
        ws.close(); // onclose schedules the next attempt while reconnecting
        elBtnConnectNow.disabled = false;
        if (retrying) return;
        elConnectStatusMsg.textContent = `Không thể kết nối tới ${ip}:${port}. Bạn có thể nhập Mã ID 9 số của máy đích.`;
        showToast(`Không phản hồi từ ${ip}:${port}`, 'error');
      }
    }, 6000);

    ws.onopen = async () => {
      if (clientConnectTimer) clearTimeout(clientConnectTimer);
      elConnectStatusMsg.textContent = 'Đang xác thực bảo mật...';
      const viewerDisplay = await getViewerDisplay();
      if (ws.readyState !== WebSocket.OPEN) return;
      ws.send(
        JSON.stringify({
          type: 'auth-request',
          controllerId: currentConfig.deviceId,
          controllerName: currentConfig.deviceName,
          platform: currentPlatform,
          password: passwordToUse,
          trustToken: trustTokenToUse,
          quality: clientQuality,
          connectionPath: path,
          viewerDisplay,
          audio: path !== 'relay', // see connectViaCloudId
          audioOn: viewerAudioOn(),
        })
      );
    };

    ws.onmessage = async (event) => {
      if (ws !== clientWs) return;
      try {
        const msg = JSON.parse(event.data);
        await handleClientSignalingMessage(msg);
      } catch (err) {
        console.error('[ClientViewer] WS Message error:', err);
      }
    };

    ws.onclose = () => {
      if (clientConnectTimer) clearTimeout(clientConnectTimer);
      elBtnConnectNow.disabled = false;
      if (ws !== clientWs) return; // closed on purpose / superseded by a newer attempt
      if (sessionEstablished) {
        startReconnect('Mất kết nối tới máy đích');
        return;
      }
      if (isReconnecting()) {
        scheduleReconnect(2500);
        return;
      }
      if (!elViewerOverlay.classList.contains('hidden') && clientTransport === 'ws') {
        showToast('Phiên điều khiển từ xa đã kết thúc', 'info');
        disconnectClientViewer(false);
      }
    };

    ws.onerror = () => {
      if (clientConnectTimer) clearTimeout(clientConnectTimer);
      elBtnConnectNow.disabled = false;
    };
  }

  async function handleClientSignalingMessage(msg: any): Promise<void> {
    if (clientConnectTimer) {
      clearTimeout(clientConnectTimer);
      clientConnectTimer = null;
    }

    if (msg.type === 'host-diag') {
      noteHostActivity();
      lastHostDiag = msg;
      noteHostInputState(msg.input);
      noteHostInputStall(msg.input);
      noteHostImePaused(msg.input);
      return;
    }

    if (msg.type === 'clipboard-update') {
      noteHostActivity();
      applyRemoteClipboard(msg.text);
      return;
    }

    if (msg.type === 'pong' && msg.ts) {
      noteHostActivity();
      currentPingMs = Math.max(1, Date.now() - msg.ts);
      elStatPing.textContent = `${currentPingMs} ms`;
      return;
    }

    if (msg.type === 'video-frame' && msg.dataUrl) {
      noteHostActivity();
      sendClientSignaling({ type: 'frame-ack', frameId: msg.frameId });
      if (!clientHasWebRtcVideo) {
        if (!elViewerLoading.classList.contains('hidden')) {
          setStatPath('Relay', 'relay');
          elViewerStage.focus();
        }
        elViewerLoading.classList.add('hidden');
        elRemoteVideo.classList.add('hidden');
        elRemoteCanvas.classList.remove('hidden');

        const session = clientWs ?? clientSessionId;
        const img = new Image();
        img.onload = () => {
          if (session !== (clientWs ?? clientSessionId) || clientHasWebRtcVideo || elRemoteCanvas.classList.contains('hidden')) return;
          if (elRemoteCanvas.width !== img.width || elRemoteCanvas.height !== img.height) {
            elRemoteCanvas.width = img.width;
            elRemoteCanvas.height = img.height;
          }
          const resolution = `${img.width}x${img.height}`;
          if (elStatRes.textContent !== resolution) {
            elStatRes.textContent = resolution;
            applyVideoLayout();
          }
          const ctx = elRemoteCanvas.getContext('2d');
          if (ctx) {
            ctx.drawImage(img, 0, 0);
          }
        };
        img.src = msg.dataUrl;
        relayFramesCount++;
      }
      return;
    }

    if (msg.type === 'host-preparing') {
      // A Mac host is making a virtual screen shaped like this one (a few seconds). It always answers
      // within ~12 s; should it never, give the Connect button back.
      elConnectStatusMsg.textContent = 'Máy đích đang tạo màn hình ảo khớp với màn hình của bạn...';
      clientConnectTimer = window.setTimeout(() => {
        clientConnectTimer = null;
        elBtnConnectNow.disabled = false;
        elConnectStatusMsg.textContent = 'Máy đích chưa hoàn tất kết nối. Hãy thử kết nối lại.';
      }, 20_000);
      return;
    }

    if (msg.type === 'auth-failed') {
      cancelReconnect();
      elBtnConnectNow.disabled = false;
      elConnectStatusMsg.textContent = msg.message || 'Xác thực thất bại';
      showToast(msg.message || 'Sai mật khẩu máy đích', 'error');

      if (msg.reason === 'TOKEN_EXPIRED_OR_INVALID') {
        elRemoteIpInput.value =
          clientTransport === 'cloud'
            ? clientTargetDeviceId
            : `${activeRemoteIp}:${activeRemotePort}`;
        elRemotePassInput.focus();
      }
      disconnectClientViewer(true);
      return;
    }

    if (msg.type === 'auth-success') {
      if (isReconnecting()) showToast('Đã kết nối lại với máy đích', 'success');
      cancelReconnect();
      sessionEstablished = true;
      clientHostPathConfirmed = msg.connectionPath === clientConnectionPath;
      noteHostActivity();
      // New session: push the current clipboard once the channels are up
      lastClipboardSent = '';
      lastClipboardToken = null;
      hostInputBlockedBy = null;
      hostInputStallAt = [];
      hostInputStallWarned = false;
      hostImePaused = '';
      remoteAudioState = '';
      renderAudioButton();
      window.setTimeout(() => syncClipboardToRemote(), 1500);
      elBtnConnectNow.disabled = false;
      elConnectStatusMsg.textContent = '';

      const hostInfo = msg.hostInfo || {};

      openViewerOverlay(hostInfo, msg.displays || [], clientQuality);
      // Before client-webrtc-ready, so the host applies it from the very first frame
      sendResolutionToHost();
      if (clientConnectionPath !== 'relay') {
        if (!clientPc) setupClientWebRTC();
        // audio: this viewer plays the host's sound (an older one would show it as the picture)
        sendClientSignaling({ type: 'client-webrtc-ready', audio: true, audioOn: viewerAudioOn() });
      }

      // Save device asynchronously in background
      const isCloud = clientTransport === 'cloud';
      const savedId = isCloud
        ? hostInfo.deviceId || clientTargetDeviceId
        : hostInfo.deviceId || `${activeRemoteIp}:${activeRemotePort}`;

      swiftdesk
        .upsertSavedDevice({
          id: savedId,
          deviceId: hostInfo.deviceId || (isCloud ? clientTargetDeviceId : undefined),
          name: hostInfo.deviceName || activeRemoteIp,
          ip: isCloud ? hostInfo.deviceId || clientTargetDeviceId : activeRemoteIp,
          port: isCloud ? hostInfo.port || 9876 : activeRemotePort,
          connectionMode: isCloud ? 'cloud-id' : 'direct-ip',
          platform: hostInfo.platform || 'unknown',
          trustToken: msg.trustToken || '',
          savedPassword: clientUsedPassword || undefined,
          online: true,
        })
        .then((updatedSaved: SavedDevice[]) => {
          currentConfig.savedDevices = updatedSaved;
          renderSavedDevices(updatedSaved);
        });
      return;
    }

    if (msg.type === 'webrtc-offer') {
      if (clientConnectionPath === 'relay') {
        // Older hosts still send an offer. Their capture is now ready to serve a relay request.
        requestFrameRelayNow();
        return;
      }
      if (!isValidSdp(msg.sdp)) {
        console.error('[ClientViewer] Received empty/invalid offer SDP:', msg.sdp);
        return;
      }
      if (!clientPc) {
        setupClientWebRTC();
      }
      const pc = clientPc!;
      if (msg.displayId) {
        activeRemoteDisplayId = String(msg.displayId);
      }
      try {
        const isInitialOffer = !clientRemoteDescSet;
        const ipv6Only = clientConnectionPath === 'p2p-ipv6';
        const rawOfferSdp = String(msg.sdp.sdp || '');
        const remoteSdp = ipv6Only ? filterIpv6Sdp(rawOfferSdp) : rawOfferSdp;
        clientIpv6Bridge?.onRemoteSdp(remoteSdp);
        await pc.setRemoteDescription({ type: msg.sdp.type, sdp: remoteSdp });
        if (pc !== clientPc) return;
        clientRemoteDescSet = true;
        clientRemoteIce.sdp = remoteSdp.split(/\r?\n/).filter((line: string) => line.startsWith('a=candidate:')).length;

        // Flush any ICE candidates that arrived before setRemoteDescription
        await Promise.all(clientPendingIce.splice(0).map((candidate) => addViewerIceCandidate(pc, candidate)));

        const answer = await pc.createAnswer();
        await pc.setLocalDescription({ type: 'answer', sdp: stereoOpusSdp(answer.sdp || '') });
        const sendViewerIce = (candidate: RTCIceCandidateInit) => {
          if (pc === clientPc) sendClientSignaling({ type: 'webrtc-ice', candidate });
        };
        const sdp = isInitialOffer
          ? await collectInitialSdp(pc, ipv6Only, sendViewerIce)
          : toPlainSdp(pc.localDescription, ipv6Only);
        if (pc !== clientPc) return;
        sendClientSignaling({ type: 'webrtc-answer', sdp });
        if (isInitialOffer) void clientIpv6Bridge?.activateIfNeeded();
      } catch (err) {
        if (pc !== clientPc) return;
        console.error('[ClientViewer] WebRTC offer/answer failed:', err);
        requestFrameRelayNow();
      }
    } else if (msg.type === 'stream-error') {
      // The host couldn't start the picture (e.g. a Mac that lost its Screen Recording permission)
      const error = String(msg.error || '').slice(0, 200);
      console.warn(`[ClientViewer] Host could not start the stream (${msg.step || '?'}): ${error}`);
      if (!clientHasWebRtcVideo && msg.step === 'screen capture') {
        elViewerLoadingText.textContent =
          activeRemotePlatform === 'darwin'
            ? 'Máy Mac không chụp được màn hình. Trên Mac: Cài đặt hệ thống → Quyền riêng tư & Bảo mật → ' +
              'Ghi màn hình & âm thanh hệ thống, tắt rồi bật lại FalconDesk (hoặc xoá bằng nút − rồi thêm lại), ' +
              `sau đó mở lại FalconDesk. (${error})`
            : `Máy đích không chụp được màn hình: ${error}`;
      } else if (!clientHasWebRtcVideo) {
        elViewerLoadingText.textContent = `Máy đích không mở được đường truyền: ${error}`;
      }
    } else if (msg.type === 'audio-state') {
      const was = remoteAudioState;
      remoteAudioState = String(msg.state || '');
      renderAudioButton();
      if (remoteAudioState === 'off' && was === 'on') showToast(audioUnavailableReason(), 'info');
    } else if (msg.type === 'webrtc-ice' && msg.candidate) {
      if (clientConnectionPath === 'relay') return;
      if (clientConnectionPath === 'p2p-ipv6' && !isDirectIpv6Candidate(msg.candidate.candidate || '')) return;
      clientIpv6Bridge?.onRemoteCandidate(msg.candidate.candidate || '');
      clientRemoteIce.trickled++;
      if (!clientPc || !clientRemoteDescSet) {
        clientPendingIce.push(msg.candidate);
      } else {
        await addViewerIceCandidate(clientPc, msg.candidate);
      }
    } else if (msg.type === 'session-closed') {
      if (msg.reconnect && sessionEstablished) {
        startReconnect('Máy đích đang khởi động lại FalconDesk');
        return;
      }
      showToast(msg.reason || 'Máy chủ đã đóng kết nối', 'info');
      cancelReconnect();
      disconnectClientViewer(false);
    }
  }

  async function addViewerIceCandidate(pc: RTCPeerConnection, candidate: RTCIceCandidateInit): Promise<void> {
    try {
      await pc.addIceCandidate(candidate);
    } catch {
      if (pc === clientPc) clientRemoteIce.rejected++;
    }
  }

  function bindClientDataChannel(ch: RTCDataChannel): void {
    if (ch.label === 'input-fast') {
      clientFastChannel = ch;
    } else if (ch.label === 'input-reliable') {
      clientReliableChannel = ch;
    }
    ch.onmessage = (ev) => {
      try {
        const data = JSON.parse(ev.data);
        if (data.type === 'dc-pong' && data.ts) {
          noteHostActivity();
          lastPongAt = Date.now();
          currentPingMs = Math.max(1, Date.now() - data.ts);
          elStatPing.textContent = `${currentPingMs} ms`;
        } else if (data.type === 'clipboard-update') {
          applyRemoteClipboard(data.text);
        } else if (data.type === 'host-stats') {
          const srcChanged =
            data.srcWidth !== lastHostStats?.srcWidth || data.srcHeight !== lastHostStats?.srcHeight;
          lastHostStats = data;
          noteHostInputState(data.input);
          noteHostInputStall(data.input);
          noteHostImePaused(data.input);
          lastHostStatsAt = Date.now();
          if (srcChanged) renderResolutionSelect(); // "Gốc" label shows the real capture size
        }
      } catch {}
    };
  }

  function setupClientWebRTC(): void {
    const pc = new RTCPeerConnection(RTC_CONFIG);
    clientPc = pc;
    clientNatOwner = `viewer:${clientSessionId || generateUuid()}`;
    const sendViewerIce = (candidate: RTCIceCandidateInit) => {
      if (pc === clientPc) sendClientSignaling({ type: 'webrtc-ice', candidate });
    };
    clientIpv6Bridge?.dispose();
    clientIpv6Bridge = createIpv6BridgeController(clientNatOwner, pc, sendViewerIce);

    pc.onicecandidate = ({ candidate }) => {
      if (!candidate || pc !== clientPc) return;
      clientIpv6Bridge?.onLocalCandidate(candidate);
      if (clientConnectionPath !== 'p2p-ipv6') {
        void advertiseUpnpCandidate(clientNatOwner, candidate, sendViewerIce);
      }
    };

    // Receive DataChannels created by Host
    pc.ondatachannel = (ev) => {
      bindClientDataChannel(ev.channel);
    };

    pc.onconnectionstatechange = () => {
      if (pc !== clientPc) return;
      console.log(`[ClientViewer] WebRTC connection state: ${pc.connectionState}`);
      if (pc.connectionState === 'failed') {
        // P2P impossible (e.g. symmetric NAT without TURN) or dropped: switch to frame relay now
        clientHasWebRtcVideo = false;
        requestFrameRelayNow();
      }
    };

    pc.ontrack = (ev) => {
      if (pc !== clientPc) return;
      const receiver = ev.receiver as any;
      if (receiver) {
        if ('playoutDelayHint' in receiver) receiver.playoutDelayHint = 0;
        if ('jitterBufferTarget' in receiver) receiver.jitterBufferTarget = 0;
        if (ev.track.kind === 'video') clientVideoReceiver = ev.receiver;
      }
      if (ev.track.kind === 'audio') {
        // Its own stream (no lip sync holding the picture back), played by the hidden <audio>
        elRemoteAudio.srcObject = ev.streams?.[0] ?? new MediaStream([ev.track]);
        renderAudioButton();
        elRemoteAudio.play().catch(() => {});
        return;
      }

      if (ev.streams && ev.streams[0]) {
        elRemoteVideo.onloadeddata = () => {
          if (pc !== clientPc) return;
          clientHasWebRtcVideo = true;
          if (clientWebRtcFallbackTimer) {
            clearTimeout(clientWebRtcFallbackTimer);
            clientWebRtcFallbackTimer = null;
          }
          elRemoteCanvas.classList.add('hidden');
          elRemoteVideo.classList.remove('hidden');
          elViewerLoading.classList.add('hidden');
          elViewerStage.focus();
          if (elRemoteVideo.videoWidth && elRemoteVideo.videoHeight) {
            elStatRes.textContent = `${elRemoteVideo.videoWidth}x${elRemoteVideo.videoHeight}`;
          }
          applyVideoLayout();
        };
        elRemoteVideo.srcObject = ev.streams[0];
        elRemoteVideo.play().catch(() => {});
      }
    };

    // Leave time for ICE checks, including the host's capture and signaling over MQTT.
    if (clientWebRtcFallbackTimer) clearTimeout(clientWebRtcFallbackTimer);
    clientWebRtcFallbackTimer = window.setTimeout(() => {
      clientWebRtcFallbackTimer = null;
      if (!clientHasWebRtcVideo) {
        requestFrameRelayNow();
      }
    }, 16000);
  }

  function describeRemoteIceSignaling(): string {
    const { sdp, trickled, rejected } = clientRemoteIce;
    return `signaling[sdp6=${sdp} trickle6=${trickled} rejected=${rejected} host-mode=${clientHostPathConfirmed ? 'confirmed' : 'unconfirmed'}]`;
  }

  function requestFrameRelayNow(): void {
    if (clientWebRtcFallbackTimer) {
      clearTimeout(clientWebRtcFallbackTimer);
      clientWebRtcFallbackTimer = null;
    }
    if (!elViewerOverlay.classList.contains('hidden')) {
      if (clientConnectionPath !== 'relay' && clientPc && !elViewerLoading.classList.contains('hidden')) {
        elViewerLoadingText.textContent = 'Đang chuyển sang Relay...';
        const pc = clientPc;
        void pc.getStats().then((reports) => {
          if (pc !== clientPc) return;
          const stats = new Map<string, any>();
          reports.forEach((report) => stats.set(report.id, report));
          const host = lastHostDiag?.localCands || 'unknown';
          console.log(
            `[ClientViewer] P2P fallback: ice=${pc.iceConnectionState} ` +
            `local[${summarizeCandidates(stats, 'local-candidate')}] ` +
            `remote[${summarizeCandidates(stats, 'remote-candidate')}] host[${host}] ${describeRemoteIceSignaling()}`
          );
        }).catch(() => {});
      }
      sendClientSignaling({ type: 'request-frame-relay' });
    }
  }

  function openViewerOverlay(
    hostInfo: any,
    displays: DisplaySourceInfo[],
    quality: Quality
  ): void {
    elViewerHostName.textContent = hostInfo.deviceName || activeRemoteTargetLabel;
    elViewerHostIp.textContent = activeRemoteTargetLabel;
    // The name is truncated on narrow windows: keep the full name + ID one hover away
    elViewerHostName.parentElement!.title = `${hostInfo.deviceName || ''} — ${activeRemoteTargetLabel}`;
    document.getElementById('viewer-titlebar-host')!.textContent = hostInfo.deviceName || '';
    activeRemotePlatform = String(hostInfo.platform || '');
    renderCtrlCmdToggle();
    renderCaptureToggle();
    renderGameModeAvailability();
    renderGameSensitivity();
    applyCursorMode();
    elViewerQualitySelect.value = quality;
    elViewerLoadingText.textContent = clientConnectionPath === 'relay'
      ? 'Đang kết nối qua Relay...'
      : 'Đang thiết lập đường truyền P2P (IPv6 + IPv4)...';
    elViewerLoading.classList.remove('hidden');
    elViewerOverlay.classList.remove('hidden');
    pushCaptureState(); // after the overlay is shown, so overlayOpen is reported true
    elStatFps.textContent = '-- FPS';
    elStatPing.textContent = '-- ms';
    elStatRes.textContent = '--';
    if (clientConnectionPath === 'relay') setStatPath('Relay', 'relay');
    else setStatPath('--', '');
    elViewerStats.classList.remove('limited');
    lastDiagnostics = '';
    closeToolbarPopups();

    activeRemoteDisplays = displays || [];
    elViewerDisplaySelect.innerHTML = '';
    activeRemoteDisplays.forEach((d, idx) => {
      const opt = document.createElement('option');
      opt.value = JSON.stringify({ sourceId: d.id, displayId: d.displayId });
      // Size first: it stays readable when the select is truncated on narrow windows
      opt.textContent =
        activeRemoteDisplays.length > 1
          ? `${d.width}×${d.height} · Màn hình ${idx + 1}${d.isPrimary ? ' (chính)' : ''}`
          : `${d.width}×${d.height}`;
      opt.title = d.name;
      if (d.isPrimary || idx === 0) {
        opt.selected = true;
        activeRemoteDisplayId = d.displayId;
      }
      elViewerDisplaySelect.appendChild(opt);
    });
    renderResolutionSelect();

    if (clientPingTimer) clearInterval(clientPingTimer);
    clientPingTimer = window.setInterval(() => {
      // Measure real P2P latency over WebRTC DataChannel when open!
      if (clientReliableChannel && clientReliableChannel.readyState === 'open') {
        clientReliableChannel.send(JSON.stringify({ type: 'dc-ping', ts: Date.now() }));
      } else {
        sendClientSignaling({ type: 'ping', ts: Date.now() });
      }
    }, 1500);

    if (clientStatsTimer) clearInterval(clientStatsTimer);
    lastFramesDecoded = 0;
    relayFramesCount = 0;
    lastStatsTime = performance.now();
    viewerSessionStartedAt = Date.now();
    lastPongAt = viewerSessionStartedAt;
    lastHostStatsAt = viewerSessionStartedAt;
    lastBytesReceived = 0;
    lastFramesReceived = 0;
    inputsSentSinceSample = 0;

    clientStatsTimer = window.setInterval(async () => {
      // No pong / frame from the host for a while: it vanished (killed, crashed, network gone)
      if (sessionEstablished && Date.now() - lastHostActivityAt > HOST_SILENCE_TIMEOUT_MS) {
        startReconnect('Mất tín hiệu từ máy đích');
        return;
      }
      const reports = new Map<string, any>();
      if (clientPc) {
        try {
          (await clientPc.getStats()).forEach((r: any) => reports.set(r.id, r));
        } catch {}
      }
      const iceSummary =
        `ice=${clientPc?.iceConnectionState || 'none'} ` +
        `local[${summarizeCandidates(reports, 'local-candidate')}] ` +
        `remote[${summarizeCandidates(reports, 'remote-candidate')}]`;

      if (!clientHasWebRtcVideo) {
        if (relayFramesCount > 0) {
          elStatFps.textContent = `${relayFramesCount} FPS`;
          setStatPath('Relay', 'relay');
        }
        const hd = lastHostDiag;
        lastDiagnostics =
          `path=Relay (${clientConnectionPath === 'relay' ? 'selected' : 'P2P fallback'}) ` +
          `fps=${relayFramesCount} ping=${currentPingMs}ms | ${iceSummary} | ` +
          (clientConnectionPath !== 'relay' ? `${describeRemoteIceSignaling()} | ` : '') +
          (hd
            ? `host: ice=${hd.ice} gathering=${hd.gathering} local[${hd.localCands}] ${formatInputDiagnostics(hd.input)}`
            : 'host: ?');
        relayFramesCount = 0;
        elViewerStats.title = `${lastDiagnostics}\n(Nhấn để sao chép thông tin chẩn đoán)`;
        return;
      }

      let pair: any = null;
      let inbound: any = null;
      for (const r of reports.values()) {
        if (r.type === 'transport' && r.selectedCandidatePairId) pair = reports.get(r.selectedCandidatePairId);
        if (r.type === 'inbound-rtp' && r.kind === 'video') inbound = r;
      }
      if (!pair) {
        pair = [...reports.values()].find((r) => r.type === 'candidate-pair' && r.nominated && r.state === 'succeeded');
      }
      if (!inbound) return;
      const pathLabel = describeIcePath(
        pair ? reports.get(pair.localCandidateId) : null,
        pair ? reports.get(pair.remoteCandidateId) : null
      );

      const now = performance.now();
      const elapsedSec = Math.max(0.1, (now - lastStatsTime) / 1000);
      const frames = inbound.framesDecoded || 0;
      const fps = Math.round((frames - lastFramesDecoded) / elapsedSec);
      lastFramesDecoded = frames;
      lastStatsTime = now;

      // ⚠ = the host's encoder is throttled by its CPU or by bandwidth, not by the network path
      elViewerStats.classList.toggle('limited', !!lastHostStats && lastHostStats.limit !== 'none');
      setStatPath(pathLabel, pathLabel === 'TURN' ? 'turn' : 'p2p');
      if (fps > 0 && fps <= 144) {
        noteHostActivity();
        elStatFps.textContent = `${fps} FPS`;
      }
      if (elRemoteVideo.videoWidth && elRemoteVideo.videoHeight) {
        elStatRes.textContent = `${elRemoteVideo.videoWidth}×${elRemoteVideo.videoHeight}`;
      }

      const h = lastHostStats;
      const hostBitrate = h?.quality
        ? `quality=${h.quality} cap=${h.bitrateCapKbps ?? '?'}kbps sent=${h.sentKbps ?? '?'}kbps `
        : '';
      const framesReceived = inbound.framesReceived || 0;
      const bytesReceived = inbound.bytesReceived || 0;
      const inputsSent = inputsSentSinceSample;
      const pongAgeMs = Date.now() - lastPongAt;
      const hostStatsAgeMs = Date.now() - lastHostStatsAt;

      // Network trouble over the last tick: packets lost on first delivery (a resend may still save them,
      // late) and freezes (Chromium: a frame gap > 3x the average, or > average + 150 ms)
      const lost = inbound.packetsLost || 0;
      const packets = inbound.packetsReceived || 0;
      const freezes = inbound.freezeCount || 0;
      const jbDelay = inbound.jitterBufferDelay || 0;
      const jbEmitted = inbound.jitterBufferEmittedCount || 0;
      const dLost = Math.max(0, lost - rxPrev.lost);
      const dPackets = Math.max(0, packets - rxPrev.packets);
      const dFreezes = Math.max(0, freezes - rxPrev.freezes);
      const lossPct = dLost + dPackets > 0 ? (dLost * 100) / (dLost + dPackets) : 0;
      // Time a frame waited in the jitter buffer (receive -> decode), averaged over the tick
      const jbMs =
        jbEmitted > rxPrev.jbEmitted ? Math.round(((jbDelay - rxPrev.jbDelay) * 1000) / (jbEmitted - rxPrev.jbEmitted)) : 0;
      rxPrev = { lost, packets, freezes, jbDelay, jbEmitted };
      const rttMs = Math.round((pair?.currentRoundTripTime || 0) * 1000) || currentPingMs;
      const smoothingBefore = smoothingMs;
      updateViewerSmoothing(dLost > 0 || dFreezes > 0, rttMs);

      // Logged right after connecting, then only when something looks wrong: controlling but no new
      // frames, a host that stopped answering (a pong comes from its renderer, stats also need its main),
      // or the stream froze / smoothing switched
      if (
        Date.now() - viewerSessionStartedAt < HEALTH_LOG_WINDOW_MS ||
        (inputsSent > 0 && fps === 0) ||
        pongAgeMs > 5000 ||
        hostStatsAgeMs > 5000 ||
        dFreezes > 0 ||
        smoothingMs !== smoothingBefore
      ) {
        console.log(
          `[ViewerHealth] decoded=${fps} recv=${framesReceived - lastFramesReceived} ` +
            `kbps=${Math.round(((bytesReceived - lastBytesReceived) * 8) / 1000 / elapsedSec)} ` +
            `dropped=${inbound.framesDropped || 0} freezes=${freezes} ` +
            `pli=${inbound.pliCount || 0} nack=${inbound.nackCount || 0} lost=${lost} loss=${lossPct.toFixed(1)}% ` +
            `jb=${jbMs}ms smooth=${smoothingMs || 'off'} rtt=${rttMs}ms ` +
            `ping=${currentPingMs}ms pongAge=${pongAgeMs}ms hostStatsAge=${hostStatsAgeMs}ms ` +
            `inputsSent=${inputsSent} fastBuffered=${clientFastChannel?.bufferedAmount ?? '?'} ` +
            `focus=${document.hasFocus() ? 1 : 0} ice=${clientPc?.iceConnectionState} | ` +
            (h
              ? `host: fps=${Math.round(h.fps)} ${h.width}x${h.height} limit=${h.limit} bwe=${h.bweKbps ?? '?'}kbps ` + hostBitrate +
                `capture=${h.captureFps ?? '?'}fps encode=${h.encodeMs ?? '?'}ms qp=${h.qp ?? '?'} ` +
                `coalesced=${h.coalesced ?? '?'} ${formatInputDiagnostics(h.input)}`
              : 'host: ?')
        );
      }
      lastFramesReceived = framesReceived;
      lastBytesReceived = bytesReceived;
      inputsSentSinceSample = 0;

      const codec = inbound.codecId ? reports.get(inbound.codecId)?.mimeType || '' : '';
      lastDiagnostics =
        `path=${pathLabel} fps=${fps} ping=${currentPingMs}ms ` +
        `rtt=${Math.round((pair?.currentRoundTripTime || 0) * 1000)}ms ` +
        `recv=${inbound.frameWidth || 0}x${inbound.frameHeight || 0} codec=${codec} ` +
        `decoder=${inbound.decoderImplementation || '?'} lost=${lost} loss=${lossPct.toFixed(1)}% ` +
        `nack=${inbound.nackCount || 0} pli=${inbound.pliCount || 0} ` +
        `freezes=${freezes}/${Math.round((inbound.totalFreezesDuration || 0) * 1000)}ms ` +
        `dropped=${inbound.framesDropped || 0} jb=${jbMs}ms smooth=${smoothingMs ? `${smoothingMs}ms` : 'off'} | ` +
        (h
          ? `host: ${h.fps}fps ${h.width}x${h.height} (src ${h.srcWidth || '?'}x${h.srcHeight || '?'}) ` +
            `capture=${h.captureFps ?? '?'}fps encode=${h.encodeMs ?? '?'}ms ` +
            `${h.codec} encoder=${h.encoder} limit=${h.limit} bwe=${h.bweKbps ?? '?'}kbps qp=${h.qp ?? '?'} ` + hostBitrate +
            `${formatInputDiagnostics(h.input)} | `
          : 'host: ? | ') +
        iceSummary;
      const smoothNote = smoothingMs
        ? `\nĐang làm mượt: hình trễ thêm ~${Math.max(10, smoothingMs - SMOOTH_ALREADY_SPENT_MS)} ms vì mạng mất gói / giật (tắt trong ⚙ Cài đặt)`
        : '';
      elViewerStats.title = `${lastDiagnostics}${smoothNote}\n(Nhấn để sao chép thông tin chẩn đoán)`;
    }, 1000);
  }

  function disconnectClientViewer(notifyRemote = true): void {
    // Must run while the channels are still open
    releaseHeldRemoteInputs();
    sessionEstablished = false;
    if (clientConnectTimer) {
      clearTimeout(clientConnectTimer);
      clientConnectTimer = null;
    }
    if (clientWebRtcFallbackTimer) {
      clearTimeout(clientWebRtcFallbackTimer);
      clientWebRtcFallbackTimer = null;
    }
    if (clientPingTimer) {
      clearInterval(clientPingTimer);
      clientPingTimer = null;
    }
    if (clientStatsTimer) {
      clearInterval(clientStatsTimer);
      clientStatsTimer = null;
    }
    if (mouseSettleTimer) {
      clearTimeout(mouseSettleTimer);
      mouseSettleTimer = null;
    }
    pendingMouseMove = null;
    if (clientFastChannel) {
      try {
        clientFastChannel.close();
      } catch {}
      clientFastChannel = null;
    }
    if (clientReliableChannel) {
      try {
        clientReliableChannel.close();
      } catch {}
      clientReliableChannel = null;
    }
    if (clientPc) {
      try {
        clientPc.close();
      } catch {}
      clientPc = null;
    }
    clientIpv6Bridge?.dispose();
    clientIpv6Bridge = null;
    if (clientNatOwner) {
      swiftdesk.releaseUdpMappings(clientNatOwner);
      clientNatOwner = '';
    }
    clientRemoteDescSet = false;
    clientHostPathConfirmed = false;
    clientRemoteIce = { sdp: 0, trickled: 0, rejected: 0 };
    clientPendingIce = [];
    clientHasWebRtcVideo = false;
    lastHostStats = null;
    lastHostDiag = null;
    clientVideoReceiver = null;
    smoothingMs = 0;
    smoothingTroubleAt = [];
    smoothingLastTroubleAt = 0;
    rxPrev = { lost: 0, packets: 0, freezes: 0, jbDelay: 0, jbEmitted: 0 };
    elViewerStats.classList.remove('smoothing');
    elRemoteVideo.classList.add('hidden');
    elRemoteCanvas.classList.add('hidden');
    if (clientWs) {
      try {
        clientWs.close();
      } catch {}
      clientWs = null;
    }
    if (clientTransport === 'cloud' && clientTargetDeviceId) {
      swiftdesk.stopClientCloudSession(
        notifyRemote ? clientTargetDeviceId : undefined,
        notifyRemote ? clientSessionId : undefined
      );
    }
    clientSessionId = '';
    elRemoteVideo.onloadeddata = null;
    elRemoteVideo.srcObject = null;
    elRemoteAudio.srcObject = null;
    remoteAudioState = '';
    elViewerOverlay.classList.add('hidden');
    setGameMode(false);
    pushCaptureState(); // overlay closed: stop capturing
    if (document.fullscreenElement) {
      document.exitFullscreen().catch(() => {});
    }
  }

  function sendClientSignaling(payload: Record<string, unknown>): void {
    if (clientTransport === 'ws') {
      if (clientWs && clientWs.readyState === WebSocket.OPEN) {
        clientWs.send(JSON.stringify(payload));
      }
    } else if (clientTransport === 'cloud' && clientTargetDeviceId && clientSessionId) {
      swiftdesk.sendClientCloudMessage(clientTargetDeviceId, {
        sessionId: clientSessionId,
        ...payload,
      });
    }
  }

  let pointerSeq = 0;

  function sendRemoteInput(event: Record<string, unknown>, isFastMove = false): void {
    event.displayId = activeRemoteDisplayId;
    if (event.type === 'mousemove' || event.type === 'mousedown' || event.type === 'mouseup') {
      // Monotonic sequence lets the host drop moves reordered by the unordered 'input-fast' channel
      event.seq = ++pointerSeq;
    }
    const packet = JSON.stringify({ type: 'input', event });
    inputsSentSinceSample++;

    if (isFastMove && clientFastChannel && clientFastChannel.readyState === 'open') {
      clientFastChannel.send(packet);
      return;
    }
    if (clientReliableChannel && clientReliableChannel.readyState === 'open') {
      clientReliableChannel.send(packet);
      return;
    }
    sendClientSignaling({ type: 'input', event });
  }

  // ============================================================================
  // PART 3: HIGH-PRECISION MOUSE & KEYBOARD CAPTURE ON VIEWER STAGE
  // ============================================================================

  function getNormalizedVideoCoords(clientX: number, clientY: number): { x: number; y: number } | null {
    const activeEl = !elRemoteCanvas.classList.contains('hidden') ? elRemoteCanvas : elRemoteVideo;
    const rect = activeEl.getBoundingClientRect();
    if (rect.width === 0 || rect.height === 0) return null;

    const vw =
      activeEl === elRemoteCanvas
        ? elRemoteCanvas.width || rect.width
        : elRemoteVideo.videoWidth || rect.width;
    const vh =
      activeEl === elRemoteCanvas
        ? elRemoteCanvas.height || rect.height
        : elRemoteVideo.videoHeight || rect.height;

    if (isOriginalScale) {
      const x = (clientX - rect.left) / rect.width;
      const y = (clientY - rect.top) / rect.height;
      return {
        x: Math.max(0, Math.min(1, x)),
        y: Math.max(0, Math.min(1, y)),
      };
    }

    const videoRatio = vw / vh;
    const boxRatio = rect.width / rect.height;

    let renderW = rect.width;
    let renderH = rect.height;
    let offsetX = 0;
    let offsetY = 0;

    if (boxRatio > videoRatio) {
      renderW = rect.height * videoRatio;
      offsetX = (rect.width - renderW) / 2;
    } else {
      renderH = rect.width / videoRatio;
      offsetY = (rect.height - renderH) / 2;
    }

    const relX = (clientX - (rect.left + offsetX)) / renderW;
    const relY = (clientY - (rect.top + offsetY)) / renderH;

    return {
      x: Math.max(0, Math.min(1, relX)),
      y: Math.max(0, Math.min(1, relY)),
    };
  }

  // Cloud relay (no DataChannel) is slow, so mouse moves are capped at ~30/s there
  const RELAY_MOUSE_INTERVAL_MS = 33;
  // Over P2P a move is sent as soon as it happens (~250/s cap), instead of waiting up to a frame
  const MOUSE_MIN_INTERVAL_MS = 4;
  // 'input-fast' may drop the last move, so the resting position is re-sent reliably once the mouse stops
  const MOUSE_SETTLE_DELAY_MS = 80;

  let pendingMouseMove: { x: number; y: number } | null = null;
  let mouseFlushScheduled = false;
  let lastMouseMoveSentAt = 0;
  let lastMouseCoords = { x: 0.5, y: 0.5 };
  let mouseSettleTimer: number | null = null;
  const stageButtonsDown = new Set<number>();

  function isInputChannelOpen(): boolean {
    return (
      clientFastChannel?.readyState === 'open' || clientReliableChannel?.readyState === 'open'
    );
  }

  function flushMouseMove(): void {
    mouseFlushScheduled = false;
    if (!pendingMouseMove) return;

    if (!isInputChannelOpen() && clientTransport === 'cloud') {
      const waitMs = RELAY_MOUSE_INTERVAL_MS - (performance.now() - lastMouseMoveSentAt);
      if (waitMs > 0) {
        // Throttled: schedule a trailing send instead of dropping the move, otherwise the
        // remote cursor stays behind wherever the last unthrottled move left it
        mouseFlushScheduled = true;
        window.setTimeout(flushMouseMove, waitMs);
        return;
      }
    }

    const coords = pendingMouseMove;
    pendingMouseMove = null;
    lastMouseMoveSentAt = performance.now();
    sendRemoteInput({ type: 'mousemove', x: coords.x, y: coords.y }, true);

    if (mouseSettleTimer) clearTimeout(mouseSettleTimer);
    mouseSettleTimer = window.setTimeout(() => {
      mouseSettleTimer = null;
      if (clientFastChannel?.readyState === 'open') {
        sendRemoteInput({ type: 'mousemove', x: coords.x, y: coords.y });
      }
    }, MOUSE_SETTLE_DELAY_MS);
  }

  // Mouse motion as the mouse reports it. 'mousemove' is aligned to display frames (one every 16.7 ms on
  // a 60 Hz screen); 'pointerrawupdate' arrives at the mouse's own report rate, so motion leaves up to a
  // frame earlier. Once raw updates are seen, the trusted mousemove that follows carries nothing new.
  const RAW_POINTER_EVENTS = 'onpointerrawupdate' in window;
  let rawPointerSeen = false;

  function isDuplicateMove(e: MouseEvent): boolean {
    if (e.type === 'pointerrawupdate') {
      rawPointerSeen = true;
      return false;
    }
    return e.isTrusted && rawPointerSeen;
  }

  function listenMouseMotion(target: Window | Document, handler: (e: MouseEvent) => void): void {
    target.addEventListener('mousemove', handler as EventListener);
    if (RAW_POINTER_EVENTS) target.addEventListener('pointerrawupdate', handler as EventListener);
  }

  listenMouseMotion(window, (e) => {
    if (isDuplicateMove(e)) return;
    if (elViewerOverlay.classList.contains('hidden')) return;
    if (document.pointerLockElement) return; // game mode: relative motion only (see onGameMouseMove)
    // Outside the stage, keep tracking only while dragging with a button pressed on the stage
    if (!elViewerStage.contains(e.target as Node) && stageButtonsDown.size === 0) return;
    const coords = getNormalizedVideoCoords(e.clientX, e.clientY);
    if (!coords) return;
    lastMouseCoords = coords;
    pendingMouseMove = coords;
    if (mouseFlushScheduled) return; // a trailing send already carries the latest position
    const waitMs = MOUSE_MIN_INTERVAL_MS - (performance.now() - lastMouseMoveSentAt);
    if (waitMs <= 0) {
      flushMouseMove();
    } else {
      mouseFlushScheduled = true;
      window.setTimeout(flushMouseMove, waitMs);
    }
  });

  function mapMouseButton(btn: number): 'left' | 'middle' | 'right' {
    if (btn === 1) return 'middle';
    if (btn === 2) return 'right';
    return 'left';
  }

  elViewerStage.addEventListener('mousedown', (e) => {
    e.preventDefault();
    elViewerStage.focus();
    if (gameMode && !isGamePointerLocked()) {
      // This click only grabs the mouse: forwarding it would fire a shot or click a game menu
      swallowMouseUpButton = e.button;
      void lockGamePointer();
      return;
    }
    if (isGamePointerLocked()) {
      stageButtonsDown.add(e.button);
      sendRemoteInput({
        type: 'mousedown',
        button: mapMouseButton(e.button),
        x: lastMouseCoords.x,
        y: lastMouseCoords.y,
        rel: true,
        clickCount: e.detail || 1,
        ...remoteModifiers(e),
      });
      return;
    }
    const coords = getNormalizedVideoCoords(e.clientX, e.clientY);
    if (!coords) return;
    stageButtonsDown.add(e.button);
    lastMouseCoords = coords;
    sendRemoteInput({
      type: 'mousedown',
      button: mapMouseButton(e.button),
      x: coords.x,
      y: coords.y,
      clickCount: e.detail || 1, // browser's click number: 2 = double-click
      ...remoteModifiers(e),
    });
  });

  // Listen on window so releasing the button outside the stage never leaves it stuck down remotely
  window.addEventListener('mouseup', (e) => {
    if (swallowMouseUpButton === e.button) {
      swallowMouseUpButton = null;
      return;
    }
    if (!stageButtonsDown.delete(e.button)) return;
    e.preventDefault();
    if (isGamePointerLocked()) {
      sendRemoteInput({
        type: 'mouseup',
        button: mapMouseButton(e.button),
        x: lastMouseCoords.x,
        y: lastMouseCoords.y,
        rel: true,
        clickCount: e.detail || 1,
        ...remoteModifiers(e),
      });
      return;
    }
    const coords = getNormalizedVideoCoords(e.clientX, e.clientY) || lastMouseCoords;
    sendRemoteInput({
      type: 'mouseup',
      button: mapMouseButton(e.button),
      x: coords.x,
      y: coords.y,
      clickCount: e.detail || 1,
      ...remoteModifiers(e),
    });
  });

  elViewerStage.addEventListener('contextmenu', (e) => {
    e.preventDefault();
  });

  elViewerStage.addEventListener(
    'wheel',
    (e) => {
      e.preventDefault();
      sendRemoteInput({
        type: 'wheel',
        deltaX: e.deltaX,
        deltaY: e.deltaY,
      });
    },
    { passive: false }
  );

  // --- Game mode: pointer lock + relative mouse ---
  // Games turn the camera from raw relative mouse motion and keep their own cursor pinned, so the
  // absolute positions sent normally never move it. In game mode the stage locks the mouse (Pointer
  // Lock: hidden, unbounded) and sends accumulated movementX/Y; the host injects them as relative
  // SendInput moves. Esc or Ctrl+Alt releases the mouse; the Esc still reaches the game.
  const GAME_SENSITIVITIES = [0.25, 0.5, 0.75, 1, 1.25, 1.5, 2, 2.5, 3, 4, 5, 6, 8];
  let gameMode = false;
  let gameRelX = 0; // motion not sent yet; fractions carry over so slow aiming isn't lost
  let gameRelY = 0;
  let gameFlushScheduled = false;
  let lastGameSendAt = 0;
  let gameUnlockRequested = false; // our own release (Ctrl+Alt, toggle off) vs the browser's Esc
  let lastEscapeKeydownAt = 0;
  let swallowMouseUpButton: number | null = null;
  // Whether the lock delivers raw device motion (unadjustedMovement). Otherwise movementX is in CSS
  // pixels after the OS pointer curve: scaled by devicePixelRatio to physical pixels, the unit a mouse
  // on the host itself would report, so 1× isn't half speed on a Retina Mac.
  let gameRawMouse = false;

  function isGamePointerLocked(): boolean {
    return document.pointerLockElement === elViewerStage;
  }

  function gameSensitivity(): number {
    return currentConfig?.gameMouseSensitivity || 1;
  }

  async function lockGamePointer(): Promise<void> {
    if (isGamePointerLocked()) return;
    const request = elViewerStage.requestPointerLock as (opts?: { unadjustedMovement?: boolean }) => Promise<void> | void;
    try {
      // Raw device motion (no OS pointer acceleration) where supported: aiming feels like a local mouse
      await request.call(elViewerStage, { unadjustedMovement: true });
      gameRawMouse = true;
    } catch {
      try {
        await request.call(elViewerStage);
        gameRawMouse = false;
      } catch (err) {
        console.warn('[Game] Pointer lock refused:', err);
        showToast('Không khoá được chuột. Bấm vào màn hình để thử lại.', 'error');
      }
    }
  }

  function releaseGamePointer(): void {
    if (!isGamePointerLocked()) return;
    gameUnlockRequested = true;
    document.exitPointerLock();
  }

  function flushGameMotion(): void {
    gameFlushScheduled = false;
    const dx = Math.trunc(gameRelX);
    const dy = Math.trunc(gameRelY);
    if (!dx && !dy) return;
    gameRelX -= dx;
    gameRelY -= dy;
    lastGameSendAt = performance.now();
    // Fast (unordered) channel: deltas add up in any order, and a late resend would only add lag
    sendRemoteInput({ type: 'mousemove-rel', dx, dy }, true);
  }

  listenMouseMotion(document, (e) => {
    if (isDuplicateMove(e)) return;
    if (!isGamePointerLocked()) return;
    const scale = gameSensitivity() * (gameRawMouse ? 1 : window.devicePixelRatio || 1);
    gameRelX += e.movementX * scale;
    gameRelY += e.movementY * scale;
    if (gameFlushScheduled) return;
    const waitMs = MOUSE_MIN_INTERVAL_MS - (performance.now() - lastGameSendAt);
    if (waitMs <= 0) {
      flushGameMotion();
    } else {
      gameFlushScheduled = true;
      window.setTimeout(flushGameMotion, waitMs);
    }
  });

  document.addEventListener('pointerlockchange', () => {
    const locked = isGamePointerLocked();
    elViewerOverlay.classList.toggle('game-locked', locked);
    if (locked) {
      gameRelX = gameRelY = 0;
      if (mouseSettleTimer) {
        // A pending absolute "settle" move would warp the cursor and jerk the camera
        clearTimeout(mouseSettleTimer);
        mouseSettleTimer = null;
      }
      return;
    }
    // Buttons held when the lock ended: release them where they are
    for (const button of [...stageButtonsDown]) {
      sendRemoteInput({ type: 'mouseup', button: mapMouseButton(button), x: lastMouseCoords.x, y: lastMouseCoords.y, rel: true });
    }
    stageButtonsDown.clear();
    const ours = gameUnlockRequested;
    gameUnlockRequested = false;
    // The browser released the lock on Esc without the page seeing that key: the game still gets it
    if (gameMode && !ours && document.hasFocus() && performance.now() - lastEscapeKeydownAt > 300) {
      sendRemoteKeyDown('Escape', 27, 'Escape');
      sendRemoteKeyUp('Escape', 27, 'Escape');
    }
  });

  function setGameMode(on: boolean): void {
    const changed = gameMode !== on;
    gameMode = on;
    elViewerOverlay.classList.toggle('game-mode', on);
    elBtnViewerGame.classList.toggle('active', on);
    if (!on) releaseGamePointer();
    // Host switches to its game profile (frame rate over sharpness)
    if (changed && sessionEstablished) sendClientSignaling({ type: 'game-mode', on });
  }

  function renderGameSensitivity(): void {
    elKbdGameSens.textContent = `${gameSensitivity()}×`;
  }

  /**
   * Game mode is offered for Windows hosts only (Mac → Win, Win → Win). Controlling a Mac, pointer
   * lock plus the Windows keyboard hook felt like being "inside" the Mac with no way out, and nobody
   * plays relative-mouse games there through FalconDesk, so the 🎮 button and its sensitivity item hide.
   */
  function gameModeAvailable(): boolean {
    return activeRemotePlatform !== 'darwin';
  }

  function renderGameModeAvailability(): void {
    const available = gameModeAvailable();
    elBtnViewerGame.classList.toggle('hidden', !available);
    elBtnViewerGameSens.classList.toggle('hidden', !available);
    if (!available && gameMode) setGameMode(false);
  }

  /** The 🎮 button and its shortcut. Needs a user gesture (click / key): pointer lock asks for one. */
  function toggleGameModeByUser(): void {
    if (!gameModeAvailable()) {
      showToast('Chế độ game chỉ dùng khi điều khiển máy Windows', 'info');
      return;
    }
    setGameMode(!gameMode);
    if (gameMode) {
      showToast(`Chế độ game: chuột được khoá vào màn hình để xoay camera. ${gameModeExitHint()}.`, 'info', 6000);
      elViewerStage.focus();
      void lockGamePointer();
    } else {
      showToast('Đã tắt Chế độ game', 'info');
      elViewerStage.focus();
    }
  }

  elBtnViewerGame.addEventListener('click', toggleGameModeByUser);

  function gameModeExitHint(): string {
    const ctrlAlt = currentPlatform === 'darwin' ? '⌃⌥ (Control+Option)' : 'Ctrl+Alt';
    const esc = escGoesToRemote() ? '' : 'Esc hoặc ';
    const off = hotkeyFor('gameMode');
    return `${esc}${ctrlAlt} để nhả chuột${off ? `, ${formatHotkey(off)} để tắt Chế độ game` : ''}`;
  }

  // --- Sound from the remote machine (🔊 on the toolbar) ---
  // remoteAudioState: what the host said about its sound ('pending' | 'on' | 'off' | 'unsupported' |
  // 'failed'; '' = nothing yet, e.g. an older FalconDesk there)
  let remoteAudioState = '';

  function viewerAudioOn(): boolean {
    return currentConfig?.viewerAudio !== false;
  }

  function audioUnavailableReason(): string {
    if (sessionEstablished && clientConnectionPath === 'relay') return 'Relay chỉ truyền hình ảnh, chuột và bàn phím';
    switch (remoteAudioState) {
      case 'pending':
        return 'Máy đích đang chuẩn bị âm thanh...';
      case 'off':
        return 'Máy đích đang tắt "Gửi âm thanh máy này" trong Cài đặt';
      case 'unsupported':
        return 'Máy đích là Mac: FalconDesk chưa lấy được âm thanh của macOS';
      case 'failed':
        return 'Máy đích không lấy được âm thanh (không có loa / thiết bị phát?)';
      default:
        return sessionEstablished
          ? 'Máy đích chưa gửi âm thanh: hãy kết nối lại, hoặc cập nhật FalconDesk trên máy đích'
          : 'Âm thanh của máy đích';
    }
  }

  function renderAudioButton(): void {
    const on = viewerAudioOn();
    elRemoteAudio.muted = !on;
    elBtnViewerAudio.classList.toggle('muted', !on);
    elBtnViewerAudio.classList.toggle('unavailable', remoteAudioState !== 'on');
    const hk = hotkeyFor('audio');
    const key = hk ? ` (${formatHotkey(hk)})` : '';
    elBtnViewerAudio.title =
      remoteAudioState === 'on'
        ? `Âm thanh máy đích: đang ${on ? 'bật' : 'tắt'}${key}. Nhấn để ${on ? 'tắt' : 'bật'}`
        : `${audioUnavailableReason()}${key}`;
  }

  function toggleViewerAudio(): void {
    const next = !viewerAudioOn();
    if (currentConfig) currentConfig.viewerAudio = next;
    renderAudioButton();
    void swiftdesk.updateSettings({ viewerAudio: next }).then((res: any) => {
      if (res?.config) currentConfig = res.config;
    });
    // Off: the host stops sending it (no sound data while muted)
    if (sessionEstablished) sendClientSignaling({ type: 'audio', on: next });
    if (next) elRemoteAudio.play().catch(() => {});
    showToast(
      remoteAudioState === 'on' || !sessionEstablished
        ? next
          ? 'Đã bật âm thanh máy đích'
          : 'Đã tắt âm thanh máy đích'
        : `${next ? 'Bật' : 'Tắt'} âm thanh. ${audioUnavailableReason()}`,
      'info',
      1800
    );
  }

  elBtnViewerAudio.addEventListener('click', () => {
    toggleViewerAudio();
    elViewerStage.focus();
  });

  elChkShareAudio.addEventListener('change', async () => {
    const res = await swiftdesk.updateSettings({ shareAudio: elChkShareAudio.checked });
    if (res.config) currentConfig = res.config;
    for (const peer of hostPeers.values()) void syncHostAudio(peer); // applies to anyone connected now
  });

  // --- FalconDesk's own shortcuts while controlling (Cài đặt → Phím tắt khi điều khiển) ---
  // Physical keys, modifiers first ("Ctrl+Alt+KeyF", as stored); '' = no shortcut. The keys of a shortcut
  // never reach the remote, the modifiers before them do (like Ctrl+Shift+= for the camera speed).
  type HotkeyAction = 'fullscreen' | 'gameMode' | 'audio';
  const HOTKEY_ACTIONS: readonly HotkeyAction[] = ['fullscreen', 'gameMode', 'audio'];
  const HOTKEY_DEFAULTS: Record<HotkeyAction, string> = {
    fullscreen: 'Ctrl+Alt+KeyF',
    gameMode: 'Ctrl+Alt+KeyG',
    audio: 'Ctrl+Alt+KeyM',
  };
  const HOTKEY_LABEL: Record<HotkeyAction, string> = { fullscreen: 'Toàn màn hình', gameMode: 'Chế độ game', audio: 'Âm thanh' };
  // Ctrl+Shift+= / - change the camera speed in game mode
  const RESERVED_HOTKEYS = new Set(['Ctrl+Shift+Equal', 'Ctrl+Shift+Minus', 'Ctrl+Shift+NumpadAdd', 'Ctrl+Shift+NumpadSubtract']);
  const HOTKEY_KEY_LABELS: Record<string, string> = {
    Backquote: '`', Minus: '-', Equal: '=', BracketLeft: '[', BracketRight: ']', Backslash: '\\',
    Semicolon: ';', Quote: "'", Comma: ',', Period: '.', Slash: '/', Space: 'Space', Enter: 'Enter',
    Tab: 'Tab', Backspace: 'Backspace', Delete: 'Delete', Insert: 'Insert', Home: 'Home', End: 'End',
    PageUp: 'PageUp', PageDown: 'PageDown', ArrowUp: '↑', ArrowDown: '↓', ArrowLeft: '←', ArrowRight: '→',
    PrintScreen: 'PrtSc', ScrollLock: 'ScrollLock', Pause: 'Pause', NumpadAdd: 'Num+', NumpadSubtract: 'Num-',
    NumpadMultiply: 'Num*', NumpadDivide: 'Num/', NumpadEnter: 'NumEnter', NumpadDecimal: 'Num.',
  };
  interface HotkeyMods {
    ctrl: boolean;
    alt: boolean;
    shift: boolean;
    meta: boolean;
  }
  const hotkeyKeysDown = new Set<string>(); // keys that ran a shortcut: their repeats / keyup stay here
  let recordingHotkey: { btn: HTMLButtonElement; action: HotkeyAction } | null = null;

  function hotkeyString(code: string, m: HotkeyMods): string {
    return [m.ctrl && 'Ctrl', m.alt && 'Alt', m.shift && 'Shift', m.meta && 'Meta', code].filter(Boolean).join('+');
  }

  function hotkeyFor(action: HotkeyAction): string {
    const v = currentConfig?.viewerHotkeys?.[action];
    return typeof v === 'string' ? v : HOTKEY_DEFAULTS[action];
  }

  function hotkeyActionFor(code: string, m: HotkeyMods): HotkeyAction | null {
    if (!code || MODIFIER_KEY_CODES.has(code) || recordingHotkey) return null;
    const pressed = hotkeyString(code, m);
    return HOTKEY_ACTIONS.find((a) => hotkeyFor(a) === pressed) ?? null;
  }

  function formatHotkey(hk: string): string {
    if (!hk) return 'Không dùng';
    const parts = hk.split('+');
    const code = parts.pop() || '';
    const key = /^Key[A-Z]$/.test(code)
      ? code.slice(3)
      : /^Digit\d$/.test(code)
        ? code.slice(5)
        : /^Numpad\d$/.test(code)
          ? `Num${code.slice(6)}`
          : HOTKEY_KEY_LABELS[code] ?? code;
    if (currentPlatform === 'darwin') {
      const sym: Record<string, string> = { Ctrl: '⌃', Alt: '⌥', Shift: '⇧', Meta: '⌘' };
      return parts.map((p) => sym[p] ?? p).join('') + key;
    }
    return [...parts.map((p) => (p === 'Meta' ? 'Win' : p)), key].join('+');
  }

  /** Why a key combination can't be a shortcut ('' = it can). */
  function hotkeyProblem(code: string, m: HotkeyMods): string {
    if (code === 'Escape') return 'Esc để dành cho máy đích';
    if (!(m.ctrl || m.alt || m.meta) && !/^F([1-9]|1[0-9]|2[0-4])$/.test(code)) {
      return `Cần kèm ${currentPlatform === 'darwin' ? '⌃, ⌥ hoặc ⌘' : 'Ctrl hoặc Alt'} (hoặc dùng một phím F1–F12), để không trùng phím trong game`;
    }
    if (RESERVED_HOTKEYS.has(hotkeyString(code, m))) return 'Tổ hợp này dùng để đổi độ nhạy chuột trong Chế độ game';
    return '';
  }

  // A shortcut caught by the Windows key hook (onCapturedKey) arrives over IPC, without the user
  // gesture that fullscreen and pointer lock need: main runs it again as one (executeJavaScript)
  let gestureAction: (() => void) | null = null;
  (window as any).__swiftdeskGestureAction = () => {
    const run = gestureAction;
    gestureAction = null;
    run?.();
  };

  function runHotkey(action: HotkeyAction, fromKeyHook: boolean): void {
    const run = { fullscreen: toggleViewerFullscreen, gameMode: toggleGameModeByUser, audio: toggleViewerAudio }[action];
    if (!fromKeyHook) {
      run();
      return;
    }
    gestureAction = run;
    swiftdesk.runWithUserGesture();
  }

  // Ctrl+Alt pressed and let go with no other key gives the mouse back in game mode (like VMware). On
  // release rather than press, so a shortcut starting with Ctrl+Alt (Ctrl+Alt+G) doesn't free it first.
  let ctrlAltArmed = false;
  function noteKeyDownForCtrlAlt(code: string, ctrl: boolean, alt: boolean): void {
    if (!MODIFIER_KEY_CODES.has(code)) ctrlAltArmed = false;
    else if (ctrl && alt && isGamePointerLocked()) ctrlAltArmed = true;
  }
  function noteKeyUpForCtrlAlt(code: string): void {
    if (!ctrlAltArmed || !/^(Control|Alt)(Left|Right)$/.test(code)) return;
    ctrlAltArmed = false;
    releaseGamePointer();
  }

  function escGoesToRemote(): boolean {
    return currentConfig?.escToRemote !== false;
  }

  /**
   * Fullscreen with "Esc chỉ gửi cho máy đích": Chromium leaves fullscreen and frees the mouse on Esc,
   * before the page sees it. Locking that one key (Keyboard Lock) hands Esc to the page instead, so it
   * opens the game's menu; holding it ~2 s still leaves fullscreen. Only works while fullscreen.
   */
  function syncEscKeyLock(): void {
    const kb = (navigator as any).keyboard;
    if (!kb?.lock) return;
    if (isViewerFullscreen() && escGoesToRemote()) {
      kb.lock(['Escape']).catch((err: unknown) => console.warn('[Viewer] Esc lock refused:', err));
    } else {
      kb.unlock();
    }
  }

  function renderHotkeys(): void {
    for (const btn of elHotkeyBtns) {
      if (recordingHotkey?.btn === btn) continue;
      const hk = hotkeyFor(btn.dataset.hotkey as HotkeyAction);
      btn.textContent = formatHotkey(hk);
      btn.classList.toggle('off', !hk);
    }
    elChkEscRemote.checked = escGoesToRemote();
    renderAudioButton();
    const fs = hotkeyFor('fullscreen');
    const gm = hotkeyFor('gameMode');
    elBtnViewerFullscreen.title =
      `Toàn màn hình${fs ? ` (${formatHotkey(fs)})` : ''}: thanh công cụ tự ẩn, đưa chuột ra mép màn hình để hiện lại`;
    elBtnViewerGame.title =
      `Chế độ chơi game${gm ? ` (${formatHotkey(gm)})` : ''}: khoá chuột vào màn hình để xoay camera trong game. ${gameModeExitHint()}`;
    // Shown over the picture while game mode waits for a click
    const hint = document.getElementById('game-hint');
    if (hint) {
      const parts: Array<[string, string]> = [
        ['', '🎮 Bấm vào màn hình để điều khiển camera'],
        [currentPlatform === 'darwin' ? '⌃⌥' : 'Ctrl+Alt', 'để nhả chuột'],
        ...(gm ? ([[formatHotkey(gm), 'tắt Chế độ game']] as Array<[string, string]>) : []),
        ['Ctrl+Shift+=/−', 'chỉnh độ nhạy'],
      ];
      hint.replaceChildren();
      parts.forEach(([keys, text], i) => {
        if (i) hint.append(' · ');
        if (keys) {
          const b = document.createElement('b');
          b.textContent = keys;
          hint.append(b, ` ${text}`);
        } else {
          hint.append(text);
        }
      });
    }
  }

  function stopHotkeyRecording(): void {
    if (!recordingHotkey) return;
    recordingHotkey.btn.classList.remove('recording');
    recordingHotkey = null;
    renderHotkeys();
  }

  async function saveHotkeys(next: Record<HotkeyAction, string>): Promise<void> {
    const res = await swiftdesk.updateSettings({ viewerHotkeys: next });
    if (res.config) currentConfig = res.config;
    renderHotkeys();
  }

  function saveHotkey(action: HotkeyAction, hk: string): void {
    const next = { fullscreen: hotkeyFor('fullscreen'), gameMode: hotkeyFor('gameMode'), audio: hotkeyFor('audio'), [action]: hk };
    stopHotkeyRecording();
    void saveHotkeys(next);
    showToast(hk ? `${HOTKEY_LABEL[action]}: ${formatHotkey(hk)}` : `${HOTKEY_LABEL[action]}: không dùng phím tắt`, 'success');
  }

  for (const btn of elHotkeyBtns) {
    btn.addEventListener('click', () => {
      const wasThis = recordingHotkey?.btn === btn;
      stopHotkeyRecording();
      if (wasThis) return;
      recordingHotkey = { btn, action: btn.dataset.hotkey as HotkeyAction };
      btn.classList.add('recording');
      btn.textContent = 'Nhấn tổ hợp…';
    });
    btn.addEventListener('blur', () => {
      if (recordingHotkey?.btn === btn) stopHotkeyRecording();
    });
  }

  // Recording a shortcut: ahead of every other key handler (the drawer's Esc, the viewer)
  window.addEventListener(
    'keydown',
    (e) => {
      if (!recordingHotkey) return;
      e.preventDefault();
      e.stopPropagation();
      const m: HotkeyMods = { ctrl: e.ctrlKey, alt: e.altKey, shift: e.shiftKey, meta: e.metaKey };
      const bare = !m.ctrl && !m.alt && !m.meta && !m.shift;
      if (e.code === 'Escape' && bare) {
        stopHotkeyRecording();
        return;
      }
      if ((e.code === 'Delete' || e.code === 'Backspace') && bare) {
        saveHotkey(recordingHotkey.action, '');
        return;
      }
      if (!e.code || MODIFIER_KEY_CODES.has(e.code)) {
        recordingHotkey.btn.textContent = `${formatHotkey(hotkeyString('…', m))}`; // modifiers so far
        return;
      }
      const problem = hotkeyProblem(e.code, m);
      if (problem) {
        showToast(problem, 'error');
        return;
      }
      const hk = hotkeyString(e.code, m);
      const other = HOTKEY_ACTIONS.find((a) => a !== recordingHotkey!.action && hotkeyFor(a) === hk);
      if (other) {
        showToast(`${formatHotkey(hk)} đang dùng cho ${HOTKEY_LABEL[other]}`, 'error');
        return;
      }
      saveHotkey(recordingHotkey.action, hk);
    },
    true
  );

  elBtnHotkeysReset.addEventListener('click', () => {
    stopHotkeyRecording();
    void saveHotkeys({ ...HOTKEY_DEFAULTS });
    showToast(
      `Phím tắt mặc định: ${formatHotkey(HOTKEY_DEFAULTS.fullscreen)} toàn màn hình, ` +
        `${formatHotkey(HOTKEY_DEFAULTS.gameMode)} Chế độ game, ${formatHotkey(HOTKEY_DEFAULTS.audio)} âm thanh`,
      'success'
    );
  });

  elChkEscRemote.addEventListener('change', async () => {
    const res = await swiftdesk.updateSettings({ escToRemote: elChkEscRemote.checked });
    if (res.config) currentConfig = res.config;
    syncEscKeyLock();
    renderHotkeys();
  });

  // Focus off the picture (a toolbar button was clicked): the shortcuts still work. Keys on the
  // picture itself are handled (and stopped) by its own handler below.
  document.addEventListener('keydown', (e) => {
    if (elViewerOverlay.classList.contains('hidden') || e.repeat) return;
    if ((e.target as Element | null)?.closest?.('input, textarea, select')) return;
    const action = hotkeyActionFor(e.code, { ctrl: e.ctrlKey, alt: e.altKey, shift: e.shiftKey, meta: e.metaKey });
    if (!action) return;
    e.preventDefault();
    runHotkey(action, false);
  });

  async function setGameSensitivity(value: number): Promise<void> {
    const res = await swiftdesk.updateSettings({ gameMouseSensitivity: value });
    if (res.config) currentConfig = res.config;
    renderGameSensitivity();
  }

  /** Ctrl+Shift+= / Ctrl+Shift+- while playing: one step faster / slower, without leaving the game. */
  function stepGameSensitivity(direction: 1 | -1): void {
    const cur = gameSensitivity();
    const next =
      direction > 0
        ? GAME_SENSITIVITIES.find((v) => v > cur + 1e-6) ?? GAME_SENSITIVITIES[GAME_SENSITIVITIES.length - 1]
        : [...GAME_SENSITIVITIES].reverse().find((v) => v < cur - 1e-6) ?? GAME_SENSITIVITIES[0];
    void setGameSensitivity(next);
    showToast(`Độ nhạy camera: ${next}×`, 'info', 1500);
  }

  elBtnViewerGameSens.addEventListener('click', () => {
    const cur = gameSensitivity();
    // menu stays open so the change is visible
    void setGameSensitivity(GAME_SENSITIVITIES.find((v) => v > cur + 1e-6) ?? GAME_SENSITIVITIES[0]);
  });

  // Keys held on the viewer; their keyup is never delivered if the OS steals focus mid-press
  // (Win key opens Start, Alt+Tab, Ctrl+Alt+Del...), so they're released explicitly on blur
  const pressedKeys = new Map<string, { key: string; keyCode: number }>();
  // Set when a keydown carried no usable key: its character is delivered by the following keypress
  let awaitingKeypressText = false;

  // Windows virtual-key code -> DOM code (letters, digits, numpad and F-keys are computed)
  const KEYCODE_TO_DOM_CODE: Record<number, string> = {
    8: 'Backspace', 9: 'Tab', 13: 'Enter', 16: 'ShiftLeft', 17: 'ControlLeft', 18: 'AltLeft',
    19: 'Pause', 20: 'CapsLock', 27: 'Escape', 32: 'Space', 33: 'PageUp', 34: 'PageDown',
    35: 'End', 36: 'Home', 37: 'ArrowLeft', 38: 'ArrowUp', 39: 'ArrowRight', 40: 'ArrowDown',
    44: 'PrintScreen', 45: 'Insert', 46: 'Delete', 91: 'MetaLeft', 92: 'MetaRight', 93: 'ContextMenu',
    106: 'NumpadMultiply', 107: 'NumpadAdd', 109: 'NumpadSubtract', 110: 'NumpadDecimal',
    111: 'NumpadDivide', 144: 'NumLock', 145: 'ScrollLock', 186: 'Semicolon', 187: 'Equal',
    188: 'Comma', 189: 'Minus', 190: 'Period', 191: 'Slash', 192: 'Backquote', 219: 'BracketLeft',
    220: 'Backslash', 221: 'BracketRight', 222: 'Quote',
  };

  /**
   * Vietnamese IME tools (EVKey, Unikey) swallow letter keys and re-inject them without a hardware
   * scan code, so Chromium reports an empty `code` — the Mac host then had no key to press (only
   * digits, which Telex leaves alone, got through). Recover the key from the virtual-key code.
   */
  function resolveDomCode(e: KeyboardEvent): string {
    if (e.code && e.code !== 'Unidentified') return e.code;
    const kc = e.keyCode;
    if (kc >= 65 && kc <= 90) return `Key${String.fromCharCode(kc)}`;
    if (kc >= 48 && kc <= 57) return `Digit${kc - 48}`;
    if (kc >= 96 && kc <= 105) return `Numpad${kc - 96}`;
    if (kc >= 112 && kc <= 123) return `F${kc - 111}`;
    return KEYCODE_TO_DOM_CODE[kc] || '';
  }

  function isSingleCharacter(key: string): boolean {
    return [...key].length === 1; // 'Unidentified', 'Process', 'Dead'... are names, not characters
  }

  const US_SHIFTED_DIGITS = ')!@#$%^&*(';

  /**
   * A character typed by an input method running on THIS machine (EVKey, Unikey...) rather than by the
   * physical key: the IME deletes the previous letter with Backspace and posts "â" / "ệ" on an event
   * whose key code it reused ('KeyA', 'Digit6'...). Forwarding that code typed the wrong key on the
   * remote right after the Backspace removed a letter, which looked like swallowed characters. Such a
   * character is sent as text instead. Modified keys (Option+letter, Ctrl / ⌘ shortcuts) stay keys.
   */
  function isLocallyComposedCharacter(e: KeyboardEvent, code: string): boolean {
    if (!isSingleCharacter(e.key) || e.ctrlKey || e.metaKey || e.altKey) return false;
    const ch = e.key;
    if (ch.codePointAt(0)! > 0x7e) return true; // "â", "ệ", "đ"...: never a plain US key
    // An ASCII character on a letter / digit key that can't produce it (an IME re-emitting text)
    const letter = /^Key([A-Z])$/.exec(code);
    if (letter) return ch.toUpperCase() !== letter[1];
    const digit = /^Digit([0-9])$/.exec(code);
    if (digit) return ch !== digit[1] && ch !== US_SHIFTED_DIGITS[Number(digit[1])];
    return false;
  }
  // Keys whose keydown went out as text: their keyup must not reach the remote as a key release
  const keysSentAsText = new Set<string>();

  // Controlling a Mac: LEFT Ctrl acts as ⌘ (copy, paste, undo...). RIGHT Ctrl and the Win key stay a real
  // Control, which macOS terminals need: ^C to stop a command, ^D, ^Z, ^R...
  const CTRL_CMD_SWAP: Record<string, { code: string; keyCode: number }> = {
    ControlLeft: { code: 'MetaLeft', keyCode: 91 },
    MetaLeft: { code: 'ControlLeft', keyCode: 17 },
    MetaRight: { code: 'ControlRight', keyCode: 17 },
  };
  const MODIFIER_KEY_CODES = new Set([
    'ControlLeft', 'ControlRight', 'MetaLeft', 'MetaRight', 'ShiftLeft', 'ShiftRight', 'AltLeft', 'AltRight',
  ]);
  const CLIPBOARD_TRIGGER_CODES = new Set(['ControlLeft', 'ControlRight', 'MetaLeft', 'MetaRight']);
  // Modifier keys physically held on this machine, by exact code (left/right distinct). The single
  // source of truth for both the DOM path and the captured-key path, so Ctrl→⌘ can tell them apart.
  const heldModifierCodes = new Set<string>();

  function isCtrlCmdSwapActive(): boolean {
    return !!currentConfig?.mapCtrlToCmd && activeRemotePlatform === 'darwin' && currentPlatform !== 'darwin';
  }

  /**
   * Modifier state the remote should see, from the keys currently held (left Ctrl = ⌘ on Mac).
   * `fallback` (a mouse event's booleans) fills in modifiers held before we saw their keydown; a Ctrl
   * that can't be attributed to a side is treated as the left one.
   */
  function remoteModifiers(fallback?: { ctrlKey?: boolean; shiftKey?: boolean; altKey?: boolean; metaKey?: boolean }) {
    const leftCtrl = heldModifierCodes.has('ControlLeft');
    const rightCtrl = heldModifierCodes.has('ControlRight');
    const win = heldModifierCodes.has('MetaLeft') || heldModifierCodes.has('MetaRight');
    const shiftKey = heldModifierCodes.has('ShiftLeft') || heldModifierCodes.has('ShiftRight') || !!fallback?.shiftKey;
    const altKey = heldModifierCodes.has('AltLeft') || heldModifierCodes.has('AltRight') || !!fallback?.altKey;
    const fbCtrl = !!fallback?.ctrlKey && !leftCtrl && !rightCtrl;
    const fbWin = !!fallback?.metaKey && !win;
    if (!isCtrlCmdSwapActive()) {
      return { ctrlKey: leftCtrl || rightCtrl || fbCtrl, metaKey: win || fbWin, shiftKey, altKey };
    }
    return { metaKey: leftCtrl || fbCtrl, ctrlKey: rightCtrl || win || fbWin, shiftKey, altKey };
  }

  // Key events go out immediately, except while a clipboard push is in flight for a paste: then they
  // queue behind it, so the V of Ctrl+V can never reach the remote before the clipboard does
  let keyQueue: Promise<void> = Promise.resolve();
  let keyQueueDepth = 0;
  function sendKeyOrdered(payload: Record<string, unknown>, waitFor?: Promise<void> | null): void {
    if (!waitFor && keyQueueDepth === 0) {
      sendRemoteInput(payload);
      return;
    }
    keyQueueDepth++;
    keyQueue = keyQueue
      .then(() => waitFor || undefined)
      .catch(() => {})
      .then(() => sendRemoteInput(payload))
      .catch(() => {})
      .finally(() => {
        keyQueueDepth--;
      });
  }

  // Shared by the DOM key handlers and the OS-level captured-key path (Windows pass-through). key may
  // be '' for captured keys (the host maps by code positionally; only the IME text path needs it).
  function sendRemoteKeyDown(code: string, keyCode: number, key: string): void {
    if (MODIFIER_KEY_CODES.has(code)) {
      heldModifierCodes.add(code);
      if (CLIPBOARD_TRIGGER_CODES.has(code)) syncClipboardToRemote(); // might be the start of a paste
    }
    let outCode = code;
    let outKeyCode = keyCode;
    if (isCtrlCmdSwapActive() && CTRL_CMD_SWAP[code]) {
      ({ code: outCode, keyCode: outKeyCode } = CTRL_CMD_SWAP[code]);
    }
    pressedKeys.set(outCode, { key, keyCode: outKeyCode });
    // Hold the V of a paste until the clipboard push is actually sent
    const pasteModHeld =
      heldModifierCodes.has('ControlLeft') ||
      heldModifierCodes.has('ControlRight') ||
      heldModifierCodes.has('MetaLeft') ||
      heldModifierCodes.has('MetaRight');
    const waitFor = code === 'KeyV' && pasteModHeld ? clipboardSyncPromise : null;
    sendKeyOrdered({ type: 'keydown', key, code: outCode, keyCode: outKeyCode, ...remoteModifiers() }, waitFor);
  }

  function sendRemoteKeyUp(code: string, keyCode: number, key: string): void {
    heldModifierCodes.delete(code);
    let outCode = code;
    let outKeyCode = keyCode;
    if (isCtrlCmdSwapActive() && CTRL_CMD_SWAP[code]) {
      ({ code: outCode, keyCode: outKeyCode } = CTRL_CMD_SWAP[code]);
    }
    pressedKeys.delete(outCode);
    sendKeyOrdered({ type: 'keyup', key, code: outCode, keyCode: outKeyCode, ...remoteModifiers() });
  }

  elViewerStage.addEventListener('keydown', (e) => {
    if (elViewerOverlay.classList.contains('hidden')) return;
    e.stopPropagation();
    const code = resolveDomCode(e);
    if (!code) {
      // No key behind it at all: a character injected as a Unicode packet (EVKey's "â", "ệ"...)
      if (isSingleCharacter(e.key)) {
        e.preventDefault();
        sendKeyOrdered({ type: 'text', text: e.key });
      } else {
        awaitingKeypressText = true; // let the browser deliver the character via keypress
      }
      return;
    }
    e.preventDefault();
    if (code === 'Escape') lastEscapeKeydownAt = performance.now();
    noteKeyDownForCtrlAlt(code, e.ctrlKey, e.altKey);
    if (e.repeat && hotkeyKeysDown.has(code)) return; // a held shortcut key repeating
    hotkeyKeysDown.delete(code); // (its keyup went missing)
    const hotkey = hotkeyActionFor(code, { ctrl: e.ctrlKey, alt: e.altKey, shift: e.shiftKey, meta: e.metaKey });
    if (hotkey) {
      hotkeyKeysDown.add(code);
      runHotkey(hotkey, false);
      return;
    }
    if (
      isGamePointerLocked() &&
      e.ctrlKey &&
      e.shiftKey &&
      !e.altKey &&
      (code === 'Equal' || code === 'NumpadAdd' || code === 'Minus' || code === 'NumpadSubtract')
    ) {
      stepGameSensitivity(code === 'Equal' || code === 'NumpadAdd' ? 1 : -1);
      keysSentAsText.add(code); // reuse: its keyup must not reach the game either
      return;
    }
    // Game mode: a held key (W to walk) is one keydown and one keyup for the game. The ~30/s auto-repeats
    // were each injected again, and a key hook on the host (Vietnamese IME) can hold every one of them up.
    // (Only once the first keydown did reach the remote: a key already held when game mode began still goes.)
    if (e.repeat && isGamePointerLocked() && (pressedKeys.has(code) || keysSentAsText.has(code))) return;
    if (isLocallyComposedCharacter(e, code)) {
      keysSentAsText.add(code);
      sendKeyOrdered({ type: 'text', text: e.key });
      return;
    }
    keysSentAsText.delete(code);
    sendRemoteKeyDown(code, e.keyCode, e.key);
  });

  elViewerStage.addEventListener('keypress', (e) => {
    if (elViewerOverlay.classList.contains('hidden')) return;
    e.preventDefault();
    if (awaitingKeypressText && isSingleCharacter(e.key)) {
      sendKeyOrdered({ type: 'text', text: e.key });
    }
    awaitingKeypressText = false;
  });

  elViewerStage.addEventListener('keyup', (e) => {
    if (elViewerOverlay.classList.contains('hidden')) return;
    e.preventDefault();
    e.stopPropagation();
    const code = resolveDomCode(e);
    if (!code) return;
    noteKeyUpForCtrlAlt(code);
    if (hotkeyKeysDown.delete(code)) return; // it ran a shortcut
    if (keysSentAsText.delete(code)) return; // its keydown was typed as text
    sendRemoteKeyUp(code, e.keyCode, e.key);
  });

  // OS-level keyboard pass-through (Windows): keys the browser never sees (Win+C, Alt+Tab...) arrive
  // here. Suppressed keys never reach the DOM, so there is no double-send with the handlers above.
  // Captured keys never reach the page or the browser, so game mode's own keys must be handled here
  // too: otherwise Esc (the browser's pointer-lock exit) and Ctrl+Alt went to the remote, and with the
  // mouse locked there was no way back to this machine at all.
  const capturedDown = new Set<string>();
  const capturedSwallowed = new Set<string>(); // keydowns used locally: their keyup stays local too

  swiftdesk.onCapturedKey((k: { code: string; keyCode: number; isDown: boolean }) => {
    if (elViewerOverlay.classList.contains('hidden')) return;
    if (!k.isDown) {
      capturedDown.delete(k.code);
      noteKeyUpForCtrlAlt(k.code);
      if (hotkeyKeysDown.delete(k.code)) return;
      if (capturedSwallowed.delete(k.code)) return;
      sendRemoteKeyUp(k.code, k.keyCode, '');
      return;
    }
    const isRepeat = capturedDown.has(k.code); // the OS auto-repeats a held key as more keydowns
    capturedDown.add(k.code);
    if (isRepeat && hotkeyKeysDown.has(k.code)) return; // a held shortcut key repeating
    hotkeyKeysDown.delete(k.code);
    if (isRepeat && isGamePointerLocked() && !capturedSwallowed.has(k.code)) return; // see the DOM keydown path
    const ctrl = capturedDown.has('ControlLeft') || capturedDown.has('ControlRight');
    const alt = capturedDown.has('AltLeft') || capturedDown.has('AltRight');
    const shift = capturedDown.has('ShiftLeft') || capturedDown.has('ShiftRight');
    const meta = capturedDown.has('MetaLeft') || capturedDown.has('MetaRight');
    noteKeyDownForCtrlAlt(k.code, ctrl, alt);
    const hotkey = hotkeyActionFor(k.code, { ctrl, alt, shift, meta });
    if (hotkey) {
      hotkeyKeysDown.add(k.code);
      runHotkey(hotkey, true);
      return;
    }
    if (isGamePointerLocked()) {
      const sensitivityKey = k.code === 'Equal' || k.code === 'NumpadAdd' || k.code === 'Minus' || k.code === 'NumpadSubtract';
      if (ctrl && shift && !alt && sensitivityKey) {
        stepGameSensitivity(k.code === 'Equal' || k.code === 'NumpadAdd' ? 1 : -1);
        capturedSwallowed.add(k.code);
        return;
      }
      // Esc goes to the game (sent below); unless "Esc chỉ gửi cho máy đích" is off, it also frees the
      // mouse, like the browser's own pointer-lock exit. (Ctrl+Alt frees it too: noteKeyUpForCtrlAlt.)
      if (k.code === 'Escape') {
        lastEscapeKeydownAt = performance.now();
        if (!escGoesToRemote()) releaseGamePointer();
      }
    }
    sendRemoteKeyDown(k.code, k.keyCode, '');
  });
  swiftdesk.onCaptureReleased(() => {
    capturedDown.clear();
    capturedSwallowed.clear();
    hotkeyKeysDown.clear();
    ctrlAltArmed = false;
    releaseHeldRemoteInputs(); // window lost focus: don't leave any key down on the remote
  });

  /** A real Control+C for the remote (stops a command in a macOS terminal), whatever the mapping. */
  function sendControlC(): void {
    const mods = { shiftKey: false, altKey: false, metaKey: false };
    sendKeyOrdered({ type: 'keydown', key: 'Control', code: 'ControlLeft', keyCode: 17, ctrlKey: true, ...mods });
    sendKeyOrdered({ type: 'keydown', key: 'c', code: 'KeyC', keyCode: 67, ctrlKey: true, ...mods });
    sendKeyOrdered({ type: 'keyup', key: 'c', code: 'KeyC', keyCode: 67, ctrlKey: true, ...mods });
    sendKeyOrdered({ type: 'keyup', key: 'Control', code: 'ControlLeft', keyCode: 17, ctrlKey: false, ...mods });
  }

  /** Keys menu content depends on the remote OS (⌘Tab / Spotlight on a Mac, Ctrl→⌘ only for Mac hosts). */
  function renderCtrlCmdToggle(): void {
    const remoteMac = activeRemotePlatform === 'darwin';
    const relevant = remoteMac && currentPlatform !== 'darwin';
    const on = !!currentConfig?.mapCtrlToCmd;
    elBtnViewerCtrlCmd.classList.toggle('hidden', !relevant);
    elBtnViewerCtrlC.classList.toggle('hidden', !relevant);
    elBtnViewerCtrlCmd.classList.toggle('on', on);
    elBtnViewerCtrlCmd.setAttribute('aria-checked', String(on));
    elKbdAltTab.textContent = remoteMac ? '⌘ + Tab' : 'Alt + Tab';
    elKbdWinKey.textContent = remoteMac ? '⌘' : 'Win';
  }

  elBtnViewerCtrlCmd.addEventListener('click', async () => {
    releaseHeldRemoteInputs(); // never leave a key pressed under one mapping and released under the other
    const res = await swiftdesk.updateSettings({ mapCtrlToCmd: !currentConfig.mapCtrlToCmd });
    if (res.config) currentConfig = res.config;
    renderCtrlCmdToggle();
    showToast(
      currentConfig.mapCtrlToCmd
        ? 'Ctrl trên máy này = ⌘ Command trên Mac (Ctrl+C/V/Z → ⌘C/⌘V/⌘Z)'
        : 'Đã tắt chuyển Ctrl → ⌘ (giữ nguyên phím)',
      'info'
    );
  });

  // --- Local cursor style over the remote video ---
  const CURSOR_MODES: Array<'dot' | 'arrow' | 'none'> = ['dot', 'arrow', 'none'];
  const CURSOR_LABELS = { dot: 'Chấm nhỏ', arrow: 'Mũi tên', none: 'Ẩn' };

  function applyCursorMode(): void {
    const mode = currentConfig?.viewerCursor || 'dot';
    elViewerStage.classList.toggle('cursor-dot', mode === 'dot');
    elViewerStage.classList.toggle('cursor-none', mode === 'none');
    elKbdCursor.textContent = CURSOR_LABELS[mode];
  }

  elBtnViewerCursor.addEventListener('click', async () => {
    const current = currentConfig?.viewerCursor || 'dot';
    const next = CURSOR_MODES[(CURSOR_MODES.indexOf(current) + 1) % CURSOR_MODES.length];
    const res = await swiftdesk.updateSettings({ viewerCursor: next });
    if (res.config) currentConfig = res.config;
    applyCursorMode(); // menu stays open so the change is visible
  });

  elBtnViewerCtrlC.addEventListener('click', () => {
    sendControlC();
    closeToolbarPopups();
    elViewerStage.focus();
  });

  // --- Windows keyboard pass-through (capture) ---
  function pushCaptureState(): void {
    swiftdesk.setCaptureState({
      enabled: captureAvailable && !!currentConfig?.keyboardCapture,
      overlayOpen: !elViewerOverlay.classList.contains('hidden'),
    });
  }

  function renderCaptureToggle(): void {
    const on = captureAvailable && !!currentConfig?.keyboardCapture;
    elBtnViewerCapture.classList.toggle('hidden', !captureAvailable);
    elBtnViewerCapture.classList.toggle('on', on);
    elBtnViewerCapture.setAttribute('aria-checked', String(on));
  }

  elBtnViewerCapture.addEventListener('click', async () => {
    releaseHeldRemoteInputs();
    const res = await swiftdesk.updateSettings({ keyboardCapture: !currentConfig.keyboardCapture });
    if (res.config) currentConfig = res.config;
    renderCaptureToggle();
    pushCaptureState();
    showToast(
      currentConfig.keyboardCapture
        ? 'Đã bật bắt toàn bộ bàn phím. Bấm chuột ra ngoài cửa sổ để nhả.'
        : 'Đã tắt bắt bàn phím (phím tắt của Windows hoạt động như bình thường)',
      'info'
    );
    elViewerStage.focus();
  });

  // --- Toolbar popups (keys menu, custom resolution) ---
  function closeToolbarPopups(): void {
    elViewerKeysMenu.classList.add('hidden');
    elViewerDockMenu.classList.add('hidden');
    elResPopover.classList.add('hidden');
  }

  /** Menus that hang off a toolbar button: one open at a time, a second click closes it. */
  for (const [button, menu] of [
    [elBtnViewerKeys, elViewerKeysMenu],
    [elBtnViewerDock, elViewerDockMenu],
  ] as const) {
    button.addEventListener('click', (e) => {
      e.stopPropagation();
      const willOpen = menu.classList.contains('hidden');
      closeToolbarPopups();
      menu.classList.toggle('hidden', !willOpen);
    });
  }

  document.addEventListener('mousedown', (e) => {
    const target = e.target as Node;
    if (elViewerKeysMenu.contains(target) || elBtnViewerKeys.contains(target)) return;
    if (elViewerDockMenu.contains(target) || elBtnViewerDock.contains(target)) return;
    if (elResPopover.contains(target) || elViewerResSelect.contains(target)) return;
    if (!elResPopover.classList.contains('hidden')) renderResolutionSelect(); // dismissing = cancel
    closeToolbarPopups();
  });

  function setStatPath(label: string, kind: '' | 'p2p' | 'relay' | 'turn'): void {
    elStatPath.textContent = label;
    elStatPath.className = `stat-path ${kind}`.trim();
  }

  // --- Stream resolution ---
  const RESOLUTION_PRESETS = ['2560x1440', '1920x1080', '1600x900', '1280x720'];

  function parseResolution(value: string): MaxResolution | null {
    const m = /^(\d{3,5})x(\d{3,5})$/.exec(value);
    return m ? { width: Number(m[1]), height: Number(m[2]) } : null;
  }

  function activeDisplayInfo(): DisplaySourceInfo | undefined {
    return activeRemoteDisplays.find((d) => d.displayId === activeRemoteDisplayId) || activeRemoteDisplays[0];
  }

  /** Concrete max size for the host; null = native capture size. */
  function resolveMaxResolution(): MaxResolution | null {
    const choice = currentConfig?.viewerResolution || 'window';
    if (choice === 'native') return null;
    if (choice === 'window') return stagePhysicalSize() || displayLogicalSize();
    if (choice === 'display') return displayLogicalSize();
    return parseResolution(choice);
  }

  /** The remote display's logical size (e.g. 2560x1440 on a 4K HiDPI panel), not its physical pixels. */
  function displayLogicalSize(): MaxResolution | null {
    const d = activeDisplayInfo();
    return d ? { width: d.width, height: d.height } : null;
  }

  /**
   * The viewing area in physical screen pixels ("Vừa khung xem"). Streaming exactly this much means
   * the picture is scaled once, on the host, and then drawn 1:1 here — instead of encoding 2560x1440
   * and letting the browser shrink it again to fit a window, which blurs text.
   */
  function stagePhysicalSize(): MaxResolution | null {
    const r = elViewerStage.getBoundingClientRect();
    const dpr = window.devicePixelRatio || 1;
    const width = Math.round(r.width * dpr);
    const height = Math.round(r.height * dpr);
    return width >= 160 && height >= 120 ? { width, height } : null;
  }

  /** What the host will actually send for a max size: the remote screen's aspect, fitted inside it. */
  function fittedStreamSize(max: MaxResolution | null): MaxResolution | null {
    if (!max) return null;
    const d = activeDisplayInfo();
    const srcW = lastHostStats?.srcWidth || d?.width;
    const srcH = lastHostStats?.srcHeight || d?.height;
    if (!srcW || !srcH) return max;
    const scale = Math.max(1, srcW / max.width, srcH / max.height);
    return { width: Math.round(srcW / scale), height: Math.round(srcH / scale) };
  }

  let lastSentResolutionKey = '';
  function sendResolutionToHost(): void {
    const res = resolveMaxResolution();
    lastSentResolutionKey = res ? `${res.width}x${res.height}` : 'native';
    sendClientSignaling({ type: 'change-resolution', maxWidth: res?.width || 0, maxHeight: res?.height || 0 });
  }

  // "Vừa khung xem" follows the window: resizing it or entering fullscreen re-sizes the stream, once
  // the size has settled (each change makes the encoder restart with a keyframe)
  let windowResolutionTimer: number | null = null;
  function scheduleWindowResolutionUpdate(): void {
    if ((currentConfig?.viewerResolution || 'window') !== 'window') return;
    if (!sessionEstablished || elViewerOverlay.classList.contains('hidden')) return;
    if (windowResolutionTimer) clearTimeout(windowResolutionTimer);
    windowResolutionTimer = window.setTimeout(() => {
      windowResolutionTimer = null;
      const res = resolveMaxResolution();
      if ((res ? `${res.width}x${res.height}` : 'native') !== lastSentResolutionKey) sendResolutionToHost();
      renderResolutionSelect();
    }, 500);
  }

  function renderResolutionSelect(): void {
    const choice = currentConfig?.viewerResolution || 'window';
    const d = activeDisplayInfo();
    const src = lastHostStats?.srcWidth ? `${lastHostStats.srcWidth}×${lastHostStats.srcHeight}` : '';
    const opt = (value: string) => elViewerResSelect.querySelector<HTMLOptionElement>(`option[value="${value}"]`);
    opt('display')!.textContent = d ? `${d.width}×${d.height} · Theo màn hình` : 'Theo màn hình';
    const fitted = fittedStreamSize(stagePhysicalSize());
    opt('window')!.textContent = fitted ? `${fitted.width}×${fitted.height} · Vừa khung xem` : 'Vừa khung xem · nét nhất';
    opt('native')!.textContent = src ? `${src} · Gốc` : 'Gốc (tối đa)';

    // A custom size gets its own option so the select can show it
    elViewerResSelect.querySelector('option[data-custom-value]')?.remove();
    if (parseResolution(choice) && !RESOLUTION_PRESETS.includes(choice)) {
      const custom = document.createElement('option');
      custom.value = choice;
      custom.dataset.customValue = '1';
      custom.textContent = `${choice.replace('x', '×')} · Tuỳ chỉnh`;
      elViewerResSelect.insertBefore(custom, opt('custom'));
    }
    elViewerResSelect.value = choice;
  }

  async function applyResolutionChoice(choice: string): Promise<void> {
    const res = await swiftdesk.updateSettings({ viewerResolution: choice });
    if (res.config) currentConfig = res.config;
    renderResolutionSelect();
    sendResolutionToHost();
    const r = resolveMaxResolution();
    showToast(r ? `Độ phân giải truyền tối đa: ${r.width} × ${r.height}` : 'Độ phân giải truyền: gốc', 'info');
    elViewerStage.focus();
  }

  elViewerResSelect.addEventListener('change', () => {
    if (elViewerResSelect.value !== 'custom') {
      applyResolutionChoice(elViewerResSelect.value);
      return;
    }
    const current = resolveMaxResolution() || { width: 1920, height: 1080 };
    elResCustomW.value = String(current.width);
    elResCustomH.value = String(current.height);
    closeToolbarPopups();
    elResPopover.classList.remove('hidden');
    elResCustomW.focus();
    elResCustomW.select();
  });

  function submitCustomResolution(): void {
    const w = Math.round(Number(elResCustomW.value));
    const h = Math.round(Number(elResCustomH.value));
    if (!(w >= 320 && w <= 7680 && h >= 240 && h <= 4320)) {
      showToast('Kích thước hợp lệ: rộng 320–7680, cao 240–4320', 'error');
      return;
    }
    elResPopover.classList.add('hidden');
    applyResolutionChoice(`${w}x${h}`);
  }

  elBtnResCustomApply.addEventListener('click', submitCustomResolution);
  elBtnResCustomCancel.addEventListener('click', () => {
    elResPopover.classList.add('hidden');
    renderResolutionSelect();
    elViewerStage.focus();
  });
  for (const input of [elResCustomW, elResCustomH]) {
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') submitCustomResolution();
      if (e.key === 'Escape') elBtnResCustomCancel.click();
    });
  }

  /** Release every key / mouse button still held remotely (focus lost, window hidden, disconnect). */
  function releaseHeldRemoteInputs(): void {
    hotkeyKeysDown.clear();
    ctrlAltArmed = false;
    for (const [code, k] of pressedKeys) {
      sendRemoteInput({
        type: 'keyup',
        key: k.key,
        code,
        keyCode: k.keyCode,
        ctrlKey: false,
        shiftKey: false,
        altKey: false,
        metaKey: false,
      });
    }
    pressedKeys.clear();
    heldModifierCodes.clear();
    for (const btn of stageButtonsDown) {
      sendRemoteInput({
        type: 'mouseup',
        button: mapMouseButton(btn),
        x: lastMouseCoords.x,
        y: lastMouseCoords.y,
      });
    }
    stageButtonsDown.clear();
  }

  window.addEventListener('blur', releaseHeldRemoteInputs);
  elViewerStage.addEventListener('blur', releaseHeldRemoteInputs);
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) releaseHeldRemoteInputs();
  });

  // --- Viewer Toolbar Controls ---
  elViewerDisplaySelect.addEventListener('change', () => {
    try {
      const parsed = JSON.parse(elViewerDisplaySelect.value);
      activeRemoteDisplayId = parsed.displayId;
      sendClientSignaling({
        type: 'switch-display',
        sourceId: parsed.sourceId,
        displayId: parsed.displayId,
      });
      // "Theo màn hình" follows the newly selected display's size
      renderResolutionSelect();
      sendResolutionToHost();
    } catch {}
    elViewerStage.focus();
  });

  elViewerQualitySelect.addEventListener('change', () => {
    clientQuality = elViewerQualitySelect.value as Quality;
    sendClientSignaling({
      type: 'change-quality',
      quality: clientQuality,
    });
    void saveViewerQuality(clientQuality);
    showToast(`Chất lượng: ${QUALITY_LABEL[clientQuality]}`, 'info');
    elViewerStage.focus();
  });

  elBtnViewerScale.addEventListener('click', () => {
    isOriginalScale = !isOriginalScale;
    elBtnViewerScale.classList.toggle('active', isOriginalScale);
    elBtnViewerScale.title = isOriginalScale
      ? 'Đang: tỉ lệ 1:1. Nhấn để vừa khung hình'
      : 'Đang: vừa khung hình. Nhấn để xem tỉ lệ 1:1';
    applyVideoLayout();
  });

  // --- Clipboard, both ways ---
  // Copy here, paste there: the local clipboard is pushed to the host whenever it changes while the
  // viewer has focus, and right when the viewer regains focus (after copying in another app). Text
  // copied ON the remote arrives as 'clipboard-update' and is written here (applyRemoteClipboard).
  // The host shares in both directions only if its "clipboard sync" setting is on.
  const CLIPBOARD_POLL_MS = 800;
  const CLIPBOARD_MAX_BYTES = 60_000; // stays well under the DataChannel / MQTT message limits
  // Last text exchanged with the remote (sent or received): never pushed back automatically
  let lastClipboardSent = '';
  // OS clipboard change counter at the last check: unchanged = nothing new copied, skip reading it
  let lastClipboardToken: number | null = null;
  // The push in progress, if any: a Ctrl+V waits on it (see the keydown handler)
  let clipboardSyncPromise: Promise<void> | null = null;

  /**
   * Pushes this machine's clipboard when it changed since the last push. Unchanged text is never
   * resent automatically, so something copied ON the remote isn't overwritten by an old local value.
   */
  function syncClipboardToRemote(manual = false): Promise<void> {
    if (!sessionEstablished) return Promise.resolve();
    if (clipboardSyncPromise) return clipboardSyncPromise;
    clipboardSyncPromise = (async () => {
      if (!manual) {
        const token: number | null = await swiftdesk.getClipboardToken().catch(() => null);
        if (token !== null && token === lastClipboardToken) return;
        lastClipboardToken = token;
      }
      const text: string = (await swiftdesk.readClipboard().catch(() => '')) || '';
      if (!text) {
        if (manual) showToast('Clipboard hiện tại đang trống', 'info');
        return;
      }
      if (!manual && text === lastClipboardSent) return;
      if (new TextEncoder().encode(text).length > CLIPBOARD_MAX_BYTES) {
        if (manual || text !== lastClipboardSent) showToast('Nội dung clipboard quá lớn để gửi (tối đa ~60KB)', 'error');
        lastClipboardSent = text;
        return;
      }
      lastClipboardSent = text;
      // Sent directly, not through the key queue: the keys queued there (the V of a paste) are the ones
      // waiting for this push, so queueing it behind them would invert the order
      sendRemoteInput({ type: 'clipboard-set', text });
      if (manual) showToast('Đã gửi Clipboard sang máy đích', 'success');
    })().finally(() => {
      clipboardSyncPromise = null;
    });
    return clipboardSyncPromise;
  }

  window.addEventListener('focus', () => {
    syncClipboardToRemote();
  });
  window.setInterval(() => {
    if (document.hasFocus()) syncClipboardToRemote();
  }, CLIPBOARD_POLL_MS);

  elBtnViewerClipboard.addEventListener('click', () => {
    syncClipboardToRemote(true);
  });

  /** Text copied on the remote machine: make it pasteable here. */
  function applyRemoteClipboard(text: unknown): void {
    if (typeof text !== 'string' || !text) return;
    lastClipboardSent = text; // came from the remote: don't push it back
    swiftdesk.writeClipboard(text).catch(() => {});
    // Quiet confirmation on the clipboard button instead of a toast on every copy
    elBtnViewerClipboard.classList.remove('clip-received');
    void elBtnViewerClipboard.offsetWidth; // restart the animation
    elBtnViewerClipboard.classList.add('clip-received');
  }

  // Host: text copied on this machine while viewers are connected goes to each of them, over the
  // encrypted P2P data channel when it's up, else over the signaling path (relay)
  swiftdesk.onHostLocalClipboard((text: string) => {
    const msg = { type: 'clipboard-update', text };
    for (const [sessionId, peer] of hostPeers) {
      if (peer.reliableChannel?.readyState === 'open') {
        try {
          peer.reliableChannel.send(JSON.stringify(msg));
          continue;
        } catch {}
      }
      swiftdesk.sendSignalToClient(sessionId, msg);
    }
  });

  elViewerStats.addEventListener('click', async () => {
    if (!lastDiagnostics) return;
    await swiftdesk.writeClipboard(lastDiagnostics);
    showToast('Đã sao chép thông tin chẩn đoán kết nối', 'success');
  });

  elBtnViewerAltTab.addEventListener('click', () => {
    sendRemoteInput({ type: 'special-combo', combo: 'alt-tab' });
    closeToolbarPopups();
    elViewerStage.focus();
  });

  elBtnViewerWinKey.addEventListener('click', () => {
    sendRemoteInput({ type: 'special-combo', combo: 'win-key' });
    closeToolbarPopups();
    elViewerStage.focus();
  });

  function toggleViewerFullscreen(): void {
    if (!document.fullscreenElement) {
      // Esc locked first, so it's already the remote's on the first frame of fullscreen (see syncEscKeyLock)
      const kb = (navigator as any).keyboard;
      if (escGoesToRemote() && kb?.lock) kb.lock(['Escape']).catch(() => {});
      elViewerOverlay.requestFullscreen().catch(() => syncEscKeyLock()); // refused: not fullscreen, unlock
    } else {
      document.exitFullscreen().catch(() => {});
    }
  }

  elBtnViewerFullscreen.addEventListener('click', toggleViewerFullscreen);

  // --- Pixel-exact picture ---
  // When the stream already matches the viewing area (always the case with "Vừa khung xem"), it is
  // drawn at exactly one stream pixel per screen pixel: CSS size = stream size / devicePixelRatio, with
  // the corner snapped to a whole device pixel (a half-pixel offset would resample every frame). The
  // 1:1 button uses the same sizing. Anything else is fitted with object-fit: contain as before.
  const PIXEL_EXACT_MAX_UPSCALE = 1.06; // up to ~6% smaller than the stage: shown 1:1, not stretched
  const PIXEL_EXACT_MIN_SCALE = 0.995; // up to ~0.5% larger (encoder rounding): shown 1:1, edge cropped

  function applyVideoLayout(): void {
    const stage = elViewerStage.getBoundingClientRect();
    const dpr = window.devicePixelRatio || 1;
    for (const el of [elRemoteVideo, elRemoteCanvas] as HTMLElement[]) {
      const vw = el === elRemoteVideo ? elRemoteVideo.videoWidth : elRemoteCanvas.width;
      const vh = el === elRemoteVideo ? elRemoteVideo.videoHeight : elRemoteCanvas.height;
      const fit = vw && vh && stage.width && stage.height ? Math.min((stage.width * dpr) / vw, (stage.height * dpr) / vh) : 0;
      const exact = fit > 0 && (isOriginalScale || (fit >= PIXEL_EXACT_MIN_SCALE && fit <= PIXEL_EXACT_MAX_UPSCALE));
      el.classList.toggle('pixel-exact', exact);
      if (!exact) {
        el.style.width = el.style.height = el.style.left = el.style.top = '';
        continue;
      }
      const left = Math.round(stage.left * dpr + (stage.width * dpr - vw) / 2) / dpr - stage.left;
      const top = Math.round(stage.top * dpr + (stage.height * dpr - vh) / 2) / dpr - stage.top;
      el.style.width = `${vw / dpr}px`;
      el.style.height = `${vh / dpr}px`;
      el.style.left = `${left}px`;
      el.style.top = `${top}px`;
    }
  }

  // The stream's own size changes (new resolution from the host, encoder adapting)
  elRemoteVideo.addEventListener('resize', () => {
    if (elRemoteVideo.videoWidth && elRemoteVideo.videoHeight) {
      elStatRes.textContent = `${elRemoteVideo.videoWidth}x${elRemoteVideo.videoHeight}`;
    }
    applyVideoLayout();
  });

  // The viewing area changes (window resize, fullscreen, toolbar shown/hidden)
  new ResizeObserver(() => {
    applyVideoLayout();
    scheduleWindowResolutionUpdate();
  }).observe(elViewerStage);

  // Moving the window to a monitor with another scale factor changes physical pixels, not CSS size
  let dprQuery: MediaQueryList | null = null;
  function watchDevicePixelRatio(): void {
    dprQuery?.removeEventListener('change', onDevicePixelRatioChange);
    dprQuery = window.matchMedia(`(resolution: ${window.devicePixelRatio}dppx)`);
    dprQuery.addEventListener('change', onDevicePixelRatioChange);
  }
  function onDevicePixelRatioChange(): void {
    watchDevicePixelRatio();
    applyVideoLayout();
    scheduleWindowResolutionUpdate();
  }
  watchDevicePixelRatio();

  // --- Fullscreen: auto-hiding toolbar ---
  // The toolbar floats over the picture and slides away so the remote screen gets the whole monitor
  // (2560x1440 shown 1:1 on a 2560x1440 screen). It comes back after resting the mouse on the very top
  // edge, or on the grab handle, and leaves again when the mouse goes back to the picture. The edge
  // zone is tiny and needs a short dwell, so reaching for the Mac's menu bar doesn't trigger it.
  const TOOLBAR_REVEAL_EDGE_PX = 2;
  const TOOLBAR_REVEAL_DWELL_MS = 300;
  let toolbarRevealTimer: number | null = null;
  let toolbarHideTimer: number | null = null;
  let fullscreenHintShown = false;

  function isViewerFullscreen(): boolean {
    return document.fullscreenElement === elViewerOverlay;
  }

  function isToolbarBusy(): boolean {
    const active = document.activeElement;
    return (
      elViewerToolbar.matches(':hover') ||
      !elViewerKeysMenu.classList.contains('hidden') ||
      !elViewerDockMenu.classList.contains('hidden') ||
      !elResPopover.classList.contains('hidden') ||
      (active instanceof HTMLSelectElement && elViewerToolbar.contains(active))
    );
  }

  function revealToolbar(): void {
    if (toolbarHideTimer) {
      clearTimeout(toolbarHideTimer);
      toolbarHideTimer = null;
    }
    elViewerOverlay.classList.add('toolbar-revealed');
  }

  function scheduleToolbarHide(delayMs: number): void {
    if (!isViewerFullscreen() || toolbarHideTimer) return;
    toolbarHideTimer = window.setTimeout(() => {
      toolbarHideTimer = null;
      if (!isViewerFullscreen()) return;
      if (isToolbarBusy()) {
        scheduleToolbarHide(delayMs); // a menu / select is still in use: check again later
        return;
      }
      elViewerOverlay.classList.remove('toolbar-revealed');
    }, delayMs);
  }

  window.addEventListener('mousemove', (e) => {
    if (!isViewerFullscreen() || document.pointerLockElement) return; // locked: clientY is frozen
    if (atToolbarRevealEdge(e)) {
      if (!toolbarRevealTimer) {
        toolbarRevealTimer = window.setTimeout(() => {
          toolbarRevealTimer = null;
          revealToolbar();
        }, TOOLBAR_REVEAL_DWELL_MS);
      }
      return;
    }
    if (toolbarRevealTimer) {
      clearTimeout(toolbarRevealTimer);
      toolbarRevealTimer = null;
    }
    const overToolbar = elViewerToolbar.contains(e.target as Node);
    if (elViewerOverlay.classList.contains('toolbar-revealed') && !overToolbar) scheduleToolbarHide(400);
  });

  elViewerToolbarTab.addEventListener('mouseenter', revealToolbar);
  elViewerToolbarTab.addEventListener('click', revealToolbar);
  elViewerToolbar.addEventListener('mouseenter', revealToolbar);
  elViewerToolbar.addEventListener('mouseleave', () => scheduleToolbarHide(600));

  document.addEventListener('fullscreenchange', () => {
    const fullscreen = isViewerFullscreen();
    elViewerOverlay.classList.toggle('is-fullscreen', fullscreen);
    syncEscKeyLock();
    if (fullscreen) {
      // Show where the toolbar went, then tuck it away
      revealToolbar();
      scheduleToolbarHide(2500);
      if (!fullscreenHintShown) {
        fullscreenHintShown = true;
        const edge = DOCK_EDGE_NAME[toolbarDock()];
        const exitKey = hotkeyFor('fullscreen');
        const escNote = escGoesToRemote()
          ? `. Esc gửi cho máy đích; thoát toàn màn hình: ${exitKey ? `${formatHotkey(exitKey)} hoặc ` : ''}giữ Esc 2 giây`
          : '';
        showToast(`Toàn màn hình: đưa chuột sát mép ${edge} để hiện thanh công cụ${escNote}`, 'info', escNote ? 7000 : undefined);
      }
    } else {
      elViewerOverlay.classList.remove('toolbar-revealed');
      // Left by holding Esc: Chromium keeps that Esc's keyup, so the remote would see Esc held down
      if (pressedKeys.has('Escape')) sendRemoteKeyUp('Escape', 27, 'Escape');
    }
    syncTitleBarHeight();
    elViewerStage.focus();
  });

  // --- Toolbar dock (top / left / right / bottom) ---
  // macOS shows its menu bar when the mouse reaches the top of a fullscreen window, right over a top
  // toolbar: docking it on another edge avoids that. Docked on top (windowed) the toolbar is also the
  // window's title bar; otherwise a slim title strip holds the window controls.
  type ToolbarDock = 'top' | 'left' | 'right' | 'bottom';
  const elDockSeg = document.getElementById('viewer-dock-seg')!;

  function toolbarDock(): ToolbarDock {
    return currentConfig?.viewerToolbarDock || 'top';
  }

  function atToolbarRevealEdge(e: MouseEvent): boolean {
    const dock = toolbarDock();
    if (dock === 'bottom') return e.clientY >= window.innerHeight - 1 - TOOLBAR_REVEAL_EDGE_PX;
    if (dock === 'left') return e.clientX <= TOOLBAR_REVEAL_EDGE_PX;
    if (dock === 'right') return e.clientX >= window.innerWidth - 1 - TOOLBAR_REVEAL_EDGE_PX;
    return e.clientY <= TOOLBAR_REVEAL_EDGE_PX;
  }

  /** Native caption buttons / traffic lights follow the height of whatever is the title bar now. */
  function syncTitleBarHeight(): void {
    const viewing = !elViewerOverlay.classList.contains('hidden');
    const height = viewing && toolbarDock() !== 'top' ? 34 : 48;
    swiftdesk.setTitleBarHeight(height);
  }

  const DOCK_EDGE_NAME: Record<ToolbarDock, string> = { top: 'trên', left: 'trái', right: 'phải', bottom: 'dưới' };

  function applyToolbarDock(): void {
    const dock = toolbarDock();
    for (const d of ['top', 'left', 'right', 'bottom']) elViewerOverlay.classList.toggle(`dock-${d}`, d === dock);
    for (const seg of [elDockSeg, elSetDockSeg]) {
      seg.querySelectorAll<HTMLButtonElement>('button[data-dock]').forEach((b) => b.classList.toggle('on', b.dataset.dock === dock));
    }
    elBtnViewerFullscreen.title = `Toàn màn hình (thanh công cụ tự ẩn, đưa chuột sát mép ${DOCK_EDGE_NAME[dock]} để hiện lại)`;
    syncTitleBarHeight();
  }

  async function setToolbarDock(dock: ToolbarDock): Promise<void> {
    const res = await swiftdesk.updateSettings({ viewerToolbarDock: dock });
    if (res.config) currentConfig = res.config;
    closeToolbarPopups(); // the menu belongs to the old edge
    applyToolbarDock();
  }

  // In the toolbar's own position menu, and in Settings (reachable even with no session open)
  const elSetDockSeg = document.getElementById('set-dock-seg')!;
  for (const seg of [elDockSeg, elSetDockSeg]) {
    seg.addEventListener('click', async (e) => {
      const b = (e.target as Element).closest<HTMLButtonElement>('button[data-dock]');
      if (!b || !b.dataset.dock) return;
      e.stopPropagation();
      await setToolbarDock(b.dataset.dock as ToolbarDock);
      if (seg === elDockSeg) elViewerStage.focus();
    });
  }

  elBtnViewerDisconnect.addEventListener('click', () => {
    cancelReconnect();
    disconnectClientViewer(true);
  });

  // ============================================================================
  // PART 4: UI EVENT LISTENERS & INITIALIZATION
  // ============================================================================

  elBtnCopyCloudId.addEventListener('click', async () => {
    if (!currentConfig?.deviceId) return;
    await swiftdesk.writeClipboard(currentConfig.deviceId);
    showToast(`Đã sao chép Mã ID: ${currentConfig.deviceId}`, 'success');
  });

  function setPassVisible(visible: boolean): void {
    elHostPassInput.type = visible ? 'text' : 'password';
    elBtnTogglePass.innerHTML = `<svg class="ic"><use href="#${visible ? 'i-eye-off' : 'i-eye'}" /></svg>`;
    elBtnTogglePass.title = visible ? 'Ẩn mật khẩu' : 'Hiện mật khẩu';
  }

  /** The ✓ button only appears while the field differs from the saved password. */
  function updatePassDirty(): void {
    elBtnSavePass.classList.toggle('hidden', !currentConfig || elHostPassInput.value === currentConfig.password);
  }

  elBtnTogglePass.addEventListener('click', () => {
    setPassVisible(elHostPassInput.type === 'password');
  });

  elBtnRandomPass.addEventListener('click', async () => {
    const res = await swiftdesk.generatePassword();
    if (res.success) {
      currentConfig = res.config;
      elHostPassInput.value = res.password;
      setPassVisible(true);
      updatePassDirty();
      showToast('Đã tạo mật khẩu mới', 'success');
    }
  });

  elBtnSavePass.addEventListener('click', async () => {
    const val = elHostPassInput.value.trim();
    if (val.length < 4) {
      showToast('Mật khẩu cần ít nhất 4 ký tự', 'error');
      return;
    }
    const res = await swiftdesk.setPassword(val);
    if (res.success) {
      currentConfig = res.config;
      updatePassDirty();
      showToast('Đã lưu mật khẩu', 'success');
    }
  });

  elHostPassInput.addEventListener('input', updatePassDirty);
  elHostPassInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      if (!elBtnSavePass.classList.contains('hidden')) elBtnSavePass.click();
    }
  });

  elChkAutostart.addEventListener('change', async () => {
    const res = await swiftdesk.updateSettings({ autoStart: elChkAutostart.checked });
    if (res.config) {
      currentConfig = res.config;
      renderConfigUI();
      showToast(
        elChkAutostart.checked
          ? 'Đã bật tự động khởi động cùng Windows / macOS'
          : 'Đã tắt tự động khởi động',
        'success'
      );
    }
  });

  elChkMinimizeTray.addEventListener('change', async () => {
    const res = await swiftdesk.updateSettings({ minimizeToTray: elChkMinimizeTray.checked });
    if (res.config) currentConfig = res.config;
  });

  elChkClipboardSync.addEventListener('change', async () => {
    const res = await swiftdesk.updateSettings({ allowClipboardSync: elChkClipboardSync.checked });
    if (res.config) currentConfig = res.config;
  });

  elChkSmoothing.addEventListener('change', async () => {
    const res = await swiftdesk.updateSettings({ adaptiveSmoothing: elChkSmoothing.checked });
    if (res.config) currentConfig = res.config;
    // Takes effect on the next stats tick of a running session (turning it off drops the delay at once)
    if (!elChkSmoothing.checked && smoothingMs > 0) setViewerPlayoutDelay(0);
  });

  elChkPauseIme.addEventListener('change', async () => {
    const res = await swiftdesk.updateSettings({ pauseImeInGame: elChkPauseIme.checked });
    if (res.config) currentConfig = res.config;
  });

  elChkSyncDisplay.addEventListener('change', async () => {
    const res = await swiftdesk.updateSettings({ syncDisplayToViewer: elChkSyncDisplay.checked });
    if (res.config) currentConfig = res.config;
    showToast(
      elChkSyncDisplay.checked
        ? 'Bật: từ lần kết nối sau, máy này dùng màn hình ảo giống màn hình máy điều khiển (tới 120 Hz)'
        : 'Tắt: máy này truyền các màn hình sẵn có',
      'info',
      5000
    );
  });

  elBtnSaveHostCfg.addEventListener('click', async () => {
    const deviceName = elInputDeviceName.value.trim() || 'My Computer';
    const listenPort = parseInt(elInputListenPort.value, 10) || 9876;
    const res = await swiftdesk.updateSettings({ deviceName, listenPort });
    if (!res.success && res.error) {
      showToast(res.error, 'error');
      return;
    }
    currentConfig = res.config;
    renderConfigUI();
    showToast(`Đã áp dụng cấu hình (Port ${currentConfig.listenPort})`, 'success');
  });

  elBtnRefreshNet.addEventListener('click', async () => {
    localNetworks = await swiftdesk.getNetworks();
    renderNetworks();
    showToast('Đã làm mới danh sách địa chỉ IP mạng', 'info');
  });

  elConnectForm.addEventListener('submit', (e) => {
    e.preventDefault();
    const rawTarget = elRemoteIpInput.value.trim();
    if (!rawTarget) return;
    const password = elRemotePassInput.value.trim();

    if (isCloudDeviceId(rawTarget)) {
      connectViaCloudId({
        targetDeviceId: rawTarget,
        password,
      });
    } else {
      const { ip, port } = parseIpPort(rawTarget, 9876);
      connectViaDirectIp({ ip, port, password });
    }
  });

  async function refreshSavedDevicesOnlineStatus(): Promise<void> {
    if (!currentConfig?.savedDevices?.length) return;
    const probed = await swiftdesk.probeSavedDevices();
    currentConfig.savedDevices = probed;
    renderSavedDevices(probed);
  }

  elBtnPingSaved.addEventListener('click', async () => {
    await refreshSavedDevicesOnlineStatus();
    showToast('Đã kiểm tra trạng thái Online của các thiết bị đã lưu', 'info');
  });

  elBtnMacPermissions.addEventListener('click', async () => {
    const perms = await swiftdesk.checkMacPermissions(true);
    if (perms.accessibility && perms.screen) {
      elMacBanner.classList.add('hidden');
      showToast('Đã cấp đủ quyền trên macOS!', 'success');
    } else {
      showToast('Vui lòng bật quyền trong System Settings > Privacy & Security', 'info');
    }
  });

  // --- Glass UI: shell behaviour ---
  function formatIdForDisplay(id: string | undefined): string {
    return String(id || '').replace(/-/g, ' ');
  }

  function renderCloudStatus(online: boolean, deviceId?: string): void {
    elCloudStatusPill.classList.toggle('online', online);
    elCloudStatusText.textContent = online ? 'Online' : 'Đang kết nối…';
    elCloudStatusPill.title = online
      ? `Mã ID ${deviceId || currentConfig?.deviceId || ''} sẵn sàng qua Internet`
      : 'Đang kết nối máy chủ Mã ID…';
  }

  // Quality: icon buttons drive the (hidden) select the connection code reads; the choice is remembered
  function renderQualitySeg(): void {
    const value = elRemoteQualitySelect.value || 'ultra';
    elQualitySeg.querySelectorAll<HTMLButtonElement>('button[data-q]').forEach((b) => {
      const on = b.dataset.q === value;
      b.classList.toggle('on', on);
      b.setAttribute('role', 'radio');
      b.setAttribute('aria-checked', String(on));
    });
  }

  async function saveViewerQuality(quality: Quality): Promise<void> {
    elRemoteQualitySelect.value = quality;
    renderQualitySeg();
    const res = await swiftdesk.updateSettings({ defaultQuality: quality });
    if (res.config && elRemoteQualitySelect.value === quality) currentConfig = res.config;
  }

  elQualitySeg.addEventListener('click', (e) => {
    const b = (e.target as Element).closest<HTMLButtonElement>('button[data-q]');
    if (isQuality(b?.dataset.q)) void saveViewerQuality(b.dataset.q);
  });

  // Drawers: settings and the user guide (all explanations live in the guide)
  function openDrawer(drawer: HTMLElement): void {
    for (const d of [elSettingsDrawer, elGuideDrawer]) {
      const open = d === drawer;
      d.classList.toggle('open', open);
      d.setAttribute('aria-hidden', String(!open));
    }
    document.body.classList.add('drawer-open');
  }

  function closeDrawers(): void {
    for (const d of [elSettingsDrawer, elGuideDrawer]) {
      d.classList.remove('open');
      d.setAttribute('aria-hidden', 'true');
    }
    document.body.classList.remove('drawer-open');
  }

  /** Lowercase without Vietnamese diacritics, so "tieng viet" finds "tiếng Việt". */
  function foldText(text: string): string {
    return text.normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/đ/g, 'd').replace(/Đ/g, 'd').toLowerCase();
  }

  function filterGuide(query: string): void {
    const q = foldText(query.trim());
    elGuideBody.querySelectorAll<HTMLDetailsElement>('details.acc').forEach((d) => {
      const match = !q || foldText(d.textContent || '').includes(q);
      d.classList.toggle('hidden', !match);
      if (q && match) d.open = true;
    });
  }

  function openGuide(sectionId?: string): void {
    openDrawer(elGuideDrawer);
    if (!sectionId) return;
    const section = document.getElementById(sectionId) as HTMLDetailsElement | null;
    if (!section) return;
    elGuideSearch.value = '';
    filterGuide('');
    // Only the section that was asked about stays open
    elGuideBody.querySelectorAll<HTMLDetailsElement>('details.acc').forEach((d) => (d.open = d === section));
    section.scrollIntoView({ block: 'start', behavior: 'smooth' });
    section.classList.add('flash');
    window.setTimeout(() => section.classList.remove('flash'), 1200);
  }

  elBtnOpenGuide.addEventListener('click', () => openGuide());
  elBtnOpenSettings.addEventListener('click', () => openDrawer(elSettingsDrawer));
  elBtnTrustedSummary.addEventListener('click', () => {
    openDrawer(elSettingsDrawer);
    document.getElementById('trusted-group')?.scrollIntoView({ block: 'nearest' });
  });
  elDrawerScrim.addEventListener('click', closeDrawers);
  document.querySelectorAll('[data-close-drawer]').forEach((b) => b.addEventListener('click', closeDrawers));
  document.addEventListener('click', (e) => {
    const link = (e.target as Element).closest?.('[data-guide]') as HTMLElement | null;
    if (!link) return;
    e.preventDefault();
    openGuide(link.dataset.guide);
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && document.body.classList.contains('drawer-open') && elViewerOverlay.classList.contains('hidden')) {
      closeDrawers();
    }
  });
  elGuideSearch.addEventListener('input', () => filterGuide(elGuideSearch.value));

  // Background: the drifting color pauses while nobody is looking at FalconDesk (window not in front,
  // hidden) or while this machine is being controlled, so glass panels aren't re-blurred every frame
  // during a remote session or a game. The main screen isn't painted at all behind the viewer.
  let hostingActive = false;
  function updateCalm(): void {
    document.body.classList.toggle('calm', hostingActive || document.hidden || !document.hasFocus());
  }
  window.addEventListener('focus', updateCalm);
  window.addEventListener('blur', updateCalm);
  document.addEventListener('visibilitychange', updateCalm);
  let wasViewing = false;
  new MutationObserver(() => {
    const viewing = !elViewerOverlay.classList.contains('hidden');
    document.body.classList.toggle('viewing', viewing);
    if (viewing !== wasViewing) {
      wasViewing = viewing;
      syncTitleBarHeight();
    }
  }).observe(elViewerOverlay, { attributes: true, attributeFilter: ['class'] });
  updateCalm();

  // --- Register IPC Listeners from Main Process ---
  swiftdesk.onStartHostWebRTC(startHostSession);

  swiftdesk.onSignalFromClient((data: any) => {
    handleHostSignalFromClient(data);
  });

  swiftdesk.onPeerDisconnected((data: { sessionId: string }) => {
    pendingHostSettings.delete(data.sessionId);
    cleanupHostSession(data.sessionId);
  });

  swiftdesk.onSessionsUpdated((data: any) => {
    renderActiveIncomingSessions(data.sessions || []);
    if (data.trustedControllers && currentConfig) {
      currentConfig.trustedControllers = data.trustedControllers;
      renderTrustedControllers(data.trustedControllers);
    }
  });

  swiftdesk.onConfigUpdated((cfg: AppConfig) => {
    currentConfig = cfg;
    renderConfigUI();
  });

  swiftdesk.onClientCloudMessage((msg: any) => {
    handleClientSignalingMessage(msg);
  });

  swiftdesk.onCloudStatus((status: { online: boolean; deviceId: string }) => {
    renderCloudStatus(status.online, status.deviceId);
  });

  // --- Bootstrap on Load ---
  async function init(): Promise<void> {
    const boot = await swiftdesk.getBootstrap();
    currentConfig = boot.config;
    currentPlatform = boot.platform;
    applyToolbarDock();
    localNetworks = boot.networks || [];
    captureAvailable = await swiftdesk.isCaptureAvailable().catch(() => false);

    renderCloudStatus(!!boot.cloudOnline, currentConfig.deviceId);

    if (
      boot.platform === 'darwin' &&
      (!boot.macPermissions?.accessibility || !boot.macPermissions?.screen)
    ) {
      elMacBanner.classList.remove('hidden');
    }

    renderConfigUI();
    renderActiveIncomingSessions(boot.activeSessions || []);

    setTimeout(refreshSavedDevicesOnlineStatus, 1200);
    setInterval(refreshSavedDevicesOnlineStatus, 15000);
  }

  init();
})();
