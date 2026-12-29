import { DestroyRef, Injectable, computed, effect, inject, signal, untracked } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import type { BackendResult, InboxDetail, InboxEvent, InboxPage, InboxQuery, WorkspaceRepository } from '@elevenex/shared';
import { BACKEND_API } from '../backend/backend-client.service';
import { sameBackendData } from '../backend/same-backend-data';
import { WindowVisibilityService } from '../shell/window-visibility.service';
import { WorkspaceStore } from '../workspace';

export type InboxPlace =
  | { readonly kind: 'main' }
  | { readonly kind: 'new'; readonly projectId: number }
  | { readonly kind: 'outcome' | 'project'; readonly id: number };

const emptyPage: InboxPage = { items: [], attention: 0, ready: 0, before: null };

/** A single list window for decisions/results, another for work, and just the selected thread. */
@Injectable()
export class InboxStore {
  readonly workspace = inject(WorkspaceStore);
  private readonly api = inject(BACKEND_API);
  private readonly destroy = inject(DestroyRef);
  private readonly visibility = inject(WindowVisibilityService);
  readonly open = signal(false);
  readonly visible = computed(() => this.open() && this.workspace.inboxAvailable());
  readonly count = signal(0);
  readonly scope = computed(() => this.workspace.inboxAvailable() && !this.workspace.offline() &&
    !this.workspace.restoring() ? this.workspace.scopeId() : null);
  readonly machine = computed(() => {
    const machine = this.workspace.machine();
    return machine && JSON.stringify([machine.id, machine.address, machine.key]);
  });
  readonly projects = this.workspace.projects;
  readonly projectId = signal<number | undefined>(undefined);
  readonly attention = signal<InboxPage>(emptyPage, { equal: sameBackendData });
  readonly work = signal<InboxPage>(emptyPage, { equal: sameBackendData });
  readonly mainReady = computed(() => {
    const ready = this.work().mainReady, workspace = this.workspace;
    if (ready !== undefined) return ready;
    // Older engines may omit this capability. A filtered page cannot rule out a host.
    if (workspace.loading() || workspace.activeProject() !== 'all' || workspace.closed() || workspace.tasksCursor() || workspace.taskPage()) return true;
    return workspace.tasks().some(task => workspace.taskRecord(Number(task.id))?.state === 'ready');
  });
  readonly place = signal<InboxPlace | null>(null);
  readonly selectedId = computed(() => {
    const place = this.place();
    return place?.kind === 'main' ? this.work().main?.id :
      place?.kind === 'outcome' || place?.kind === 'project' ? place.id : undefined;
  });
  readonly detail = signal<InboxDetail | null>(null, { equal: sameBackendData });
  readonly active = computed(() => this.detail()?.outcome);
  readonly summary = computed(() => {
    const id = this.selectedId();
    return this.active() ?? this.attention().items.find(row => row.id === id) ?? this.work().items.find(row => row.id === id);
  });
  readonly loading = signal(false);
  readonly reading = signal(false);
  readonly error = signal('');
  readonly detailError = signal('');
  /** One older page at a time. Live reads update the head without moving an older page. */
  readonly history = signal<{ readonly events: readonly InboxEvent[]; readonly before: number | null } | null>(null);
  readonly nextEvent = computed(() => (this.history() ?? this.detail())?.before);
  readonly events = computed(() => (this.history() ?? this.detail())?.events ?? []);
  readonly repositories = signal<readonly WorkspaceRepository[]>([]);
  readonly repositoryId = signal<number | undefined>(undefined);
  readonly workBefore = signal<number | undefined>(undefined);
  readonly attentionBefore = signal<number | undefined>(undefined);
  private listRequest = 0;
  private detailRequest = 0;
  private timer?: ReturnType<typeof setTimeout>;
  private refreshPending = false;
  private currentMachine: string | null = null;

  constructor() {
    effect(() => {
      const current = this.machine(), scope = this.scope(), visible = this.visible(), hidden = this.visibility.hidden();
      untracked(() => {
        if (this.currentMachine !== current) {
          this.currentMachine = current;
          this.reset();
        }
        this.listRequest++;
        this.detailRequest++;
        this.loading.set(false);
        this.reading.set(false);
        if (!scope || hidden) return;
        if (visible) this.refresh();
        else void this.badge(scope);
      });
    });
    effect(() => {
      this.workspace.inboxChanges();
      untracked(() => this.invalidate());
    });
    this.workspace.taskChanges.pipe(takeUntilDestroyed()).subscribe(task => {
      if (this.visible() && this.place()?.kind === 'main' && (task.state === 'ready') !== this.mainReady()) this.invalidate();
    });
    this.destroy.onDestroy(() => {
      clearTimeout(this.timer);
      this.listRequest++;
      this.detailRequest++;
    });
  }

  private reset(): void {
    this.open.set(false);
    this.count.set(0);
    this.place.set(null);
    this.projectId.set(undefined);
    this.restartLists();
    this.clearDetail();
    this.error.set('');
  }

  private restartLists(): void {
    this.workBefore.set(undefined);
    this.attentionBefore.set(undefined);
    this.work.set(emptyPage);
    this.attention.set(emptyPage);
  }

