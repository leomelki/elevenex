import { Injectable, computed, effect, inject, linkedSignal, untracked, type Signal } from '@angular/core';
import type { CodeTarget, TaskArtefactAddress } from '@elevenex/shared';
import { LeadsWorkspace } from '../leads/application/leads-workspace';
import type { LeadToolOpen } from '../leads/lead-tools';
import type { PanelPlace, PanelTool } from '../workbench/panel-navigation';
import type { PanelToolIntent } from './panel-tool-intents';
import { WorkspacePanelNavigation } from './workspace-panel-navigation';
import { WorkspaceStore } from './workspace.store';

interface ToolDetail {
  readonly approval?: { readonly id: number; readonly version: number };
  readonly comparison?: 'branch';
  readonly path?: string;
  readonly tabId?: string;
  readonly runId?: string;
  readonly terminalId?: number;
  readonly port?: number;
  readonly artefact?: TaskArtefactAddress;
  readonly startReview?: number;
}

/** One-shot resource links and review context never carry across places or backend leases. */
@Injectable()
export class WorkspaceToolAccess {
  readonly nav = inject(WorkspacePanelNavigation);
  private readonly workspace = inject(WorkspaceStore);
  private readonly model = inject(LeadsWorkspace);
  private readonly identity = computed(() => JSON.stringify([this.workspace.scopeId(), this.workspace.activeProject(),
    this.nav.contextKey(), this.nav.taskId(), this.nav.tool()]));
  readonly detail = linkedSignal<string, ToolDetail>({ source: this.identity, computation: () => ({}) });
  private reviewNumber = 0;
  readonly target = computed<CodeTarget | null>(() => {
    const task = this.nav.task(), scopeId = this.workspace.scopeId();
    return task && scopeId ? { scopeId, taskId: task.id } : null;
  }, { equal: (a, b) => a?.scopeId === b?.scopeId && a?.taskId === b?.taskId });
  readonly chat = computed(() => this.nav.chatMatches() ? this.workspace.selected() : null);
  readonly tabLink = computed(() => {
    const target = this.target(), tabId = this.detail().tabId;
    return target && tabId ? { ...target, tabId } : null;
  });
  readonly appLink = computed(() => {
    const target = this.target(), runId = this.detail().runId;
    return target && runId ? { ...target, runId } : this.match(this.workspace.appLink());
  });
  readonly terminalLink = computed(() => {
    const target = this.target(), terminalId = this.detail().terminalId;
    return target && terminalId ? { ...target, terminalId } : this.match(this.workspace.terminalLink());
  });
  private match<T extends CodeTarget>(link: T | null): T | null {
    const target = this.target();
    return link && target?.scopeId === link.scopeId && target.taskId === link.taskId ? link : null;
  }
  consumeTerminal(): void {
    if (this.detail().terminalId !== undefined) this.detail.update(value => ({ ...value, terminalId: undefined }));
    else this.workspace.terminalLink.set(null);
  }
  consumeTab(): void { this.detail.update(value => ({ ...value, tabId: undefined })); }
  visit(place: PanelPlace, detail: ToolDetail = {}, fromLead = false): void {
    if (!fromLead) this.nav.following.set(false);
    this.nav.visit(place);
    this.detail.set(detail);
  }
  tool(tool: PanelTool): void {
    this.visit({ taskId: this.nav.taskId(), tool }, tool === 'changes' && this.nav.mainLead() !== null ? { comparison: 'branch' } : {});
  }
  selectTarget(taskId: number | null): void {
    if (!this.nav.targets().some(row => row.id === taskId)) return;
    // The plan always shows all entries. Picking an individual task from it goes to its branch.
    const tool = this.nav.tool() === 'tasks' && taskId !== null ? 'changes' : this.nav.tool();
    this.visit({ taskId, tool }, tool === 'changes' && this.nav.mainLead() !== null ? { comparison: 'branch' } : {});
  }
  openIntent(intent: PanelToolIntent): void {
    if (intent.scopeId !== this.workspace.scopeId() || intent.projectId !== this.workspace.activeProject()) return;
    if (intent.followOnly && (!this.nav.following() || !this.nav.open() || this.nav.pinned() || this.nav.mainLead() !== intent.leadId)) return;
    const { taskId, tool } = intent;
    if (taskId === null && (intent.leadId === undefined || intent.leadId !== this.nav.mainLead())) return;
    const record = intent.decisionId === undefined ? null : this.model.decisions.record(intent.decisionId);
    if (record && (record.taskId !== null && record.taskId !== taskId || record.leadId !== intent.leadId && intent.leadId !== undefined)) return;
    this.visit({ taskId, tool }, {
      comparison: tool === 'changes' ? 'branch' : undefined, path: intent.path,
      artefact: intent.artefact,
      approval: record && intent.decisionVersion === record.version ? { id: record.id, version: record.version } : undefined,
      startReview: intent.startReview ? ++this.reviewNumber : undefined,
    }, intent.followOnly);
  }
  observeLeadUpdates(active: Signal<boolean>, mayFollow: () => boolean): void {
    // Baseline fresh lead data on opt-in or reconnection. Opening a history window never replays old reports.
    let baseline: { key: string; states: Map<number, string>; asks: Set<number> } | null = null;
    effect(() => {
      const scope = this.model.leads.scopeId(), lead = this.nav.mainLead();
      if (!active() || !scope || lead === null || !this.nav.following() || !this.nav.open() || !this.model.leads.details().has(lead)) {
        baseline = null; return;
      }
      const entries = this.nav.entries().filter(entry => entry.taskId !== null && entry.stage !== 'released');
      const decisions = this.model.decisions.open().filter(decision => decision.leadId === lead);
      const states = new Map<number, string>();
      for (const entry of entries) states.set(entry.taskId!, JSON.stringify([entry.stage, entry.lastReport]));
      const previous = baseline, key = scope + ':' + lead;
      baseline = { key, states, asks: new Set(decisions.map(row => row.id)) };
      if (previous?.key !== key || !untracked(mayFollow)) return;
      const ask = decisions.slice().reverse().find(row => !previous.asks.has(row.id) && row.kind === 'approval');
      const entry = entries.find(item => ask && (item.id === ask.entryId || item.taskId === ask.taskId)) ??
        entries.slice().reverse().find(item => (item.stage === 'reported' || item.stage === 'ready') && previous.states.get(item.taskId!) !== states.get(item.taskId!));
      if (entry?.taskId) untracked(() => this.visit({ taskId: entry.taskId, tool: 'changes' }, {
        comparison: 'branch', approval: ask && (entry.taskId === ask.taskId || entry.id === ask.entryId) ? { id: ask.id, version: ask.version } : undefined,
      }, true));
    });
  }
  openResource(intent: LeadToolOpen): boolean {
    if (intent.scopeId !== this.workspace.scopeId() || intent.leadId !== this.nav.mainLead() ||
      !this.nav.entries().some(entry => entry.taskId === intent.taskId)) return false;
    this.visit(intent, { ...intent, comparison: intent.tool === 'changes' ? 'branch' : undefined });
    return true;
  }
}
