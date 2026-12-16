import { clipboard } from 'electron';

/**
 * Clipboard change detection for two-way clipboard sync.
 *
 * A cheap "did the clipboard change?" token lets callers read the clipboard only when something new was
 * copied: the Windows clipboard sequence number, or NSPasteboard.changeCount on macOS. Reading the
 * macOS pasteboard on a timer can also trigger its paste-privacy prompt; reading the change count does
 * not. Returns null when the platform has no native counter (callers then compare the text instead).
 */
let tokenFn: (() => number) | null | undefined;

export function clipboardChangeToken(): number | null {
  if (tokenFn === undefined) tokenFn = createTokenFn();
  if (!tokenFn) return null;
  try {
    return tokenFn();
  } catch {
    return null;
  }
}

function createTokenFn(): (() => number) | null {
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const koffi = require('koffi');
    if (process.platform === 'win32') {
      const user32 = koffi.load('user32.dll');
      const getSequence = user32.func('uint32 __stdcall GetClipboardSequenceNumber()');
      return () => Number(getSequence());
    }
    if (process.platform === 'darwin') {
      const objc = koffi.load('/usr/lib/libobjc.A.dylib');
      const getClass = objc.func('void* objc_getClass(const char* name)');
      const selector = objc.func('void* sel_registerName(const char* name)');
      // objc_msgSend must be bound with the exact signature of each call (required on arm64)
      const sendForPointer = objc.func('objc_msgSend', 'void*', ['void*', 'void*']);
      const sendForInteger = objc.func('objc_msgSend', 'int64', ['void*', 'void*']);
      const pasteboardClass = getClass('NSPasteboard');
      if (!pasteboardClass) return null;
      const pasteboard = sendForPointer(pasteboardClass, selector('generalPasteboard'));
      if (!pasteboard) return null;
      const changeCount = selector('changeCount');
      return () => Number(sendForInteger(pasteboard, changeCount));
    }
  } catch (err) {
    console.warn('[Clipboard] No native change counter:', (err as Error).message);
  }
  return null;
}

/** Same limit as the viewer side: stays well under the DataChannel / MQTT message limits. */
export const MAX_CLIPBOARD_BYTES = 60_000;

// The last text exchanged with a remote (received from the viewer, or sent to it). Never sent back,
// so a clipboard pushed by the viewer doesn't bounce straight back to it.
let lastExchangedText = '';

/** Call right before writing a clipboard received from the remote viewer. */
export function noteClipboardFromRemote(text: string): void {
  lastExchangedText = text;
}

// Clipboard calls are awaited: Electron 44+ makes them asynchronous (36, used now, returns at once)
async function readTextSafe(): Promise<string> {
  try {
    return (await clipboard.readText()) || '';
  } catch {
    return '';
  }
}

/**
 * Host side: while a viewer is connected, watches this machine's clipboard and reports text copied
 * here, so it can be pasted on the controlling machine. Only copies made after the watch starts are
 * shared (at session start it's the viewer that pushes its clipboard, not the other way round).
 */
export class HostClipboardWatcher {
  private timer: NodeJS.Timeout | null = null;
  private lastToken: number | null = null;
  private lastText = '';
  private polling = false;

  constructor(
    private readonly onCopied: (text: string) => void,
    private readonly intervalMs = 500
  ) {}

  public setActive(on: boolean): void {
    if (on && !this.timer) {
      this.lastToken = clipboardChangeToken();
      if (this.lastToken === null) void readTextSafe().then((text) => (this.lastText = text));
      this.timer = setInterval(() => void this.poll(), this.intervalMs);
    } else if (!on && this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  private async poll(): Promise<void> {
    if (this.polling) return; // the last read hasn't finished
    const token = clipboardChangeToken();
    if (token !== null) {
      if (token === this.lastToken) return; // nothing new copied: don't touch the clipboard
      this.lastToken = token;
    }
    this.polling = true;
    let text: string;
    try {
      text = await readTextSafe();
    } finally {
      this.polling = false;
    }
    if (!this.timer) return; // the watch stopped meanwhile
    if (token === null) {
      if (text === this.lastText) return;
      this.lastText = text;
    }
    if (!text || text === lastExchangedText) return;
    if (Buffer.byteLength(text, 'utf8') > MAX_CLIPBOARD_BYTES) return;
    lastExchangedText = text;
    this.onCopied(text);
  }
}
