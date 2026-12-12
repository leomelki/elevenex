import { ChangeDetectionStrategy, Component, input, output } from '@angular/core';
import { IconButtonComponent } from '../../ui';
import type { TaskToolRequest } from './task-tools';

@Component({
  selector: 'ex-task-tool-actions',
  imports: [IconButtonComponent],
  template: `
    @for (item of tools; track item.tool) {
      <ex-icon-button [icon]="item.icon" [label]="'Open ' + item.label + ' for ' + title()" size="sm"
        (pressed)="toolRequested.emit({ taskId: taskId(), tool: item.tool })" />
    }`,
  styles: `:host { display: inline-flex; flex: none; align-items: center; gap: 1px; }`,
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class TaskToolActionsComponent {
  readonly taskId = input.required<string>();
  readonly title = input.required<string>();
  readonly toolRequested = output<TaskToolRequest>();
  protected readonly tools = [
    { tool: 'changes', icon: 'changes', label: 'Changes' },
    { tool: 'browser', icon: 'globe', label: 'Browser' },
    { tool: 'terminal', icon: 'terminal', label: 'Terminal' },
  ] as const;
}
