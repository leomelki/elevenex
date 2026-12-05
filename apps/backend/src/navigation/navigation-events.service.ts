import {
  Injectable,
  ServiceUnavailableException,
  type OnModuleDestroy,
} from '@nestjs/common';
import { EventEmitter } from 'events';

@Injectable()
export class NavigationEventsService
  extends EventEmitter
  implements OnModuleDestroy
{
  private currentRevision = 0;
  private destroyed = false;
  private readonly appOpens = new Map<string, { revision: number; runId: string; taskId: number; sessionId: number }>();
  private readonly terminalOpens = new Map<string, { revision: number; runId: string; taskId: number; sessionId: number }>();

  openTerminal(runId: string, taskId: number, sessionId: number): void {
    this.terminalOpens.set(runId, { revision: this.currentRevision + 1, runId, taskId, sessionId });
    if (this.terminalOpens.size > 128) this.terminalOpens.delete(this.terminalOpens.keys().next().value!);
    this.invalidate();
  }

  terminalOpensSince(revision: number) {
    return [...this.terminalOpens.values()].filter(item => item.revision > revision).slice(-16);
  }

  private readonly artefactChanges = new Map<number, { revision: number; taskId: number }>();

  artefactChanged(taskId: number): void {
    this.artefactChanges.delete(taskId);
    this.artefactChanges.set(taskId, { revision: this.currentRevision + 1, taskId });
    if (this.artefactChanges.size > 128) this.artefactChanges.delete(this.artefactChanges.keys().next().value!);
    this.invalidate();
  }

  artefactChangesSince(revision: number) {
    return [...this.artefactChanges.values()].filter(item => item.revision > revision);
  }

  openApp(runId: string, taskId: number, sessionId: number): void {
    if (this.appOpens.has(runId)) return;
    this.appOpens.set(runId, { revision: this.currentRevision + 1, runId, taskId, sessionId });
    if (this.appOpens.size > 128) this.appOpens.delete(this.appOpens.keys().next().value!);
    this.invalidate();
  }

  appOpensSince(revision: number) {
    return [...this.appOpens.values()].filter(item => item.revision > revision).slice(-16);
  }
  private readonly waiters = new Set<() => void>();
  get revision(): number {
    return this.currentRevision;
  }
  invalidate(): void {
    this.currentRevision++;
    for (const wake of this.waiters) wake();
    this.emit('tree-invalidated');
  }

  /** No history or polling work: one bounded wait per visible desktop window. */
  wait(after: number, signal: AbortSignal): Promise<void> {
    if (this.destroyed || after !== this.currentRevision || signal.aborted)
      return Promise.resolve();
    if (this.waiters.size >= 1024)
      throw new ServiceUnavailableException('Too many navigation observers.');
    return new Promise((resolve) => {
      const finish = () => {
        clearTimeout(timer);
        signal.removeEventListener('abort', finish);
        this.waiters.delete(finish);
        resolve();
      };
      const timer = setTimeout(finish, 25_000);
      this.waiters.add(finish);
      signal.addEventListener('abort', finish, { once: true });
    });
  }

  onModuleDestroy(): void {
    this.destroyed = true;
    for (const wake of this.waiters) wake();
  }
}
