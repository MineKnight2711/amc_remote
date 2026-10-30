/**
 * SwiftDesk input service (Windows): an Electron utility process that injects the remote viewer's
 * mouse and keyboard input.
 *
 * Injecting from the main process deadlocked on SwiftDesk's own window: a press on its title-bar
 * buttons (minimize, maximize, close) or its system menu makes Windows run a modal loop on the main
 * thread that waits for the button release, but that release had to be injected by the main thread
 * itself. Everything froze. Here, events arrive from the host renderer over a MessagePort and are
 * injected on this process's own thread, which no window loop can stall.
 *
 * Clipboard writes need Electron's clipboard module, so they go back to the main process; input that
 * follows waits for its ack (bounded), so a Ctrl+V still pastes the new text.
 */
import { InputController, ServiceDisplay, InputServiceMessage } from './input-controller';
import { RemoteInputEvent } from '../shared/types';

const CLIPBOARD_ACK_TIMEOUT_MS = 500;

const parentPort = (process as any).parentPort as Electron.ParentPort;
let displays: ServiceDisplay[] = [];
const controller = new InputController(false, { displays: () => displays });

let viewerPort: Electron.MessagePortMain | null = null;
// Events waiting for a clipboard write to be acknowledged by the main process. ackId: the renderer
// waits for this event to be injected before sending the next mouse move (see createHostInputPump)
const queue: Array<{ event: RemoteInputEvent; ackId?: number }> = [];
let clipboardPending: { id: number; timer: NodeJS.Timeout } | null = null;
let clipboardSeq = 0;

function inject(event: RemoteInputEvent, ackId?: number): void {
  if (event.type === 'clipboard-set') {
    const id = ++clipboardSeq;
    parentPort.postMessage({ type: 'clipboard-set', id, text: event.text });
    clipboardPending = { id, timer: setTimeout(() => clipboardDone(id), CLIPBOARD_ACK_TIMEOUT_MS) };
  } else {
    controller.handleEvent(event, false);
  }
  if (ackId !== undefined) viewerPort?.postMessage({ type: '__ack', id: ackId });
}

function clipboardDone(id: number): void {
  if (!clipboardPending || clipboardPending.id !== id) return;
  clearTimeout(clipboardPending.timer);
  clipboardPending = null;
  while (queue.length > 0 && !clipboardPending) {
    const next = queue.shift()!;
    inject(next.event, next.ackId);
  }
}

function onEvent(event: RemoteInputEvent | null | undefined, ackId?: number): void {
  if (!event || typeof event.type !== 'string') {
    if (ackId !== undefined) viewerPort?.postMessage({ type: '__ack', id: ackId });
    return;
  }
  if (clipboardPending) {
    queue.push({ event, ackId });
    return;
  }
  inject(event, ackId);
}

function onViewerPortMessage(data: unknown): void {
  const msg = data as { type?: string; id?: number; event?: RemoteInputEvent } | null;
  if (msg?.type === '__release') {
    for (const pending of queue) {
      if (pending.ackId !== undefined) viewerPort?.postMessage({ type: '__ack', id: pending.ackId });
    }
    queue.length = 0;
    controller.releaseAllInputs();
    return;
  }
  if (msg?.type === '__acked' && typeof msg.id === 'number') {
    onEvent(msg.event, msg.id);
    return;
  }
  onEvent(data as RemoteInputEvent);
}

parentPort.on('message', (e: Electron.MessageEvent) => {
  const msg = (e.data || {}) as { type?: string; [k: string]: any };
  switch (msg.type) {
    case 'displays':
      displays = Array.isArray(msg.displays) ? msg.displays : [];
      break;
    case 'port':
      // A new port per renderer load: the old one belongs to a page that is gone
      viewerPort?.close();
      viewerPort = e.ports[0] || null;
      viewerPort?.on('message', (ev) => onViewerPortMessage(ev.data));
      viewerPort?.start();
      break;
    case 'event': // relay-path input forwarded by the main process
      onEvent((msg as InputServiceMessage & { type: 'event' }).event);
      break;
    case 'release':
      queue.length = 0;
      controller.releaseAllInputs();
      break;
    case 'clipboard-done':
      clipboardDone(msg.id);
      break;
    case 'diag':
      parentPort.postMessage({ type: 'diag', id: msg.id, diag: controller.getDiagnostics() });
      break;
  }
});

console.log('[InputService] ready');
