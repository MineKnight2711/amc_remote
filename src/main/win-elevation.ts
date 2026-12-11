/**
 * Windows UIPI (User Interface Privilege Isolation) awareness.
 *
 * Windows drops every synthesized mouse move, click and key press from a process while a window of
 * a more privileged process is in the foreground: an app started "as administrator" (Legion Zone, an
 * elevated Command Prompt, Task Manager...). A non-elevated SwiftDesk host then looks frozen until that
 * window closes. Neither SendInput nor GetLastError reports it, so the foreground window's process is
 * checked directly, and the viewer is told why input stopped. Running SwiftDesk elevated
 * (scripts/win-admin.ps1) removes the limit.
 */

const PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;
const TOKEN_QUERY = 0x0008;
const TOKEN_ELEVATION_CLASS = 20; // TokenElevation -> TOKEN_ELEVATION { DWORD TokenIsElevated }
const CACHE_MS = 10_000;

interface Fns {
  koffi: any;
  getForegroundWindow: () => unknown;
  getWindowThreadProcessId: (hwnd: unknown, pid: number[]) => number;
  openProcess: (access: number, inherit: boolean, pid: number) => unknown;
  closeHandle: (h: unknown) => boolean;
  queryImageName: (h: unknown, flags: number, buf: Uint16Array, size: number[]) => boolean;
  openProcessToken: (h: unknown, access: number, token: unknown[]) => boolean;
  getTokenInformation: (token: unknown, cls: number, buf: Buffer, len: number, ret: number[]) => boolean;
  getCurrentProcess: () => unknown;
}

let fns: Fns | null | undefined;
let selfElevated: boolean | null | undefined;
const processCache = new Map<number, { elevated: boolean; exe: string; at: number }>();

function load(): Fns | null {
  if (fns !== undefined) return fns;
  fns = null;
  if (process.platform !== 'win32') return null;
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const koffi = require('koffi');
    const user32 = koffi.load('user32.dll');
    const kernel32 = koffi.load('kernel32.dll');
    const advapi32 = koffi.load('advapi32.dll');
    fns = {
      koffi,
      getForegroundWindow: user32.func('void* __stdcall GetForegroundWindow()'),
      getWindowThreadProcessId: user32.func('uint32 __stdcall GetWindowThreadProcessId(void* hWnd, _Out_ uint32* pid)'),
      openProcess: kernel32.func('void* __stdcall OpenProcess(uint32 access, bool inherit, uint32 pid)'),
      closeHandle: kernel32.func('bool __stdcall CloseHandle(void* h)'),
      queryImageName: kernel32.func(
        'bool __stdcall QueryFullProcessImageNameW(void* h, uint32 flags, _Out_ uint16* name, _Inout_ uint32* size)'
      ),
      openProcessToken: advapi32.func('bool __stdcall OpenProcessToken(void* h, uint32 access, _Out_ void** token)'),
      getTokenInformation: advapi32.func(
        'bool __stdcall GetTokenInformation(void* token, int cls, _Out_ uint8* info, uint32 len, _Out_ uint32* retLen)'
      ),
      getCurrentProcess: kernel32.func('void* __stdcall GetCurrentProcess()'),
    };
  } catch (err) {
    console.warn('[Elevation] Unavailable:', (err as Error).message);
    fns = null;
  }
  return fns;
}

/** true / false, or null when the token can't be read (a protected or more privileged process). */
function tokenElevated(f: Fns, processHandle: unknown): boolean | null {
  const token: unknown[] = [null];
  if (!f.openProcessToken(processHandle, TOKEN_QUERY, token) || !token[0]) return null;
  try {
    const buf = Buffer.alloc(4);
    const ret = [0];
    if (!f.getTokenInformation(token[0], TOKEN_ELEVATION_CLASS, buf, 4, ret)) return null;
    return buf.readUInt32LE(0) !== 0;
  } finally {
    f.closeHandle(token[0]);
  }
}

/** Whether this SwiftDesk process runs elevated ("as administrator"). */
export function isSelfElevated(): boolean {
  if (selfElevated !== undefined) return !!selfElevated;
  const f = load();
  selfElevated = f ? tokenElevated(f, f.getCurrentProcess()) : null;
  return !!selfElevated;
}

/** Full path of a process's executable ('' when it can't be read). */
export function processImagePath(pid: number): string {
  const f = load();
  if (!f || !pid) return '';
  const handle = f.openProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid);
  if (!handle) return '';
  try {
    const name = new Uint16Array(520);
    const size = [name.length];
    return f.queryImageName(handle, 0, name, size) ? String.fromCharCode(...name.subarray(0, size[0])) : '';
  } finally {
    f.closeHandle(handle);
  }
}

/** Elevation and executable name of a process; unreadable tokens count as elevated. */
export function processElevation(pid: number): { elevated: boolean; exe: string } | null {
  const f = load();
  if (!f || !pid) return null;
  const cached = processCache.get(pid);
  if (cached && Date.now() - cached.at < CACHE_MS) return cached;

  const handle = f.openProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid);
  let elevated = true; // can't even open it: certainly not ours to drive
  let exe = '';
  if (handle) {
    try {
      const name = new Uint16Array(520);
      const size = [name.length];
      if (f.queryImageName(handle, 0, name, size)) {
        const full = String.fromCharCode(...name.subarray(0, size[0]));
        exe = full.split('\\').pop() || full;
      }
      elevated = tokenElevated(f, handle) ?? true;
    } finally {
      f.closeHandle(handle);
    }
  }
  const entry = { elevated, exe, at: Date.now() };
  processCache.set(pid, entry);
  if (processCache.size > 64) processCache.delete(processCache.keys().next().value as number);
  return entry;
}

/**
 * The foreground window when it blocks this process's input (more privileged and we aren't elevated),
 * else null. Cheap enough to call every couple of seconds.
 */
export function foregroundInputBlock(): { exe: string } | null {
  const f = load();
  if (!f || isSelfElevated()) return null;
  try {
    const hwnd = f.getForegroundWindow();
    if (!hwnd) return null;
    const pid = [0];
    f.getWindowThreadProcessId(hwnd, pid);
    if (!pid[0]) return null;
    const info = processElevation(pid[0]);
    return info?.elevated ? { exe: info.exe || `pid ${pid[0]}` } : null;
  } catch {
    return null;
  }
}
