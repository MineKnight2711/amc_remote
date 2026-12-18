import * as dgram from 'dgram';
import * as os from 'os';

/**
 * True if an IPv6 address is an Internet-routable Global Unicast Address (2000::/3),
 * excluding Teredo (2001:0::/32), 6to4 (2002::/16), documentation (2001:db8::/32),
 * ULA (fc00::/7, fd00::/8), and link-local (fe80::/10).
 */
export function isGlobalUnicastIpv6(rawIp: string): boolean {
  const ip = rawIp.trim().toLowerCase().replace(/^\[|\]$/g, '').split('%')[0];
  if (!ip.includes(':') || ip.startsWith('::ffff:')) return false;
  const firstHextet = parseInt(ip.split(':')[0] || '0', 16);
  if (Number.isNaN(firstHextet)) return false;
  // Global unicast is 2000::/3 (0x2000 - 0x3fff)
  if (firstHextet < 0x2000 || firstHextet > 0x3fff) return false;
  // Exclude Teredo (2001:0000::/32), 6to4 (2002::/16), and RFC 3849 doc (2001:db8::/32)
  if (firstHextet === 0x2002) return false;
  if (firstHextet === 0x2001) {
    const second = ip.split(':')[1] || '';
    if (second === '' || second === '0' || second === '0000' || second === 'db8' || second === '0db8') {
      return false;
    }
  }
  return true;
}

/**
 * Finds the best Internet-routable Global Unicast IPv6 address on this machine.
 * Used when Chromium's WebRTC hits its hardcoded kMaxIPv6Networks = 5 limit on Windows
 * (e.g. when router ULA fd00:: + VPN fdfd:: + Teredo 2001:0:: fill the 5 slots and push
 * the real ISP global IPv6 like 2405:... out of WebRTC's candidate list).
 */
export function findBestGlobalIpv6(): string | null {
  const nets = os.networkInterfaces();
  const candidates: Array<{ address: string; score: number }> = [];

  for (const [name, addrs] of Object.entries(nets)) {
    if (!addrs) continue;
    const lower = name.toLowerCase();
    const isVpnOrTunnel = /radmin|vpn|teredo|tailscale|zerotier|wireguard|tun|tap|vethernet|wsl|docker|hyper-v/i.test(
      lower
    );
    for (const addr of addrs) {
      if (addr.family !== 'IPv6' || addr.internal) continue;
      if (!isGlobalUnicastIpv6(addr.address)) continue;
      // Prefer physical LAN/Wi-Fi adapters over virtual/tunnel adapters, and /64 SLAAC or /128 DHCPv6
      const score = (isVpnOrTunnel ? 0 : 10) + (addr.cidr?.endsWith('/64') ? 2 : 1);
      candidates.push({ address: addr.address, score });
    }
  }

  candidates.sort((a, b) => b.score - a.score);
  return candidates[0]?.address ?? null;
}

interface RemoteProxy {
  remoteIp: string;
  remotePort: number;
  localSocket: dgram.Socket;
  localPort: number;
}

interface BridgeEntry {
  owner: string;
  globalIp: string;
  globalPort: number;
  globalSocket: dgram.Socket;
  localIp: string;
  localPort: number;
  proxies: Map<string, RemoteProxy>;
  defaultProxy: RemoteProxy | null;
}

const MAX_PROXIES_PER_OWNER = 6;
const SOCKET_BUF_BYTES = 2 * 1024 * 1024;

function tuneSocketBuffers(sock: dgram.Socket): void {
  try {
    sock.setRecvBufferSize(SOCKET_BUF_BYTES);
    sock.setSendBufferSize(SOCKET_BUF_BYTES);
  } catch {
    // OS cap may reject 2 MB; keep default
  }
}

function bindSocket(sock: dgram.Socket, ip: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const onError = (err: Error) => {
      sock.removeListener('listening', onListening);
      reject(err);
    };
    const onListening = () => {
      sock.removeListener('error', onError);
      resolve(sock.address().port);
    };
    sock.once('error', onError);
    sock.once('listening', onListening);
    sock.bind(0, ip);
  });
}

/**
 * Transparent UDPv6 bridge between Chromium's bound local IPv6 host socket (e.g. ULA fd00::)
 * and the machine's real Global Unicast IPv6 address (e.g. 2405:...) when Chromium failed to
 * gather the global address due to libwebrtc's kMaxIPv6Networks = 5 cap.
 */
export class GlobalIpv6Bridge {
  private bridges = new Map<string, BridgeEntry>();

