import { Injectable, computed, effect, inject, signal, untracked } from '@angular/core';
import type { PanelPlace } from '../workbench/panel-navigation';
import { WorkspaceToolAccess } from './workspace-tool-access';
import { WorkspaceStore } from './workspace.store';

type MainPlace = { taskId: number; sessionId: number } | { question: string | null };
interface Visit {
  readonly main: MainPlace;
  readonly project: string;
  readonly place: PanelPlace;
  readonly open: boolean;
  readonly wide: boolean;
  readonly pinned: boolean;
  readonly branch: boolean;
}

/** Back/forward restores navigation only. Run links, decisions and mutations are never replayed. */
@Injectable()
export class WorkspacePanelHistory {
  private readonly workspace = inject(WorkspaceStore);
  private readonly access = inject(WorkspaceToolAccess);
  private readonly nav = this.access.nav;
  private readonly boundary = computed(() => this.workspace.scopeId() ?? '');
  private entries: Visit[] = [];
  private readonly index = signal(-1);
  private readonly length = signal(0);
  private readonly navigating = signal(false);
  readonly back = computed(() => !this.navigating() && this.index() > 0);
  readonly forward = computed(() => !this.navigating() && this.index() + 1 < this.length());
  private current(): Visit | null {
    const session = this.workspace.selected();
    const main: MainPlace | null = session ? { taskId: session.taskId, sessionId: session.sessionId }
      : this.workspace.pendingTask() || this.workspace.selectedCreation() || this.workspace.closed() ? null : { question: this.workspace.deskQuestion() };
    if (!main || this.workspace.loading() || this.workspace.restoring() || this.workspace.offline()) return null;
    return { main, project: this.workspace.activeProject(), place: { taskId: this.nav.taskId(), tool: this.nav.tool() }, open: this.nav.open(),
      wide: this.nav.wide(), pinned: this.nav.pinned(), branch: this.access.detail().comparison === 'branch' };
  }
  constructor() {
    let scope = '';
    effect(() => {
      const boundary = this.boundary();
      if (scope !== boundary) { scope = boundary; this.entries = []; this.index.set(-1); this.length.set(0); }
      if (this.navigating()) return;
      const visit = this.current();
      if (!visit) return;
      const index = untracked(this.index);
      const current = this.entries[index];
      // Detail arrival, a width change, or closing a panel updates this place's presentation.
      if (current && current.project === visit.project && JSON.stringify(current.main) === JSON.stringify(visit.main) &&
          current.place.taskId === visit.place.taskId &&
          (current.place.tool === visit.place.tool || (!current.open && visit.place.tool === 'progress'))) {
        this.entries[index] = visit;
        return;
      }
      this.entries = [...this.entries.slice(0, index + 1), visit].slice(-40);
      this.index.set(this.entries.length - 1); this.length.set(this.entries.length);
    });
  }
  async go(direction: -1 | 1): Promise<void> {
    if (this.navigating() || this.workspace.offline()) return;
    const next = this.index() + direction, visit = this.entries[next], scope = this.workspace.scopeId();
    if (!visit || !scope) return;
    const boundary = this.boundary();
    this.navigating.set(true);
    try {
      const main = visit.main;
      if (visit.project !== this.workspace.activeProject()) await this.workspace.selectProject(visit.project, { restoreSession: false });
      if (this.boundary() !== boundary) return;
      if ('question' in main) {
        this.workspace.showDesk(main.question);
        this.index.set(next);
        return;
      }
      const project = this.workspace.activeProject();
      const session = await this.workspace.openSession(scope, { taskId: main.taskId, sessionId: main.sessionId,
        projectId: project === 'all' ? undefined : Number(project) });
      if (!session || this.workspace.selected() !== session || this.boundary() !== boundary) return;
      if (this.nav.pinned()) this.nav.pin(false);
      this.access.visit(visit.place, { comparison: visit.branch ? 'branch' : undefined });
      if (visit.pinned) this.nav.pin(true);
      if (visit.place.tool === 'terminal') this.workspace.restoreTerminal.set(true);
      this.nav.setWide(visit.wide); this.nav.setOpen(visit.open);
      this.index.set(next);
    } finally { this.navigating.set(false); }
  }
}
