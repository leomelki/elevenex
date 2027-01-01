import type { BrowserWindow, Session, WebFrameMain } from 'electron';
import { randomUUID } from 'node:crypto';
import type { WebAuthnBroker } from './webauthn-broker';
import { webAuthnRequest } from './webauthn-validation';

interface AccountOwner {
  readonly window: BrowserWindow;
  current(): boolean;
}

/** Electron needs an explicit choice even for a single discoverable Touch ID
 * credential. Keep names and credential IDs out of page and renderer code. */
export function listenForAccounts(
  session: Session,
  broker: Pick<WebAuthnBroker, 'selectAccount'>,
  owner: (frame: WebFrameMain) => AccountOwner | undefined,
  watch: (changed: () => void) => () => void,
): () => void {
  let pending: AbortController | undefined;
  const choose = async (details: Electron.SelectWebauthnAccountDetails) => {
    const { frame, accounts } = details;
    if (pending || !frame || !accounts.length || accounts.length > 32) return;
    const target = owner(frame);
    if (!target || !target.current() || !target.window.isFocused()) return;
    const request = webAuthnRequest({ id: randomUUID(), origin: frame.origin, operation: 'get' });
    const controller = new AbortController();
    pending = controller;
    const stop = watch(() => { if (!target.current()) controller.abort(); });
    try {
      const credential = await broker.selectAccount(target.window, request, accounts, controller.signal);
      return !controller.signal.aborted && target.current() ? credential : undefined;
    } finally { stop(); pending = undefined; }
  };
  const select = (_event: Electron.Event, details: Electron.SelectWebauthnAccountDetails, callback: (id?: string) => void) => {
    void choose(details).then(callback, () => callback());
  };
  session.on('select-webauthn-account', select);
  return () => {
    session.off('select-webauthn-account', select);
    pending?.abort();
  };
}
