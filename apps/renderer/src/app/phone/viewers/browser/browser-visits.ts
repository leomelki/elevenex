import { Injectable } from '@angular/core';
import type { ViewerRoute } from '../../navigation/phone-route';
import type { ViewerSession } from '../viewer-session';
import type { BrowserLink } from './browser-link';

interface Opening {
  readonly scope: string;
  readonly link: BrowserLink | null;
  readonly deadline: ReturnType<typeof setTimeout>;
}

/** An explicit tab tap crosses two keyed Angular pages. Keep the existing browser viewer for
 * that transition only. A link from history, a tab restoration or a reconnect has no claim. */
@Injectable({ providedIn: 'root' })
export class BrowserVisits {
  private readonly openings = new WeakMap<ViewerRoute, Opening>();

  open(session: ViewerSession, tabId: string, link: BrowserLink | null): void {
    const { taskId, scopeId } = session.target;
    const route: ViewerRoute = { screen: 'browser', taskId, tabId };
    // A route may be interrupted before its deferred view mounts. Never leave a viewer parked.
    const deadline = setTimeout(() => {
      this.openings.delete(route);
      link?.close();
    }, 1500);
    this.openings.set(route, { scope: scopeId, link, deadline });
    session.hub.nav.open(route);
  }

  take(session: ViewerSession): { tabId: string; link: BrowserLink | null } | undefined {
    const route = session.hub.nav.route();
    if (route.screen !== 'browser' || !route.tabId) return undefined;
    const opening = this.openings.get(route);
    if (!opening) return undefined;
    clearTimeout(opening.deadline);
    this.openings.delete(route);
    if (opening.scope !== session.target.scopeId || session.hub.nav.motion() !== 'push' ||
        !session.current() || !session.visible()) {
      opening.link?.close();
      return undefined;
    }
    return { tabId: route.tabId, link: opening.link };
  }
}
