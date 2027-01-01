import { DestroyRef, Injectable, computed, effect, inject, signal, untracked } from '@angular/core';
import type { TaskBrowserCommand } from '@elevenex/shared';
import { ViewerSession } from '../viewer-session';
import type { Interruption } from '../viewer-socket';
import { BrowserLink, type BrowserEvents } from './browser-link';
import { BrowserVisits } from './browser-visits';
import { browserState, type BrowserState, type BrowserTab } from './browser-wire';
import type { BrowserDisplay } from './browser-display';

const notices: Record<Interruption, string> = {
  taken: 'Another viewer took over. Open a tab here only when you want to take it back.',
  lost: 'The browser disconnected. Check the tabs before continuing.',
  busy: 'The connection fell behind. Check the page before trying more input.',
  invalid: 'The browser sent an unreadable update. Check your connection and refresh.',
  timeout: 'The browser stopped responding. Check the page before continuing.',
  paused: 'Viewing paused. Open a tab to reconnect.',
};

@Injectable()
export class BrowserSession {
  readonly session = inject(ViewerSession);
  readonly state = signal<BrowserState | null>(null);
  readonly link = signal<BrowserLink | null>(null);
  readonly reading = signal(false);
  readonly connecting = signal(false);
  readonly busy = signal(false);
  readonly problem = signal('');
  readonly notice = signal('');
  // The download view is recreated on generation changes. Its interruption
  // survives reinspection, independently of other browser notices.
  readonly saveInterrupted = signal(false);
  readonly selected = signal<string | null>(null);
  readonly selecting = signal<BrowserTab | null>(null);
  readonly tab = computed(() => this.state()?.tabs.find(tab => tab.id === this.selected()));
  readonly upload = computed(() => {
    const state = this.state(), tab = this.tab(), request = tab?.workflows?.[0];
    if (!state?.phoneChooser || !tab || state.active !== tab.id || tab.driver !== 'you' ||
        request?.kind !== 'upload' || !tab.url || !this.link()) return null;
    return { tab, request };
  });
  readonly uploadEpoch = signal(0);
  private readonly chosenDownload = signal<string | null>(null);
  readonly download = computed(() => {
    const state = this.state(), tab = this.tab(), first = tab?.workflows?.[0];
    if (!tab || state?.active !== tab.id || tab.driver !== 'you' || first?.kind !== 'download' || !this.link()) return null;
    const selected = tab.workflows?.find(w => w.id === this.chosenDownload());
    const request = selected?.kind === 'download' ? selected : first;
    return { tab, request, supported: state.phoneDownload && this.session.hub.connection.canSave(), picking: state.picking };
  });
  readonly downloadEpoch = signal(0);
  readonly otherDownload = computed(() => this.tab()?.workflows?.find(w => w.kind === 'download' && w.id !== this.download()?.request.id));

  // A new workflow can mount under native Files. Run its initial check once
  // in the panel's injection context, never replay it on later returns.
  onPanelVisible(prepare: () => void): void {
    let started = false;
    effect(() => {
      if (started || !this.session.visible() || document.hidden) return;
      started = true;
      untracked(prepare);
    });
  }

  switchDownload(): void {
    const next = this.otherDownload();
    if (!next || !this.session.current() || !this.session.visible()) return;
    this.chosenDownload.set(next.id);
    this.downloadEpoch.update(n => n + 1);
  }
  submitting?: { readonly tab: BrowserTab; readonly requestId: string };
  private opening?: AbortController;
  private readonly visits = inject(BrowserVisits);
  private intent?: { tabId: string | null };
  private display?: BrowserDisplay;

  constructor() {
    const visit = this.visits.take(this.session);
    if (visit) this.connect(visit.tabId, visit.link);
    else void this.refresh();
    inject(DestroyRef).onDestroy(() => this.close());
  }

