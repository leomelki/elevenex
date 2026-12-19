import { CdkMenuTrigger } from '@angular/cdk/menu';
import { ChangeDetectionStrategy, Component, afterRenderEffect, computed, input, output, viewChild } from '@angular/core';
import { DropdownMenuComponent, DropdownRadioComponent, IconComponent, TooltipDirective } from '../../ui';
import { panelTargetLabel, type PanelTarget } from './panel-navigation.models';
import { PanelTargetMarkComponent } from './panel-target-mark.component';

@Component({
  selector: 'ex-panel-target-picker',
  imports: [CdkMenuTrigger, DropdownMenuComponent, DropdownRadioComponent, IconComponent, PanelTargetMarkComponent, TooltipDirective],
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
  readonly active = input(true);
  readonly targetRequested = output<number | null>();
  readonly pinRequested = output<boolean>();
  protected readonly target = computed(() => this.targets().find(target => target.id === this.taskId()));
  protected readonly labelFor = panelTargetLabel;
  protected readonly canChoose = computed(() => this.active() && this.targets().length > (this.target() ? 1 : 0));
  private readonly trigger = viewChild(CdkMenuTrigger);

  constructor() {
    afterRenderEffect(() => { if (!this.canChoose()) this.trigger()?.close(); });
  }
}
