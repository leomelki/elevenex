import { ChangeDetectionStrategy, Component, computed, input, output } from '@angular/core';
import { IconComponent, STATUS_LABELS, StatusGlyphComponent } from '../../ui';
import { PhoneMarkComponent } from '../navigation/phone-mark.component';
import { threadTime, type ThreadRow } from './thread-directory';

@Component({
  selector: 'ex-phone-thread-row',
  imports: [PhoneMarkComponent, StatusGlyphComponent, IconComponent],
  templateUrl: './thread-row.component.html',
  styleUrl: './thread-row.component.css',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class ThreadRowComponent {
  readonly row = input.required<ThreadRow>();
  readonly now = input.required<number>();
  readonly compact = input(false);
  readonly opened = output<void>();
  protected readonly labels = STATUS_LABELS;
  protected readonly status = computed(() => {
    const status = this.row().session.status;
    return status === 'archived' ? 'done' : status;
  });
  protected readonly time = computed(() => threadTime(this.row().session.updatedAt, this.now()));
}
