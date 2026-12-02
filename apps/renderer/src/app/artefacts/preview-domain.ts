import { InjectionToken } from '@angular/core';

/** The shell's trusted deployment configuration owns the wildcard preview domain. */
export const ARTEFACT_PREVIEW_DOMAIN = new InjectionToken<string>('Artefact preview domain', {
  providedIn: 'root', factory: () => 'invalid',
});
