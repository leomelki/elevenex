import { Injectable, computed, effect, inject, signal, untracked } from '@angular/core';
import { LeadsStore, type LeadsMainView } from '../leads/application/leads.store';
import type { PanelPlace } from '../workbench/panel-navigation';
import { WorkspaceToolAccess } from './workspace-tool-access';
import { WorkspaceStore } from './workspace.store';

type MainPlace = LeadsMainView | { kind: 'session'; taskId: number; sessionId: number };
interface Visit {
  readonly main: MainPlace;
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
  private readonly leads = inject(LeadsStore);
  private readonly access = inject(WorkspaceToolAccess);
  private readonly nav = this.access.nav;
  private readonly boundary = computed(() => JSON.stringify([this.workspace.scopeId(), this.workspace.activeProject()]));
  private entries: Visit[] = [];
  private readonly index = signal(-1);
  private readonly length = signal(0);
  private readonly navigating = signal(false);
  readonly back = computed(() => !this.navigating() && this.index() > 0);
  readonly forward = computed(() => !this.navigating() && this.index() + 1 < this.length());
  private current(): Visit | null {
    const view = this.leads.viewing(), session = this.workspace.selected();
    const main: MainPlace | null = view ?? (session ? { kind: 'session', taskId: session.taskId, sessionId: session.sessionId } : null);
    if (!main || this.workspace.loading() || this.workspace.restoring() || this.workspace.offline()) return null;
    return { main, place: { taskId: this.nav.taskId(), tool: this.nav.tool() }, open: this.nav.open(),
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
      if (current && JSON.stringify(current.main) === JSON.stringify(visit.main) &&
          current.place.taskId === visit.place.taskId && current.place.tool === visit.place.tool) {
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
    const boundary = this.boundary(), original = this.leads.viewing();
    this.navigating.set(true);
    try {
      const main = visit.main;
      if (main.kind === 'session') {
        const project = this.workspace.activeProject();
        const session = await this.workspace.openSession(scope, { taskId: main.taskId, sessionId: main.sessionId,
          projectId: project === 'all' ? undefined : Number(project) });
        if (!session || this.workspace.selected() !== session || this.leads.viewing() !== original || this.boundary() !== boundary) return;
        this.leads.closeMain();
      } else {
        if (!this.leads.scopeId()) return;
        this.leads.open(main.kind, main);
      }
      if (this.nav.pinned()) this.nav.pin(false);
      this.access.visit(visit.place, { comparison: visit.branch ? 'branch' : undefined });
      if (visit.pinned) this.nav.pin(true);
      if (visit.place.tool === 'terminal') this.workspace.restoreTerminal.set(true);
      this.nav.setWide(visit.wide); this.nav.setOpen(visit.open);
      this.index.set(next);
    } finally { this.navigating.set(false); }
  }
}
