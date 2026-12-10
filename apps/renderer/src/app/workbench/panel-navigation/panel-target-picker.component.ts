import { CdkMenuTrigger } from '@angular/cdk/menu';
import { ChangeDetectionStrategy, Component, afterRenderEffect, computed, input, output, viewChild } from '@angular/core';
import { DropdownItemComponent, DropdownMenuComponent, DropdownRadioComponent, IconComponent, TooltipDirective } from '../../ui';
import { panelTargetLabel, type PanelTarget } from './panel-navigation.models';
import { PanelTargetMarkComponent } from './panel-target-mark.component';

@Component({
  selector: 'ex-panel-target-picker',
  imports: [CdkMenuTrigger, DropdownItemComponent, DropdownMenuComponent, DropdownRadioComponent, IconComponent, PanelTargetMarkComponent, TooltipDirective],
  templateUrl: './panel-target-picker.component.html',
  styleUrl: './panel-target-picker.component.css',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class PanelTargetPickerComponent {
  readonly targets = input.required<readonly PanelTarget[]>();
  readonly taskId = input.required<number | null>();
  readonly pinned = input(false);
  readonly allowPin = input(true);
  readonly chatTarget = input(false);
  readonly followAvailable = input(false);
  readonly following = input(false);
  readonly active = input(true);
  readonly targetRequested = output<number | null>();
  readonly pinRequested = output<boolean>();
  readonly followChange = output<boolean>();
  protected readonly target = computed(() => this.targets().find(target => target.id === this.taskId()));
  protected readonly labelFor = panelTargetLabel;
  protected readonly canChoose = computed(() => this.active() && (this.followAvailable() || this.targets().length > (this.target() ? 1 : 0)));
  private readonly trigger = viewChild(CdkMenuTrigger);

  constructor() {
    afterRenderEffect(() => { if (!this.canChoose()) this.trigger()?.close(); });
  }
}