  /** No polling. A burst, including one overtaking a read, causes one follow-up read. */
  invalidate(): void {
    if (this.timer || !this.scope() || this.visibility.hidden() || this.destroy.destroyed) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      const scope = this.scope();
      if (!scope || this.visibility.hidden()) return;
      if (this.loading() || this.reading()) this.refreshPending = true;
      else if (this.visible()) this.refresh();
      else void this.badge(scope);
    }, 100);
  }

  private flushChanges(): void {
    if (this.refreshPending && !this.reading() && !this.loading()) {
      this.refreshPending = false;
      this.invalidate();
    }
  }

  private async badge(scope: string): Promise<void> {
    const request = ++this.listRequest;
    this.loading.set(true);
    const result = await this.api.inbox(scope, { limit: 1 });
    if (request !== this.listRequest || scope !== this.scope()) return;
    if (result.ok) this.count.set(result.value.attention + result.value.ready);
    this.loading.set(false);
    this.flushChanges();
  }

  refresh(): void {
    void this.readLists();
    void this.readDetail();
  }

  page(attention: boolean, before: number | null): void {
    (attention ? this.attentionBefore : this.workBefore).set(before ?? undefined);
    void this.readLists();
  }

  private async readLists(): Promise<void> {
    const scope = this.scope(), request = ++this.listRequest;
    if (!scope || !this.visible()) return;
    this.loading.set(true);
    this.error.set('');
    const projectId = this.projectId();
    const read = (attentionOnly: boolean, before?: number): Promise<BackendResult<InboxPage>> => {
      const query: InboxQuery = { limit: 32, ...(projectId ? { projectId } : {}), ...(before ? { before } : {}),
        ...(attentionOnly ? { attentionOnly: true } : {}) };
      return this.api.inbox(scope, query);
    };
    const [work, attention] = await Promise.all([read(false, this.workBefore()), read(true, this.attentionBefore())]);
    if (request !== this.listRequest || scope !== this.scope() || !this.visible()) return;
    this.loading.set(false);
    this.flushChanges();
    if (!work.ok) { this.error.set(work.error.message); return; }
    if (!attention.ok) { this.error.set(attention.error.message); return; }
    const previous = this.selectedId();
    this.work.set(work.value);
    this.attention.set(attention.value);
    if (!projectId) this.count.set(work.value.attention + work.value.ready);
    if (!this.place()) {
      const first = attention.value.items.find(row => row.decisions || row.state === 'recovery') ?? attention.value.items[0];
      if (work.value.lead) this.go({ kind: 'project', id: work.value.lead.id });
      else if (first) this.showOutcome(first.id);
      else if (projectId) this.newGoal(projectId);
      else this.go({ kind: 'main' });
    } else if (this.selectedId() !== previous) {
      this.clearDetail();
      void this.readDetail();
    }
  }

  filter(projectId?: number): void {
    this.projectId.set(projectId);
    this.place.set(null);
    this.restartLists();
    this.clearDetail();
    void this.readLists();
  }

  showProject(projectId: number): void {
    const lead = this.work().lead;
    if (this.projectId() === projectId && lead?.projectId === projectId) this.go({ kind: 'project', id: lead.id });
    else this.filter(projectId);
  }

  showMain(): void {
    if (this.projectId()) {
      this.projectId.set(undefined);
      this.restartLists();
      void this.readLists();
    }
    this.go({ kind: 'main' });
  }

  newGoal(projectId = this.projectId() ?? this.active()?.projectId ?? Number(this.projects()[0]?.id)): void {
    if (!projectId) return;
    if (this.projectId() && this.projectId() !== projectId) {
      this.projectId.set(projectId);
      this.restartLists();
      void this.readLists();
    }
    this.go({ kind: 'new', projectId });
  }

  showOutcome(id: number): void { this.go({ kind: 'outcome', id }); }

  private go(place: InboxPlace | null): void {
    this.clearDetail();
    this.place.set(place);
    void this.readDetail();
  }

  private clearDetail(): void {
    this.detailRequest++;
    this.detail.set(null);
    this.history.set(null);
    this.reading.set(false);
    this.detailError.set('');
    this.repositories.set([]);
    this.repositoryId.set(undefined);
  }

  async readDetail(before?: number): Promise<void> {
    const scope = this.scope(), place = this.place(), outcomeId = this.selectedId();
    if (!scope || !this.visible() || !place || (!outcomeId && place.kind !== 'new')) return;
    const request = ++this.detailRequest;
    const current = () => request === this.detailRequest && this.visible() && scope === this.scope() && this.place() === place;
    this.reading.set(true);
    this.detailError.set('');
    try {
      if (place.kind === 'new') {
        const response = await this.api.workspaceProject(scope, place.projectId);
        if (!current()) return;
        if (!response.ok) { this.detailError.set(response.error.message); return; }
        const repos = response.value.repositories.items;
        this.repositories.set(repos);
        if (!repos.some(repo => repo.id === this.repositoryId())) this.repositoryId.set(repos[0]?.id);
        return;
      }
      if (!outcomeId) return;
      const response = await this.api.inboxDetail(scope, outcomeId, before);
      if (!current()) return;
      if (!response.ok) { this.detailError.set(response.error.message); return; }
      const result = response.value;
      if (before) {
        this.history.set({ events: result.events, before: result.before });
      } else this.detail.set(result);
    } finally {
      if (current()) {
        this.reading.set(false);
        this.flushChanges();
      }
    }
  }

  /** Bound the event history independently from the current goal, open decisions and result. */
  older(): void {
    const before = this.nextEvent();
    if (before && !this.reading()) void this.readDetail(before);
  }
}
