import {
  ChangeDetectionStrategy, Component, ElementRef, Injector, afterNextRender, inject, output, signal,
} from '@angular/core';
import { FoldComponent, IconComponent } from '../../ui';
import type { ThreadPin } from '../host/phone-pins';
import { PhoneWorkspace } from '../phone-workspace';
import { ThreadDirectory } from './thread-directory';
import { ThreadRowComponent } from './thread-row.component';

@Component({
  selector: 'ex-phone-pinned-group',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [ThreadRowComponent, IconComponent, FoldComponent],
  templateUrl: './pinned-group.component.html',
  styleUrl: './pinned-group.component.css',
})
export class PinnedGroupComponent {
  readonly lastPinRemoved = output<void>();
  protected readonly hub = inject(PhoneWorkspace);
  protected readonly directory = inject(ThreadDirectory);
  protected readonly pins = this.directory.pins;
  protected readonly editing = signal(false);
  private readonly injector = inject(Injector);
  private readonly root = inject<ElementRef<HTMLElement>>(ElementRef).nativeElement;

  protected change(pin: ThreadPin, move = false): void {
    const saved = this.pins.saved;
    if (!(move ? saved.moveUp(pin) : saved.remove(pin))) return;
    if (!saved.items().length) {
      this.lastPinRemoved.emit();
      return;
    }
    afterNextRender(() => {
      const key = move && saved.items()[0]?.sessionId !== pin.sessionId ? 'move-' + pin.sessionId : 'edit-pins';
      this.root.querySelector<HTMLElement>('[data-focus="' + key + '"]')?.focus();
    }, { injector: this.injector });
  }
}
