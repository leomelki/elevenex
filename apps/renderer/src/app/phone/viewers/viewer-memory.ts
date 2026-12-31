import { Injectable } from '@angular/core';
import type { PhoneWorkspace } from '../phone-workspace';

/** Local presentation and unsent writing only. Never retain a socket, a lease or input authority. */
export interface ViewerPlace {
  address?: string;
  draft?: string;
  range?: readonly [number, number];
  output?: boolean;
  pausedOutput?: { after: number; until: number; top: number; clipped: boolean };
  unconfirmed?: boolean;
  page?: number;
  previous?: readonly (number | undefined)[];
  collapsed?: readonly string[];
  part?: string | null;
  source?: boolean;
  zoom?: number;
}

/** The shell remounts a tool on return. A new pairing owns a different workspace, even on the same machine. */
@Injectable({ providedIn: 'root' })
export class ViewerMemory {
  private readonly places = new WeakMap<PhoneWorkspace, Map<string, ViewerPlace>>();

  visit(hub: PhoneWorkspace, key = hub.nav.key()): ViewerPlace {
    const saved = this.places.get(hub) ?? new Map<string, ViewerPlace>();
    this.places.set(hub, saved);
    const place = saved.get(key) ?? {};
    saved.delete(key);
    saved.set(key, place);
    if (saved.size > 48) saved.delete(saved.keys().next().value!);
    return place;
  }
}
