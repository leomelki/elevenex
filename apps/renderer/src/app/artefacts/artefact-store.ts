import { DestroyRef, Injectable, InjectionToken, computed, inject, signal } from '@angular/core';
import { TASK_ARTEFACT_PAGE_SIZE, type ElevenexBridge, type TaskArtefact, type TaskArtefactAddress, type TaskArtefactView, type WorkspaceRevision } from '@elevenex/shared';
import { ELEVENEX_BRIDGE } from '../backend/backend-client.service';

interface TaskTarget { readonly scopeId: string; readonly taskId: number }
const catalogueLimit = 8 * TASK_ARTEFACT_PAGE_SIZE;

export type ArtefactClient = Pick<ElevenexBridge, 'taskArtefactList' | 'taskArtefactVersions' | 'taskArtefactOpen' | 'taskArtefactRelease'>;
export const ARTEFACT_CLIENT = new InjectionToken<ArtefactClient>('Task artefact client', {
  providedIn: 'root', factory: () => inject(ELEVENEX_BRIDGE),
});

/** Bounded catalogue and one cancellable document lease, owned by the connected workspace. */
@Injectable()
export class ArtefactStore {
  private readonly client = inject(ARTEFACT_CLIENT);
  readonly items = signal<readonly TaskArtefact[]>([]);
  readonly selected = signal<TaskArtefactAddress | null>(null);
  readonly document = signal<TaskArtefactView | null>(null);
  readonly loading = computed(() => this.opening() || this.reading());
  readonly error = computed(() => this.openError() ?? this.listError());
  readonly more = computed(() => this.next() !== null);
  readonly olderWindow = signal(false);
  readonly unread = signal(false);
  readonly versions = signal<readonly TaskArtefact[]>([]);
  readonly versionsLoading = signal(false);
  readonly versionsError = signal<string | null>(null);
  readonly versionsMore = computed(() => this.nextVersion() !== null);
  private readonly nextVersion = signal<number | null>(null);
  private versionRequest?: object;
  private readonly opening = signal(false);
  private readonly reading = signal(false);
  private readonly openError = signal<string | null>(null);
  private readonly listError = signal<string | null>(null);
  private readonly next = signal<number | null>(null);

  private scope?: string;
  private target: TaskTarget | null = null;
  private visible = false;
  private fresh = false;
  private refreshPending = false;
  private listRequest?: object;
  private documentRequest?: { readonly scopeId: string; readonly id: string };
  private lastRevision = 0;
  private readonly changedTasks = new Set<number>();
  private readonly remembered = new Map<number, TaskArtefactAddress>();

  constructor() {
    inject(DestroyRef).onDestroy(() => this.connect(null, false));
  }

  connect(target: TaskTarget | null, visible: boolean): void {
    if (target && this.scope !== target.scopeId) this.useScope(target.scopeId);
    const same = target?.taskId === this.target?.taskId && target?.scopeId === this.target?.scopeId;
    if (same && this.visible === visible) return;
    this.visible = !!target && visible;
    if (!same) {
      this.target = target;
      this.listRequest = undefined;
      this.refreshPending = false;
      this.fresh = false;
      this.items.set([]);
      this.next.set(null);
      this.reading.set(false);
      this.olderWindow.set(false);
      this.listError.set(null);
      this.clearVersions();
      this.selected.set(target ? this.remembered.get(target.taskId) ?? null : null);
    }
    if (!same || !this.visible) this.releaseDocument();
    this.updateUnread();
    if (!this.visible || !target) return;
    if (this.changedTasks.delete(target.taskId)) this.fresh = false;
    if (!this.fresh && !this.listRequest) void this.readPage();
    const selected = this.selected();
    if (selected) void this.open(selected);
  }

  invalidate(scopeId: string, changes: WorkspaceRevision['artefactChanges']): void {
    if (!changes?.length) return;
    this.useScope(scopeId);
    for (const { taskId, revision } of changes) {
      if (revision <= this.lastRevision) continue;
      this.lastRevision = revision;
      this.changedTasks.add(taskId);
      if (this.changedTasks.size > 128) this.changedTasks.delete(this.changedTasks.values().next().value!);
      if (this.target?.scopeId !== scopeId || this.target.taskId !== taskId) continue;
      this.fresh = false;
      if (this.visible) {
        this.changedTasks.delete(taskId);
        if (this.listRequest) this.refreshPending = true;
        else void this.readPage();
      }
    }
    this.updateUnread();
  }

  select(address: TaskArtefactAddress): void {
    if (!this.target || address.taskId !== this.target.taskId) return;
    const previous = this.selected();
    if (previous?.id !== address.id) this.clearVersions();
    this.remembered.delete(address.taskId);
    this.remembered.set(address.taskId, address);
    if (this.remembered.size > 16) this.remembered.delete(this.remembered.keys().next().value!);
    this.selected.set(address);
    const current = this.document()?.artefact;
    if (this.visible && !(current?.id === address.id && current.taskId === address.taskId && previous?.page === address.page &&
        (address.revision !== undefined ? address.revision === current.revision :
          !this.items().some(item => item.id === address.id && item.revision !== current.revision)))) void this.open(address);
  }

