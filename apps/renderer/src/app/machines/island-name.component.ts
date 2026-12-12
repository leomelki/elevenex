import { ChangeDetectionStrategy, Component, computed, input } from '@angular/core';
import { IconComponent } from '../ui';
import { Machine, MACHINE_ICON, NO_WINDOWS_SIGN_IN, lacksWindowsSignIn } from './machine.models';

@Component({
  selector: 'ex-island-name',
  imports: [IconComponent],
  templateUrl: './island-name.component.html',
  styleUrl: './island-name.component.css',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class IslandNameComponent {
  readonly machine = input.required<Machine>();
  readonly back = input(false);
  readonly guests = input(0);
  protected readonly icons = MACHINE_ICON;
  protected readonly noSignIn = computed(() => lacksWindowsSignIn(this.machine()));
  protected readonly noSignInText = NO_WINDOWS_SIGN_IN;
  protected color(): string { return `var(--project-${this.machine().hue ?? this.machine().color ?? 'ocean'})`; }
}
