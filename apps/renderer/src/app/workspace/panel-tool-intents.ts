import { DestroyRef, Injectable, inject, linkedSignal } from '@angular/core';
import { Subject } from 'rxjs';
import type { TaskArtefactAddress } from '@elevenex/shared';
import type { BriefEvidence, Decision, DecisionReviewProgress } from '../leads/decisions/decision.models';
import type { TaskToolRequest } from '../tasks/navigation/task-tools';
import { ELEVENEX_BRIDGE } from '../backend/backend-client.service';
import { WorkspaceStore } from './workspace.store';
import { TaskToolPreviews } from './task-tool-previews';

export interface PanelToolIntent {
  readonly scopeId: string;
  readonly projectId: string;
  readonly taskId: number | null;
  readonly tool: TaskToolRequest['tool'] | 'tasks' | 'artefacts';
  readonly path?: string;
  readonly artefact?: TaskArtefactAddress;
  readonly leadId?: number;
  readonly decisionId?: number;
  readonly decisionVersion?: number;
  readonly startReview?: boolean;
  readonly followOnly?: boolean;
}

/** Workspace-owned, synchronous navigation. Nothing is replayed after a machine changes. */
@Injectable()
export class PanelToolIntents {
  private readonly workspace = inject(WorkspaceStore);
  private readonly previews = new TaskToolPreviews(this.workspace, inject(ELEVENEX_BRIDGE), inject(DestroyRef));
  readonly pageVersions = this.previews.pageVersions;
  readonly browserTasks = this.previews.browserTasks;
  readonly peek = this.previews.peek;
  private readonly bus = new Subject<PanelToolIntent>();
  readonly requests = this.bus.asObservable();
  private readonly reviews = linkedSignal(() => {
    this.workspace.scopeId();
    this.workspace.activeProject();
    return new Map<number, DecisionReviewProgress>();
  });
  private readonly notes = linkedSignal(() => {
    this.workspace.scopeId();
    this.workspace.activeProject();
    return new Map<number, { version: number; text: string }>();
  });

  constructor() { inject(DestroyRef).onDestroy(() => this.bus.complete()); }

  openTask(request: TaskToolRequest, leadId?: number | null, followOnly = false): void {
    const taskId = Number(request.taskId);
    if (Number.isSafeInteger(taskId) && taskId > 0) this.emit({ ...request, taskId, leadId: leadId ?? undefined, ...(followOnly ? { followOnly: true } : {}) });
  }

  openArtefact(scopeId: string, address: TaskArtefactAddress): void {
    if (scopeId === this.workspace.scopeId() && this.workspace.taskArtefactsAvailable())
      this.emit({ taskId: address.taskId, tool: 'artefacts', artefact: address });
  }

  openEvidence(evidence: BriefEvidence): void {
    const resource = evidence.resource, scopeId = this.workspace.scopeId();
    if (!scopeId || !resource) return;
    if ('path' in resource) this.openTask({ tool: 'code', taskId: String(resource.taskId), path: resource.path });
    else if (resource.taskId === resource.artefact.taskId) this.openArtefact(scopeId, resource.artefact);
  }

  reviewDecision(decision: Decision): void {
    if (decision.kind !== 'approval' || decision.state !== 'open' || !decision.reviewTaskId) return;
    this.emit({ tool: 'changes', taskId: Number(decision.reviewTaskId), leadId: Number(decision.lead.id),
      decisionId: Number(decision.id), decisionVersion: decision.version });
  }
  progressFor(id: number, version: number): DecisionReviewProgress | null {
    const saved = this.reviews().get(id);
    return saved?.version === version ? saved : null;
  }
  saveReview(value: DecisionReviewProgress): void {
    this.reviews.update(previous => {
      const current = previous.get(value.decisionId);
      if (current?.version === value.version && current.total === value.total && current.viewed === value.viewed && current.head === value.head) return previous;
      const next = new Map(previous);
      next.delete(value.decisionId); next.set(value.decisionId, value);
      if (next.size > 24) next.delete(next.keys().next().value!);
      return next;
    });
  }

  approvalNote(id: number, version: number): string {
    const saved = this.notes().get(id);
    return saved?.version === version ? saved.text : '';
  }
  editNote(decision: Decision, text: string): void {
    if (decision.kind !== 'approval' || decision.state !== 'open') return;
    this.notes.update(previous => {
      const notes = new Map(previous), id = Number(decision.id);
      notes.delete(id);
      if (text) notes.set(id, { version: decision.version, text: text.slice(0, 2000) });
      if (notes.size > 24) notes.delete(notes.keys().next().value!);
      return notes;
    });
  }

  openPlan(leadId: number): void { this.emit({ tool: 'tasks', taskId: null, leadId }); }

  openOverview(leadId: number, tool: 'code' | 'changes' | 'browser' | 'artefacts'): void {
    if (tool === 'artefacts' && !this.workspace.taskArtefactsAvailable()) return;
    if (tool === 'changes' && !this.workspace.taskReviewAvailable()) return;
    this.emit({ tool, taskId: null, leadId });
  }

  reviewLead(leadId: number): void {
    this.emit({ tool: 'changes', taskId: null, leadId, startReview: true });
  }

  private emit(intent: Omit<PanelToolIntent, 'scopeId' | 'projectId'>): void {
    const scopeId = this.workspace.scopeId();
    if (scopeId && !this.workspace.offline()) this.bus.next({ ...intent, scopeId, projectId: this.workspace.activeProject() });
  }

}
