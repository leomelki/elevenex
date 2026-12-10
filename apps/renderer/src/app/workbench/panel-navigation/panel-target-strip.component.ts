import { ChangeDetectionStrategy, Component, input, linkedSignal, output } from '@angular/core';
import { TooltipDirective } from '../../ui';
import { panelTargetLabel, type PanelTarget } from './panel-navigation.models';
import { PanelTargetMarkComponent } from './panel-target-mark.component';
import { focusVerticalChoice } from './vertical-choice-focus';

@Component({
  selector: 'ex-panel-target-strip',
  imports: [PanelTargetMarkComponent, TooltipDirective],
  host: { '[hidden]': 'targets().length < 2' },
  templateUrl: './panel-target-strip.component.html',
  styleUrl: './panel-target-strip.component.css',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class PanelTargetStripComponent {
  readonly targets = input.required<readonly PanelTarget[]>();
  readonly taskId = input.required<number | null>();
  readonly targetRequested = output<number | null>();
  protected readonly focusKey = linkedSignal(() => {
    const current = this.targets().find(target => target.id === this.taskId()) ?? this.targets()[0];
    return current?.id;
  });
  protected readonly focusNeighbor = focusVerticalChoice;
  protected readonly labelFor = panelTargetLabel;
}
