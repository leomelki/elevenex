import { APP_BASE_HREF } from '@angular/common';
import { ChangeDetectionStrategy, Component, ErrorHandler, Injector, afterNextRender, inject, provideZonelessChangeDetection } from '@angular/core';
import { bootstrapApplication } from '@angular/platform-browser';
import { RouterOutlet, provideRouter, withViewTransitions } from '@angular/router';
import { phoneTransitions } from './navigation/phone-transitions';
import { ensurePhoneUuid, PHONE_DOCUMENT, takePhoneDocument } from './host/connect-document';
import { failLaunch, prepareLaunch } from './launch/launch';

@Component({
  selector: 'ex-phone-root',
  imports: [RouterOutlet],
  template: '<router-outlet (activate)="activated()" />',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
class PhoneRoot {
  private readonly injector = inject(Injector);

  protected activated(): void {
    // Bootstrap resolves before the lazy route has loaded or rendered.
    afterNextRender(() => document.querySelector('#phone-launch:not([data-failed])')?.remove(), { injector: this.injector });
  }
}

class PhoneErrorHandler extends ErrorHandler {
  override handleError(error: unknown): void {
    // The router forwards initial navigation failures here. Once mounted,
    // normal application errors must never bring back the launch screen.
    if (!failLaunch(document)) super.handleError(error);
  }
}

async function start(): Promise<void> {
  const launch = takePhoneDocument(document, location.href, navigator.userAgent);
  prepareLaunch(document, launch.kind);
  await bootstrapApplication(PhoneRoot, {
    providers: [
      // Keep asset URLs rooted at /, but let Angular normalize the native entry as its own root.
      { provide: APP_BASE_HREF, useValue: launch.kind === 'browser' ? '/' : '/phone/' },
      { provide: PHONE_DOCUMENT, useValue: launch.kind === 'connect' && !ensurePhoneUuid(window.crypto) ? { kind: 'invalid' } : launch },
      { provide: ErrorHandler, useClass: PhoneErrorHandler },
      provideZonelessChangeDetection(),
      provideRouter([
        { path: '**', data: { phone: true }, loadComponent: () => import('./phone.component').then(module => module.PhoneComponent) },
      ], withViewTransitions({ skipInitialTransition: true, onViewTransitionCreated: phoneTransitions })),
    ],
  });
}

void start().catch(() => failLaunch(document));
