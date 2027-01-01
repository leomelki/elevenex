import { ChangeDetectionStrategy, Component, computed, inject, input, linkedSignal, signal } from '@angular/core';
import type { TaskBrowserCommand, TaskBrowserWorkflow } from '@elevenex/shared';
import { ButtonComponent, IconComponent, StatusGlyphComponent } from '../../../ui';
import type { ViewerRoute } from '../../navigation/phone-route';
import { ViewerMemory } from '../viewer-memory';
import { ViewerSession } from '../viewer-session';
import { BrowserSession } from './browser-session';
import { BrowserSurfaceComponent } from './browser-surface.component';
import { UploadComponent } from './upload.component';
import { DownloadComponent } from './download.component';
import { browserAddress, type BrowserTab } from './browser-wire';

interface Confirmation {
  readonly tab: BrowserTab;
  readonly command: TaskBrowserCommand;
  readonly title: string;
  readonly effect: string;
  readonly action: string;
}

@Component({
  selector: 'ex-phone-browser',
  host: { '[class.selecting]': '!!browser.selecting()' },
  providers: [ViewerSession, BrowserSession],
  imports: [BrowserSurfaceComponent, IconComponent, ButtonComponent, StatusGlyphComponent, UploadComponent, DownloadComponent],
  templateUrl: './browser.component.html',
  styleUrl: './browser.component.css',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class BrowserComponent {
  readonly route = input.required<Extract<ViewerRoute, { screen: 'browser' }>>();
  protected readonly browser = inject(BrowserSession);
  private readonly hub = this.browser.session.hub;
  private readonly memory = inject(ViewerMemory);
  protected readonly linked = computed(() => {
    const id = this.route().tabId;
    return id ? this.browser.state()?.tabs.find(tab => tab.id === id) : undefined;
  });
  protected readonly requests = computed(() => this.browser.state()?.requests.filter(request => request.tabId === this.browser.tab()?.id) ?? []);
  protected readonly more = linkedSignal({ source: this.browser.link, computation: () => false });
  protected readonly busy = computed(() => this.browser.connecting() || this.browser.busy() || this.browser.reading());
  protected readonly pending = linkedSignal({ source: this.browser.link, computation: (): Confirmation | null => null });
  protected readonly confirmation = computed(() => {
    const pending = this.pending(), state = this.browser.state();
    if (!pending || !this.browser.matches(pending.tab) || !state) return null;
    if (pending.command.kind !== 'takeover' && state.active !== pending.tab.id) return null;
    if (pending.command.kind === 'handoff' && (state.requests.length || this.receiver()?.id !== pending.command.sessionId)) return null;
    return pending;
  });
  private readonly edits = signal(0);
  protected readonly address = computed(() => {
    this.edits();
    const tab = this.browser.tab();
    return tab ? this.place(tab).address ?? tab.url : '';
  });
  protected readonly receiver = computed(() => {
    const task = this.route().taskId;
    const known = this.hub.store.conversations().get(task)?.rows.filter(item => item.taskId === task && !item.archivedAt) ?? [];
    const id = this.browser.tab()?.agentSessionId ?? this.hub.nav.lastThread(task)?.sessionId ??
      (known.length === 1 ? known[0]?.id : undefined);
    if (!id) return null;
    const name = known.find(item => item.id === id)?.name;
    return { id, label: name ? '“' + name + '” (#' + id + ')' : 'conversation #' + id };
  });

  private place(tab: BrowserTab) {
    return this.memory.visit(this.hub, 'browser/' + this.route().taskId + '/' + tab.id);
  }

  protected edit(tab: BrowserTab, text?: string): void {
    this.place(tab).address = text;
    this.edits.update(n => n + 1);
    this.browser.problem.set('');
  }

  protected async navigate(tab: BrowserTab, value: string): Promise<void> {
    if (this.busy() || tab.driver !== 'you' || !this.browser.matches(tab)) return;
    const url = browserAddress(value);
    if (!url) {
      this.browser.problem.set('Enter an HTTP or HTTPS address without spaces or sign-in details.');
      return;
    }
    const before = this.place(tab).address;
    if (await this.browser.command({ kind: 'navigate', tabId: tab.id, url }, tab) && this.place(tab).address === before) this.edit(tab);
  }

  protected showTabs(): void {
    this.more.set(false);
    this.pending.set(null);
    this.browser.tabs();
  }

  protected history(tab: BrowserTab, kind: 'back' | 'forward' | 'reload'): void {
    if (tab.driver !== 'you' || this.busy()) return;
    this.edit(tab);
    void this.browser.command({ kind, tabId: tab.id }, tab);
  }

  protected ask(tab: BrowserTab, action: 'close' | 'takeover' | 'handoff' | 'recover'): void {
    const tabId = tab.id;
    if (!this.browser.matches(tab) || this.busy()) return;
    if (action === 'close') {
      this.pending.set({ tab, title: 'Close this tab?', effect: 'The page will close for everyone in this task. Unsaved changes may be lost.',
        action: 'Close tab', command: { kind: 'close', tabId } });
    } else if (action === 'recover') {
      this.pending.set({ tab, title: 'Force reload?', effect: 'The page will restart. Unsaved changes will be lost.',
        action: 'Force reload', command: { kind: 'recover', tabId } });
    } else if (action === 'takeover') {
      this.pending.set({ tab, title: 'Take control?', effect: 'This pauses agent access to the page and its linked tabs until you allow it again.',
        action: 'Take control', command: { kind: 'takeover', tabId } });
    } else {
      const receiver = this.receiver();
      // The host can resolve a related tab's pending request implicitly on handoff.
      if (receiver && !this.browser.state()?.requests.length) this.pending.set({ tab, title: 'Allow agent access?',
        effect: 'The agent in ' + receiver.label + ' can see and control this page and its linked tabs.',
        action: 'Allow agent', command: { kind: 'handoff', tabId, sessionId: receiver.id } });
    }
  }

  protected confirm(): void {
    const pending = this.confirmation();
    if (!pending) return;
    this.cancel();
    void this.browser.command(pending.command, pending.tab);
  }

  protected cancel(): void {
    this.pending.set(null);
    this.more.set(false);
  }

  protected respond(tab: BrowserTab, workflow: TaskBrowserWorkflow, accept: boolean, text = ''): void {
    if (!this.browser.matches(tab) || !this.browser.tab()?.workflows?.some(item => item.id === workflow.id)) return;
    const tabId = tab.id, requestId = workflow.id;
    void this.browser.command(workflow.kind === 'dialog'
      ? { kind: 'dialog-response', tabId, requestId, accept, text }
      : { kind: 'cancel-workflow', tabId, requestId }, tab);
  }

  protected answer(tab: BrowserTab, requestId: string, done: boolean): void {
    const request = this.requests().find(item => item.id === requestId && item.tabId === tab.id);
    if (!request || done && request.kind !== 'action') return;
    void this.browser.command({ kind: done ? 'agent-request-complete' : 'agent-request-cancel', requestId }, tab);
  }
}
