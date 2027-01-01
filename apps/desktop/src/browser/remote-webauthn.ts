import type { BrowserWindow } from 'electron';
import type { BrowserWebAuthnRequest, BrowserWebAuthnResult } from '@elevenex/shared';
import type { WebAuthnBroker } from './webauthn-broker';
import { webAuthnOptions } from './webauthn-validation';

interface ActiveRequest {
  readonly pending: BrowserWebAuthnRequest;
  readonly parent: BrowserWindow;
  readonly controller: AbortController;
}

/** One task/viewer lifetime. State drives cancellation, never ceremony replay. */
export class RemoteWebAuthn {
  private active?: ActiveRequest;
  private consumed = new Set<string>();
  constructor(
    private readonly broker: WebAuthnBroker,
    private readonly owner: (origin: string) => BrowserWindow | undefined,
    private readonly request: (body: unknown) => Promise<unknown>,
  ) {}
  sync(pending?: BrowserWebAuthnRequest): void {
    if (!pending) { this.cancel(); return; }
    const parent = this.owner(pending.origin);
    if (this.active) {
      const previous = this.active.pending;
      if (this.active.parent === parent && previous.id === pending.id &&
          previous.origin === pending.origin && previous.operation === pending.operation) return;
      this.cancel();
    }
    if (!parent || this.consumed.has(pending.id)) return;
    const active = { pending, parent, controller: new AbortController() };
    this.active = active;
    this.consumed.add(pending.id);
    // Requests expire after two minutes and only one exists at a time. Retain a
    // bounded tombstone window so repeated snapshots cannot reopen a native UI.
    if (this.consumed.size > 64) this.consumed.delete(this.consumed.values().next().value!);
    void this.run(active).finally(() => { if (this.active === active) this.active = undefined; });
  }
  private async run(active: ActiveRequest): Promise<void> {
    const { pending, parent } = active;
    const valid = () => this.active === active && !active.controller.signal.aborted && this.owner(pending.origin) === parent;
    let result: BrowserWebAuthnResult;
    try {
      const options = webAuthnOptions(await this.request({ requestId: pending.id }), pending);
      if (!valid()) return;
      result = await this.broker.run(parent, options, active.controller.signal);
    } catch {
      result = { error: { name: 'NotAllowedError', message: 'Authentication unavailable.' } };
    }
    if (valid()) await this.request({ requestId: pending.id, result }).catch(() => undefined);
  }
  cancel(): void { this.active?.controller.abort(); this.active = undefined; }
}
