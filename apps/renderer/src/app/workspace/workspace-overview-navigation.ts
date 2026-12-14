import { Injectable, computed, inject, linkedSignal } from '@angular/core';
import type { LeadDetail, WorkDestination, WorkspaceLeadDestination } from '@elevenex/shared';
import { ELEVENEX_BRIDGE } from '../backend/backend-client.service';
import { callLead } from '../leads/application/leads-client';
import { LeadFeedStore } from '../leads/application/lead-feed.store';
import { LeadsWorkspace } from '../leads/application/leads-workspace';
import type { WorkspaceOverviewTarget } from './overview/workspace-overview.component';
import { WorkspaceToolAccess } from './workspace-tool-access';
import { projectWindowCursor } from './workspace-restoration';
import { WorkspaceStore } from './workspace.store';
import type { WorkspaceSelection } from './workspace.models';

/** Revalidate the exact destination before leaving Overview. Never send a prompt or answer. */
@Injectable()
export class WorkspaceOverviewNavigation {
  private readonly workspace = inject(WorkspaceStore);
  private readonly model = inject(LeadsWorkspace);
  private readonly leads = this.model.leads;
  private readonly feed = inject(LeadFeedStore);
  private readonly bridge = inject(ELEVENEX_BRIDGE);
  private readonly access = inject(WorkspaceToolAccess);
  private readonly boundary = computed(() => ({
    scope: this.workspace.scopeId(), open: this.workspace.overviewOpen(), online: !this.workspace.offline(),
  }));
  private readonly pending = linkedSignal({ source: this.boundary, computation: (): object | null => null });
  readonly busy = computed(() => !!this.pending());
  readonly error = linkedSignal({ source: this.boundary, computation: (): string | null => null });
  readonly resumeLabel = computed(() => {
    const main = this.leads.viewing();
    switch (main?.kind) {
      case 'lead': return this.leads.selectedLead()?.title ?? 'Lead';
      case 'queue': return 'Needs you';
      case 'start': return main.mode === 'lead' ? 'New lead' : 'New task';
      default: return this.workspace.selectedSession()?.name || this.workspace.selectedTask()?.name || this.workspace.pendingTask()?.name || '';
    }
  });

  /** Persist at most one public address. Never copy a lane, cursor, selection or message text. */
  readonly publicLead = linkedSignal({
    source: () => {
      const epoch = this.workspace.navigationEpoch(), detail = this.leads.selectedDetail();
      const list = this.feed.list()?.target, thread = this.feed.thread();
      if (!detail?.threadedMessages || detail.state === 'closed' || !this.feed.available ||
          list?.view === 'side' || thread?.target.view === 'side' || list && list.leadId !== detail.id) return { epoch };
      const root = thread?.page()?.root;
      const rootId = root && !root.side && root.leadId === detail.id && root.id === thread?.target.rootId ? root.id : undefined;
      return { epoch, leadId: detail.id, projectId: detail.projectId, rootId, detached: !list };
    },
    computation: ({ epoch, leadId, projectId, rootId, detached }, previous): WorkspaceLeadDestination | undefined => {
      if (leadId === undefined) return undefined;
      // The feed detaches before the owning workspace flushes its last layout.
      if (detached) return previous?.source.epoch === epoch && previous.value?.leadId === leadId ? previous.value : undefined;
      return { kind: 'lead', projectId, leadId, ...(rootId && { rootId }) };
    },
  });

