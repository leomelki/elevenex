import { DestroyRef, computed, effect, inject, signal, untracked, type Signal } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import type { BackendResult, WorkspaceSession, WorkspaceTask } from '@elevenex/shared';
import { WorkspaceOutline } from '../../workspace/workspace-outline';
import { PhoneWorkspace } from '../phone-workspace';
import { WorkPlaces } from './work-places';
import { ownerOf } from './work-guards';

/** Local task window. Reading a finished task or another page must not select
 * its conversation in the other tabs. Live rows win over pending responses. */
export class TaskWork {
  readonly hub = inject(PhoneWorkspace);
  readonly places = inject(WorkPlaces);
  readonly outline = new WorkspaceOutline(this.hub.api);
  readonly draft = computed(() => this.places.task(this.id()));
  readonly writing = computed(() => this.draft().writing);
  readonly task = computed(() => this.outline.task(this.id()));
  readonly group = computed(() => this.outline.conversations().get(this.id()));
  readonly owner = signal<ReturnType<typeof ownerOf>>(undefined);
  readonly known = signal(false);
  readonly loading = signal(false);
  readonly checking = signal(false);
  readonly error = signal('');
  readonly ownerError = signal('');
  readonly notice = signal('');
  readonly disabled = computed(() => !this.hub.scope() || !this.known() || !!this.owner() || this.loading() ||
    !!this.error() || !!this.writing().busy() || !!this.writing().uncertain() || this.checking());
  private readonly route = this.hub.nav.route();
  private readonly destroy = inject(DestroyRef);
  private readonly revision = signal(0);
  private readonly teams = signal(0);
  private reconcile = false;

  constructor(readonly id: Signal<number>) {
    this.hub.store.leadChanges.pipe(takeUntilDestroyed()).subscribe(change => {
      if (!this.hub.scope()) return;
      const before = this.task();
      this.outline.apply({ ...change, tasks: change.tasks.filter(row => row.id === this.id()),
        sessions: change.sessions.filter(row => row.taskId === this.id()) });
      if (change.reset || change.projects || before && !this.task()) this.retry();
      else if (change.leads?.length) this.teams.update(value => value + 1);
    });
    this.destroy.onDestroy(() => this.outline.clear(''));
    effect(onCleanup => {
      const scope = this.hub.scope(), taskId = this.id(), draft = this.draft();
      this.revision();
      if (!scope) return;
      this.error.set('');
      this.loading.set(true);
      this.outline.rebind(scope);
      let active = true;
      onCleanup(() => { active = false; this.outline.clear(''); });
      const here = () => active && this.here(scope, taskId);
      const session = untracked(draft.anchor);
      void untracked(() => this.outline.show({ projectId: null, task: taskId, session }, here)).then(reply => {
        if (!here()) return;
        this.loading.set(false);
        if (!reply?.ok || !this.task()) {
          this.error.set(reply?.ok ? 'This task is no longer available.' : reply?.error.message || 'Couldn’t load the task.');
          return;
        }
        // Keep only this task after the anchored page arrives.
        this.outline.narrow([this.task()!]);
        if (draft.archive() && this.group()?.archive.exists) void this.outline.loadArchive(taskId);
        for (const root of draft.expanded()) {
          if (!draft.folded().has(root) && this.outline.session(taskId, root)?.childCount) void this.outline.loadChildren(taskId, root);
        }
        if (this.reconcile && draft.writing.uncertain()) {
          this.reconcile = false;
          draft.editing.set(null);
          draft.writing.uncertain.set('');
          this.notice.set('Review the saved task and its conversations. The interrupted action wasn’t repeated.');
        }
      });
    });
    effect(onCleanup => {
      const scope = this.hub.scope(), taskId = this.id();
      this.revision();
      this.teams();
      this.known.set(false);
      this.ownerError.set('');
      if (!scope) return;
      let active = true;
      onCleanup(() => active = false);
      void this.hub.api.workspaceLeads(scope, undefined, taskId).then(reply => {
        if (!active || !this.here(scope, taskId)) return;
        if (!reply.ok) { this.ownerError.set(reply.error.message); return; }
        this.owner.set(ownerOf(reply.value, taskId));
        this.known.set(true);
      });
    });
  }

