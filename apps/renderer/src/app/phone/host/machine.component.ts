import { ChangeDetectionStrategy, Component, ElementRef, Injector, afterNextRender, inject, signal, viewChild } from '@angular/core';
import { ButtonComponent, IconComponent } from '../../ui';
import { PhoneNavigation } from '../navigation/phone-navigation';
import { PhonePageComponent } from '../navigation/phone-page.component';
import { PhoneDevice } from './phone-device';
import { PhoneConnection } from './phone-connection';

@Component({
  selector: 'ex-phone-machine',
  imports: [PhonePageComponent, ButtonComponent, IconComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './machine.component.html',
})
export class MachineComponent {
  protected readonly connection = inject(PhoneConnection);
  protected readonly device = inject(PhoneDevice);
  protected readonly confirm = signal(false);
  protected readonly leaving = signal(false);
  private readonly nav = inject(PhoneNavigation);
  private readonly injector = inject(Injector);
  private readonly action = viewChild('action', { read: ElementRef<HTMLElement> });
  private readonly route = this.nav.route();

  protected review(open: boolean): void {
    this.confirm.set(open);
    afterNextRender(() => this.action()?.nativeElement.focus(), { injector: this.injector });
  }

  protected async machines(event: MouseEvent): Promise<void> {
    event.preventDefault();
    if (this.leaving()) return;
    this.leaving.set(true);
    if (await this.nav.flush() && this.nav.route() === this.route) window.location.assign('/phone/machines');
    this.leaving.set(false);
  }

  protected async disconnect(): Promise<void> {
    if (this.leaving()) return;
    this.leaving.set(true);
    if (this.connection.connect) {
      if (await this.nav.flush() && this.nav.route() === this.route && await this.connection.logout()) window.location.assign('/phone/machines');
    } else if (await this.connection.logout() && !this.nav.forget()) {
      this.connection.message.set('Disconnected. Clear this site’s data to remove local drafts and pins.');
    }
    this.leaving.set(false);
  }
}
