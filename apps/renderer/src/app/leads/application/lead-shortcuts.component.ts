import { CdkMenuTrigger } from '@angular/cdk/menu';
import { ChangeDetectionStrategy, Component, computed, inject, input, linkedSignal, output } from '@angular/core';
import { splitArtefactReferences, type LeadSummary } from '@elevenex/shared';
import type { ChatExchange } from '../../conversation';
import { DropdownItemComponent, DropdownMenuComponent, IconComponent, TooltipDirective } from '../../ui';
import { PanelToolIntents } from '../../workspace/panel-tool-intents';
import { WorkspaceStore } from '../../workspace/workspace.store';
import { LeadMarkComponent } from '../lead-mark.component';
import { LeadsWorkspace } from './leads-workspace';
import { leadProject } from './lead-views';

interface ReplyPreview {
  readonly label: string;
  readonly context: string;
  readonly artefact?: string;
}

/** Navigation only. Uses the loaded transcript and plan; never reads task contents on mount. */
@Component({
  selector: 'ex-lead-shortcuts',
  imports: [CdkMenuTrigger, DropdownItemComponent, DropdownMenuComponent, IconComponent, LeadMarkComponent, TooltipDirective],
  templateUrl: './lead-shortcuts.component.html',
  styleUrl: './lead-shortcuts.component.css',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class LeadShortcutsComponent {
  readonly exchanges = input.required<readonly ChatExchange[]>();
  readonly threaded = input(false);
  readonly activity = input(false);
  readonly toggleActivity = output<void>();
  readonly reveal = output<string>();
  readonly openTask = output<string>();
  readonly find = output<void>();
  protected readonly model = inject(LeadsWorkspace);
  protected readonly leads = this.model.leads;
  protected readonly workspace = inject(WorkspaceStore);
  protected readonly tools = inject(PanelToolIntents);
  protected readonly lead = this.leads.selectedDetail;
  protected readonly tasks = computed(() => this.lead()?.entries.filter(entry =>
    entry.taskId !== null && entry.stage !== 'released') ?? []);
  protected readonly ready = computed(() => this.tasks().filter(entry => entry.stage === 'ready').length);
  protected readonly replies = computed(() => this.exchanges().filter(exchange =>
    !exchange.projection?.hidden && !exchange.projection?.replace && exchange.answer.trim() &&
    exchange.answerPhase !== 'commentary' && (exchange.status !== 'live' || exchange.answerPhase === 'final'),
  ).reverse());
  private readonly previews = new WeakMap<ChatExchange, ReplyPreview>();

  /** Parse only when the menu is open. Selection always jumps to the real
   * reply, whose link handler owns permission checks and revision selection. */
  protected preview(reply: ChatExchange): ReplyPreview {
    const cached = this.previews.get(reply);
    if (cached) return cached;
    const parts = splitArtefactReferences(reply.answer);
    const artefact = parts.find(part => 'target' in part)?.label;
    const text = parts.find(part => 'text' in part && part.text.trim());
    const preview = {
      context: reply.projection?.navigationLabel || reply.prompt.slice(0, 110) || 'Reply',
      label: text && 'text' in text ? text.text.trim().slice(0, 130).replace(/^[#* ]+/, '').replace(/\s+/g, ' ') : '',
      artefact,
    };
    this.previews.set(reply, preview);
    return preview;
  }

  private readonly targets = linkedSignal<readonly LeadSummary[]>(() => {
    this.leads.scopeId();
    this.leads.selectedLeadId();
    return [];
  });
  protected readonly others = computed(() => this.targets().filter(item => item.id !== this.lead()?.id)
    .map(item => ({ ...item, project: leadProject(item.projectId, this.workspace.projects()) })));

  protected async loadTargets(): Promise<void> {
    const view = this.leads.viewing(), targets = await this.leads.switchTargets();
    if (view === this.leads.viewing()) this.targets.set(targets);
  }
  protected selectLead(id: number): void {
    const target = this.others().find(item => item.id === id);
    if (target && this.leads.scopeId()) this.leads.openLead(id, target.projectId);
  }
}
