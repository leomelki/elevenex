import { signal } from '@angular/core';
import {
  isSessionChatDeliveryId, SESSION_CHAT_RETAINED_SEND_LIMIT,
  type EnvironmentSelection, type SessionChatDraftEdit, type SessionChatDraftSnapshot,
  type SessionChatDraftTarget, type SessionChatRetainedSend,
} from '@elevenex/shared';
import { id, object, text } from '../../backend/http/workspace-values';
import type { DraftDevice } from '../../session-chat/session-chat-drafts';
import type { PhoneLease } from './phone-gateway';
import { ConnectDevice } from './connect-device';
import { NativeWriting } from './native-writing';
import { PhonePins } from './phone-pins';

const limit = 48;
const maxLength = 512 * 1024;
type Entry = Pick<SessionChatDraftEdit, 'target' | 'draft'>;

function delivery(value: unknown): SessionChatRetainedSend {
  const raw = object(value), key = raw['id'];
  if (key !== null && !isSessionChatDeliveryId(key)) throw new Error('Invalid delivery.');
  return { id: key, text: text(raw['text'], 64_000), ...(raw['rejected'] === true ? { rejected: true } : {}) };
}

function readEntry(value: unknown): Entry {
  const raw = object(value), target = object(raw['target']), draft = object(raw['draft']);
  const retained = draft['retained'] ?? [];
  const pending = draft['pending'] === undefined ? undefined : delivery(draft['pending']);
  if (pending?.id === null || !Array.isArray(retained) || retained.length + Number(!!pending) > SESSION_CHAT_RETAINED_SEND_LIMIT) {
    throw new Error('Invalid saved messages.');
  }
  return {
    target: { taskId: id(target['taskId']), sessionId: target['sessionId'] === null ? null : id(target['sessionId']) },
    draft: {
      text: text(draft['text'], 256_000),
      ...(pending?.id ? { pending: { id: pending.id, text: pending.text } } : {}),
      ...(retained.length ? { retained: retained.map(delivery) } : {}),
    },
  };
}

function same(a: SessionChatDraftTarget, b: SessionChatDraftTarget): boolean {
  return a.taskId === b.taskId && a.sessionId === b.sessionId;
}

/** One machine, independent of expiring document leases. No tokens or transcript snapshots on disk. */
export class PhoneDevice implements DraftDevice {
  private readonly prefix: string;
  private readonly identity = crypto.randomUUID();
  private readonly entries = signal<readonly Entry[]>([]);
  readonly drafts = this.entries.asReadonly();
  readonly storageError = signal('');
  readonly writing?: NativeWriting;
  readonly pins: PhonePins;
  private erased = false;
  private previous: string | null = null;

  constructor(private readonly lease: PhoneLease, private readonly storage: () => Storage | ConnectDevice) {
    this.prefix = 'elevenex.phone.v1.' + encodeURIComponent(lease.machineId) + '.';
    this.pins = new PhonePins(storage, this.prefix + 'pins');
    try {
      const store = this.storage();
      if (store instanceof ConnectDevice) this.writing = new NativeWriting(store, this.prefix + 'w.');
      this.previous = store.getItem(this.prefix + 'drafts');
      this.entries.set(this.parse(this.previous));
    } catch { this.storageError.set('Can’t read saved drafts on this phone.'); }
  }

  private parse(value: string | null): readonly Entry[] {
    if (value === null) return [];
    if (value.length > maxLength) throw new Error('Draft storage is full.');
    const entries: unknown = JSON.parse(value);
    if (!Array.isArray(entries) || entries.length > limit) throw new Error('Invalid draft storage.');
    return entries.map(readEntry);
  }

  async sessionChatDraftRead(expected: EnvironmentSelection, target: SessionChatDraftTarget): Promise<SessionChatDraftSnapshot> {
    this.check(expected);
    const draft = this.entries().find(entry => same(entry.target, target))?.draft ?? { text: '' };
    return { identity: this.identity, draft };
  }

  async sessionChatDraftSave(expected: EnvironmentSelection, identity: string, edit: SessionChatDraftEdit): Promise<void> {
    this.check(expected);
    if (identity !== this.identity) throw new Error('The active machine changed.');
    const entry = readEntry(edit), { target, draft } = entry;
    // A single replacement also commits a move from a new-session draft. Never
    // evict somebody's unsent writing or silently overwrite another document.
    const raw = this.storage().getItem(this.prefix + 'drafts');
    const changed = (key: SessionChatDraftTarget) => same(key, target) ||
      (!!edit.fromCreation && target.taskId === key.taskId && key.sessionId === null);
    let known = this.entries();
    if (raw !== this.previous) {
      const current = this.parse(raw);
      if (JSON.stringify(known.filter(item => changed(item.target))) !== JSON.stringify(current.filter(item => changed(item.target)))) {
        throw new Error('The draft changed in another window.');
      }
      known = current;
    }
    const next = known.filter(item => !changed(item.target));
    if (draft.text || draft.pending || draft.retained?.length) next.unshift(entry);
    const value = JSON.stringify(next);
    if (next.length > limit || value.length > maxLength) throw new Error('Draft storage is full.');
    const storage = this.storage();
    storage.setItem(this.prefix + 'drafts', value);
    this.previous = value;
    this.entries.set(next);
    if (storage instanceof ConnectDevice && !await storage.committed()) throw new Error('Draft was not saved.');
  }

  private check(expected: EnvironmentSelection): void {
    const actual = this.lease.scope.environment;
    if (this.erased || this.storageError() || actual.kind !== expected.kind ||
        actual.kind === 'remote' && expected.kind === 'remote' && actual.hostId !== expected.hostId) {
      throw new Error('Draft storage is unavailable.');
    }
  }

  readNavigation(): unknown {
    try {
      const value = this.storage().getItem(this.prefix + 'navigation');
      return value && value.length < 128 * 1024 ? JSON.parse(value) : null;
    } catch { return null; }
  }

  saveNavigation(value: unknown): void {
    if (this.erased) return;
    try {
      const raw = JSON.stringify(value);
      if (raw.length < 128 * 1024) this.storage().setItem(this.prefix + 'navigation', raw);
    } catch { /* Memory and browser Back still work if storage is disabled. */ }
  }

  erase(): boolean {
    this.erased = true;
    this.entries.set([]);
    let pinsRemoved = true;
    try { this.pins.erase(); } catch { pinsRemoved = false; }
    try {
      const storage = this.storage();
      if (storage instanceof ConnectDevice) {
        this.writing?.erase();
        storage.setItem(this.prefix + 'drafts', '[]');
        storage.setItem(this.prefix + 'navigation', 'null');
        return false; // Native owns final removal and revocation.
      }
      storage.removeItem(this.prefix + 'drafts');
      storage.removeItem(this.prefix + 'navigation');
      return pinsRemoved;
    } catch { return false; }
  }
}