  public async ensureBridge(
    owner: string,
    localIp: string,
    localPort: number
  ): Promise<{ globalIp: string; globalPort: number } | null> {
    const existing = this.bridges.get(owner);
    if (existing) {
      return { globalIp: existing.globalIp, globalPort: existing.globalPort };
    }

    const globalIp = findBestGlobalIpv6();
    if (!globalIp) return null;

    const cleanLocalIp = localIp.trim().replace(/^\[|\]$/g, '');
    if (!cleanLocalIp.includes(':') || !localPort) return null;

    const globalSocket = dgram.createSocket('udp6');
    let globalPort: number;
    try {
      globalPort = await bindSocket(globalSocket, globalIp);
      tuneSocketBuffers(globalSocket);
    } catch (err) {
      try {
        globalSocket.close();
      } catch {}
      console.warn(`[IPv6Bridge] Failed to bind ${globalIp}:`, (err as Error).message);
      return null;
    }

    const entry: BridgeEntry = {
      owner,
      globalIp,
      globalPort,
      globalSocket,
      localIp: cleanLocalIp,
      localPort,
      proxies: new Map(),
      defaultProxy: null,
    };

    globalSocket.on('error', (err) => {
      console.warn(`[IPv6Bridge] global socket error (${owner}):`, err.message);
    });

    globalSocket.on('message', (msg, rinfo) => {
      const key = `${rinfo.address.toLowerCase()}|${rinfo.port}`;
      const proxy = entry.proxies.get(key) || entry.defaultProxy;
      if (proxy) {
        // Update target if this came through defaultProxy from a new peer-reflexive port
        if (!entry.proxies.has(key) && entry.proxies.size < MAX_PROXIES_PER_OWNER) {
          void this.createProxy(entry, rinfo.address, rinfo.port).then((p) => {
            if (p) p.localSocket.send(msg, entry.localPort, entry.localIp);
          });
          return;
        }
        proxy.localSocket.send(msg, entry.localPort, entry.localIp);
      } else if (entry.proxies.size < MAX_PROXIES_PER_OWNER) {
        // Inbound packet arrived before remote candidate was mapped: create proxy on the fly
        void this.createProxy(entry, rinfo.address, rinfo.port).then((p) => {
          if (p) p.localSocket.send(msg, entry.localPort, entry.localIp);
        });
      }
    });

    this.bridges.set(owner, entry);
    console.log(
      `[IPv6Bridge] Active for ${owner}: global [${globalIp}]:${globalPort} <-> local [${cleanLocalIp}]:${localPort}`
    );
    return { globalIp, globalPort };
  }

  public async mapRemote(
    owner: string,
    remoteIp: string,
    remotePort: number
  ): Promise<{ proxyIp: string; proxyPort: number } | null> {
    const entry = this.bridges.get(owner);
    if (!entry) return null;

    const cleanRemote = remoteIp.trim().replace(/^\[|\]$/g, '');
    if (!isGlobalUnicastIpv6(cleanRemote) || !remotePort) return null;

    const proxy = await this.createProxy(entry, cleanRemote, remotePort);
    if (!proxy) return null;
    return { proxyIp: entry.localIp, proxyPort: proxy.localPort };
  }

  private async createProxy(
    entry: BridgeEntry,
    remoteIp: string,
    remotePort: number
  ): Promise<RemoteProxy | null> {
    const key = `${remoteIp.toLowerCase()}|${remotePort}`;
    const existing = entry.proxies.get(key);
    if (existing) return existing;
    if (entry.proxies.size >= MAX_PROXIES_PER_OWNER) return null;

    const localSocket = dgram.createSocket('udp6');
    let localPort: number;
    try {
      localPort = await bindSocket(localSocket, entry.localIp);
      tuneSocketBuffers(localSocket);
    } catch {
      try {
        localSocket.close();
      } catch {}
      return null;
    }

    const proxy: RemoteProxy = {
      remoteIp,
      remotePort,
      localSocket,
      localPort,
    };

    localSocket.on('error', () => {});
    localSocket.on('message', (msg, rinfo) => {
      // Track Chromium's actual bound port in case it differs from initial candidate
      if (rinfo.port) entry.localPort = rinfo.port;
      entry.globalSocket.send(msg, remotePort, remoteIp);
    });

    entry.proxies.set(key, proxy);
    if (!entry.defaultProxy) entry.defaultProxy = proxy;
    return proxy;
  }

  public releaseOwner(owner: string): void {
    const entry = this.bridges.get(owner);
    if (!entry) return;
    this.bridges.delete(owner);
    try {
      entry.globalSocket.close();
    } catch {}
    for (const p of entry.proxies.values()) {
      try {
        p.localSocket.close();
      } catch {}
    }
    entry.proxies.clear();
  }

  public releaseAll(): void {
    for (const owner of [...this.bridges.keys()]) {
      this.releaseOwner(owner);
    }
  }
}
