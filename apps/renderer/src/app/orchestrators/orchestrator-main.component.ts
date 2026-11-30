import { afterNextRender, ChangeDetectionStrategy, Component, computed, effect, ElementRef, inject, Injector, input, output, signal, untracked } from '@angular/core';
import { taskArtefactMarkdownLink, type OrchestratorQuestion, type SessionAgentReference } from '@elevenex/shared';
import { ELEVENEX_BRIDGE } from '../backend/backend-client.service';
import { ArtefactsComponent } from '../artefacts';
import { ArtefactStore } from '../artefacts/artefact-store';
import { QuestionCardComponent, type AgentQuestion } from '../conversation';
import { SessionChatComponent } from '../session-chat/session-chat.component';
import type { WorkspaceSelection } from '../workspace/workspace.models';
import type { TaskArtefactAddress } from '@elevenex/shared';
import { SessionChatReviewComponent } from '../session-chat/session-chat-review.component';
import { ButtonComponent, IconComponent } from '../ui';
import { NewOrchestratorComponent } from './new-orchestrator.component';
import { OrchestratorStore, type OrchestratorTab } from './orchestrator.store';

export type OrchestratorTaskIntent = { kind: 'open' } | { kind: 'file'; path: string } | { kind: 'app'; runId: string } | { kind: 'browser'; tabId?: string };

@Component({
  selector: 'ex-orchestrator-main',
  providers: [ArtefactStore],
  imports: [ArtefactsComponent, ButtonComponent, IconComponent, NewOrchestratorComponent, QuestionCardComponent, SessionChatComponent, SessionChatReviewComponent],
  templateUrl: './orchestrator-main.component.html', styleUrl: './orchestrator-main.component.css',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class OrchestratorMainComponent {
  readonly active = input(true);
  readonly machineName = input('');
  readonly reconnectRequested = output<void>();
  readonly taskOpened = output<{ selection: WorkspaceSelection; intent: OrchestratorTaskIntent }>();
  protected readonly navigating = signal(false);
  protected readonly navigationError = signal('');
  protected readonly store = inject(OrchestratorStore);
  protected readonly artefacts = inject(ArtefactStore);
  private readonly bridge = inject(ELEVENEX_BRIDGE);
  private readonly element = inject<ElementRef<HTMLElement>>(ElementRef);
  private readonly injector = inject(Injector);
  private contextQuestion?: number;
  protected readonly review = signal<{ scopeId: string; taskId: number; sessionId: number; turnId: string; path?: string } | null>(null);
  protected readonly selectedReview = computed(() => {
    const value = this.review(), selected = this.store.selection();
    return selected && value?.scopeId === selected.scopeId && value.taskId === selected.taskId && value.sessionId === selected.sessionId ? value : null;
  });
  protected readonly cards = computed(() => this.store.work.value()?.questions.items.map(row => ({ row, questions: this.questions(row) })) ?? []);
  protected readonly notice = signal('');

  constructor() {
    effect(() => {
      const address = this.store.evidence(), scopeId = this.store.workspace.scopeId(), active = this.active() && !this.store.workspace.offline();
      untracked(() => {
        this.notice.set('');
        this.artefacts.connect(address && scopeId && active ? { scopeId, taskId: address.taskId } : null, !!address && active);
        if (address && active) this.artefacts.select(address);
      });
    });
  }

  private questions(row: OrchestratorQuestion): AgentQuestion[] {
    return [{ id: String(row.id), question: row.question, options: row.options.map(label => ({ label, recommended: label === row.recommendation })) }];
  }

  protected tab(tab: OrchestratorTab): void {
    this.review.set(null); this.store.worker.set(null); this.store.evidence.set(null); this.store.tab.set(tab);
  }
  protected openSession(target: SessionAgentReference, archived = false): void {
    if (target.sessionId === this.store.selected()?.sessionId) { this.tab('conversation'); return; }
    const taskId = target.taskId ?? this.store.selection()?.taskId;
    if (!taskId) return;
    this.review.set(null); this.store.worker.set({ taskId, sessionId: target.sessionId, title: target.title ?? 'Worker', archived });
    this.store.tab.set('conversation');
  }

  protected async openArtefact(address: TaskArtefactAddress, questionId?: number): Promise<void> {
    this.contextQuestion = questionId;
    const source = this.store.selection(), root = this.store.selected();
    if (!source || !root) return;
    if (source.taskId !== address.taskId && !this.store.work.value()?.tasks.items.some(task => task.id === address.taskId)) {
      const owned = await this.bridge.workspaceOrchestratorWork(source.scopeId, { sessionId: root.sessionId, tasksAfter: address.taskId + 1 });
      if (this.store.selection() !== source) return;
      if (!owned.ok || !owned.value.tasks.items.some(task => task.id === address.taskId)) {
        this.navigationError.set('This artefact is outside the orchestrator’s current work.'); return;
      }
    }
    this.store.evidence.set(address);
    afterNextRender(() => this.element.nativeElement.querySelector<HTMLButtonElement>('[data-context-back]')?.focus(), { injector: this.injector });
  }

  protected closeContext(): void {
    this.store.evidence.set(null);
    const id = this.contextQuestion;
    if (id) afterNextRender(() => this.element.nativeElement.querySelector<HTMLButtonElement>(`[data-question-context="${id}"]`)?.focus(), { injector: this.injector });
  }

  protected async openTask(intent: OrchestratorTaskIntent): Promise<void> {
    const source = this.store.selection(), worker = this.store.worker(), ws = this.store.workspace;
    if (!worker || !source) { this.navigationError.set('Open the task that owns this item from Tasks.'); return; }
    if (this.navigating()) return;
    this.navigating.set(true); this.navigationError.set('');
    const current = () => this.store.worker() === worker && ws.orchestratorsOpen() && ws.scopeId() === source.scopeId;
    try {
      const selected = await ws.openLinkedSession(source, { sessionId: worker.sessionId, taskId: worker.taskId }, current);
      if (!selected || !ws.orchestratorsOpen()) { if (current()) this.navigationError.set(ws.error() ?? 'The worker is unavailable.'); return; }
      ws.closeOrchestrators();
      this.taskOpened.emit({ selection: selected, intent });
    } catch { if (current()) this.navigationError.set('Could not open this worker’s task. Try again.'); }
    finally { this.navigating.set(false); }
  }

  protected async copy(text?: string): Promise<void> {
    const item = this.artefacts.selected();
    if (!item) return;
    try {
      await this.bridge.writeClipboardText(text ?? taskArtefactMarkdownLink(item, this.artefacts.document()?.artefact.title ?? item.id));
      if (this.artefacts.selected() === item) this.notice.set('Copied');
    } catch { if (this.artefacts.selected() === item) this.notice.set('Could not copy to the clipboard.'); }
  }
}