  async refresh(): Promise<void> {
    if (this.reading() || !this.session.current()) return;
    this.problem.set('');
    const link = this.link();
    this.reading.set(true);
    if (link) {
      try { await link.read(); }
      catch { if (this.link() === link) this.problem.set('Couldn’t refresh the tabs.'); }
      finally { if (this.link() === link) this.reading.set(false); }
      return;
    }
    const controller = this.opening = new AbortController();
    const reply = await this.session.read({ kind: 'browser' }, value => browserState(value, this.session.target),
      controller.signal, 6 * 1024 * 1024);
    if (controller.signal.aborted || !this.session.current()) return;
    this.opening = undefined;
    this.reading.set(false);
    if (reply.ok) this.state.set(reply.value);
    else this.problem.set(reply.error.message);
  }

  /** GET is passive. Even the first WSS replaces another viewer, so only a user action can get here. */
  open(tabId: string | null): void {
    if (!this.session.current() || this.busy() || this.connecting() || !this.session.visible()) return;
    if (tabId && !this.state()?.tabs.some(tab => tab.id === tabId)) { this.problem.set('That tab was closed.'); return; }
    const route = this.session.hub.nav.route();
    if (tabId && route.screen === 'browser' && route.tabId !== tabId) {
      this.visit(tabId);
      return;
    }
    this.notice.set('');
    this.saveInterrupted.set(false);
    this.problem.set('');
    if (this.link()) { void this.select(tabId); return; }
    this.connect(tabId);
  }

  private visit(tabId: string): void {
    const route = this.session.hub.nav.route();
    if (route.screen === 'browser' && route.tabId === tabId) { this.selected.set(tabId); return; }
    const link = this.link();
    this.tabs();
    link?.retireRequests();
    this.link.set(null);
    this.visits.open(this.session, tabId, link);
  }

  private connect(tabId: string | null, existing: BrowserLink | null = null): void {
    this.opening?.abort();
    this.reading.set(false);
    this.intent = { tabId };
    this.connecting.set(true);
    const events: BrowserEvents = {
      state: state => this.update(state),
      picture: frame => void this.display?.picture(frame),
      ended: subscription => this.display?.fallback(subscription),
      interrupted: reason => this.close(reason),
    };
    if (existing) {
      this.link.set(existing);
      if (!existing.transfer(this.session, events)) { this.close('lost'); return; }
      // Re-read the current state on this lease. No input or pending command crosses the route.
      void existing.read().catch(() => { if (this.link() === existing) this.close('lost'); });
    } else {
      try { this.link.set(new BrowserLink(this.session, events)); }
      catch { this.close('lost'); }
    }
  }

  private update(state: BrowserState): void {
    if (!this.session.current()) return;
    const intent = this.intent;
    // Revisions belong to the connected host. A freshly restarted host may start below /initial.
    if (!intent && state.revision < (this.state()?.revision ?? 0)) return;
    const before = this.upload(), picking = this.state()?.picking, download = this.download();
    this.state.set(state);
    // Retire even transient changes that occur between two Angular renders.
    const after = this.upload();
    const next = this.download();
    if (download && (!next || next.request.id !== download.request.id || next.request.name !== download.request.name ||
        next.request.status !== download.request.status || next.supported !== download.supported || next.picking !== download.picking ||
        next.tab.id !== download.tab.id || next.tab.url !== download.tab.url || next.tab.generation !== download.tab.generation ||
        next.tab.ready !== download.tab.ready || next.tab.loading !== download.tab.loading || next.tab.error !== download.tab.error ||
        next.tab.agentSessionId !== download.tab.agentSessionId || next.tab.waiting !== download.tab.waiting ||
        next.tab.displayEpoch !== download.tab.displayEpoch)) this.downloadEpoch.update(n => n + 1);
    const pending = this.submitting;
    if (pending && (!this.matches(pending.tab) || state.active !== pending.tab.id || state.picking || !state.phoneChooser ||
        !this.tab()?.ready || this.tab()?.loading || this.tab()?.workflows?.some(item => item.id !== pending.requestId))) {
      this.submitting = undefined;
    }
    if (before && (!after || before.request.id !== after.request.id || before.request.multiple !== after.request.multiple ||
        before.tab.id !== after.tab.id || before.tab.url !== after.tab.url || before.tab.generation !== after.tab.generation ||
        before.tab.displayEpoch !== after.tab.displayEpoch || before.tab.ready !== after.tab.ready ||
        before.tab.loading !== after.tab.loading || before.tab.error !== after.tab.error || before.tab.waiting !== after.tab.waiting ||
        before.tab.agentSessionId !== after.tab.agentSessionId || state.picking !== picking ||
        after.tab.workflows?.length !== before.tab.workflows?.length)) this.uploadEpoch.update(n => n + 1);
    const selecting = this.selecting();
    if (selecting && !this.canSelect(selecting)) this.selecting.set(null);
    if (intent) {
      this.intent = undefined;
      this.connecting.set(false);
      void this.select(intent.tabId);
    } else if (this.selected() && !this.tab()) {
      this.tabs();
      this.notice.set('That tab was closed.');
    }
  }

