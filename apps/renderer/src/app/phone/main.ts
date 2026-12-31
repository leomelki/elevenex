import { ChangeDetectionStrategy, Component, provideZonelessChangeDetection } from '@angular/core';
import { bootstrapApplication } from '@angular/platform-browser';
import { RouterOutlet, provideRouter, withViewTransitions } from '@angular/router';
import { phoneTransitions } from './navigation/phone-transitions';

@Component({
  selector: 'ex-phone-root',
  imports: [RouterOutlet],
  template: '<router-outlet />',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
class PhoneRoot {}

void bootstrapApplication(PhoneRoot, {
  providers: [
    provideZonelessChangeDetection(),
    provideRouter([
      { path: '**', data: { phone: true }, loadComponent: () => import('./phone.component').then(module => module.PhoneComponent) },
    ], withViewTransitions({ skipInitialTransition: true, onViewTransitionCreated: phoneTransitions })),
  ],
});