  here(scope: string, taskId: number): boolean {
    return !this.destroy.destroyed && this.hub.scope() === scope && this.id() === taskId && this.hub.nav.route() === this.route;
  }

  retry(): void { this.revision.update(value => value + 1); }

  checkSaved(): void {
    this.reconcile = true;
    this.retry();
  }

  open(session: WorkspaceSession): void {
    if (session.taskId !== this.id() || this.outline.session(this.id(), session.id) !== session) return;
    this.draft().anchor.set(session.id);
    // A task can contain ordinary or archived conversations alongside its lead.
    // Only the actual lead and worker sessions belong to Desk's return stack.
    const owner = this.owner();
    const managed = owner && (owner.task === session.taskId && owner.session === session.id ||
      'children' in owner && owner.children.some(child => child.task === session.taskId && child.session === session.id));
    this.hub.nav.thread({ taskId: session.taskId, sessionId: session.id }, managed ? 'desk' : 'threads');
  }

  expand(parent: number): void {
    if (this.draft().folded().has(parent)) this.fold(parent);
    this.draft().expanded.update(ids => [...ids.filter(id => id !== parent), parent].slice(-8));
  }

  children(parent: number): void {
    this.expand(parent);
    void this.outline.loadChildren(this.id(), parent);
  }

  fold(parent: number): void {
    this.draft().folded.update(value => {
      const next = new Set(value);
      if (next.has(parent)) next.delete(parent);
      else next.add(parent);
      return next;
    });
  }

  archive(): void {
    this.draft().archive.set(true);
    void this.outline.loadArchive(this.id());
  }

  async change<T>(task: WorkspaceTask, label: string, operation: (scope: string) => Promise<BackendResult<T>>,
    apply: (result: T) => void, current: () => boolean = () => true): Promise<T | null> {
    const scope = this.hub.scope(), draft = this.draft();
    if (!scope || !this.here(scope, task.id) || this.disabled() || this.task() !== task || !current()) return null;
    this.checking.set(true);
    draft.writing.error.set('');
    this.notice.set('');
    try {
      // A promotion can invalidate controls while a confirmation is open.
      const team = await this.hub.api.workspaceLeads(scope, undefined, task.id);
      if (!this.here(scope, task.id) || !current()) return null;
      if (!team.ok) { draft.writing.error.set(team.error.message); return null; }
      const owner = ownerOf(team.value, task.id);
      if (owner) { this.owner.set(owner); return null; }
      if (!this.known() || this.owner() || this.task() !== task) {
        draft.writing.error.set('The task changed. Review it again.');
        return null;
      }
      return await draft.writing.run(label, () => this.outline.during(() => operation(scope), value => {
        if (this.here(scope, task.id)) apply(value);
      }), () => this.hub.scope() === scope);
    } finally { this.checking.set(false); }
  }

  async taskChange(task: WorkspaceTask, label: string, operation: (scope: string) => Promise<BackendResult<WorkspaceTask>>,
    current?: () => boolean): Promise<boolean> {
    const result = await this.change(task, label, operation, row => {
      if (row.id === task.id && row.projectId === task.projectId && row.repoId === task.repoId) this.outline.putTask(row);
    }, current);
    if (!result || this.destroy.destroyed || this.hub.nav.route() !== this.route || this.id() !== task.id) return false;
    if (result.id !== task.id || result.projectId !== task.projectId || result.repoId !== task.repoId) {
      this.writing().uncertain.set(label);
      return false;
    }
    if (!this.task() || result.state === 'finished' || task.state === 'finished') this.retry();
    return true;
  }
}
