import { ChangeDetectionStrategy, Component, inject, signal } from '@angular/core';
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
  private readonly nav = inject(PhoneNavigation);

  protected async disconnect(): Promise<void> {
    if (await this.connection.logout() && !this.nav.forget()) {
      this.connection.message.set('Disconnected. Clear this site’s data to remove local drafts.');
    }
  }
}
