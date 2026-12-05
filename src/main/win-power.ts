/**
 * Windows power throttling for SwiftDesk's own processes.
 *
 * While a viewer is connected, the host's SwiftDesk window sits behind whatever the user is doing (a
 * game, usually), and Windows 11 treats such background processes as low priority work:
 *  - EcoQoS ("execution speed" throttling) parks their threads on the efficiency cores, which slowed
 *    capture + encode by ~20% (measured: AV1 1080p 87 -> 107 FPS once opted out);
 *  - timer-resolution requests of processes without a visible window are ignored, so timers fall back
 *    to the 15.6 ms system tick, too coarse for capturing / pacing 60-120 frames a second.
 * Opting out only while streaming leaves the default (battery-friendly) behaviour the rest of the time.
 */

// PROCESS_INFORMATION_CLASS.ProcessPowerThrottling
const PROCESS_POWER_THROTTLING = 4;
const PROCESS_POWER_THROTTLING_EXECUTION_SPEED = 0x1;
const PROCESS_POWER_THROTTLING_IGNORE_TIMER_RESOLUTION = 0x4;
const PROCESS_SET_INFORMATION = 0x0200;

type Native = {
  OpenProcess: (access: number, inherit: boolean, pid: number) => unknown;
  SetProcessInformation: (handle: unknown, cls: number, info: object, size: number) => boolean;
  CloseHandle: (handle: unknown) => boolean;
};

let native: Native | null | undefined;

function load(): Native | null {
  if (native !== undefined) return native;
  native = null;
  if (process.platform !== 'win32') return native;
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const koffi = require('koffi');
    const kernel32 = koffi.load('kernel32.dll');
    koffi.struct('PROCESS_POWER_THROTTLING_STATE', { Version: 'uint32', ControlMask: 'uint32', StateMask: 'uint32' });
    native = {
      OpenProcess: kernel32.func('void * __stdcall OpenProcess(uint32_t access, bool inherit, uint32_t pid)'),
      SetProcessInformation: kernel32.func(
        'bool __stdcall SetProcessInformation(void *handle, int cls, _In_ PROCESS_POWER_THROTTLING_STATE *info, uint32_t size)'
      ),
      CloseHandle: kernel32.func('bool __stdcall CloseHandle(void *handle)'),
    };
  } catch (err) {
    console.warn('[WinPower] Power throttling control unavailable:', err);
  }
  return native;
}

/**
 * fullSpeed = true: never EcoQoS, always honour timer resolution requests.
 * fullSpeed = false: hand the decision back to Windows.
 */
export function setProcessPowerThrottling(pid: number, fullSpeed: boolean): boolean {
  const api = load();
  if (!api) return false;
  const handle = api.OpenProcess(PROCESS_SET_INFORMATION, false, pid);
  if (!handle) return false;
  try {
    const mask = PROCESS_POWER_THROTTLING_EXECUTION_SPEED | PROCESS_POWER_THROTTLING_IGNORE_TIMER_RESOLUTION;
    return api.SetProcessInformation(
      handle,
      PROCESS_POWER_THROTTLING,
      { Version: 1, ControlMask: fullSpeed ? mask : 0, StateMask: 0 },
      12
    );
  } finally {
    api.CloseHandle(handle);
  }
}
