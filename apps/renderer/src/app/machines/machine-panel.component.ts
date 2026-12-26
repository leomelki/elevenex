import { afterRenderEffect, ChangeDetectionStrategy, Component, ElementRef, input, output, viewChild } from '@angular/core';
import { IconComponent, KbdComponent } from '../ui';
import { Machine, MachineGuest, MACHINE_ICON, NO_WINDOWS_SIGN_IN, lacksWindowsSignIn } from './machine.models';

@Component({
  selector: 'ex-machine-panel',
  imports: [IconComponent, KbdComponent],
  templateUrl: './machine-panel.component.html',
  styleUrls: ['./island-controls.css', './machine-panel.component.css'],
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class MachinePanelComponent {
  readonly machine = input.required<Machine>();
  readonly guests = input<readonly MachineGuest[]>([]);
  readonly disabled = input(false);
  readonly highlight = input<'change' | 'new'>();
  readonly changeRequested = output<void>();
  readonly disconnectRequested = output<void>();
  readonly accountLabel = input<string>();
  readonly accountRequested = output<void>();
  readonly enrollmentRequested = output<Machine>();
  readonly guestDisconnected = output<MachineGuest>();
  readonly newWindow = output<void>();
  /** Offered only while a connected Windows engine runs outside the desktop session. */
  readonly desktopSessionRequested = output<void>();
  protected readonly icons = MACHINE_ICON;
  protected readonly noSignInText = NO_WINDOWS_SIGN_IN;
  protected readonly lacksWindowsSignIn = lacksWindowsSignIn;
  private readonly panel = viewChild<ElementRef<HTMLElement>>('panel');
  private wasDisabled = false;

  constructor() {
    afterRenderEffect(() => {
      const disabled = this.disabled();
      const panel = this.panel()?.nativeElement;
      // Disabling a focused native button moves focus to the document body.
      // Keep a keyboard destination inside the island while all actions wait.
      if (disabled && !this.wasDisabled && panel &&
        (document.activeElement === document.body || panel.contains(document.activeElement))) {
        panel.focus({ preventScroll: true });
      }
      this.wasDisabled = disabled;
    });
  }
}
