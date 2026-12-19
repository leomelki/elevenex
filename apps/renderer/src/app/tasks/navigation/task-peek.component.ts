import { ChangeDetectionStrategy, Component, ElementRef, inject, input, output, signal } from '@angular/core';
import { ButtonComponent, IconComponent } from '../../ui';
import type { TaskPeek, TaskPeekSubject, TaskToolRequest } from './task-tools';

@Component({
  selector: 'ex-task-peek',
  imports: [ButtonComponent, IconComponent],
  templateUrl: './task-peek.component.html',
  styleUrl: './task-peek.component.css',
  host: {
    '[attr.role]': 'interactive() ? "dialog" : "group"',
    '[attr.aria-label]': "'Preview of ' + subject().title",
    '(mouseenter)': 'entered.emit()', '(mouseleave)': 'left.emit()',
    '(focusin)': 'entered.emit()', '(focusout)': 'focusOut($event)',
    '(keydown)': 'key($event)',
  },
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class TaskPeekComponent {
  readonly subject = input.required<TaskPeekSubject>();
  readonly snapshot = input<TaskPeek | null>(null);
  readonly toolRequested = output<TaskToolRequest>();
  readonly entered = output<void>();
  readonly left = output<void>();
  readonly dismissed = output<boolean>();
  protected readonly interactive = signal(false);
  private readonly root = inject<ElementRef<HTMLElement>>(ElementRef).nativeElement;

  focus(): void {
    this.interactive.set(true);
    this.root.querySelector<HTMLButtonElement>('button')?.focus({ preventScroll: true });
  }

  protected open(tool: TaskToolRequest['tool'], path?: string): void {
    const taskId = this.subject().taskId;
    const tabId = tool === 'browser' ? this.snapshot()?.browser?.tabId : undefined;
    if (taskId) this.toolRequested.emit({ taskId, tool, ...(path ? { path } : {}), ...(tabId ? { tabId } : {}) });
  }
  protected focusOut(event: FocusEvent): void {
    if (!(event.relatedTarget instanceof Node) || !this.root.contains(event.relatedTarget)) this.left.emit();
  }
  protected key(event: KeyboardEvent): void {
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      this.dismissed.emit(true);
    } else if (event.key === 'Tab') {
      const buttons = this.root.querySelectorAll<HTMLButtonElement>('button');
      if (event.target !== buttons[event.shiftKey ? 0 : buttons.length - 1]) return;
      // Move back to the trigger. Forward Tab continues with the next control in normal document order.
      if (event.shiftKey) event.preventDefault();
      this.dismissed.emit(true);
    }
  }
}
