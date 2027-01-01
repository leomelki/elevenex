import { DOCUMENT } from '@angular/common';
import { DestroyRef, Injectable, InjectionToken, computed, inject, signal } from '@angular/core';
import type { SessionChatTarget } from '@elevenex/shared';
import { PhoneConnection } from '../host/phone-connection';
import { PhoneDevice } from '../host/phone-device';
import { parseRoute, phoneTabs, routePath, tabOf, type PhoneRoute, type PhoneTab, type ThreadRoute } from './phone-route';

export const PHONE_BASE = new InjectionToken<string>('Phone history mount', { providedIn: 'root', factory: () => '' });
export type Travel = 'still' | 'push' | 'back' | 'tab';
export interface PagePosition {
  readonly top: number;
  readonly focus?: string;
  readonly bottom?: boolean;
  readonly range?: readonly [number, number];
}
type Stacks = Record<PhoneTab, PhoneRoute[]>;
const stackDepth = 12;
const recentLimit = 12;

function restoreStack(value: unknown, tab: PhoneTab): PhoneRoute[] {
  const initial: PhoneRoute[] = [{ screen: tab }];
  if (!Array.isArray(value) || !value.length || value.length > stackDepth) return initial;
  const routes = value.map(parseRoute);
  if (routes[0]?.screen !== tab || !routes.every(route => !!route && tabOf(route) === tab)) return initial;
  return routes.filter(route => route !== null);
}

/** A visit saves only the current tab's stack. Back must not roll the other three back in time. */
@Injectable()
export class PhoneNavigation {
  private readonly window = inject(DOCUMENT).defaultView!;
  private readonly connection = inject(PhoneConnection);
  private readonly base = this.connection.connect ? '/phone' : inject(PHONE_BASE);
  private readonly device = inject(PhoneDevice);
  private readonly machineId = this.connection.machine()!.machineId;
  private readonly history = this.window.history;
  private readonly stacks: Stacks = {
    desk: [{ screen: 'desk' }], threads: [{ screen: 'threads' }], projects: [{ screen: 'projects' }], tools: [{ screen: 'tools' }],
  };
  private readonly positions = new Map<string, PagePosition>();
  private readonly place = signal<{ route: PhoneRoute; motion: Travel }>({ route: { screen: 'desk' }, motion: 'still' });
  readonly route = computed(() => this.place().route);
  readonly key = computed(() => routePath(this.route()));
  readonly tab = computed(() => tabOf(this.route()));
  readonly motion = computed(() => this.place().motion);
  readonly canGoBack = computed(() => {
    const route = this.route();
    return this.stacks[tabOf(route)].length > 1 || !!this.parent;
  });
  readonly recent = signal<readonly PhoneRoute[]>([]);
  readonly invalidLink = signal(false);
  private parent?: string;
  private sequence = 0;
  private writing?: ReturnType<typeof setTimeout>;
  private active = true;

  constructor() {
    const saved = this.device.readNavigation();
    let tab: PhoneTab = 'desk';
    if (saved && typeof saved === 'object') {
      if ('tab' in saved) tab = phoneTabs.find(item => item.id === saved.tab)?.id ?? tab;
      if ('stacks' in saved && saved.stacks && typeof saved.stacks === 'object') {
        for (const { id } of phoneTabs) this.stacks[id] = restoreStack(Reflect.get(saved.stacks, id), id);
      }
      if ('recent' in saved && Array.isArray(saved.recent)) {
        this.recent.set(saved.recent.slice(0, recentLimit).map(parseRoute).filter(route => route !== null));
      }
      if ('positions' in saved && Array.isArray(saved.positions)) {
        for (const entry of saved.positions.slice(-48)) {
          if (!Array.isArray(entry) || !parseRoute(entry[0])) continue;
          const [key, top, focus, bottom, start, end] = entry;
          if (typeof top === 'number' && top >= 0 && top < 1e8) this.positions.set(key, {
            top, focus: typeof focus === 'string' && focus.length < 200 ? focus : undefined, bottom: bottom === true,
            range: Number.isSafeInteger(start) && Number.isSafeInteger(end) && start >= 0 && start <= end && end <= 256_000
              ? [start, end] : undefined,
          });
        }
      }
    }
    const previousRestoration = this.history.scrollRestoration;
    this.history.scrollRestoration = 'manual';
    const restore = (still: boolean) => {
      const location = this.window.location;
      // Connect has a single document URL. On launch the native snapshot wins.
      // Subsequent same-document Back/Forward visits carry their path in state.
      const item = this.connection.connect && still ? null : this.history.state?.phone;
      const path = this.connection.connect ? item?.path ?? '/' : location.pathname.slice(this.base.length);
      const link = path + location.search;
      const foreign = item && item.machine !== this.machineId;
      const destination = foreign || !path || path === '/' ? this.stacks[tab].at(-1)! : parseRoute(link);
      this.invalidLink.set(!foreign && !destination);
      const route = destination ?? { screen: 'desk' };
      const target = tabOf(route);
      const visit = !foreign && item?.path === routePath(route) && Number.isSafeInteger(item?.sequence) ? item : null;
      const previous = this.sequence;
      this.sequence = visit?.sequence ?? 0;
      this.parent = visit && parseRoute(visit.parent) ? visit.parent : undefined;
      if (visit) this.stacks[target] = restoreStack(visit.stack, target);
      if (routePath(this.stacks[target].at(-1)!) !== routePath(route)) this.push(route);
      const motion = still ? 'still' : target !== this.tab() ? 'tab' : this.sequence > previous ? 'push' : 'back';
      this.place.set({ route, motion });
      this.record(route);
      this.persist();
    };
    restore(true);
    this.write(true);
    const pop = () => {
      if (this.base && !this.window.location.pathname.startsWith(this.base + '/')) return;
      restore(false);
    };
    const persist = () => { void this.flush(); };
    this.window.addEventListener('popstate', pop);
    this.window.addEventListener('pagehide', persist);
    this.window.document.addEventListener('visibilitychange', persist);
    inject(DestroyRef).onDestroy(() => {
      this.window.removeEventListener('popstate', pop);
      this.window.removeEventListener('pagehide', persist);
      this.window.document.removeEventListener('visibilitychange', persist);
      this.history.scrollRestoration = previousRestoration;
      this.persist();
      this.active = false;
    });
  }

