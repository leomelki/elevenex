import { setTimeout as delay } from 'node:timers/promises';
import type { BackendStatus } from '@elevenex/shared';
import type { RunningEngine } from './engine';

const CRASHES = 3;
const CRASH_WINDOW = 60_000;

/** Keeps the local engine running. Shared by windows and disposed before Electron quits. */
export class BackendManager {
  private status: BackendStatus = { phase: 'idle', version: null };
  private readonly listeners = new Set<(status: BackendStatus) => void>();
  private readonly lifetime = new AbortController();
  private operation: Promise<BackendStatus> | undefined;
  private running: RunningEngine | undefined;
  private shutdown: Promise<void> | undefined;
  private crashes: number[] = [];

  constructor(private readonly launch: (signal: AbortSignal) => Promise<RunningEngine>) {}

  /** The secret of the engine that is running now. */
  key(): string | undefined { return this.running?.key; }

  snapshot(): BackendStatus { return { ...this.status }; }

  subscribe(listener: (status: BackendStatus) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Callers share one start. */
  start(): Promise<BackendStatus> {
    if (this.operation) return this.operation;
    if (this.lifetime.signal.aborted || this.running) return Promise.resolve(this.snapshot());
    this.crashes = [];
    return this.run(() => this.open());
  }

  restart(): Promise<BackendStatus> {
    if (this.operation) return this.operation;
    if (this.lifetime.signal.aborted) return Promise.resolve(this.snapshot());
    this.crashes = [];
    return this.run(async () => {
      await this.close();
      await this.open();
    });
  }

  dispose(): Promise<void> {
    this.shutdown ??= (async () => {
      this.lifetime.abort();
      this.publish({ phase: 'stopping', version: this.status.version });
      await this.operation;
      await this.close();
      this.publish({ phase: 'stopped', version: this.status.version });
      this.listeners.clear();
    })();
    return this.shutdown;
  }

  private publish(status: BackendStatus): void {
    this.status = Object.freeze(status);
    for (const listener of this.listeners) {
      try { listener(this.snapshot()); }
      catch (error) { console.error('Backend status listener failed:', error); }
    }
  }

  private run(work: () => Promise<void>): Promise<BackendStatus> {
    const operation = Promise.resolve().then(work).catch((error: unknown) => {
      if (this.lifetime.signal.aborted) return;
      const message = error instanceof Error ? error.message.slice(0, 12_288) : 'The Elevenex engine could not be started.';
      this.publish({ phase: 'failed', version: this.status.version, message });
    }).then(() => this.snapshot());
    this.operation = operation;
    void operation.finally(() => { if (this.operation === operation) this.operation = undefined; });
    return operation;
  }

  private async close(): Promise<void> {
    const running = this.running;
    this.running = undefined;
    if (!running) return;
    this.publish({ phase: 'stopping', version: running.version });
    await running.stop();
  }

  private async open(): Promise<void> {
    const signal = this.lifetime.signal;
    signal.throwIfAborted();
    if (this.status.phase !== 'starting') this.publish({ phase: 'starting', version: this.status.version });
    const running = await this.launch(signal);
    if (signal.aborted) { await running.stop(); signal.throwIfAborted(); }
    this.running = running;
    this.publish({ phase: 'ready', version: running.version, url: running.url });
    void running.exited.then(() => this.recover(running));
  }

  /** Nobody asked it to end. */
  private async recover(ended: RunningEngine): Promise<void> {
    if (this.running !== ended || this.lifetime.signal.aborted) return;
    this.running = undefined;
    await this.operation;
    if (this.lifetime.signal.aborted) return;
    const now = Date.now();
    this.crashes = this.crashes.filter(at => at > now - CRASH_WINDOW);
    if (this.crashes.length >= CRASHES) {
      this.publish({ phase: 'failed', version: ended.version, message: 'The Elevenex engine stopped repeatedly. Try again to start it once more.' });
      return;
    }
    this.crashes.push(now);
    await this.run(async () => {
      this.publish({ phase: 'starting', version: ended.version });
      // At once the first time: the person is waiting.
      await delay(500 * (this.crashes.length - 1), undefined, { signal: this.lifetime.signal });
      await this.open();
    });
  }
}
