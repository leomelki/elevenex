import { BrowserWindow, ipcMain, type IpcMainEvent, type MessagePortMain, type WebContents, type WebFrameMain } from 'electron';
import type { EventContracts, InvokeContracts, PortContracts } from '@elevenex/shared';

export type TrustedSender = (frame: WebFrameMain | null, contents: WebContents) => boolean;

export function handle<C extends keyof InvokeContracts>(
  channel: C,
  trusted: TrustedSender,
  handler: (...args: InvokeContracts[C]['args']) => InvokeContracts[C]['result'] | Promise<InvokeContracts[C]['result']>,
): void {
  ipcMain.handle(channel, (event, ...args: unknown[]) => {
    if (!trusted(event.senderFrame, event.sender)) throw new Error('Untrusted IPC sender');
    // IPC is an untyped runtime boundary; handlers must also validate their inputs.
    return handler(...(args as InvokeContracts[C]['args']));
  });
}

export function broadcast<C extends keyof EventContracts>(channel: C, value: EventContracts[C]): void {
  for (const window of BrowserWindow.getAllWindows()) {
    if (!window.isDestroyed() && !window.webContents.isDestroyed()) {
      window.webContents.send(channel, value);
    }
  }
}

export function sendToWindow<C extends keyof EventContracts>(windowId: number, channel: C, value: EventContracts[C]): void {
  const window = BrowserWindow.getAllWindows().find(window => !window.isDestroyed() && window.webContents.id === windowId);
  if (window && !window.webContents.isDestroyed()) window.webContents.send(channel, value);
}

/** Window ownership is taken from the verified sender, never a renderer argument. */
export function handleForWindow<C extends keyof InvokeContracts>(
  channel: C, trusted: TrustedSender,
  handler: (windowId: number, ...args: InvokeContracts[C]['args']) => InvokeContracts[C]['result'] | Promise<InvokeContracts[C]['result']>,
): () => void {
  ipcMain.handle(channel, (event, ...args: unknown[]) => {
    if (!trusted(event.senderFrame, event.sender)) throw new Error('Untrusted IPC sender');
    return handler(event.sender.id, ...(args as InvokeContracts[C]['args']));
  });
  return () => ipcMain.removeHandler(channel);
}

/**
 * A window opens the channel and either side ends it by closing the port. It
 * also closes with the document that opened it. Main sends `down`, the window
 * the JSON text of `up`, and refusing is closing the port at once.
 */
export function handlePort<C extends keyof PortContracts>(
  channel: C, trusted: TrustedSender,
  handler: (windowId: number, port: MessagePortMain, ...args: PortContracts[C]['args']) => void,
): () => void {
  const listener = (event: IpcMainEvent, args: unknown) => {
    const [port] = event.ports;
    if (!port) return;
    try {
      if (!trusted(event.senderFrame, event.sender) || !Array.isArray(args)) throw new Error('Untrusted IPC sender');
      handler(event.sender.id, port, ...(args as unknown as PortContracts[C]['args']));
    } catch {
      port.postMessage(null);
      port.close();
    }
  };
  ipcMain.on(channel, listener);
  return () => ipcMain.removeListener(channel, listener);
}
