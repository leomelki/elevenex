import { DOCUMENT } from '@angular/common';
import { DestroyRef, Injectable, inject, signal } from '@angular/core';

const storageKey = 'elevenex.leads.enabled';

/**
 * Device-local opt-in for Leads. It stays off by default until the feature
 * graduates (plan §10); the engine must also advertise `leads` before any lead
 * surface appears. Shared by every window through `storage` events.
 */
@Injectable({ providedIn: 'root' })
export class LeadsPreferenceService {
  private readonly window = inject(DOCUMENT).defaultView;
  private readonly value = signal(this.read());
  readonly enabled = this.value.asReadonly();
  readonly error = signal<string | null>(null);
  readonly options = [{ id: 'off', label: 'Off' }, { id: 'on', label: 'On' }] as const;

  constructor() {
    const update = (event: StorageEvent) => {
      if (event.key === storageKey || event.key === null) this.value.set(this.read());
    };
    this.window?.addEventListener('storage', update);
    inject(DestroyRef).onDestroy(() => this.window?.removeEventListener('storage', update));
  }

  set(choice: string): void {
    if (choice !== 'on' && choice !== 'off') return;
    try {
      if (!this.window) throw new Error('Storage unavailable.');
      this.window.localStorage.setItem(storageKey, choice);
      this.value.set(choice === 'on'); this.error.set(null);
    } catch { this.error.set('The Leads preference could not be saved on this device.'); }
  }

  private read(): boolean {
    try { return this.window?.localStorage.getItem(storageKey) === 'on'; }
    catch { return false; }
  }
}
