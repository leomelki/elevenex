import { ChangeDetectionStrategy, Component, ElementRef, afterRenderEffect, computed, inject, linkedSignal } from '@angular/core';
import type { LeadCard } from '@elevenex/shared';
import { ProjectMarkComponent } from '../tasks';
import { ButtonComponent, FoldComponent, IconComponent, StatusGlyphComponent, TooltipDirective } from '../ui';
import { cardStatus, type WorkerMark } from './lead-view';
import { LeadStore } from './lead.store';
import { WorkerGlyphComponent } from './worker-glyph.component';

/** One row for each goal. Its tasks unfold by themselves only while one of them is the page. */
@Component({
  selector: 'ex-lead-outline',
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './lead-outline.component.html',
  styleUrl: './lead-outline.component.css',
  imports: [ButtonComponent, FoldComponent, IconComponent, StatusGlyphComponent, TooltipDirective, ProjectMarkComponent, WorkerGlyphComponent],
})
export class LeadOutlineComponent {
  protected readonly leads = inject(LeadStore);
  protected readonly workspace = this.leads.workspace;
  private readonly root = inject<ElementRef<HTMLElement>>(ElementRef);
  protected readonly selected = computed(() => !this.leads.creating() && this.workspace.selected()?.sessionId === this.leads.assigned() ? this.workspace.selected()?.taskId : null);
  /** What somebody opened or closed. A page inside a goal opens it again. */
  private readonly chosen = linkedSignal<number | null | undefined, { readonly task: number; readonly open: boolean } | null>({
    source: this.selected,
    computation: (selected, before) => !before ? null : before.source === selected || before.value?.open ? before.value : null,
  });
  /** Rows once shown stay for the closing fold. */
  private readonly opened = new Set<number>();
  protected readonly groups = computed(() => {
    const byProject = new Map<number, LeadCard[]>();
    for (const card of this.leads.visible()) {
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
  protected status(card: LeadCard) { return cardStatus(card, this.leads.working(card) > 0); }
  protected shown(card: LeadCard): boolean {
    const chosen = this.chosen(), open = chosen?.task === card.task ? chosen.open : card.children.some(child => child.task === this.selected());
    if (open) this.opened.add(card.task);
    return open;
  }
  protected kept(card: LeadCard): boolean { return this.shown(card) || this.opened.has(card.task); }
  protected toggle(card: LeadCard): void { this.chosen.set({ task: card.task, open: !this.shown(card) }); }
  /** The plan of the goal on screen knows more than its row does. */
  protected mark(card: LeadCard, session: number, task: number): WorkerMark {
    const row = this.leads.current()?.task === card.task ? this.leads.rows().find(item => item.worker.task === task) : undefined;
    return row?.mark ?? (this.leads.atWork(session) ? 'running' : 'planned');
  }
}
