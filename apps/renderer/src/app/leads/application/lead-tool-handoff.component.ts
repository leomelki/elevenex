import { ChangeDetectionStrategy, Component, computed, effect, inject, input, untracked } from '@angular/core';
import type { SessionChatLeadHandoff } from '@elevenex/shared';
import { ButtonComponent, IconComponent } from '../../ui';
import { PanelToolIntents } from '../../workspace/panel-tool-intents';
import { LeadsStore } from './leads.store';

@Component({
  selector: 'ex-lead-tool-handoff',
  imports: [ButtonComponent, IconComponent],
  template: `
    <article>
      <ex-icon [name]="handoff().tool === 'browser' ? 'globe' : 'changes'" [size]="17" />
      <div><strong>{{ handoff().title }}</strong><small>{{ handoff().taskTitle }}</small></div>
      @if (available()) { <button exButton size="sm" (click)="open(false)">{{ handoff().tool === 'browser' ? 'Open browser' : 'View changes' }}</button> }
      @else { <small>Task unavailable</small> }
    </article>
  `,
  styles: `
    article { display: flex; align-items: center; flex-wrap: wrap; gap: var(--space-3); padding: var(--space-3);
      border: 1px solid var(--line); background: var(--surface-raised); border-radius: var(--radius-md); }
    ex-icon { color: var(--accent); } div { flex: 1; min-width: 12ch; display: grid; overflow-wrap: anywhere; }
    strong { font-size: var(--text-ui-size); } small { color: var(--ink-muted); font-size: var(--text-caption-size); }
  `,
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class LeadToolHandoffComponent {
  readonly handoff = input.required<SessionChatLeadHandoff>();
  readonly leadId = input.required<number>();
  readonly live = input(false);
  private readonly leads = inject(LeadsStore);
  private readonly intents = inject(PanelToolIntents);
  protected readonly available = computed(() => {
    const target = this.handoff();
    return !!this.leads.scopeId() && this.leads.details().get(this.leadId())?.entries.some(entry =>
      entry.taskId === target.taskId && entry.ownershipVersion === target.ownershipVersion && entry.stage !== 'released');
  });
  constructor() {
    // Historical cards stay passive, including when a hidden window becomes active again.
    let seen = '';
    effect(() => {
      const request = this.handoff(), key = JSON.stringify([this.leadId(), request]);
      if (seen === key) return;
      seen = key;
      if (this.live() && this.available()) untracked(() => this.open(true));
    });
  }
  protected open(followOnly: boolean): void {
    const { taskId, tool } = this.handoff();
    if (this.available()) this.intents.openTask({ taskId: String(taskId), tool }, this.leadId(), followOnly);
  }
}