  select(tab: PhoneTab): void {
    const reselected = tab === this.tab();
    if (reselected) this.stacks[tab].splice(1);
    const route = this.stacks[tab].at(-1)!;
    this.visit(route, reselected ? 'back' : 'tab');
  }

  thread(target: SessionChatTarget, origin: 'threads' | 'desk' = 'threads'): void {
    this.open({ screen: 'thread', taskId: target.taskId, sessionId: target.sessionId, ...(origin === 'desk' ? { desk: true } : {}) });
  }

  /** Change the working task deliberately. Previously opened tools keep their exact targets in Recents. */
  tools(taskId: number): void {
    this.open({ screen: 'tools', taskId });
  }

  open(route: PhoneRoute): void {
    if (!this.active || !parseRoute(routePath(route))) return;
    if (routePath(route) === this.key()) return;
    this.push(route);
    this.visit(route, 'push', this.key());
  }

  back(): void {
    if (!this.active) return;
    if (this.parent) {
      this.history.back();
      return;
    }
    const stack = this.stacks[this.tab()];
    if (stack.length === 1) return;
    stack.pop();
    this.visit(stack.at(-1)!, 'back', undefined, true);
  }

  lastThread(taskId: number): ThreadRoute | undefined {
    const matches = (route: PhoneRoute): route is ThreadRoute => route.screen === 'thread' && route.taskId === taskId;
    // A long run of file visits can evict a still-selected thread from Recents.
    return this.recent().find(matches) ?? [...this.stacks.desk, ...this.stacks.threads].reverse().find(matches);
  }

  position(path: string): PagePosition | undefined { return this.positions.get(path); }

  async flush(): Promise<boolean> {
    this.persist();
    return this.connection.device?.flush() ?? true;
  }

  /** After a confirmed revocation a new pairing starts at this machine's home. */
  forget(): boolean {
    this.active = false;
    clearTimeout(this.writing);
    const removed = this.device.erase();
    if (this.history.state?.phone?.machine === this.machineId) {
      const state = { ...this.history.state };
      delete state.phone;
      this.history.replaceState(state, '', this.base + '/');
    }
    return removed;
  }

  remember(path: string, position: PagePosition): void {
    if (!this.active) return;
    this.positions.delete(path);
    this.positions.set(path, position);
    if (this.positions.size > 48) this.positions.delete(this.positions.keys().next().value!);
    if (!this.writing) this.writing = setTimeout(() => this.persist(), 300);
  }

  private push(route: PhoneRoute): void {
    const tab = tabOf(route);
    if ((tab === 'tools' || route.screen === 'thread' && !route.desk) && 'taskId' in route && route.taskId &&
        route.taskId !== this.workingTask()) {
      this.stacks.tools = [{ screen: 'tools', taskId: route.taskId }];
    }
    const stack = this.stacks[tab];
    if (tab === route.screen) {
      this.stacks[tab] = [route];
      return;
    }
    const index = stack.findIndex(place => routePath(place) === routePath(route));
    if (index >= 0) stack.splice(index);
    stack.push(route);
    if (stack.length > stackDepth) stack.splice(1, 1);
  }

  private workingTask(): number | undefined {
    const root = this.stacks.tools[0];
    return root?.screen === 'tools' ? root.taskId : undefined;
  }

  private visit(route: PhoneRoute, motion: Travel, parent?: string, replace = false): void {
    if (!this.active || this.key() === routePath(route)) return;
    this.invalidLink.set(false);
    this.parent = parent;
    if (!replace) this.sequence++;
    this.place.set({ route, motion });
    this.record(route);
    this.write(replace);
    this.persist();
  }

  private record(route: PhoneRoute): void {
    if (route.screen === 'thread' || tabOf(route) === 'tools' && route.screen !== 'switch' && route.screen !== 'tools') {
      this.recent.update(list => [route, ...list.filter(item => routePath(item) !== routePath(route))].slice(0, recentLimit));
    }
  }

  private write(replace: boolean): void {
    const path = this.key();
    const phone = { machine: this.machineId, path, parent: this.parent, sequence: this.sequence, stack: this.stacks[this.tab()].map(routePath) };
    // Preserve Angular's own history metadata for the surrounding lazy route.
    const state = { ...this.history.state, phone };
    const url = this.connection.connect ? '/phone/' : this.base + path;
    if (replace) this.history.replaceState(state, '', url);
    else this.history.pushState(state, '', url);
  }

  private persist(): void {
    clearTimeout(this.writing);
    this.writing = undefined;
    if (!this.active || this.connection.connect && this.connection.phase() === 'ended') return;
    this.device.saveNavigation({
      tab: this.tab(), recent: this.recent().map(routePath),
      stacks: Object.fromEntries(phoneTabs.map(({ id }) => [id, this.stacks[id].map(routePath)])),
      positions: [...this.positions].map(([key, { top, focus, bottom, range }]) => [key, top, focus, bottom, ...(range ?? [])]),
    });
  }
}
