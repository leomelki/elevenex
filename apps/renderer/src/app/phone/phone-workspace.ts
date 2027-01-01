import { Injectable, computed, effect, inject, signal, untracked } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import type { WorkspaceTask } from '@elevenex/shared';
import { BACKEND_API } from '../backend/backend-client.service';
import { LeadStore } from '../leads/lead.store';
import { projectFace } from '../projects';
import { WorkspaceStore } from '../workspace/workspace.store';
import { PhoneConnection } from './host/phone-connection';
import { PhoneDevice } from './host/phone-device';
import { PhoneNavigation } from './navigation/phone-navigation';

/** The route owns intent. A late workspace selection can never substitute a different conversation. */
@Injectable()
export class PhoneWorkspace {
  readonly store = inject(WorkspaceStore);
  readonly leads = inject(LeadStore);
  readonly connection = inject(PhoneConnection);
  readonly writing = inject(PhoneDevice).writing;
  readonly nav = inject(PhoneNavigation);
  readonly api = inject(BACKEND_API);
  readonly scope = computed(() => {
    const scope = this.connection.state().scope?.id;
    return scope && scope === this.store.scopeId() && !this.store.offline() ? scope : null;
  });
  readonly error = signal('');
  private readonly reload = signal(0);
  private readonly fetched = signal<WorkspaceTask | null>(null);
  readonly taskId = computed(() => {
    const route = this.nav.route();
    return 'taskId' in route ? route.taskId : undefined;
  });
  readonly task = computed(() => {
    const taskId = this.taskId();
    if (!taskId) return null;
    return this.store.taskRecord(taskId) ?? (this.fetched()?.id === taskId ? this.fetched() : null);
  });
  readonly selection = computed(() => {
    const route = this.nav.route(), selected = this.store.selected(), row = this.store.selectedSession();
    return route.screen === 'thread' && selected?.taskId === route.taskId && selected.sessionId === route.sessionId &&
      row?.id === route.sessionId && row.taskId === selected.taskId && this.task()?.id === selected.taskId ? selected : null;
  });
  readonly attention = computed(() => {
    const requests = new Set(this.leads.requests().map(request => request.session));
    for (const card of this.leads.questions()) requests.add(card.session);
    for (const card of this.leads.concerns()) requests.add(card.session);
    for (const group of this.store.conversations().values()) {
      for (const row of group.rows) if (row.status === 'attention' || row.status === 'failed') requests.add(row.id);
    }
    return Math.max(this.store.activity().attention, requests.size);
  });
  readonly projects = computed(() => new Map(this.store.projects().map(p => [Number(p.id), p])));
  mark(projectId: number, name: string) { return this.projects().get(projectId) ?? projectFace({ name }); }

  constructor() {
    this.store.followSessionReveals.set(false);
    effect(() => {
      const machine = this.connection.machine();
      if (!machine) return;
      const environment = machine.scope.environment;
      untracked(() => this.store.connect({
        id: environment.kind === 'local' ? machine.machineId : environment.hostId,
        name: machine.name, conn: 'live', kind: environment.kind === 'local' ? 'local' : 'peer',
      }, true, false));
    });
    this.store.taskChanges.pipe(takeUntilDestroyed()).subscribe(task => {
      if (task.id === this.taskId()) this.fetched.set(task);
    });
    effect(onCleanup => {
      const route = this.nav.route(), scope = this.scope(), taskId = this.taskId();
      this.reload();
      if (!scope || this.store.restoring() || this.store.loading()) return;
      const selected = route.screen === 'thread' ? this.selection() : null;
      let current = true;
      onCleanup(() => current = false);
      untracked(() => {
        this.error.set('');
        if (route.screen === 'thread') {
          if (selected?.scopeId === scope) return;
          // Even another request for the previous selection supersedes pending navigation.
          this.store.showDesk(null);
          void this.store.openSession(scope, route).then(selected => {
            if (current && !selected) this.error.set(this.store.error() || 'This conversation is no longer available.');
          });
        } else {
          if (route.screen === 'lead') this.store.showDesk(route.question ?? null);
          else if (route.screen === 'desk' || route.screen === 'threads' || this.store.selected()?.taskId !== taskId) {
            this.store.showDesk(null);
          }
          if ((route.screen === 'desk' || route.screen === 'threads') && this.store.closed()) {
            void this.store.showClosed(false);
          }
          if (taskId && !this.store.taskRecord(taskId)) {
            this.fetched.set(null);
            void this.api.workspaceTask(scope, taskId).then(result => {
              if (!current || this.scope() !== scope || this.nav.route() !== route) return;
              if (result.ok && result.value.id === taskId) this.fetched.set(result.value);
              else this.error.set(result.ok ? 'The task changed.' : result.error.message);
            });
          }
        }
      });
    });
  }

  retry(): void {
    if (!this.connection.online()) void this.connection.open();
    else if (this.store.error() || this.store.restoring()) void this.store.refresh();
    else this.reload.update(revision => revision + 1);
  }
}
