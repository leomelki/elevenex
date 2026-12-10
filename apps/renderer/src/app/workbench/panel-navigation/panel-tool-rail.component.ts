import { ChangeDetectionStrategy, Component, computed, inject, input, linkedSignal, output, signal } from '@angular/core';
import { IconComponent, TooltipDirective } from '../../ui';
import type { PanelTool, PanelToolItem } from './panel-navigation.models';
import { focusVerticalChoice } from './vertical-choice-focus';
import { PanelToolPreferences } from './panel-tool-preferences';
import { PanelToolSettingsComponent } from './panel-tool-settings.component';

@Component({
  selector: 'ex-panel-tool-rail',
  imports: [IconComponent, TooltipDirective, PanelToolSettingsComponent],
  templateUrl: './panel-tool-rail.component.html',
  styleUrl: './panel-tool-rail.component.css',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class PanelToolRailComponent {
  readonly tools = input.required<readonly PanelToolItem[]>();
  readonly tool = input.required<PanelTool>();
  readonly open = input(false);
  readonly mac = input(false);
  readonly toolRequested = output<PanelTool>();
  readonly paletteRequested = output<void>();
  readonly toggleRequested = output<void>();
  private readonly preferences = inject(PanelToolPreferences);
  protected readonly visible = computed(() => this.preferences.arrange(this.tools()));
  protected readonly customizing = signal(false);
  protected readonly retainSettings = signal(false);
  protected readonly focusKey = linkedSignal(() =>
    this.visible().find(item => item.id === this.tool())?.id ?? this.visible()[0]?.id);
  protected readonly focusNeighbor = focusVerticalChoice;
  protected readonly modifier = computed(() => this.mac() ? '⌘' : 'Ctrl+');
  protected readonly toggleShortcut = computed(() => this.modifier() + '\\');

  protected configure(): void {
    this.retainSettings.set(true);
    this.customizing.set(true);
  }
}
