import { DestroyRef, Injectable, computed, effect, inject, signal, untracked } from '@angular/core';
import type { BackendResult, EnvironmentSelection, InboxCommand, InboxOutcome, InboxReceipt, InboxTarget } from '@elevenex/shared';
import { BACKEND_API, ELEVENEX_BRIDGE } from '../backend/backend-client.service';
import { SessionDraft } from '../session-chat/session-chat-draft';
import { InboxStore } from './inbox.store';

export function target(row: InboxOutcome): InboxTarget {
  return { outcomeId: row.id, generation: row.generation, revision: row.revision };
}

const accepted: Record<InboxCommand['kind'], string> = {
  main: 'Sent to Main', new: 'Goal received', message: 'Question sent', steer: 'Change requested',
  answer: 'Answer recorded', pause: 'Pause requested', resume: 'Resume requested', stop: 'Stop requested',
  handoff: 'Handoff requested', prioritize: 'Priority updated', accept: 'Result accepted',
};

interface Unconfirmed {
  readonly requestId: string;
  readonly draft?: SessionDraft;
}

/** One bounded set of address-bound drafts and one mutation in flight per machine window. */
@Injectable()
export class InboxActions {
  private readonly store = inject(InboxStore);
  private readonly api = inject(BACKEND_API);
  private readonly bridge = inject(ELEVENEX_BRIDGE);
  private readonly destroy = inject(DestroyRef);
  private readonly entries = new Map<string, SessionDraft>();
  readonly busy = signal(false);
  readonly unknown = signal<Unconfirmed | null>(null);
  readonly error = signal('');
  readonly receipt = signal<{ readonly id: number; readonly title: string } | null>(null);
  readonly disabled = computed(() => this.busy() || !!this.unknown() || !this.store.scope() || !!this.store.detailError() || this.store.reading());
  private machine: string | null = null;

  constructor() {
    effect(() => {
      const current = this.store.machine();
      if (current === this.machine) return;
      untracked(() => {
        this.machine = current;
        this.entries.clear();
        this.unknown.set(null);
        this.busy.set(false);
        this.receipt.set(null);
        this.error.set('');
      });
    });
    this.destroy.onDestroy(() => this.entries.clear());
  }

  draft(address: string): SessionDraft {
    const existing = this.entries.get(address);
    if (existing) return existing;
    const draft = new SessionDraft(), machine = this.store.workspace.machine();
    if (machine) {
      const environment: EnvironmentSelection = machine.kind === 'local' ? { kind: 'local' } : { kind: 'remote', hostId: machine.id };
      const target = { kind: 'inbox' as const, address };
      draft.bind({ bridge: this.bridge, environment, target, readTarget: target, current: () => this.entries.get(address) === draft });
    }
    for (const [key, entry] of this.entries) {
      if (this.entries.size < 24) break;
      if (!entry.delivery() && !entry.hasUnsavedText() && !entry.restoring()) this.entries.delete(key);
    }
    this.entries.set(address, draft);
    return draft;
  }

  async submit(input: InboxCommand, draft?: SessionDraft): Promise<void> {
    const scope = this.store.scope(), machine = this.store.machine(), place = this.store.place();
    if (!scope || !this.store.visible() || this.disabled() || draft?.restoring() || draft?.retained().length) return;
    if ('outcomeId' in input) {
      const row = this.store.active();
      if (!row || row.id !== input.outcomeId || row.generation !== input.generation || row.revision !== input.revision) {
        this.error.set('This goal has changed. Check the current version before continuing.');
        return;
      }
    }
    this.busy.set(true);
    this.error.set('');
    this.receipt.set(null);
    const current = () => !this.destroy.destroyed && machine === this.store.machine();
    const id = input.requestId;
    try {
      if (draft && 'text' in input) {
        // Persist the claim before sending. A crash can only restore an unconfirmed send.
        const claim = draft.beginSend(id, input.text, input.text);
        if (!await claim.saved || scope !== this.store.scope() || !current()) {
          draft.finishSend(id, true);
          if (current()) this.error.set('Nothing was sent. Check the connection and local draft.');
          return;
        }
      }
      let reply: BackendResult<InboxReceipt>;
      try { reply = await this.api.inboxCommand(scope, input); }
      catch { reply = { ok: false, error: { code: 'outcome-unknown', message: 'This change is unconfirmed.' } }; }
      if (!current()) return;
      if (scope !== this.store.scope() || (!reply.ok && ['outcome-unknown', 'stale-scope'].includes(reply.error.code))) {
        draft?.checkSend(id);
        draft?.retainSend(id);
        this.unknown.set({ requestId: id, draft });
        return;
      }
      draft?.finishSend(id, !reply.ok);
      if (!reply.ok) {
        this.error.set(reply.error.message);
        if (reply.error.status === 409) this.store.invalidate();
        return;
      }
      this.receipt.set({ id: reply.value.outcomeId, title: accepted[input.kind] });
      if (this.store.visible() && place === this.store.place()) {
        if (input.kind === 'main') this.store.showMain();
        else if (input.kind === 'new') this.store.showOutcome(reply.value.outcomeId);
        else if (input.kind === 'message' || input.kind === 'steer') {
          if (reply.value.outcomeId !== this.store.selectedId()) this.store.showOutcome(reply.value.outcomeId);
        }
      }
      this.store.invalidate();
    } finally {
      if (current()) this.busy.set(false);
    }
  }

  async check(item = this.unknown()): Promise<void> {
    const scope = this.store.scope();
    if (!scope || !item || this.busy()) return;
    this.busy.set(true);
    this.error.set('');
    const response = await this.api.inboxReceipt(scope, item.requestId);
    if (this.destroy.destroyed) return;
    this.busy.set(false);
    if (scope !== this.store.scope()) return;
    if (!response.ok) { this.error.set(response.error.message); return; }
    if (!response.value) {
      this.error.set('No receipt was found. Check the conversation before sending again.');
      item.draft?.reconcileRetained(item.requestId, true);
    } else {
      this.receipt.set({ id: response.value.outcomeId, title: 'The change was received' });
      item.draft?.removeRetained(item.requestId);
    }
    if (item.requestId === this.unknown()?.requestId) this.unknown.set(null);
    this.store.invalidate();
  }
}
