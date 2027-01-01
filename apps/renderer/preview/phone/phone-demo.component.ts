import { ChangeDetectionStrategy, Component, inject } from '@angular/core';
import { PhoneComponent } from '../../src/app/phone/phone.component';
import { PHONE_FETCH } from '../../src/app/phone/host/phone-gateway';
import { PHONE_BASE } from '../../src/app/phone/navigation/phone-navigation';
import { PhoneFixture } from './phone-fixture';

@Component({
  selector: 'ex-phone-demo',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [PhoneComponent],
  providers: [
    PhoneFixture,
    { provide: PHONE_BASE, useValue: '/phone' },
    { provide: PHONE_FETCH, useFactory: () => inject(PhoneFixture).fetch },
  ],
  template: '<ex-phone />',
})
export class PhoneDemoComponent {
  readonly fixture = inject(PhoneFixture);
}
