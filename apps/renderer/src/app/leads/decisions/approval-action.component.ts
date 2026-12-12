import {
  ChangeDetectionStrategy, Component, ElementRef, Injector, afterNextRender, computed, inject,
  input, linkedSignal, output, viewChild,
} from '@angular/core';
import { ButtonComponent, IconComponent } from '../../ui';
import type { Decision } from './decision.models';

/** An explicit confirmation applies only to the exact decision, revision, target and note reviewed here. */
@Component({
  selector: 'ex-approval-action',
  imports: [ButtonComponent, IconComponent],
  templateUrl: './approval-action.component.html',
  styleUrl: './approval-action.component.css',
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { '(keydown.escape)': 'escape($event)', '[attr.data-confirming]': "confirming() ? '' : null" },
})
export class ApprovalActionComponent {
  readonly decision = input.required<Decision>();
  readonly saving = input(false);
  readonly disabled = input(false);
  readonly note = input('');
  readonly inReview = input(false);
  readonly approve = output<void>();
  private readonly trigger = viewChild<unknown, ElementRef<HTMLButtonElement>>('trigger', { read: ElementRef });
  private readonly cancel = viewChild<unknown, ElementRef<HTMLButtonElement>>('cancel', { read: ElementRef });
  private readonly injector = inject(Injector);
  protected readonly blocked = computed(() => this.saving() || this.disabled() || this.decision().state !== 'open');
  private readonly identity = computed(() => {
    const item = this.decision();
    return JSON.stringify([item.id, item.version, item.lead.id, item.reviewTaskId, item.approval, this.note(), this.blocked()]);
  });
  protected readonly confirming = linkedSignal({ source: this.identity, computation: () => false });
  protected review(): void {
    if (this.blocked()) return;
    if (!this.decision().approval?.deliberate) { this.approve.emit(); return; }
    this.confirming.set(true);
    afterNextRender(() => this.cancel()?.nativeElement.focus(), { injector: this.injector });
  }
  protected confirm(): void {
    if (!this.confirming() || this.blocked()) return;
    this.confirming.set(false);
    this.approve.emit();
  }
  protected dismiss(): void {
    this.confirming.set(false);
    afterNextRender(() => this.trigger()?.nativeElement.focus(), { injector: this.injector });
  }
  protected escape(event: Event): void {
    if (!this.confirming()) return;
    event.preventDefault();
    event.stopPropagation();
    this.dismiss();
  }
}