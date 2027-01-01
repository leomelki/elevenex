import { signal } from '@angular/core';
import type { ConnectDevice } from './connect-device';

// Chat and navigation can take three UTF-8 bytes per JSON character (1,920 KiB).
// Reserve that space even when both are empty. Count the outer JSON escaping too.
const quotas = {
  file: { slots: 12, bytes: 832 * 1024 },
  brief: { slots: 12, bytes: 128 * 1024 },
  reply: { slots: 48, bytes: 96 * 1024 },
};
type Kind = keyof typeof quotas;
interface Slot { key: string; raw: string; bytes: number }
const size = (raw: string) => new TextEncoder().encode(JSON.stringify(raw)).length;

/** Identity stays in the validated record, never in the storage key or URL. */
export class NativeWriting {
  readonly warning = signal('');
  private readonly slots = new Map<string, Slot>();
  private readonly changes = new Map<string, { kind: Kind; value: object | null; encoded?: { raw: string; bytes: number } }>();
  private readonly used = { file: 0, brief: 0, reply: 0 };
  private readonly free = { file: new Set<string>(), brief: new Set<string>(), reply: new Set<string>() };
  private invalid = false;
  private erased = false;

  constructor(private readonly device: ConnectDevice, private readonly prefix: string) {}

  /** Each feature restores once, when its machine-owned session is created. */
  restore<T>(kind: Kind, decode: (data: unknown) => { id: string; value: T }): T[] {
    const records: T[] = [];
    for (let i = 0; i < quotas[kind].slots; i++) {
      const key = this.prefix + kind + '.' + i, raw = this.device.getItem(key);
      if (!raw) { this.free[kind].add(key); continue; }
      try {
        const bytes = size(raw);
        if (this.used[kind] + bytes > quotas[kind].bytes) throw Error();
        const { id, value } = decode(JSON.parse(raw));
        const name = kind + ':' + id;
        if (this.slots.has(name)) throw Error();
        this.slots.set(name, { key, raw, bytes });
        this.used[kind] += bytes;
        records.push(value);
      } catch {
        this.invalid = true;
        this.device.setItem(key, '');
        this.free[kind].add(key);
      }
    }
    if (this.invalid && !this.changes.size) this.report();
    return records;
  }

  update(kind: Kind, id: string, value: object | null): void {
    if (this.erased) return;
    this.changes.set(kind + ':' + id, { kind, value });
    this.device.defer(this.prepare);
  }

  erase(): void {
    this.erased = true;
    this.changes.clear();
    this.slots.clear();
    for (const [kind, { slots }] of Object.entries(quotas)) {
      for (let i = 0; i < slots; i++) {
        const key = this.prefix + kind + '.' + i;
        if (this.device.getItem(key)) this.device.setItem(key, '');
      }
    }
  }

  private readonly prepare = () => {
    // Free space before growing another draft. Keep the last durable version
    // if a larger edit no longer fits, and retry it as space becomes available.
    const edits = Array.from(this.changes, ([name, change]) => {
      if (!change.encoded) {
        const raw = change.value ? JSON.stringify(change.value) : '';
        change.encoded = { raw, bytes: raw ? size(raw) : 0 };
      }
      const { raw, bytes } = change.encoded;
      return { name, kind: change.kind, raw, bytes, delta: bytes - (this.slots.get(name)?.bytes ?? 0) };
    }).sort((a, b) => a.delta - b.delta);
    for (const { name, kind, raw, bytes, delta } of edits) {
      const previous = this.slots.get(name);
      if (!previous && !raw) { this.changes.delete(name); continue; }
      const key = previous?.key ?? this.free[kind].values().next().value;
      if (!key || this.used[kind] + delta > quotas[kind].bytes) continue;
      if ((this.device.getItem(key) ?? '') !== (previous?.raw ?? '')) continue;
      this.device.setItem(key, raw);
      this.used[kind] += delta;
      if (raw) {
        this.free[kind].delete(key);
        this.slots.set(name, { key, raw, bytes });
      } else {
        this.free[kind].add(key);
        this.slots.delete(name);
      }
      this.changes.delete(name);
    }
    this.report();
  };

  private report(): void {
    const pending = this.changes.values().next().value;
    this.warning.set(pending ? 'Latest ' + pending.kind + ' edits are only in memory. Copy them or shorten a draft before leaving.' :
      this.invalid ? 'Some damaged drafts couldn’t be restored. Check your writing.' : '');
  }
}
