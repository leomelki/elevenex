import { ChangeDetectionStrategy, Component, DestroyRef, ElementRef, ViewEncapsulation, inject } from '@angular/core';
import { BACKEND_API, BackendClientService } from '../backend/backend-client.service';
import { FocusNavigationService } from '../shell/focus-navigation.service';
import { ThemeService } from '../shell/theme.service';
import { PhoneConnection } from './host/phone-connection';
import { PhoneViewport } from './host/phone-viewport';
import { PairingComponent } from './host/pairing.component';
import { ConnectComponent } from './host/connect.component';
import { PhoneShellComponent } from './phone-shell.component';

@Component({
  selector: 'ex-phone',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [PairingComponent, ConnectComponent, PhoneShellComponent],
  providers: [
    PhoneConnection, PhoneViewport,
    { provide: BackendClientService, useExisting: PhoneConnection },
    { provide: BACKEND_API, useFactory: () => inject(PhoneConnection).api },
  ],
  template: `
    @if (connection.machine(); as machine) {
      @for (id of [machine.machineId]; track id) { <ex-phone-shell /> }
    } @else if (connection.connect) {
      <ex-phone-connect />
    } @else {
      <ex-phone-pairing />
    }
  `,
  host: {
    '[style.height.px]': 'viewport.height()',
    '[style.--phone-height.px]': 'viewport.height()',
    '[style.top.px]': 'viewport.top()',
    '[class.keyboard]': 'viewport.keyboard()',
    '[class.ex-offline]': '!connection.online()',
  },
  // These public classes belong to the phone surface and its projected features only.
  encapsulation: ViewEncapsulation.None,
  styleUrl: './phone.component.css',
})
export class PhoneComponent {
  protected readonly connection = inject(PhoneConnection);
  protected readonly viewport = inject(PhoneViewport);

  constructor() {
    inject(ThemeService);
    inject(FocusNavigationService);
    // Touch browsers can defer :active until the tap is classified. Reflect
    // contact immediately without consuming a scroll, pinch or Back gesture.
    const root = inject<ElementRef<HTMLElement>>(ElementRef).nativeElement;
    let held: HTMLElement | null = null;
    const release = () => {
      held?.removeAttribute('data-contact');
      held = null;
    };
    const press = (event: PointerEvent) => {
      release();
      if (!event.isPrimary || event.pointerType === 'mouse' || !(event.target instanceof Element)) return;
      held = event.target.closest<HTMLElement>('button:enabled, a.ph-link');
      held?.setAttribute('data-contact', '');
    };
    const end = ['pointercancel', 'pointerup', 'lostpointercapture'] as const;
    root.addEventListener('pointerdown', press, { passive: true });
    for (const type of end) root.addEventListener(type, release, { passive: true });
    inject(DestroyRef).onDestroy(() => {
      release();
      root.removeEventListener('pointerdown', press);
      for (const type of end) root.removeEventListener(type, release);
    });
  }
}
