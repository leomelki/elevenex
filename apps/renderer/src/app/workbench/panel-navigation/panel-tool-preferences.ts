import { DOCUMENT } from '@angular/common';
import { DestroyRef, Injectable, computed, inject, signal } from '@angular/core';
import { PANEL_TOOLS, type PanelTool, type PanelToolItem } from './panel-navigation.models';

const storageKey = 'elevenex.panel.tools.v1';
const defaultOrder = PANEL_TOOLS.map(tool => tool.id);
interface Arrangement { readonly order: readonly PanelTool[]; readonly hidden: readonly PanelTool[] }
const defaults: Arrangement = { order: defaultOrder, hidden: [] };

function knownIds(value: unknown): PanelTool[] {
  if (!Array.isArray(value)) return [];
  return [...new Set(value.filter((id): id is PanelTool => defaultOrder.some(known => known === id)))];
}

/** Navigation preferences are shared by this device's windows. Capability decisions stay with the workspace. */
@Injectable({ providedIn: 'root' })
export class PanelToolPreferences {
  private readonly window = inject(DOCUMENT).defaultView;
  private readonly value = signal(this.read());
  readonly catalog = computed(() => this.value().order.map(id => PANEL_TOOLS.find(item => item.id === id)!));
  readonly isDefault = computed(() => !this.value().hidden.length && this.value().order.every((id, i) => id === defaultOrder[i]));
  readonly error = signal('');

  constructor() {
    const changed = (event: StorageEvent) => {
      if (event.key === storageKey || event.key === null) {
        this.value.set(this.read());
        this.error.set('');
      }
    };
    this.window?.addEventListener('storage', changed);
    inject(DestroyRef).onDestroy(() => this.window?.removeEventListener('storage', changed));
  }

  /** Order and visibility apply only to tools the current engine and context actually offer. */
  arrange(available: readonly PanelToolItem[]): readonly PanelToolItem[] {
    const preference = this.value();
    return preference.order.filter(id => !preference.hidden.includes(id))
      .map(id => available.find(tool => tool.id === id)).filter(tool => tool !== undefined);
  }

  shown(id: PanelTool): boolean { return !this.value().hidden.includes(id); }

  setShown(id: PanelTool, shown: boolean): void {
    if (this.shown(id) === shown) return;
    const preference = this.value();
    const hidden = preference.hidden.filter(tool => tool !== id);
    if (!shown) hidden.push(id);
    this.save({ ...preference, hidden });
  }

  move(id: PanelTool, to: number): void {
    const preference = this.value();
    const from = preference.order.indexOf(id);
    if (from < 0 || !Number.isInteger(to) || to < 0 || to >= preference.order.length || to === from) return;
    const order = [...preference.order];
    order.splice(from, 1);
    order.splice(to, 0, id);
    this.save({ ...preference, order });
  }

  reset(): void { this.save(defaults); }

  private save(preference: Arrangement): void {
    this.value.set(preference);
    try {
      if (!this.window) throw new Error('Storage unavailable');
      if (this.isDefault()) this.window.localStorage.removeItem(storageKey);
      else this.window.localStorage.setItem(storageKey, JSON.stringify(preference));
      this.error.set('');
    } catch { this.error.set('Applied in this window. Device storage is unavailable.'); }
  }

  private read(): Arrangement {
    try {
      const raw = this.window?.localStorage.getItem(storageKey);
      if (!raw || raw.length > 4096) return defaults;
      const data: unknown = JSON.parse(raw);
      if (!data || typeof data !== 'object') return defaults;
      const order = knownIds('order' in data ? data.order : undefined);
      return { order: [...order, ...defaultOrder.filter(id => !order.includes(id))], hidden: knownIds('hidden' in data ? data.hidden : undefined) };
    } catch { return defaults; }
  }
}
