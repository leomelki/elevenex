import { signal } from '@angular/core';
import { invalidResponse } from '../../backend/http/transport';
import { count, object } from '../../backend/http/workspace-values';
import { PhoneRefusal, type PhoneGateway } from './phone-gateway';

type Snapshot = { revision: number; values: Map<string, string> };

function snapshotBody({ revision, values }: Snapshot): string | null {
  if (values.size > 128 || [...values.keys()].some(key => key.length > 1024)) return null;
  const body = JSON.stringify({ revision, values: Object.fromEntries(values) });
  return new TextEncoder().encode(body).length <= 3 * 1024 * 1024 ? body : null;
}

function snapshot(value: unknown): Snapshot {
  const raw = object(value), entries = Object.entries(object(raw['values']));
  if (Object.keys(raw).length !== 2 || entries.length > 128) throw invalidResponse();
  const values = new Map<string, string>();
  for (const [key, item] of entries) {
    if (key.length > 1024 || typeof item !== 'string') throw invalidResponse();
    values.set(key, item);
  }
  return { revision: count(raw['revision']), values };
}

/** One native document, already partitioned by account and machine by the host.
 * The mirror is synchronous for navigation. A send must await its own durable batch. */
export class ConnectDevice {
  readonly issue = signal('');
  readonly saving = signal(false);
  private readonly life = new AbortController();
  private timer?: ReturnType<typeof setTimeout>;
  private base?: Snapshot;
  private readonly edits = new Map<string, string>();
  private readonly deferred = new Set<() => void>();
  private uncertain?: Map<string, string>;
  private pending?: { promise: Promise<boolean>; resolve: (saved: boolean) => void };
  private running?: Promise<boolean>;

  constructor(private readonly gateway: PhoneGateway) {}

  async load(signal: AbortSignal): Promise<void> {
    if (this.base) return;
    const data = snapshot(await this.gateway.device(signal));
    signal.throwIfAborted();
    this.life.signal.throwIfAborted();
    this.base = data;
  }

  getItem(key: string): string | null {
    if (!this.base) throw invalidResponse();
    return this.edits.get(key) ?? this.base.values.get(key) ?? null;
  }

  setItem(key: string, value: string): void {
    this.life.signal.throwIfAborted();
    if (this.getItem(key) === value) return;
    this.edits.set(key, value);
    this.schedule();
  }

  /** Reject an oversized preference before it can block the whole draft batch. */
  setPreference(key: string, value: string): void {
    if (!this.base || this.issue()) throw invalidResponse();
    const values = new Map([...this.base.values, ...this.edits]);
    values.set(key, value);
    if (!snapshotBody({ revision: this.base.revision, values })) throw invalidResponse();
    this.setItem(key, value);
  }

  /** Serialize large editor buffers once per batch, including lifecycle flushes. */
  defer(prepare: () => void): void {
    if (this.life.signal.aborted) return;
    this.deferred.add(prepare);
    this.schedule();
  }

  private schedule(): void {
    if (this.issue()) return;
    if (!this.pending) {
      let resolve!: (saved: boolean) => void;
      const promise = new Promise<boolean>(done => { resolve = done; });
      this.pending = { promise, resolve };
    }
    if (!this.timer && !this.running) this.timer = setTimeout(() => void this.flush(), 100);
  }

  committed(): Promise<boolean> {
    if (this.issue() || this.life.signal.aborted) return Promise.resolve(false);
    return this.pending?.promise ?? this.running ?? Promise.resolve(true);
  }

  async flush(): Promise<boolean> {
    if (this.running) return await this.running && this.flush();
    if (this.issue() || this.life.signal.aborted) return false;
    for (const prepare of this.deferred) prepare();
    this.deferred.clear();
    clearTimeout(this.timer);
    this.timer = undefined;
    const batch = this.pending;
    this.pending = undefined;
    if (!this.edits.size) { batch?.resolve(true); return true; }
    const saved = await this.run(false);
    batch?.resolve(saved);
    return saved && (!this.edits.size && !this.deferred.size || this.flush());
  }

  async retry(): Promise<boolean> {
    if (!this.issue() || this.running || this.life.signal.aborted) return false;
    for (const prepare of this.deferred) prepare();
    this.deferred.clear();
    return await this.run(true) && this.flush();
  }

  dispose(): void {
    clearTimeout(this.timer);
    this.life.abort();
    this.pending?.resolve(false);
    this.deferred.clear();
    this.edits.clear();
    this.uncertain = this.base = undefined;
  }

  private async run(recover: boolean): Promise<boolean> {
    this.saving.set(true);
    this.running = this.write(recover);
    const saved = await this.running;
    this.running = undefined;
    this.saving.set(false);
    if (!saved) {
      this.pending?.resolve(false);
      this.pending = undefined;
    }
    return saved;
  }

  private async write(recover: boolean): Promise<boolean> {
    const signal = AbortSignal.any([this.life.signal, AbortSignal.timeout(12_000)]);
    try {
      if (!this.base) throw invalidResponse();
      if (recover) {
        // A missing receipt is ambiguous. Read first, preserve unrelated keys,
        // and never replace another document's drafts with a stale snapshot.
        const fresh = snapshot(await this.gateway.device(signal));
        signal.throwIfAborted();
        if (fresh.revision < this.base.revision) throw invalidResponse();
        for (const [key, value] of this.edits) {
          const current = fresh.values.get(key);
          if (current !== value && current !== this.base.values.get(key) && !(this.uncertain?.has(key) && current === this.uncertain.get(key)) &&
              !key.endsWith('.navigation')) {
            this.issue.set('Saved data changed elsewhere. Copy your writing before reopening from Machines.');
            return false;
          }
        }
        for (const [key, value] of this.edits) if (fresh.values.get(key) === value) this.edits.delete(key);
        this.base = fresh;
        this.uncertain = undefined;
        if (!this.edits.size) { this.issue.set(''); return true; }
      }
      const { revision } = this.base, changes = new Map(this.edits);
      const values = new Map([...this.base.values, ...changes]);
      const body = snapshotBody({ revision, values });
      if (!body) {
        this.issue.set('Device storage is full. Shorten a draft and retry.');
        return false;
      }
      this.uncertain = changes;
      const receipt = object(await this.gateway.device(signal, body));
      signal.throwIfAborted();
      const next = count(receipt['revision']);
      if (Object.keys(receipt).length !== 1 || next <= revision) throw invalidResponse();
      this.base = { revision: next, values };
      this.uncertain = undefined;
      for (const [key, value] of changes) if (this.edits.get(key) === value) this.edits.delete(key);
      this.issue.set('');
      return true;
    } catch (issue) {
      if (this.life.signal.aborted) return false;
      if (issue instanceof PhoneRefusal && issue.status === 409) {
        this.uncertain = undefined;
        this.issue.set('Saved data changed. Retry to check your drafts.');
      } else this.issue.set('Changes aren’t saved on this phone. Keep this screen open.');
      return false;
    }
  }
}
