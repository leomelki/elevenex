import { Injectable, computed, effect, inject, signal, untracked } from '@angular/core';
import { LeadsStore, type LeadsMainView } from '../leads/application/leads.store';
import type { PanelPlace } from '../workbench/panel-navigation';
import { WorkspaceToolAccess } from './workspace-tool-access';
import { WorkspaceStore, type WorkspaceLocation } from './workspace.store';

interface Visit {
  readonly location: WorkspaceLocation;
  readonly main: LeadsMainView | null;
  readonly overview: boolean;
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
  private entries: Visit[] = [];
  private readonly index = signal(-1);
  private readonly length = signal(0);
  readonly navigating = signal(false);
  readonly back = computed(() => !this.navigating() && !this.workspace.offline() && this.index() > 0);
  readonly forward = computed(() => !this.navigating() && !this.workspace.offline() && this.index() + 1 < this.length());
  /** Rail and digit shortcuts resume the last real conversation in that project. */
  selectProject(id: string): void {
    if (id !== 'all' && !this.workspace.projects().some(project => project.id === id)) return;
    const projectId = id === 'all' ? null : Number(id);
    const last = this.entries.slice(0, this.index() + 1).reverse().find(visit =>
      visit.location.projectId === projectId && !visit.location.closed && !visit.overview &&
      (!visit.main || visit.main.kind === 'lead'));
    const lead = last?.main?.kind === 'lead' && this.leads.scopeId() ? last.main : null;
    this.workspace.setOverview(false);
    this.leads.closeMain();
    void this.workspace.selectProject(id, { restoreSession: !lead });
    if (lead) this.leads.open('lead', { leadId: lead.leadId });
  }
  private current(): Visit | null {
    const main = this.leads.viewing(), overview = this.workspace.overviewOpen(), location = this.workspace.location();
    if ((!overview && !main && !location.taskId) || this.workspace.restoring() || this.workspace.offline()) return null;
    if (this.workspace.loading() && !overview && !main && !this.workspace.selectedTask()) return null;
    return { main, overview, location, place: { taskId: this.nav.taskId(), tool: this.nav.tool() }, open: this.nav.preferredOpen(),
      wide: this.nav.preferredWide(), pinned: this.nav.pinned(), branch: this.access.detail().comparison === 'branch' };
  }
  constructor() {
    let epoch = -1;
    effect(() => {
      const currentEpoch = this.workspace.navigationEpoch();
      if (epoch !== currentEpoch) { epoch = currentEpoch; this.entries = []; this.index.set(-1); this.length.set(0); }
      if (this.navigating()) return;
      const visit = this.current();
      if (!visit) return;
      const index = untracked(this.index);
      const current = this.entries[index];
      // Detail arrival, a width change, or closing a panel updates this place's presentation.
      if (current && (current.overview && visit.overview || !current.overview && !visit.overview &&
          sameSurface(current, visit) && current.place.taskId === visit.place.taskId && current.place.tool === visit.place.tool)) {
        // While Overview is up, background navigation may update the hidden workspace.
        // Keep the entry point the user actually left.
        if (current.overview) return;
        this.entries[index] = visit;
        return;
      }
      this.entries = [...this.entries.slice(0, index + 1), visit].slice(-40);
      this.index.set(this.entries.length - 1); this.length.set(this.entries.length);
    });
  }
  /** Immediate return to the still-mounted surface, with no reads or resource replays. */
  resume(): void {
    const previous = this.entries[this.index() - 1], current = this.current();
    if (previous && !previous.overview && current?.overview && sameSurface(previous, current))
      this.index.update(index => index - 1);
    this.workspace.setOverview(false);
  }
  async go(direction: -1 | 1): Promise<void> {
    if (this.navigating() || this.workspace.offline()) return;
    const next = this.index() + direction, visit = this.entries[next], scope = this.workspace.scopeId();
    if (!visit || !scope) return;
    const original = this.leads.viewing();
    const current = () => this.workspace.scopeId() === scope && this.leads.viewing() === original &&
      (!visit.main || this.leads.scopeId() === scope);
    if (!current()) return;
    this.navigating.set(true);
    try {
      const main = visit.main, location = this.workspace.location();
      const sameLocation = location.projectId === visit.location.projectId && location.taskId === visit.location.taskId &&
        location.sessionId === visit.location.sessionId && location.closed === visit.location.closed &&
        location.projectCursor === visit.location.projectCursor && location.taskCursor === visit.location.taskCursor;
      if (!sameLocation) {
        if (!await this.workspace.openLocation(scope, visit.location, current) || !current()) return;
      } else this.workspace.filter.set(visit.location.filter ?? null);
      if (main !== original) {
        if (main) this.leads.open(main.kind, main);
        else this.leads.closeMain();
      }
      this.workspace.setOverview(visit.overview);
      if (this.nav.pinned() !== visit.pinned || this.nav.taskId() !== visit.place.taskId ||
          this.nav.tool() !== visit.place.tool || (this.access.detail().comparison === 'branch') !== visit.branch) {
        if (this.nav.pinned()) this.nav.pin(false);
        this.access.visit(visit.place, { comparison: visit.branch ? 'branch' : undefined });
        if (visit.pinned) this.nav.pin(true);
        if (visit.place.tool === 'terminal') this.workspace.restoreTerminal.set(true);
      }
      if (this.nav.preferredWide() !== visit.wide) this.nav.setWide(visit.wide);
      if (this.nav.preferredOpen() !== visit.open) this.nav.setOpen(visit.open);
      this.index.set(next);
    } finally { this.navigating.set(false); }
  }
}

function sameSurface(a: Visit, b: Visit): boolean {
  if (a.location.projectId !== b.location.projectId || a.location.closed !== b.location.closed) return false;
  const left = a.main, right = b.main;
  if (!left || !right) return left === right && a.location.taskId === b.location.taskId && a.location.sessionId === b.location.sessionId;
  switch (left.kind) {
    case 'lead': return right.kind === 'lead' && left.leadId === right.leadId && left.destination === right.destination;
    case 'queue': return right.kind === 'queue' && left.key === right.key;
    case 'start': return right.kind === 'start' && left.mode === right.mode;
  }
}
