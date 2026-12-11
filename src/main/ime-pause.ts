/**
 * Windows host: pauses Vietnamese input methods while a remote viewer plays in game mode.
 *
 * EVKey / UniKey / OpenKey hook every key on the machine. With EVKey running, every key SwiftDesk
 * injected into a game stalled the whole machine (the injecting call, SwiftDesk's main thread and the
 * game itself) for ~1-1.4 s, so the stream froze at ~1 fps while W/A/S/D were held. The user's own A/B
 * (2026-12-11, same game): EVKey closed = no stall in game mode, EVKey open = 10 stalls in 2 minutes.
 * The keys come from the viewer, whose own input method already composes Vietnamese, so the host's is
 * not needed while it is controlled: it is closed for game mode and started again afterwards.
 *
 * What was closed is also written to a file, so a SwiftDesk that quits or crashes in between still
 * brings it back on the next start.
 */
import { execFile, spawn } from 'child_process';
import * as fs from 'fs';
import { processImagePath } from './win-elevation';

export const KEY_HOOK_IMES: Array<[RegExp, string]> = [
  [/^evkey(64|32)?\.exe$/i, 'EVKey'],
  [/^unikey(nt)?\.exe$/i, 'UniKey'],
  [/^openkey(64|32)?\.exe$/i, 'OpenKey'],
];

export interface RunningIme {
  name: string;
  pid: number;
  image: string;
}

/** Running key-hook input methods, from tasklist (async, ~100 ms). */
export function listRunningImes(imes = KEY_HOOK_IMES): Promise<RunningIme[]> {
  return new Promise((resolve) => {
    if (process.platform !== 'win32') return resolve([]);
    execFile('tasklist', ['/FO', 'CSV', '/NH'], { windowsHide: true, timeout: 5000 }, (err, stdout) => {
      if (err) return resolve([]);
      const found: RunningIme[] = [];
      for (const line of String(stdout).split(/\r?\n/)) {
        const m = /^"([^"]+)","(\d+)"/.exec(line);
        const name = m && imes.find(([re]) => re.test(m[1]))?.[1];
        if (m && name) found.push({ name, pid: Number(m[2]), image: m[1] });
      }
      resolve(found);
    });
  });
}

/**
 * Starts a program as the signed-in user, not elevated even when SwiftDesk runs as administrator
 * (explorer.exe hands the launch to the desktop shell), the way the user had it running.
 */
function launchAsShellUser(exePath: string): void {
  try {
    const child = spawn('explorer.exe', [exePath], { detached: true, stdio: 'ignore', windowsHide: true });
    child.on('error', () => {});
    child.unref();
  } catch {}
}

export class ImePauser {
  private paused: Array<{ name: string; path: string }> = [];
  private chain: Promise<unknown> = Promise.resolve();

  // imes: which programs count (tests pass a list that can't touch the real input method)
  constructor(
    private readonly stateFile: string,
    private readonly imes = KEY_HOOK_IMES
  ) {}

  /** Names of the input methods closed right now (e.g. "EVKey"). */
  pausedNames(): string {
    return [...new Set(this.paused.map((p) => p.name))].join('+');
  }

  /** Closes every running key-hook input method (again, if one was started meanwhile). Serialized. */
  pause(): Promise<string[]> {
    const run = this.chain.then(() => this.doPause());
    this.chain = run.catch(() => {});
    return run;
  }

  /** Starts again whatever pause() closed. Serialized after any pause in progress. */
  restore(): Promise<string[]> {
    const run = this.chain.then(() => this.doRestore());
    this.chain = run.catch(() => {});
    return run;
  }

  /** Startup: brings back what a previous run closed and could not restore (quit / crash in game mode). */
  restoreLeftovers(): Promise<string[]> {
    try {
      const saved = JSON.parse(fs.readFileSync(this.stateFile, 'utf8'));
      if (Array.isArray(saved)) {
        for (const p of saved) {
          if (p && typeof p.name === 'string' && typeof p.path === 'string' && !this.paused.some((q) => q.path === p.path)) {
            this.paused.push({ name: p.name, path: p.path });
          }
        }
      }
    } catch {
      return Promise.resolve([]);
    }
    return this.restore();
  }

  private async doPause(): Promise<string[]> {
    const closed: string[] = [];
    for (const ime of await listRunningImes(this.imes)) {
      const exePath = processImagePath(ime.pid);
      if (!exePath) {
        console.warn(`[ImePause] Can't read the path of ${ime.image} (pid ${ime.pid}): left running`);
        continue; // never close what can't be started again
      }
      try {
        process.kill(ime.pid);
      } catch (err) {
        console.warn(`[ImePause] Could not close ${ime.image}:`, (err as Error).message);
        continue;
      }
      if (!this.paused.some((p) => p.path.toLowerCase() === exePath.toLowerCase())) {
        this.paused.push({ name: ime.name, path: exePath });
      }
      closed.push(ime.name);
      console.log(`[ImePause] Closed ${ime.image} (pid ${ime.pid}) for game mode: ${exePath}`);
    }
    this.save();
    return closed;
  }

  private async doRestore(): Promise<string[]> {
    if (this.paused.length === 0) return [];
    const running = await listRunningImes(this.imes);
    const started: string[] = [];
    for (const p of this.paused) {
      const exe = p.path.split('\\').pop() || '';
      if (running.some((r) => r.image.toLowerCase() === exe.toLowerCase())) continue; // already back
      if (!fs.existsSync(p.path)) {
        console.warn(`[ImePause] ${p.path} no longer exists: not started`);
        continue;
      }
      launchAsShellUser(p.path);
      started.push(p.name);
      console.log(`[ImePause] Started ${p.name} again: ${p.path}`);
    }
    this.paused = [];
    this.save();
    return started;
  }

  private save(): void {
    try {
      if (this.paused.length) fs.writeFileSync(this.stateFile, JSON.stringify(this.paused));
      else if (fs.existsSync(this.stateFile)) fs.unlinkSync(this.stateFile);
    } catch (err) {
      console.warn('[ImePause] Could not save state:', (err as Error).message);
    }
  }
}
