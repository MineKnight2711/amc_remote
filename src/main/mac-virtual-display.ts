/**
 * macOS host: a virtual screen shaped like the viewer's monitor (its pixels and refresh rate) while
 * someone is connected. A headless Mac only has a dummy screen (e.g. BetterDisplay's free one, locked at
 * 60 Hz); macOS can only be captured as fast as its screen refreshes, so that capped every stream at 60 FPS.
 *
 * The display itself lives in a small native helper (native/mac-virtual-display, built into
 * dist/native/swiftdesk-vdisplay): its display and mirroring vanish with the process, so a crash or quit
 * of SwiftDesk (its stdin pipe closes) can never leave the Mac with a stray screen.
 */
import { ChildProcess, spawn } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { app, screen } from 'electron';
import { ViewerDisplayInfo } from '../shared/types';

/** Highest refresh rate worth asking for: what the 120 FPS (Ultimate) stream can use. */
export const MAX_SYNC_HZ = 120;
// Biggest virtual screen created (a 5K viewer gets 4K): capture and software encoding cost grow with it
const MAX_WIDTH = 3840;
const MAX_HEIGHT = 2160;
const START_TIMEOUT_MS = 8000;

export interface VirtualDisplayTarget {
  width: number;
  height: number;
  hz: number;
  hiDPI: boolean;
}

/** Validates the viewer's report (it comes over the network). */
export function parseViewerDisplay(raw: unknown): ViewerDisplayInfo | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  const width = Math.round(Number(r.width));
  const height = Math.round(Number(r.height));
  const refreshRate = Number(r.refreshRate);
  const scaleFactor = Number(r.scaleFactor);
  if (!(width >= 640 && width <= 16384 && height >= 480 && height <= 16384)) return null;
  return {
    width,
    height,
    refreshRate: refreshRate > 0 && refreshRate <= 1000 ? refreshRate : 60,
    scaleFactor: scaleFactor > 0 && scaleFactor <= 4 ? scaleFactor : 1,
  };
}

/** The viewer's pixels (capped at 4K, even sizes) and its refresh rate, capped at 120 Hz. */
export function targetForViewer(viewer: ViewerDisplayInfo): VirtualDisplayTarget {
  const fit = Math.min(1, MAX_WIDTH / viewer.width, MAX_HEIGHT / viewer.height);
  // Never above what was asked (an older viewer may report 2561 for a 2560 screen)
  const even = (v: number) => Math.max(2, Math.floor(v / 2) * 2);
  return {
    width: even(viewer.width * fit),
    height: even(viewer.height * fit),
    hz: Math.max(30, Math.min(MAX_SYNC_HZ, Math.round(viewer.refreshRate))),
    // A Retina viewer (2x) gets a Retina screen; 1.25-1.75x Windows scaling has no exact macOS match,
    // so those get the plain 1x screen at their full pixel count (sharpest, cheapest to capture)
    hiDPI: viewer.scaleFactor >= 2,
  };
}

interface ActiveDisplay extends VirtualDisplayTarget {
  displayId: number;
  mirrored: number[];
}

export class MacVirtualDisplay {
  private child: ChildProcess | null = null;
  private active: ActiveDisplay | null = null;
  private starting: Promise<number | null> | null = null;
  private stopTimer: NodeJS.Timeout | null = null;

  constructor(
    private readonly binary: string = path.join(
      app.getAppPath().endsWith('.asar') ? process.resourcesPath : path.join(__dirname, '..'),
      'native',
      'swiftdesk-vdisplay'
    )
  ) {}

  public isAvailable(): boolean {
    return process.platform === 'darwin' && fs.existsSync(this.binary);
  }

  public activeDisplayId(): number | null {
    return this.active?.displayId ?? null;
  }

  /** Screens that mirror the virtual one: the same picture, so the viewer isn't offered them. */
  public mirroredDisplayIds(): Set<string> {
    return new Set((this.active?.mirrored || []).map(String));
  }

  /**
   * Makes sure a virtual screen for this viewer exists; resolves to its display id (null: not
   * available, failed, or timed out — the session then streams the existing screens as before).
   */
  public async ensure(viewer: ViewerDisplayInfo, keepExisting = false): Promise<number | null> {
    this.cancelStop();
    if (!this.isAvailable()) return null;
    const target = targetForViewer(viewer);
    if (this.starting) await this.starting.catch(() => null);
    if (this.active && (keepExisting || this.matches(target))) return this.active.displayId;

    this.starting = this.start(target);
    try {
      return await this.starting;
    } finally {
      this.starting = null;
    }
  }

  /** Removes the screen after a grace period, so a quick reconnect finds it still there. */
  public scheduleStop(delayMs: number): void {
    if (!this.child && !this.starting) return;
    this.cancelStop();
    this.stopTimer = setTimeout(() => {
      this.stopTimer = null;
      void this.stopNow();
    }, delayMs);
  }

