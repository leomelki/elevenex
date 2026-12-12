import { ChangeDetectionStrategy, Component, ElementRef, afterNextRender, input, output, viewChild } from '@angular/core';
import { ButtonComponent } from '../ui';

/** Non-modal, scoped confirmation. The owner checks the live task identity before dispatch. */
@Component({
  selector: 'ex-task-confirmation',
  imports: [ButtonComponent],
  templateUrl: './task-confirmation.component.html',
  styleUrl: './task-confirmation.component.css',
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { '(keydown.escape)': 'cancelled.emit(); $event.stopPropagation(); $event.preventDefault()' },
})
export class TaskConfirmationComponent {
  readonly stop = input(false);
  readonly taskId = input.required<string>();
  readonly sessionId = input<number | null>();
  readonly title = input.required<string>();
  readonly lead = input.required<string>();
  readonly busy = input(false);
  readonly confirmed = output<void>();
  readonly cancelled = output<void>();
  private readonly cancel = viewChild.required<unknown, ElementRef<HTMLButtonElement>>('cancel', { read: ElementRef });

  constructor() {
    afterNextRender(() => this.cancel().nativeElement.focus());
  }
}
