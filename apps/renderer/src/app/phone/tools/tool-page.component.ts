import { ChangeDetectionStrategy, Component, computed, inject, input, output } from '@angular/core';
import { IconComponent } from '../../ui';
import { PhonePageComponent } from '../navigation/phone-page.component';
import { PhoneWorkspace } from '../phone-workspace';

@Component({
  selector: 'ex-phone-tool-page',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [PhonePageComponent, IconComponent],
  templateUrl: './tool-page.component.html',
  styles: ':host { display: block; height: 100%; }',
})
export class ToolPageComponent {
  readonly title = input.required<string>();
  readonly loading = input(false);
  readonly error = input('');
  readonly retry = output<void>();
  protected readonly hub = inject(PhoneWorkspace);
  protected readonly chat = computed(() => this.hub.nav.lastThread(this.hub.taskId() ?? 0));
}
