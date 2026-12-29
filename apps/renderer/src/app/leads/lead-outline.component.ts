import { ChangeDetectionStrategy, Component, ElementRef, afterRenderEffect, computed, inject, signal } from '@angular/core';
import type { LeadCard } from '@elevenex/shared';
import { ProjectMarkComponent } from '../tasks';
import { ButtonComponent, FoldComponent, IconComponent, StatusGlyphComponent, TooltipDirective } from '../ui';
import { LeadStore } from './lead.store';

@Component({
  selector: 'ex-lead-outline', changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './lead-outline.component.html', styleUrl: './lead-outline.component.css',
  imports: [ButtonComponent, FoldComponent, IconComponent, StatusGlyphComponent, TooltipDirective, ProjectMarkComponent],
})
export class LeadOutlineComponent {
  protected readonly leads = inject(LeadStore);
  protected readonly workspace = this.leads.workspace;
  private readonly root = inject<ElementRef<HTMLElement>>(ElementRef);
  constructor() {
    afterRenderEffect(() => {
      if (!this.selected()) return;
      this.root.nativeElement.querySelector('[aria-current="page"]')?.scrollIntoView?.({ block:'nearest' });
    });
  }
  protected readonly expanded = signal<number | null>(null);
  protected readonly selected = computed(() => this.workspace.selected()?.sessionId === this.leads.assigned() ? this.workspace.selected()?.taskId : null);
  protected readonly groups = computed(() => {
    const byProject = new Map<number, LeadCard[]>();
    for (const card of this.leads.visible()) {
      const group = byProject.get(card.project) ?? [];
      group.push(card);
      byProject.set(card.project, group);
    }
    return [...byProject].map(([id, cards]) => ({ id, cards, project: this.leads.projectFor(cards[0]!) }));
  });
  protected shown(card: LeadCard) {
    return this.expanded() === card.task || card.children.some(child => child.task === this.selected());
  }
}