  private async select(tabId: string | null): Promise<void> {
    if (!tabId) {
      const previous = new Set(this.state()?.tabs.map(tab => tab.id));
      const result = await this.command({ kind: 'new-tab' });
      if (!result) return;
      if (!result.active || previous.has(result.active) || !this.state()?.tabs.some(tab => tab.id === result.active)) {
        this.notice.set('Check the tab list to find the new page.');
        return;
      }
      this.visit(result.active);
      return;
    }
    const state = this.state(), tab = state?.tabs.find(item => item.id === tabId);
    if (!tab) { this.notice.set('That tab was closed.'); return; }
    // Selecting an agent tab can resize its viewport and revoke its driver. Keep it passive.
    if (tab.driver === 'you' && state?.active !== tab.id && !await this.command({ kind: 'select', tabId })) return;
    if (this.link() && this.state()?.tabs.some(item => item.id === tabId)) this.selected.set(tabId);
  }

  matches(tab: BrowserTab): boolean {
    const current = this.tab();
    return !!this.link() && this.session.current() && this.session.visible() && current?.id === tab.id &&
      current.generation === tab.generation && current.driver === tab.driver && current.displayEpoch === tab.displayEpoch &&
      current.url === tab.url && current.agentSessionId === tab.agentSessionId && current.waiting === tab.waiting;
  }

  canSelect(tab: BrowserTab): boolean {
    const state = this.state(), current = this.tab();
    return this.matches(tab) && state?.active === tab.id && tab.driver === 'you' && !!current?.ready &&
      !current.loading && !current.error && !current.workflows?.length && !state.picking &&
      !state.requests.length && !this.busy() && this.session.hub.task()?.state === 'ready';
  }

  async command(command: TaskBrowserCommand, owner?: BrowserTab): Promise<BrowserState | null> {
    const link = this.link();
    if (!link || this.busy() || this.connecting() || !this.session.current() || !this.session.visible()) return null;
    if (owner && (!this.matches(owner) || 'tabId' in command && owner.id !== command.tabId ||
        owner.driver === 'agent' && command.kind !== 'takeover')) return null;
    this.busy.set(true);
    this.problem.set('');
    this.notice.set('');
    this.saveInterrupted.set(false);
    try {
      const result = await link.command(command);
      if (this.link() !== link || !this.session.current()) return null;
      if (command.kind === 'takeover' && this.state()?.active !== command.tabId && this.tab()?.driver === 'you') {
        await link.command({ kind: 'select', tabId: command.tabId });
      }
      return this.link() === link && this.session.current() ? result : null;
    } catch {
      if (this.link() === link && this.session.current()) {
        this.problem.set('The browser couldn’t confirm that action. Check the page before trying again.');
        void this.refresh();
      }
      return null;
    } finally { if (this.link() === link) this.busy.set(false); }
  }

  present(display: BrowserDisplay | undefined): void {
    this.display?.close();
    this.display = display;
  }

  tabs(): void {
    this.selecting.set(null);
    this.selected.set(null);
    this.present(undefined);
  }

  close(reason?: Interruption): void {
    const uncertain = this.busy(), connecting = this.connecting();
    this.submitting = undefined;
    this.intent = undefined;
    this.opening?.abort();
    this.tabs();
    this.link()?.close();
    this.link.set(null);
    this.connecting.set(false);
    this.busy.set(false);
    this.reading.set(false);
    if (reason || uncertain) this.notice.set((reason ? notices[reason] : '') +
      (uncertain ? ' The last action might have completed. Refresh to check.' : ''));
    if ((reason || connecting) && !this.state() && this.session.current()) void this.refresh();
  }
}
