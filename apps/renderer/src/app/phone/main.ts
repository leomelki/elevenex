import { APP_BASE_HREF } from '@angular/common';
import { ChangeDetectionStrategy, Component, provideZonelessChangeDetection } from '@angular/core';
import { bootstrapApplication } from '@angular/platform-browser';
import { RouterOutlet, provideRouter, withViewTransitions } from '@angular/router';
import { phoneTransitions } from './navigation/phone-transitions';
import { ensurePhoneUuid, PHONE_DOCUMENT, takePhoneDocument } from './host/connect-document';

const launch = takePhoneDocument(document, location.href, navigator.userAgent);

@Component({
  selector: 'ex-phone-root',
  imports: [RouterOutlet],
  template: '<router-outlet />',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
class PhoneRoot {}

void bootstrapApplication(PhoneRoot, {
  providers: [
    // Keep asset URLs rooted at /, but let Angular normalize the native entry as its own root.
    { provide: APP_BASE_HREF, useValue: launch.kind === 'browser' ? '/' : '/phone/' },
    { provide: PHONE_DOCUMENT, useValue: launch.kind === 'connect' && !ensurePhoneUuid(window.crypto) ? { kind: 'invalid' } : launch },
    provideZonelessChangeDetection(),
    provideRouter([
      { path: '**', data: { phone: true }, loadComponent: () => import('./phone.component').then(module => module.PhoneComponent) },
    ], withViewTransitions({ skipInitialTransition: true, onViewTransitionCreated: phoneTransitions })),
  ],
});