  /** Validate before the coding fallback is mounted, then activate without a second navigation. */
  async preparePublicLead(scope: string, address: WorkspaceLeadDestination, current: () => boolean): Promise<(() => void) | null> {
    const eligible = () => current() && this.leads.scopeId() === scope && this.feed.available;
    if (!eligible()) return null;
    const { leadId, projectId, rootId } = address;
    if (!this.workspace.projects().some(project => project.id === String(projectId))) {
      // All projects may be showing a different rail page. Verify membership
      // without changing that page or accepting a hidden or archived project.
      const cursor = projectWindowCursor(projectId);
      const page = await this.bridge.workspaceProjects(scope, { limit: 1, ...(cursor && { cursor }) }).catch(() => null);
      if (!eligible() || !page?.ok || page.value.items[0]?.id !== projectId) return null;
    }
    const result = await callLead(this.bridge, 'leadsGet', scope, leadId);
    if (!eligible() || !result.ok || result.value.id !== leadId || result.value.projectId !== projectId ||
        !result.value.threadedMessages || result.value.state === 'closed') return null;
    if (rootId !== undefined) {
      // Pin the public lane in the request. An untrusted saved ID cannot select a side thread.
      const page = await callLead(this.bridge, 'leadMessages', scope, { leadId, view: 'main', rootId, limit: 1 });
      const root = page.ok && page.value.root;
      if (!eligible() || !root || root.id !== rootId || root.leadId !== leadId || root.rootId !== null || root.side) return null;
    }
    return () => {
      if (eligible()) this.leads.openDetail(result.value, { view: 'main', ...(rootId && { rootId }) });
    };
  }

  async open({ scopeId, destination }: WorkspaceOverviewTarget): Promise<WorkspaceSelection | null> {
    const { projectId } = destination;
    if (!this.workspace.overviewOpen() || this.workspace.offline() || this.workspace.scopeId() !== scopeId) return null;
    const request = {};
    this.pending.set(request);
    this.error.set(null);
    const current = () => this.pending() === request && this.workspace.scopeId() === scopeId &&
      this.workspace.overviewOpen() && !this.workspace.offline();
    const unavailable = (message: string) => {
      if (current()) this.error.set(message);
      return null;
    };
    try {
      let detail: LeadDetail | undefined;
      if (destination.kind !== 'task' && this.leads.scopeId() !== scopeId)
        return unavailable('Leads are no longer available on this machine.');
      if (destination.kind === 'decision') {
        const loaded = await this.model.decisions.load(destination.decisionId);
        const decision = this.model.decisions.record(destination.decisionId);
        if (!loaded || !decision || decision.projectId !== projectId || decision.leadId !== destination.leadId)
          return unavailable('This decision could not be opened. Refresh Overview and try again.');
        if (decision.state !== 'open' || decision.version !== destination.version)
          return unavailable('This decision has changed. Refresh Overview to see the latest request.');
      }
      if (destination.kind === 'lead') {
        const result = await callLead(this.bridge, 'leadsGet', scopeId, destination.leadId);
        if (!result.ok || !matchesLead(result.value, destination))
          return unavailable('This lead or review is no longer available. Refresh Overview to check its status.');
        detail = result.value;
      }
      const valid = () => current() && (destination.kind === 'task' || this.leads.scopeId() === scopeId);
      const location = destination.kind === 'task'
        ? { projectId, taskId: destination.taskId, sessionId: destination.sessionId ?? undefined } : { projectId };
      if (!await this.workspace.openLocation(scopeId, location, valid) || !valid())
        return unavailable(this.workspace.error() ?? 'This destination could not be opened.');

      switch (destination.kind) {
        case 'task': {
          this.leads.closeMain();
          this.workspace.setOverview(false);
          const selection = this.workspace.selected();
          return selection?.taskId === destination.taskId && selection.sessionId === destination.sessionId ? selection : null;
        }
        case 'decision':
          this.leads.openDecision(destination.decisionId);
          break;
        case 'lead': {
          const { leadId, messageId, rootId, taskId } = destination;
          if (detail) this.leads.openDetail(detail, messageId || rootId ? { messageId, rootId } : undefined);
          if (taskId !== undefined && this.workspace.taskReviewAvailable() && this.leads.selectedLeadId() === leadId) {
            if (this.access.nav.pinned()) this.access.nav.pin(false);
            this.access.visit({ taskId, tool: 'changes' }, { comparison: 'branch' });
          }
          break;
        }
      }
      return null;
    } finally {
      if (this.pending() === request) this.pending.set(null);
    }
  }
}

function matchesLead(detail: LeadDetail, target: Extract<WorkDestination, { kind: 'lead' }>): boolean {
  return detail.id === target.leadId && detail.projectId === target.projectId && detail.state !== 'closed' &&
    (target.taskId === undefined || detail.entries.some(entry => entry.taskId === target.taskId && entry.stage === 'ready'));
}
