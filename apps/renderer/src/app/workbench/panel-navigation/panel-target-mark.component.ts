import { ChangeDetectionStrategy, Component, computed, input } from '@angular/core';
import { AgentMarkComponent } from '../../conversation/agents';
import type { PanelTarget } from './panel-navigation.models';

@Component({
  selector: 'ex-panel-target-mark',
  imports: [AgentMarkComponent],
  host: { 'aria-hidden': 'true' },
  template: `
    <ex-agent-mark appearance="tinted" [harness]="target().harness" [mark]="mark()" />`,
  styles: `:host { display: inline-flex; flex: none; align-items: center; justify-content: center; }
    ex-agent-mark { --agent-mark-size: var(--panel-target-mark-size, 20px); }`,
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class PanelTargetMarkComponent {
  readonly target = input.required<PanelTarget>();
  protected readonly mark = computed(() => {
    const target = this.target();
    return target.mark || target.label.trim().split(/\s+/u).slice(0, 2).map(word => Array.from(word)[0]).join('').toUpperCase() || 'T';
  });
}
