import { signal } from '@angular/core';
import { id, list } from '../../backend/http/workspace-values';
import { ConnectDevice } from './connect-device';

export interface ThreadPin {
  readonly projectId: number;
  readonly taskId: number;
  readonly sessionId: number;
}

export const pinLimit = 8;

function decode(raw: string | null): readonly ThreadPin[] {
  if (raw === null) return [];
  if (raw.length > 512) throw Error();
  const seen = new Set<number>();
  return list(JSON.parse(raw), pinLimit, value => {
    const [projectId, taskId, sessionId] = list(value, 3, id);
    if (!projectId || !taskId || !sessionId || seen.has(sessionId)) throw Error();
    seen.add(sessionId);
    return { projectId, taskId, sessionId };
  });
}

/** A single small record, separate from drafts and from frequently rewritten navigation. */
export class PhonePins {
  private readonly entries = signal<readonly ThreadPin[]>([]);
  readonly items = this.entries.asReadonly();
  readonly error = signal('');
  private previous: string | null = null;
  private erased = false;

  constructor(private readonly storage: () => Storage | ConnectDevice, private readonly key: string) {
    try {
      const raw = this.storage().getItem(key);
      this.entries.set(decode(raw));
      this.previous = raw;
    } catch { this.error.set('Can’t read pins on this phone.'); }
  }

  add(pin: ThreadPin): boolean {
    const pins = this.items();
    if (pins.some(item => item.sessionId === pin.sessionId) || pins.length >= pinLimit) return false;
    return this.save([...pins, pin]);
  }

  remove(pin: ThreadPin): boolean {
    if (!this.items().includes(pin)) return false;
    return this.save(this.items().filter(item => item !== pin));
  }

  moveUp(pin: ThreadPin): boolean {
    const pins = [...this.items()], index = pins.indexOf(pin);
    if (index < 1) return false;
    pins.splice(index, 1);
    pins.splice(index - 1, 0, pin);
    return this.save(pins);
  }

  private save(pins: readonly ThreadPin[]): boolean {
    if (this.erased) return false;
    try {
      const store = this.storage(), current = store.getItem(this.key);
      if (current !== this.previous) {
        this.entries.set(decode(current));
        this.previous = current;
        this.error.set('Pins changed in another window. Check them and try again.');
        return false;
      }
      const raw = JSON.stringify(pins.map(pin => [pin.projectId, pin.taskId, pin.sessionId]));
      const next = decode(raw);
      if (store instanceof ConnectDevice) store.setPreference(this.key, raw);
      else store.setItem(this.key, raw);
      this.previous = raw;
      this.entries.set(next);
      this.error.set('');
      return true;
    } catch {
      this.error.set('Couldn’t save pins on this phone. Check storage and try again.');
      return false;
    }
  }

  erase(): void {
    this.erased = true;
    this.entries.set([]);
    const store = this.storage();
    if (store instanceof ConnectDevice) store.setItem(this.key, '[]');
    else store.removeItem(this.key);
  }
}
