import { ChangeDetectionStrategy, Component, ElementRef, computed, inject, input, linkedSignal, output, viewChild } from '@angular/core';
import type { LeadDetail } from '@elevenex/shared';
import { MarkdownComponent } from '../../conversation';
import { ButtonComponent, FoldComponent, IconComponent } from '../../ui';
import { PanelToolIntents } from '../../workspace/panel-tool-intents';
import { LeadPublicContent, excerpt } from './lead-public-content';
import { shortAge } from './lead-views';
import { LeadsWorkspace } from './leads-workspace';

/** One disclosure over durable public facts, independent of the loaded conversation. */
@Component({
  selector: 'ex-lead-status',
  imports: [ButtonComponent, FoldComponent, IconComponent, MarkdownComponent],
  templateUrl: './lead-status.component.html',
  styleUrl: './lead-status.component.css',
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { '(keydown.escape)': 'dismiss($event)' },
})
export class LeadStatusComponent {
  readonly detail = input.required<LeadDetail>();
  readonly active = input.required<boolean>();
  readonly messages = input(false);
  readonly reveal = output<void>();
  protected readonly model = inject(LeadsWorkspace);
  protected readonly tools = inject(PanelToolIntents);
  protected readonly content = new LeadPublicContent(() => this.detail().id, () => this.active());
  protected readonly expanded = linkedSignal({ source: () => this.detail().id, computation: () => false });
  protected readonly work = computed(() => this.detail().entries.filter(entry =>
    entry.stage === 'working' || entry.stage === 'starting'));
  protected readonly progress = computed(() => {
    const lead = this.detail(), working = this.work();
    if (lead.state === 'closed') return '';
    const counts = [
      lead.state === 'paused' ? 'Paused' : '',
      working.length ? working.length + ' working' : '',
    ].filter(Boolean);
    if (counts.length) return counts.join(' · ');
    if (lead.thinking) return 'Working';
    return lead.goalState === 'planning' ? 'Planning' : '';
  });
  protected readonly latest = computed(() => {
    const update = this.detail().latestPublicUpdate;
    if (!update) return null;
    const time = Date.parse(update.createdAt);
    return { label: update.text ? excerpt(update.text) : 'Shared a work update',
      age: Number.isFinite(time) ? shortAge(this.model.now() - time) + ' ago' : '' };
  });
  protected readonly preview = computed(() => {
    const lead = this.detail();
    if (lead.walkthrough) return excerpt(lead.walkthrough.summary);
    return this.latest()?.label || lead.goal;
  });

  private readonly toggle = viewChild.required<ElementRef<HTMLButtonElement>>('toggle');
  protected dismiss(event: Event): void {
    if (!this.expanded() || event.defaultPrevented) return;
    event.preventDefault();
    event.stopPropagation();
    this.expanded.set(false);
    this.toggle().nativeElement.focus({ preventScroll: true });
  }
}
