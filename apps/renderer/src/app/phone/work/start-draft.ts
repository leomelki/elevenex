import { signal } from '@angular/core';
import type { LeadLimits, LeadRole, SessionChatPreset, WorkspaceBranch, WorkspaceCreateTask } from '@elevenex/shared';

export type WorkMode = 'task' | 'lead' | 'plan';
export type AgentChoice = { readonly kind: 'preset'; readonly preset: SessionChatPreset } |
  { readonly kind: 'provider'; readonly id: string; readonly label: string };
export interface StartRequest {
  readonly projectId: number;
  readonly projectName: string;
  readonly repository: string;
  readonly source: string;
  readonly input: WorkspaceCreateTask;
  readonly mode: WorkMode;
  readonly manual: boolean;
}

export interface SavedStart extends Omit<StartRequest, 'input'> {
  readonly input: Omit<WorkspaceCreateTask, 'requestId'> & { readonly requestId?: string };
  readonly taskBranch?: string;
  readonly taskId?: number;
  readonly sessionId?: number;
  /** A submitted delivery is inspected by its original ID, never repeated. */
  readonly delivery?: string;
  readonly leadRequest?: string;
  readonly planned?: boolean;
  readonly applying?: AgentChoice;
}

export class StartDraft {
  readonly recovered = signal(false);
  readonly review = signal(false);
  readonly text = signal('');
  readonly title = signal('');
  readonly project = signal<number | undefined>(undefined);
  readonly repo = signal<number | undefined>(undefined);
  readonly mode = signal<WorkMode | undefined>(undefined);
  readonly manual = signal(false);
  readonly branch = signal('');
  readonly picking = signal<'existing' | 'base' | null>(null);
  readonly search = signal('');
  readonly existing = signal<WorkspaceBranch | null>(null);
  readonly base = signal<WorkspaceBranch | null>(null);
  readonly agent = signal<AgentChoice | null>(null);
  readonly limits = signal<LeadLimits | null>(null);
  readonly team = signal<Partial<Record<LeadRole, SessionChatPreset>>>({});
  readonly section = signal<'agent' | 'branch' | 'limits' | null>(null);
  readonly pending = signal<SavedStart | null>(null);
  readonly busy = signal('');
  readonly error = signal('');

  hasWork(): boolean {
    return !!(this.pending() || this.busy() || this.title() || this.text() || this.branch() ||
      this.existing() || this.base() || this.search() || this.manual() || this.limits() || this.agent());
  }

  changeRepository(repo?: number): void {
    this.repo.set(repo);
    this.branch.set('');
    this.picking.set(null);
    this.search.set('');
    this.existing.set(null);
    this.base.set(null);
    this.error.set('');
  }

  complete(): void {
    this.recovered.set(false);
    this.review.set(false);
    this.pending.set(null);
    this.text.set('');
    this.title.set('');
    this.changeRepository(this.repo());
    this.mode.set(undefined);
    this.limits.set(null);
    this.team.set({});
    this.agent.set(null);
    this.section.set(null);
    this.manual.set(false);
  }
}
