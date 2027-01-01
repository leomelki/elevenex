import { ChangeDetectionStrategy, Component, inject } from '@angular/core';
import { ButtonComponent, IconComponent } from '../../ui';
import { PhoneConnection } from './phone-connection';

@Component({
  selector: 'ex-phone-connect',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [ButtonComponent, IconComponent],
  templateUrl: './connect.component.html',
  styleUrl: './pairing.component.css',
})
export class ConnectComponent {
  protected readonly connection = inject(PhoneConnection);
}
