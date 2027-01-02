import { ChangeDetectionStrategy, Component, ElementRef, afterRenderEffect, computed, inject, linkedSignal } from '@angular/core';
import type { LeadCard, LeadChild, LeadTrouble } from '@elevenex/shared';
import { ProjectMarkComponent } from '../tasks';
import { ButtonComponent, FoldComponent, IconComponent, StatusGlyphComponent, TooltipDirective } from '../ui';
import { WorkspaceToolAccess } from '../workspace/workspace-tool-access';
import { GoalRingComponent } from './goal-ring.component';
import { working, unread } from './goal-view';
import { LiveClockComponent } from './live-clock.component';
import { type WorkerMark } from './lead-view';
import { LeadStore } from './lead.store';
import { WorkerGlyphComponent } from './worker-glyph.component';

/** One row for each goal. Its tasks unfold by themselves only while one of them is the page. */
@Component({
  selector: 'ex-lead-outline',
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './lead-outline.component.html',
  styleUrl: './lead-outline.component.css',
  imports: [GoalRingComponent, LiveClockComponent, ButtonComponent, FoldComponent, IconComponent, StatusGlyphComponent, TooltipDirective, ProjectMarkComponent, WorkerGlyphComponent],
})
export class LeadOutlineComponent {
  protected readonly leads = inject(LeadStore);
  protected readonly workspace = this.leads.workspace;
  private readonly access = inject(WorkspaceToolAccess, { optional: true });
  private readonly root = inject<ElementRef<HTMLElement>>(ElementRef);
  protected readonly selected = computed(() => {
    const selected = this.workspace.selected();
    return selected && !this.leads.creating() && (selected.sessionId === this.leads.assigned() || !!this.leads.begins()) ? selected.taskId : null;
  });
  /** What somebody opened or closed. A page inside a goal opens it again. */
  private readonly chosen = linkedSignal<number | null | undefined, { readonly task: number; readonly open: boolean } | null>({
    source: this.selected,
    computation: (selected, before) => !before ? null : before.source === selected || before.value?.open ? before.value : null,
  });
  /** Rows once shown stay for the closing fold. */
  private readonly opened = new Set<number>();
  protected readonly replaced = computed(() => new Set([
    ...this.leads.view().replaced,
    ...this.leads.cards().flatMap(c => c.children.flatMap(child => child.replaces ? [child.replaces] : [])),
  ]));
  protected readonly rows = computed(() => [...this.leads.beginning().filter(card => this.leads.project() === 'all' || String(card.project) === this.leads.project()), ...this.leads.visible()]);
  protected readonly groups = computed(() => {
    const byProject = new Map<number, LeadCard[]>();
    for (const card of this.rows()) {
      const group = byProject.get(card.project);
      if (group) group.push(card); else byProject.set(card.project, [card]);
    }
    return [...byProject].map(([id, cards]) => ({ id, cards, project: this.leads.projectFor(cards[0]!) }));
  });

  constructor() {
    afterRenderEffect(() => {
      if (this.selected()) this.root.nativeElement.querySelector('[aria-current="page"]')?.scrollIntoView?.({ block: 'nearest' });
    });
  }
  protected readonly busy = working;
  protected replied(card: LeadCard) { return card.talks?.some(unread); }
  protected shown(card: LeadCard): boolean {
    const chosen = this.chosen(), open = chosen?.task === card.task ? chosen.open : card.children.some(child => child.task === this.selected());
    if (open) {
      this.opened.add(card.task);
      if (this.opened.size > 8) this.opened.delete(this.opened.values().next().value!);
    }
    return open;
  }
  protected kept(card: LeadCard): boolean { return this.shown(card) || this.opened.has(card.task); }
  /** Nobody converses there. Its page says what is wrong with the checkout, its changes show what is in it. */
  protected help(trouble: LeadTrouble): void {
    if (trouble.kind === 'setup' && this.workspace.taskRecord(trouble.task)?.state === 'failed') this.workspace.openEmptyTask(String(trouble.task));
    else this.access?.visit({ taskId: trouble.task, tool: 'changes' });
  }
  protected toggle(card: LeadCard): void { this.chosen.set({ task: card.task, open: !this.shown(card) }); }
  /** The plan of the goal on screen knows more than its row does. */
  private planned(card: LeadCard, child: LeadChild) { return this.leads.current()?.task === card.task ? this.leads.rows().find(item => item.worker.task === child.task) : undefined; }
  protected why(card: LeadCard, child: LeadChild): string {
    const row = this.planned(card, child);
    return row?.mark === 'stopped' ? '\nStopped. ' + row.line : '';
  }
  protected mark(card: LeadCard, child: LeadChild): WorkerMark {
    const row = this.planned(card, child);
    if (row) return row.mark;
    if (child.finished || child.state === 'checked' || child.state === 'integrated') return 'done';
    if (this.leads.atWork(child.session)) return 'running';
    if (child.state === 'failed' || child.state === 'returned') return child.state;
    return child.state === 'held' ? 'yours' : child.state === 'blocked' ? 'stopped' : 'planned';
  }
}
