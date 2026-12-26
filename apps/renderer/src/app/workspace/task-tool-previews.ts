import { DestroyRef, computed, linkedSignal } from '@angular/core';
import type { TaskReviewApi, ElevenexBridge } from '@elevenex/shared';
import type { TaskPeek, TaskPeekProvider } from '../tasks/navigation/task-tools';
import type { WorkspaceStore } from './workspace.store';

interface PeekRead {
  readonly controller: AbortController;
  readonly result: Promise<TaskPeek>;
  consumers: number;
}
const freshnessMs = 15_000;
const cacheSize = 12;

/** Visible cards and deliberate peeks share two read slots and one cache per workspace. */
export class TaskToolPreviews {
  constructor(private readonly workspace: WorkspaceStore, private readonly bridge: ElevenexBridge, private readonly api: TaskReviewApi, destroy: DestroyRef) {
    const stop = bridge.onTaskBrowserChanged?.(state => {
      if (state.scopeId !== workspace.scopeId()) return;
      const tab = state.tabs.find(item => item.id === state.active), id = String(state.taskId);
      const version = tab ? JSON.stringify([tab.id, tab.generation, tab.title, tab.url, tab.ready]) : '';
      this.observePage(state.taskId, state.tabs.some(page => !!page.url));
      if (version === (this.pageVersions().get(id) ?? '')) return;
      this.pageVersions.update(previous => {
        const next = new Map(previous);
        next.delete(id);
        if (tab) next.set(id, version);
        if (next.size > 24) next.delete(next.keys().next().value!);
        return next;
      });
    });
    if (stop) destroy.onDestroy(stop);
  }

  private readonly pageVersions = linkedSignal(() => {
    this.workspace.scopeId();
    this.workspace.activeProject();
    return new Map<string, string>();
  });

  readonly peek = computed<TaskPeekProvider | null>(() => {
    const scope = this.workspace.scopeId(), project = this.workspace.activeProject();
    if (!scope || this.workspace.offline()) return null;
    const canReview = this.workspace.taskReviewAvailable();
    const current = () => this.workspace.scopeId() === scope && this.workspace.activeProject() === project && !this.workspace.offline();
    const cache = new Map<number, { at: number; version: string; value: TaskPeek }>();
    const pending = new Map<string, PeekRead>();
    const lanes = [Promise.resolve(), Promise.resolve()];
    let nextLane = 0;

    return async (id, signal) => {
      const taskId = Number(id), version = this.pageVersions().get(id) ?? '';
      if (signal.aborted || !current() || !Number.isSafeInteger(taskId) || taskId < 1) return {};
      const cached = cache.get(taskId);
      const recent = cached && Date.now() - cached.at < freshnessMs;
      if (recent && cached.version === version) return cached.value;
      const key = JSON.stringify([id, version]);
      let read = pending.get(key);
      if (!read) {
        const controller = new AbortController();
        const valid = () => !controller.signal.aborted && current() && (this.pageVersions().get(id) ?? '') === version;
        const result = lanes[nextLane]!.then(async () => {
          if (!valid()) return {};
          // A changed tab can reuse the branch totals already read for this card.
          const [changes, browser] = await Promise.all([
            recent ? cached.value.changes : canReview ? this.changes(scope, taskId, controller.signal) : undefined,
            this.browser(scope, taskId),
          ]);
          if (!valid()) return {};
          const value = { changes, browser };
          this.observePage(taskId, !!browser);
          cache.delete(taskId);
          cache.set(taskId, { at: recent ? cached.at : Date.now(), version, value });
          if (cache.size > cacheSize) cache.delete(cache.keys().next().value!);
          return value;
        }).finally(() => {
          if (pending.get(key)?.controller === controller) pending.delete(key);
        });
        read = { controller, result, consumers: 0 };
        pending.set(key, read);
        lanes[nextLane] = result.then(() => undefined, () => undefined);
        nextLane = (nextLane + 1) % lanes.length;
      }
      const shared = read;
      shared.consumers++;
      const abandon = () => {
        if (--shared.consumers === 0) {
          shared.controller.abort();
          if (pending.get(key) === shared) pending.delete(key);
        }
      };
      signal.addEventListener('abort', abandon, { once: true });
      try {
        const value = await shared.result;
        return signal.aborted || !current() ? {} : value;
      } finally { signal.removeEventListener('abort', abandon); }
    };
  });

  readonly browserTasks = linkedSignal(() => {
    this.workspace.scopeId(); this.workspace.activeProject();
    return new Set<number>();
  });
  private observePage(task: number, open: boolean): void {
    this.browserTasks.update(previous => {
      if (previous.has(task) === open) return previous;
      const next = new Set(previous);
      if (open) next.add(task); else next.delete(task);
      if (next.size > 64) next.delete(next.values().next().value!);
      return next;
    });
  }

  private async changes(scope: string, taskId: number, signal: AbortSignal): Promise<TaskPeek['changes']> {
    const requestId = crypto.randomUUID();
    const cancel = () => { void this.api.taskReviewCancel?.(scope, requestId).catch(() => undefined); };
    signal.addEventListener('abort', cancel, { once: true });
    try {
      const result = await this.api.taskReviewList?.(scope, { taskId, requestId, comparison: 'branch', offset: 0 }).catch(() => undefined);
      if (!result?.ok || result.value.taskId !== taskId || result.value.comparison !== 'branch') return undefined;
      const page = result.value;
      return { ...page.lineTotals, total: page.guard?.count ?? page.total, guarded: !!page.guard, paths: page.files.slice(0, 3).map(file => file.path) };
    } finally { signal.removeEventListener('abort', cancel); }
  }

  private async browser(scope: string, taskId: number): Promise<TaskPeek['browser']> {
    const result = await this.bridge.taskBrowserPreview?.(scope, taskId).catch(() => undefined);
    if (!result?.ok || result.value.taskId !== taskId || result.value.scopeId !== scope) return undefined;
    const state = result.value, tab = state.tabs.find(item => item.id === state.active);
    return tab && /^https?:\/\//i.test(tab.url) ? { tabId: tab.id, title: tab.title, address: tab.url, thumbnail: state.thumbnail } : undefined;
  }
}
