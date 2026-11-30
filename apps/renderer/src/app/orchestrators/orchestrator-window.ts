import { signal } from '@angular/core';
import type { BackendResult } from '@elevenex/shared';

/** One bounded page. Invalidation during a read schedules one trailing refresh. */
export class OrchestratorWindow<T> {
  readonly value = signal<T | null>(null);
  readonly error = signal('');
  readonly loading = signal(false);
  private key = '';
  private read?: () => Promise<BackendResult<T>>;
  private generation = 0;
  private refreshPending = false;

  connect(key: string, read?: () => Promise<BackendResult<T>>): void {
    if (key === this.key) return;
    this.generation++;
    this.key = key;
    this.read = read;
    this.refreshPending = false;
    this.value.set(null);
    this.error.set('');
    this.loading.set(false);
    if (read) void this.refresh();
  }

  async refresh(): Promise<void> {
    const read = this.read, generation = this.generation;
    if (!read) return;
    if (this.loading()) { this.refreshPending = true; return; }
    this.loading.set(true);
    try {
      const result = await read();
      if (generation !== this.generation) return;
      if (result.ok) { this.value.set(result.value); this.error.set(''); }
      else this.error.set(result.error.message);
    } catch {
      if (generation === this.generation) this.error.set('Could not read this page. Refresh to try again.');
    } finally {
      if (generation === this.generation) {
        this.loading.set(false);
        if (this.refreshPending) { this.refreshPending = false; void this.refresh(); }
      }
    }
  }
}