  public stopNow(): Promise<void> {
    this.cancelStop();
    const child = this.child;
    this.child = null;
    this.active = null;
    if (!child || child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
    console.log('[VirtualDisplay] Removing the virtual screen');
    return new Promise((resolve) => {
      const killTimer = setTimeout(() => {
        try {
          child.kill('SIGKILL');
        } catch {}
        resolve();
      }, 2000);
      child.once('exit', () => {
        clearTimeout(killTimer);
        resolve();
      });
      try {
        child.stdin?.end('quit\n');
      } catch {}
      try {
        child.kill('SIGTERM');
      } catch {}
    });
  }

  private matches(t: VirtualDisplayTarget): boolean {
    const a = this.active;
    return !!a && a.width === t.width && a.height === t.height && a.hz === t.hz && a.hiDPI === t.hiDPI;
  }

  private cancelStop(): void {
    if (this.stopTimer) {
      clearTimeout(this.stopTimer);
      this.stopTimer = null;
    }
  }

  private async start(target: VirtualDisplayTarget): Promise<number | null> {
    await this.stopNow();
    const args = [String(target.width), String(target.height), String(target.hz)];
    if (target.hiDPI) args.push('--hidpi');
    console.log(`[VirtualDisplay] Creating ${target.width}x${target.height} @ ${target.hz} Hz${target.hiDPI ? ' HiDPI' : ''}`);

    return new Promise<number | null>((resolve) => {
      let child: ChildProcess;
      try {
        child = spawn(this.binary, args, { stdio: ['pipe', 'pipe', 'pipe'] });
      } catch (err) {
        console.warn('[VirtualDisplay] Could not start the helper:', (err as Error).message);
        resolve(null);
        return;
      }
      this.child = child;
      let settled = false;
      const finish = (id: number | null) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(id);
      };
      const timer = setTimeout(() => {
        console.warn('[VirtualDisplay] The helper did not report a screen in time');
        if (this.child === child) void this.stopNow();
        finish(null);
      }, START_TIMEOUT_MS);

      const onLine = (line: string) => {
        let msg: any;
        try {
          msg = JSON.parse(line);
        } catch {
          console.log(`[VirtualDisplay] ${line}`);
          return;
        }
        if (msg.ok === true && Number(msg.displayId) > 0) {
          const displayId = Number(msg.displayId);
          this.active = { ...target, displayId, mirrored: (msg.mirrored || []).map(Number) };
          console.log(
            `[VirtualDisplay] Ready: display ${displayId} ${msg.width}x${msg.height} (points ${msg.pointsWidth} wide) ` +
              `@ ${Number(msg.hz).toFixed(2)} Hz (asked ${msg.requestedHz}, exact mode ${msg.modeFound ? 'found' : 'MISSING'}), ` +
              `mirrors [${(msg.mirrored || []).join(', ')}] scope=${msg.scope} configError=${msg.configError}`
          );
          // Electron's screen module learns about the display asynchronously: its bounds are needed
          void waitForElectronDisplay(displayId).then(() => finish(displayId));
        } else if (msg.ok === false) {
          console.warn(`[VirtualDisplay] Helper failed: ${msg.error}`);
          finish(null);
        } else if (msg.event) {
          console.log(`[VirtualDisplay] Helper event: ${msg.event}`);
        }
      };

      let buffered = '';
      child.stdout?.setEncoding('utf8');
      child.stdout?.on('data', (chunk: string) => {
        buffered += chunk;
        let nl: number;
        while ((nl = buffered.indexOf('\n')) >= 0) {
          const line = buffered.slice(0, nl).trim();
          buffered = buffered.slice(nl + 1);
          if (line) onLine(line);
        }
      });
      child.stderr?.setEncoding('utf8');
      child.stderr?.on('data', (chunk: string) => {
        const text = chunk.trim();
        if (text) console.warn(`[VirtualDisplay] ${text}`);
      });
      child.on('error', (err) => {
        console.warn('[VirtualDisplay] Helper error:', err.message);
        finish(null);
      });
      child.on('exit', (code, signal) => {
        console.log(`[VirtualDisplay] Helper exited (code ${code}, signal ${signal || 'none'})`);
        if (this.child === child) {
          this.child = null;
          this.active = null;
        }
        finish(null);
      });
    });
  }
}

function waitForElectronDisplay(displayId: number, timeoutMs = 3000): Promise<void> {
  const started = Date.now();
  return new Promise((resolve) => {
    const check = () => {
      if (screen.getAllDisplays().some((d) => d.id === displayId) || Date.now() - started > timeoutMs) resolve();
      else setTimeout(check, 100);
    };
    check();
  });
}
