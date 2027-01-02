import { CdkDrag, CdkDragHandle, CdkDropList, type CdkDragDrop } from '@angular/cdk/drag-drop';
import { ChangeDetectionStrategy, Component, ElementRef, Injector, afterNextRender, computed, inject, input, output, signal, viewChild } from '@angular/core';
import { ButtonComponent, IconComponent, KbdComponent, KeysPipe, ModalLayerComponent, SwitchComponent, TooltipDirective } from '../../ui';
import type { PanelToolItem } from './panel-navigation.models';
import { PanelToolPreferences } from './panel-tool-preferences';

@Component({
  selector: 'ex-panel-tool-settings',
  imports: [ButtonComponent, CdkDrag, CdkDragHandle, CdkDropList, IconComponent, KbdComponent, KeysPipe, ModalLayerComponent, SwitchComponent, TooltipDirective],
  templateUrl: './panel-tool-settings.component.html',
  styleUrl: './panel-tool-settings.component.css',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class PanelToolSettingsComponent {
  readonly open = input.required<boolean>();
  readonly available = input.required<readonly PanelToolItem[]>();
  readonly mac = input(false);
  readonly closeRequested = output<void>();
  readonly closed = output<void>();
  protected readonly preferences = inject(PanelToolPreferences);
  protected readonly visible = computed(() => this.preferences.arrange(this.available()));
  protected readonly rows = computed(() => {
    const visible = this.visible(), available = this.available();
    return this.preferences.catalog().map(tool => ({
      tool, shown: this.preferences.shown(tool.id), available: available.some(item => item.id === tool.id),
      number: visible.findIndex(item => item.id === tool.id) + 1,
    }));
  });
  protected readonly message = signal('');
  private readonly surface = viewChild<ElementRef<HTMLElement>>('surface');
  private readonly injector = inject(Injector);

  protected drop(event: Pick<CdkDragDrop<unknown, unknown, PanelToolItem>, 'item' | 'previousIndex' | 'currentIndex'>): void {
    if (event.previousIndex !== event.currentIndex) this.move(event.item.data, event.currentIndex);
  }

  protected move(tool: PanelToolItem, to: number, direction?: 'up' | 'down'): void {
    this.preferences.move(tool.id, to);
    this.message.set(`${tool.label} moved to position ${to + 1}.`);
    // At an end the pressed arrow becomes disabled. Keep keyboard focus on the same tool.
    if (direction) afterNextRender(() => {
      const row = this.surface()?.nativeElement.querySelector(`[data-rail-setting="${tool.id}"]`);
      const button = row?.querySelector<HTMLButtonElement>(`[data-move="${direction}"]:enabled`)
        ?? row?.querySelector<HTMLButtonElement>('[data-move]:enabled');
      if (this.open()) button?.focus({ preventScroll: true });
    }, { injector: this.injector });
  }

  protected reset(): void {
    this.preferences.reset();
    this.message.set('Default order and visibility restored.');
    this.surface()?.nativeElement.querySelector<HTMLButtonElement>('.done')?.focus({ preventScroll: true });
  }
}
