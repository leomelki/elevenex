import { ChangeDetectionStrategy, Component, DestroyRef, ElementRef, afterRenderEffect, computed, inject, input, linkedSignal, output, signal, viewChild } from '@angular/core';
import { SessionChatReviewComponent } from '../../session-chat/session-chat-review.component';
import { ButtonComponent, IconButtonComponent, IconComponent } from '../../ui';
import { WorkspaceStore } from '../../workspace/workspace.store';
import { LeadsWorkspace } from '../application/leads-workspace';
import { pullRequestUrl } from '../application/lead-views';
import { ReviewApprovalComponent } from '../application/review-approval.component';
import type { LeadToolOpen } from './lead-tool-reader';
import type { LeadToolTask } from './lead-tool-task';

/** Snapshot the queue order; recheck every task, ownership and decision against current data. */
@Component({
  selector: 'ex-lead-review-walk',
  imports: [SessionChatReviewComponent, ReviewApprovalComponent, ButtonComponent, IconButtonComponent, IconComponent],
  templateUrl: './lead-review-walk.component.html', styleUrl: './lead-review-walk.component.css',
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { '(keydown)': 'key($event)' },
})
export class LeadReviewWalkComponent {
  readonly scopeId = input.required<string>();
  readonly leadId = input.required<number>();
  readonly ids = input.required<readonly number[]>();
  readonly tasks = input.required<readonly LeadToolTask[]>();
  readonly wide = input(false);
  readonly settledWidth = input<number>();
  readonly wideChange = output<boolean>();
  readonly toolRequested = output<LeadToolOpen>();
  readonly closed = output<void>();
  protected readonly index = linkedSignal(() => { this.ids(); return 0; });
  protected readonly complete = computed(() => this.index() >= this.ids().length);
  private readonly model = inject(LeadsWorkspace);
  private readonly workspace = inject(WorkspaceStore);
  protected readonly currentId = computed(() => this.ids()[this.index()]);
  protected readonly task = computed(() => this.tasks().find(task => task.id === this.currentId() && task.workspaceReady && task.entry.stage === 'ready'));
  protected readonly target = computed(() => {
    const task = this.task(), scopeId = this.scopeId();
    return task && !this.workspace.offline() && this.model.leads.scopeId() === scopeId ? { scopeId, taskId: task.id } : null;
  }, { equal: (a, b) => a?.scopeId === b?.scopeId && a?.taskId === b?.taskId });
  protected readonly prUrl = computed(() => {
    const raw = this.task()?.entry.pr?.url;
    return raw ? pullRequestUrl(raw) : null;
  });
  // Keep the original version on screen when answered or changed by another window.
  protected readonly approval = linkedSignal({
    source: () => {
      const task = this.task(), lead = this.leadId(), scope = this.scopeId();
      const record = task && this.model.decisions.open().find(item => item.kind === 'approval' && item.leadId === lead &&
        (item.taskId === task.id || item.taskId === null && item.entryId === task.entry.id));
      return { taskId: task?.id, lead, scope, record };
    },
    computation: (next, previous): { id: number; version: number } | null => {
      if (previous?.source.scope === next.scope && previous.source.lead === next.lead && previous.source.taskId === next.taskId && previous.value) return previous.value;
      return next.record ? { id: next.record.id, version: next.record.version } : null;
    },
  });
  protected readonly writing = signal(false);
  protected readonly drafts = signal<ReadonlyMap<number, string>>(new Map());
  protected readonly feedbackSent = signal<ReadonlySet<number>>(new Set());
  protected readonly draft = computed(() => this.drafts().get(this.currentId() ?? -1) ?? '');
  protected readonly sending = computed(() => this.model.leads.messageStates().get(String(this.currentId())) === 'sending');
  private readonly fallbackError = signal('');
  protected readonly error = computed(() => {
    const state = this.model.leads.messageStates().get(String(this.currentId()));
    return typeof state === 'object' ? state.error : this.fallbackError();
  });
  private readonly heading = viewChild<ElementRef<HTMLElement>>('reviewHeading');
  private readonly editor = viewChild<ElementRef<HTMLTextAreaElement>>('editor');
  private readonly feedbackButton = viewChild('feedbackButton', { read: ElementRef<HTMLButtonElement> });
  private readonly focus = signal<'heading' | 'editor' | 'feedback' | null>('heading');
  private readonly destroy = inject(DestroyRef);

  constructor() {
    afterRenderEffect(() => {
      const focus = this.focus(), target = focus === 'heading' ? this.heading() : focus === 'editor' ? this.editor() : this.feedbackButton();
      if (focus && target) { this.focus.set(null); target.nativeElement.focus({ preventScroll: true }); }
    });
  }
  protected step(direction: number): void {
    const next = Math.max(0, Math.min(this.ids().length, this.index() + direction));
    if (this.index() === next) return;
    this.index.set(next);
    this.writing.set(false);
    this.fallbackError.set('');
    this.focus.set('heading');
  }
  protected key(event: KeyboardEvent): void {
    if (event.defaultPrevented || event.ctrlKey || event.metaKey || event.altKey || event.shiftKey || event.isComposing || event.repeat) return;
    const target = event.target;
    if (event.key === 'Escape') {
      event.preventDefault(); event.stopPropagation();
      if (this.writing()) this.cancelNote(); else this.closed.emit();
    } else if (target instanceof HTMLElement && !target.closest('input,textarea,select,[contenteditable="true"],[role="combobox"],[role="menu"]')) {
      if (event.key === 'j' || event.key === 'k') { event.preventDefault(); event.stopPropagation(); this.step(event.key === 'j' ? 1 : -1); }
    }
  }
  protected writeNote(): void { this.writing.set(true); this.focus.set('editor'); }
  protected cancelNote(): void { this.writing.set(false); this.focus.set('feedback'); }
  protected updateDraft(value: string): void {
    const id = this.currentId();
    if (id !== undefined) this.drafts.update(drafts => new Map(drafts).set(id, value));
  }
  protected async sendNote(): Promise<void> {
    const target = this.target(), text = this.draft().trim(), leadId = this.leadId();
    if (!target || !text || this.sending()) return;
    this.fallbackError.set('');
    const sent = await this.model.leads.messageAgent(target.taskId, text, leadId);
    if (this.destroy.destroyed || this.scopeId() !== target.scopeId || this.leadId() !== leadId) return;
    if (sent) {
      this.feedbackSent.update(ids => new Set(ids).add(target.taskId));
      this.drafts.update(drafts => { const next = new Map(drafts); next.delete(target.taskId); return next; });
      if (this.currentId() === target.taskId) this.cancelNote();
    } else if (this.currentId() === target.taskId) this.fallbackError.set('The task or its owner changed. Refresh the task list before sending.');
  }
  protected openCode(target: { scopeId: string; taskId: number }, path: string): void {
    if (this.target() === target) this.toolRequested.emit({ ...target, leadId: this.leadId(), tool: 'code', path });
  }
}