  async loadVersions(more: boolean): Promise<void> {
    const target = this.target, selected = this.selected();
    const after = more ? this.nextVersion() : undefined;
    if (!target || !selected || !this.visible || this.versionRequest || after === null) return;
    const request = {};
    this.versionRequest = request;
    this.versionsLoading.set(true);
    this.versionsError.set(null);
    const current = () => this.versionRequest === request && this.target === target && this.selected()?.id === selected.id;
    try {
      const reply = await this.client.taskArtefactVersions(target.scopeId, target.taskId, selected.id, after);
      if (!current()) return;
      if (!reply.ok) {
        this.versionsError.set(reply.error.status === 404 ? 'Version history is unavailable on this machine.' : reply.error.message);
        return;
      }
      if (reply.value.taskId !== target.taskId || reply.value.items.some(item => item.id !== selected.id || item.taskId !== target.taskId)) return;
      const rows = more ? [...this.versions(), ...reply.value.items] : reply.value.items;
      this.versions.set(rows.slice(-catalogueLimit));
      this.nextVersion.set(reply.value.next);
    } catch {
      if (current()) this.versionsError.set('Could not load version history.');
    } finally {
      if (current()) { this.versionRequest = undefined; this.versionsLoading.set(false); }
    }
  }

  private clearVersions(): void {
    this.versionRequest = undefined;
    this.versions.set([]);
    this.versionsLoading.set(false);
    this.versionsError.set(null);
    this.nextVersion.set(null);
  }

  loadMore(): void {
    const next = this.next();
    if (next !== null && !this.listRequest) void this.readPage(next);
  }
  latest(): void { if (!this.listRequest) void this.readPage(); }
  retry(): void {
    const selected = this.selected();
    if (selected && (this.openError() || !this.listError())) void this.open(selected);
    if (this.listError() || !selected) this.latest();
  }

  private useScope(scopeId: string): void {
    if (this.scope === scopeId) return;
    this.scope = scopeId;
    this.lastRevision = 0;
    this.changedTasks.clear();
    this.remembered.clear();
  }
  private updateUnread(): void {
    this.unread.set(!!this.target && !this.visible && this.changedTasks.has(this.target.taskId));
  }

  private async readPage(after?: number): Promise<void> {
    const target = this.target;
    if (!target || !this.visible) return;
    const request = {};
    this.listRequest = request;
    this.reading.set(true);
    this.listError.set(null);
    const current = () => this.target === target && this.listRequest === request;
    try {
      const reply = await this.client.taskArtefactList(target.scopeId, target.taskId, after);
      if (!current()) return;
      if (!reply.ok) { this.listError.set(reply.error.message); return; }
      if (reply.value.taskId !== target.taskId) return;
      let items = reply.value.items;
      if (after !== undefined) {
        const seen = new Set(this.items().map(item => item.id));
        items = [...this.items(), ...items.filter(item => !seen.has(item.id))];
      }
      this.olderWindow.set(after !== undefined && (this.olderWindow() || items.length > catalogueLimit));
      this.items.set(items.slice(-catalogueLimit));
      this.next.set(reply.value.next);
      this.fresh = true;
      const newest = items[0];
      if (newest && this.visible && !this.selected()) {
        const entry = items.find(item => item.entry && item.folder.length === newest.folder.length &&
          item.folder.every((name, index) => name === newest.folder[index])) ?? newest;
        this.select({ taskId: target.taskId, id: entry.id });
      }
    } catch {
      if (current()) this.listError.set('Could not load artefacts. Try again.');
    } finally {
      if (current()) {
        this.listRequest = undefined;
        this.reading.set(false);
        if (this.refreshPending) {
          this.refreshPending = false;
          this.fresh = false;
          void this.readPage();
        }
      }
    }
  }

  private async open(address: TaskArtefactAddress): Promise<void> {
    const target = this.target;
    if (!target || !this.visible || target.taskId !== address.taskId) return;
    this.releaseDocument();
    const request = { scopeId: target.scopeId, id: crypto.randomUUID() };
    this.documentRequest = request;
    this.opening.set(true);
    const current = () => this.documentRequest === request && this.target === target && this.visible;
    try {
      const reply = await this.client.taskArtefactOpen(target.scopeId, address, request.id);
      if (!current()) return;
      if (!reply.ok) { this.openError.set(reply.error.status === 404 ? 'This artefact revision is unavailable.' : reply.error.message); return; }
      const { artefact } = reply.value;
      if (artefact.taskId !== target.taskId || artefact.id !== address.id || (address.revision !== undefined && artefact.revision !== address.revision)) {
        this.openError.set('The returned artefact did not match the selection.');
        return;
      }
      this.document.set(reply.value);
    } catch {
      if (current()) this.openError.set('Could not open this artefact. Try again.');
    } finally {
      if (current()) this.opening.set(false);
    }
  }

  private releaseDocument(): void {
    const request = this.documentRequest;
    this.documentRequest = undefined;
    this.document.set(null);
    this.opening.set(false);
    this.openError.set(null);
    if (request) void this.client.taskArtefactRelease(request.scopeId, request.id).catch(() => undefined);
  }
}
