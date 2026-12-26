import { DatePipe, DecimalPipe } from '@angular/common';
import { ChangeDetectionStrategy, Component, DestroyRef, computed, inject, signal } from '@angular/core';
import type { DesktopUpdate, DesktopUpdateAction } from '@elevenex/shared';
import { ELEVENEX_BRIDGE } from '../../backend/backend-client.service';
import { ButtonComponent, IconButtonComponent, IconComponent, ModalLayerComponent, ProgressLineComponent, SwitchComponent, TooltipDirective } from '../../ui';

const titles: Record<DesktopUpdate['phase'], string> = {
  disabled: '', idle: 'Desktop updates', checking: 'Checking for updates…',
  current: 'You’re up to date', available: 'Update available', downloading: 'Downloading update',
  ready: 'Ready to install', installing: 'Preparing to install…',
};

@Component({
  selector: 'ex-desktop-update',
  imports: [DatePipe, DecimalPipe, ButtonComponent, IconButtonComponent, IconComponent, ModalLayerComponent, ProgressLineComponent, SwitchComponent, TooltipDirective],
  templateUrl: './desktop-update.component.html',
  styleUrl: './desktop-update.component.css',
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { '[class.mac]': 'mac' },
})
export class DesktopUpdateComponent {
  private readonly bridge = inject(ELEVENEX_BRIDGE);
  private readonly destroy = inject(DestroyRef);
  protected readonly mac = this.bridge.platform === 'darwin';
  protected readonly state = signal<DesktopUpdate | null>(null);
  protected readonly open = signal(false);
  protected readonly saving = signal(false);
  protected readonly failure = signal('');
  protected readonly title = computed(() => titles[this.state()?.phase ?? 'disabled']);
  protected readonly fraction = computed(() => {
    const current = this.state();
    return current?.total ? current.received / current.total : undefined;
  });
  protected readonly hint = computed(() => {
    switch (this.state()?.phase) {
      case 'available': return 'Desktop update available';
      case 'downloading': return 'Downloading desktop update';
      case 'ready': return 'Desktop update ready to install';
      default: return 'Desktop updates';
    }
  });

  constructor() {
    const accept = (state: DesktopUpdate) => {
      if (!this.destroy.destroyed && state.revision > (this.state()?.revision ?? -1)) this.state.set(state);
    };
    this.destroy.onDestroy(this.bridge.onDesktopUpdate(accept));
    void this.bridge.desktopUpdate().then(accept, () => this.failure.set('Update status unavailable.'));
  }

  protected async act(action: DesktopUpdateAction): Promise<void> {
    this.failure.set('');
    try { await this.bridge.desktopUpdateAction(action); }
    catch { this.failure.set('Couldn’t complete that action. Try again.'); }
  }

  protected async automatic(enabled: boolean): Promise<void> {
    this.failure.set('');
    this.saving.set(true);
    try { await this.bridge.setAutomaticUpdateChecks(enabled); }
    catch { this.failure.set('Couldn’t save your preference. Try again.'); }
    finally { this.saving.set(false); }
  }
}
