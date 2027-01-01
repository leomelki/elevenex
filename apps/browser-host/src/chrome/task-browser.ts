import { WorkflowBudget } from './workflows.js';
import type { BrowserContext, Page } from 'patchright-core';
import { BrowserStartError } from './start-error.js';
import { BrowserAgentEngine, BrowserInteractionController, RelatedBrowserTabs } from '@elevenex/browser-agent';
import { BrowserNetwork } from './network.js';
import { browserLoopbackHost } from '@elevenex/browser-network';
import type { SavedTabs } from './persistence.js';
import type {
  BrowserCodeResult,
  BrowserHumanRequest,
  TaskBrowserCommand,
  TaskBrowserState,
} from '@elevenex/shared';
import type { ViewerInput } from './validation.js';
import { BrowserTab } from './tab.js';
import type { BrowserProfiles } from './profiles.js';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { WebAuthnRelay } from './webauthn.js';
import { InputLane } from './input-lane.js';

/** The task owns browser execution. A viewer owns only presentation and human input. */
export class TaskBrowser {
  private readonly relatedTabs = new RelatedBrowserTabs();
  private controlUpdating = false;
  private synchronizeControls(): void {
    if (this.controlUpdating || this.disposed) return;
    this.controlUpdating = true;
    try {
      for (const tab of this.tabs.values())
        if (tab.driver !== 'agent')
          for (const id of this.relatedTabs.members(tab.id)) {
            const sibling = this.tabs.get(id);
            if (sibling?.driver === 'agent') sibling.takeover(tab.driver === 'needs', tab.agentPaused);
          }
    } finally {
      this.controlUpdating = false;
    }
    this.revision++;
  }
  private handBackGroup(tab: BrowserTab, sessionId: number): void {
    const members = this.relatedTabs.members(tab.id).map((id) => this.page(id));
    if (members.some((page) => page.workflows.snapshot().length))
      throw new Error(
        'Resolve related-page site requests before returning control',
      );
    const authentication = this.webAuthn.snapshot();
    if (authentication && members.some(page => page.documentUrl && new URL(page.documentUrl).origin === authentication.origin))
      throw new Error('Finish authentication before allowing agent access');
    this.controlUpdating = true;
    try {
      for (const page of members) page.handoff(sessionId);
    } finally {
      this.controlUpdating = false;
    }
    this.revision++;
  }
  private async acquirePage(sessionId: number, tabId: string, signal: AbortSignal): Promise<void> {
    const tab = this.page(tabId);
    const check = () => {
      signal.throwIfAborted();
      if (!this.alive || this.tabs.get(tabId) !== tab)
        throw new Error('Tab control changed while acquiring it.');
      const members = this.relatedTabs.members(tabId).map(id => this.page(id));
      if (members.some(page => page.agentPaused))
        throw new Error('Browser agent is stopped. The user explicitly blocked access; ask them to choose Allow agent.');
      if (members.some(page => page.driver !== 'you' && page.agentSessionId !== null && page.agentSessionId !== sessionId))
        throw new Error('This tab is controlled by another conversation.');
      return members;
    };
    check();
    await this.ensure(tab);
    const members = check();
    if (members.some(page => page.driver !== 'agent')) this.handBackGroup(tab, sessionId);
    this.interactions.reclaim(members.map(page => page.id));
  }
  private readonly codeEngine = new BrowserAgentEngine({
    playwright: true,
    profile: { cookies: async () => (await this.contextForTask()).cookies(), addCookies: async cookies => (await this.contextForTask()).addCookies(cookies), clearCookies: async () => (await this.contextForTask()).clearCookies() },
    watch: listener => this.subscribe(listener),
    interact: (sessionId, command) => this.interactions.execute(sessionId, command),
    document: tabId => this.tabs.get(tabId)?.documentId,
    authorizeUrl: async (url, signal) => { signal.throwIfAborted(); this.authorize(url); },
    version: async () => (await this.contextForTask()).browser()?.version() ?? '140.0.0.0',
    proxy: () => this.network.start(),
    newPage: (sessionId, signal) => this.openCodePage(sessionId, '', signal),
    acquire: (sessionId, tabId, signal) => this.acquirePage(sessionId, tabId, signal),
    list: sessionId => [...this.tabs.values()].map(tab => ({ id: tab.id, generation: tab.generation, populated: !!tab.url || tab.started, owned: tab.driver === 'agent' && tab.agentSessionId === sessionId, ...(tab.driver === 'agent' && tab.agentSessionId === sessionId ? { url: tab.url } : {}) })),
    open: (sessionId, url, signal) => this.openCodePage(sessionId, url, signal),
    get: (sessionId, tabId) => Promise.resolve(this.codeTarget(this.page(tabId), sessionId)),
  });
  private readonly interactions = new BrowserInteractionController({
    changed: () => this.revision++,
    authorize: sessionId => this.authorizeSession(sessionId),
    tab: id => {
      const tab = this.page(id), live = () => { if (!this.alive || this.tabs.get(id) !== tab) throw new Error('Tab closed or replaced'); };
      return {
        get documentId() { live(); return tab.documentId; }, get ownership() { live(); return tab.ownership; }, get viewportId() { live(); return tab.selectionViewportId; }, get picking() { return tab.picking; },
        assertAgent: sessionId => { live(); tab.assertAgent(tab.generation, sessionId); },
        takeOver: () => { live(); tab.takeover(true); }, handBack: sessionId => { live(); this.handBackGroup(tab, sessionId); },
        select: () => this.select(id), picker: callback => { tab.agentPicker = callback ?? undefined; tab.picking = callback !== null; }, pause: paused => { tab.agentSelectionPaused = paused; },
        target: current => tab.agentTarget(1, () => this.alive && this.tabs.get(id) === tab, () => Promise.reject(new Error('Inspection cannot navigate')), () => Promise.reject(new Error('Inspection cannot close pages')), undefined, listener => this.subscribe(listener), current),
      };
    },
  });
  /** What agents have asked people for, answered or not. */
  get requests(): readonly BrowserHumanRequest[] { return this.interactions.results; }
  private async openCodePage(sessionId: number, url: string, signal: AbortSignal) {
    if (url) this.authorize(url);
    const tab = await this.create('agent', sessionId, '', signal), ownership = tab.ownership;
    try {
      const context = await this.contextForTask(); signal.throwIfAborted();
      await tab.start(context); signal.throwIfAborted();
      return await this.codeTarget(tab, sessionId);
    } catch (error) {
      if (this.tabs.get(tab.id) === tab && tab.ownership === ownership && tab.driver === 'agent') await this.command({ kind: 'close', tabId: tab.id }).catch(() => undefined);
      throw error;
    }
  }
  private codeTarget(tab: BrowserTab, sessionId: number) {
    return tab.agentTarget(sessionId, () => this.alive && this.tabs.get(tab.id) === tab,
      async (url, signal) => { signal.throwIfAborted(); this.authorize(url); await tab.navigate(url); signal.throwIfAborted(); },
      async () => { await this.command({ kind: 'close', tabId: tab.id }); },
      async (url, signal) => { signal.throwIfAborted(); this.authorize(url); }, listener => this.subscribe(listener));
  }
  /** Chromium may have to be downloaded first, so code does not wait for it on its own time. */
  async start(): Promise<void> { await this.contextForTask(); }
  run(sessionId: number, code: string, timeoutMs: number, signal: AbortSignal): Promise<BrowserCodeResult> {
    return this.codeEngine.execute(sessionId, { kind: 'code', api: 2, code, timeoutMs }, signal);
  }
  /** Forget what the code of a conversation kept. Its pages stay. */
  reset(sessionId: number, signal: AbortSignal): Promise<BrowserCodeResult> {
    return this.codeEngine.execute(sessionId, { kind: 'code', api: 2, code: '', timeoutMs: 1000, reset: true }, signal);
  }
  readonly webAuthn = new WebAuthnRelay(() => this.revision++, origin => {
    const matches = [...this.tabs.values()].filter(tab => {
      try { return new URL(tab.documentUrl).origin === origin; } catch { return false; }
    });
    if (!matches.some(tab => this.isPresented(tab.id))) return false;
    // Proxy API requests have origin identity, not a tab identity. Revoke agent
    // control on every matching tab before exposing a human ceremony.
    for (const tab of matches) if (tab.driver === 'agent') tab.takeover(true);
    return true;
  });
  readonly id = randomUUID();
  private readonly workflowBudget = new WorkflowBudget();
  readonly tabs = new Map<string, BrowserTab>();
  active: string | null = null;
  private readonly presentations = new Map<string, { width: number; height: number; visible: boolean; interactive: boolean; pixelRatio: number; colorScheme: 'light' | 'dark' }>();
  isPresented(tabId: string): boolean {
    const view = this.presentations.get(tabId);
    return this.alive && (view ? view.visible : this.active === tabId && this.visible);
  }
  canShareFiles(tabId: string): boolean {
    return this.active === tabId && !this.presentations.has(tabId) && this.canInput(tabId) && !this.picked && !this.picking;
  }
  private canInput(tabId: string): boolean {
    const view = this.presentations.get(tabId);
    return this.isPresented(tabId) && (view ? view.interactive : this.interactive);
  }
  async layoutTab(tabId: string, width: number, height: number, visible: boolean, interactive: boolean, pixelRatio: number, colorScheme: 'light' | 'dark', detached = true): Promise<void> {
    const page = this.page(tabId);
    if (!detached) { this.presentations.delete(tabId); page.takeover(false, false); await page.layout(width, height, false); this.revision++; return; }
    const view = { width, height, visible, interactive, pixelRatio, colorScheme };
    if (!this.presentations.has(tabId)) { page.takeover(false, false); this.revision++; }
    this.presentations.set(tabId, view);
    if (visible && !page.started && page.url && !page.error) {
      this.launchForDisplay(page, () => {
        if (this.presentations.get(tabId) === view)
          return this.layoutTab(tabId, width, height, visible, interactive, pixelRatio, colorScheme);
        return Promise.resolve();
      });
      return;
    }
    if (this.presentations.get(tabId) !== view || !this.alive) return;
    if (!page.started) return;
    if (page.theme === 'system') await page.themeTo('system', colorScheme);
    if (this.presentations.get(tabId) !== view || !this.alive) return;
    await page.layout(width, height, visible, interactive, pixelRatio);
  }
  private stateRevision = 0;
  private notifying = false;
  private readonly listeners = new Set<() => void>();
  private get revision(): number { return this.stateRevision; }
  private set revision(value: number) {
    this.stateRevision = value;
    if (this.notifying || this.disposed) return;
    this.notifying = true;
    queueMicrotask(() => {
      this.notifying = false;
      if (this.disposed) return;
      this.webAuthn.revalidate();
      for (const listener of this.listeners) listener();
    });
  }
  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
  /** Whether Chromium runs or is being started. */
  get running(): boolean { return this.context !== undefined; }
  /** Whether closing it would lose more than an empty tab. */
  get holdsPages(): boolean {
    return this.codeEngine.active || this.starting.size > 0 || [...this.tabs.values()].some(tab => !!tab.url || tab.started);
  }
  private controlsFocus = 0;
  private picked: TaskBrowserState['picked'] = null;
  private pickerMessage: string | null = null;
  private picking = false;
  private clearPicker(): void {
    const changed = this.picked !== null || this.pickerMessage !== null || this.picking || [...this.tabs.values()].some(tab => tab.picking);
    this.picked = null;
    this.pickerMessage = null;
    this.picking = false;
    for (const tab of this.tabs.values()) tab.picking = false;
    if (changed) this.revision++;
  }
  private feedback = false;
  private attention: TaskBrowserState['attention'];
  private ports: readonly number[] = [];
  private readonly starting = new Map<string, Promise<void>>();
  private readonly displayStarting = new Map<string, { present: () => Promise<void> }>();
  private readonly inputLanes = new Map<string, InputLane>();
  private readonly recoveries = new Map<string, Promise<void>>();
  private readonly controller = new AbortController();
  private readonly authorizedPorts = new Set<number>();
  private disposed = false;
  private visible = false;
  private interactive = false;
  private pixelRatio = 1;
  private colorScheme: 'light' | 'dark' = 'light';
  private viewport = { width: 800, height: 600 };
  private context?: Promise<BrowserContext>;
  private ownedContext?: BrowserContext;
  private layoutRevision = 0;
  private selectionRevision = 0;
  private readonly network: BrowserNetwork;
  constructor(
    readonly taskId: number,
    private readonly pool: BrowserProfiles,
    /** Rejects unless this conversation is open and belongs to the task. */
    private readonly authorizeSession: (sessionId: number) => Promise<void>,
  ) {
    this.network = new BrowserNetwork(
      () => this.alive,
      (port) => this.pool.isApplicationPort(port),
    );
  }
  get alive(): boolean {
    return !this.disposed;
  }
  get lifetimeSignal(): AbortSignal {
    return this.controller.signal;
  }
  /** Nobody looks any more. Requests of pages wait for whoever looks next. */
  viewerLeft(): void {
    void this.webAuthn.configure(false, false);
    this.clearPicker();
    this.layoutRevision++;
    this.selectionRevision++;
    this.visible = false;
    this.presentations.clear();
    for (const tab of this.tabs.values()) {
      tab.workflows.viewerLeft();
      void tab.layout(this.viewport.width, this.viewport.height, false);
    }
    this.revision++;
  }
  setPorts(ports: readonly number[]): void {
    if (ports.length === this.ports.length && ports.every((port, index) => port === this.ports[index])) return;
    this.ports = [...ports];
    this.revision++;
  }
  state(): TaskBrowserState & { phoneChooser: 1; phoneDownload?: 1 } {
    return {
      phoneChooser: 1,
      phoneDownload: 1,
      agentRequests: this.interactions.pending,
      ...(this.webAuthn.snapshot() ? { webAuthnRequest: this.webAuthn.snapshot() } : {}),
      scopeId: this.id,
      taskId: this.taskId,
      revision: this.revision,
      surfaceEpoch: 0,
      controlsFocus: this.controlsFocus,
      active: this.active,
      tabs: [...this.tabs.values()].map((page) => {
        const tab = page.snapshot();
        try {
          const url = new URL(tab.url);
          if (
            browserLoopbackHost(url.hostname) &&
            this.ports.includes(
              Number(url.port || (url.protocol === 'https:' ? 443 : 80)),
            )
          )
            return { ...tab, server: 'Task server' };
        } catch {
          /* Blank tab. */
        }
        return tab;
      }),
      picked: this.picked,
      capturePending: this.interactions.capturing || [...this.tabs.values()].some(tab => tab.capturePending),
      picking: this.picking || [...this.tabs.values()].some(tab => tab.picking && !!tab.agentPicker),
      pickerMessage: this.pickerMessage,
      feedback: this.feedback,
      ports: this.ports,
      privacy: 'content-withheld',
      ...(this.attention ? { attention: this.attention } : {}),
    };
  }
  private authorize(address: string): void {
    const url = new URL(address),
      port = Number(url.port || (url.protocol === 'https:' ? 443 : 80));
    if (this.pool.isApplicationPort(port))
      throw new Error('Application control ports are not browser destinations');
    if (browserLoopbackHost(url.hostname)) {
      if (this.authorizedPorts.size >= 32 && !this.authorizedPorts.has(port))
        throw new Error('Task port limit reached');
      this.authorizedPorts.add(port);
      for (const tab of this.tabs.values())
        tab.setPorts([...this.authorizedPorts]);
    }
  }
  restore(saved: SavedTabs): void {
    for (const item of saved.tabs) {
      try {
        this.authorize(item.url);
      } catch {
        continue;
      }
      const tab = this.makeTab(item.by, item.agentSessionId);
      tab.url = item.url;
      tab.documentUrl = item.url;
      tab.width = item.width;
      tab.driver = 'you';
      tab.loading = true;
      this.tabs.set(tab.id, tab);
    }
    this.active =
      [...this.tabs.keys()][saved.active] ?? [...this.tabs.keys()][0] ?? null;
    this.revision++;
  }
  saved(): SavedTabs {
    return {
      active: Math.max(
        0,
        [...this.tabs.values()]
          .filter((tab) => tab.documentUrl)
          .findIndex((tab) => tab.id === this.active),
      ),
      tabs: [...this.tabs.values()]
        .filter((tab) => tab.documentUrl)
        .map((tab) => {
          return {
            url: tab.documentUrl,
            width: tab.width,
            by: tab.by,
            agentSessionId: tab.agentSessionId,
          };
        }),
    };
  }
  private contextForTask(): Promise<BrowserContext> {
    return (this.context ??= (async () => {
      if (this.disposed || !this.alive) throw new Error('Browser task closed');
      const proxy = await this.network.start();
      this.controller.signal.throwIfAborted();
      const context = await this.pool.acquire(this.taskId, {
        viewport: this.viewport,
        // Playwright maps an explicit empty grant list to Chromium's reject-all
        // override. Omitting it would leave browser permission prompts pending.
        permissions: [],
        acceptDownloads: true,
        proxy: { server: proxy, bypass: '<-loopback>' },
        serviceWorkers: 'allow',
      });
      if (this.disposed) {
        await context.close();
        throw new Error('Browser task closed');
      }
      this.ownedContext = context;
      // Before any page: later ones could not ask for a passkey.
      const relay = this.webAuthn.start(context, await this.pool.relay());
      await Promise.race([relay, delay(5000).then(() => { throw new Error('No answer'); })])
        .catch((error: unknown) => console.error('passkeys are unavailable in this browser:', error));
      context.once('close', () => {
        if (this.ownedContext === context) {
          this.ownedContext = undefined;
          this.context = undefined;
          this.layoutRevision++;
          this.revision++;
        }
      });
      if (this.disposed) {
        await context.close();
        throw new Error('Browser task closed');
      }
      context.on('page', popup => {
        if (context.pages().filter(page => !this.pool.isWindowAnchor(page)).length > 12) { void popup.close().catch(() => undefined); return; }
        void this.adoptPopup(context, popup).catch(() => popup.close().catch(() => undefined));
      });
      return context;
    })().catch((error) => {
      this.context = undefined;
      throw error;
    }));
  }
  private async adoptPopup(context: BrowserContext, popup: Page): Promise<void> {
    const opener = await popup.opener();
    if (!opener) { this.closeUnowned(context, popup); return; }
    const origin = [...this.tabs.values()].find(tab => tab.owns(opener));
    if (!origin || !this.alive || this.tabs.size >= 12) { await popup.close(); return; }
    const driven = origin.agentPlaywright;
    if (!driven) origin.takeover(true);
    const tab = this.makeTab(driven ? 'agent' : 'you', driven ? origin.agentSessionId : null);
    // Keep the actual page in this context: OAuth relies on window.opener,
    // postMessage, window.close and the task's shared cookies.
    this.tabs.set(tab.id, tab);
    this.relatedTabs.link(tab.id, origin.id);
    popup.once('close', () => {
      if (!this.alive || this.tabs.get(tab.id) !== tab) return;
      this.relatedTabs.remove(tab.id); this.interactions.pageClosed(tab.id);
      this.tabs.delete(tab.id); this.presentations.delete(tab.id);
      if (this.active === tab.id) {
        this.active = this.tabs.has(origin.id) ? origin.id : [...this.tabs.keys()].at(-1) ?? null;
        if (this.active) void this.select(this.active).catch(() => undefined);
      }
      void tab.destroy(); this.revision++;
    });
    await tab.start(context, popup);
    if (!this.alive || !this.tabs.has(tab.id)) return;
    if (this.active === origin.id) await this.select(tab.id);
    this.revision++;
  }
  private makeTab(by: 'you' | 'agent', sessionId: number | null): BrowserTab {
    const tab = new BrowserTab(by, sessionId, () => this.alive, () => this.revision++, element => {
      this.picked = element;
      this.pickerMessage = element ? null : tab.visualPicking ? 'The page changed or this element could not be captured. Pick it again.' : 'Editable fields and embedded content are private. Pick another element.';
      this.picking = !element && tab.visualPicking; tab.picking = this.picking; this.revision++;
    }, this.network, (kind, message) => {
      this.attention = { kind, message, outside: true, tabId: tab.id }; this.revision++;
    }, this.workflowBudget, () => this.synchronizeControls());
    return tab;
  }
  private async ensure(
    page: BrowserTab,
    signal = this.controller.signal,
    assertOwnership?: () => void,
  ): Promise<void> {
    if (page.started || !page.url) return;
    if (page.error) return; // A failed engine requires explicit human Reload.
    let pending = this.starting.get(page.id);
    if (!pending) {
      pending = (async () => {
        const context = await this.contextForTask();
        signal.throwIfAborted();
        await page.start(context);
        signal.throwIfAborted();
        if (this.disposed || !this.alive)
          throw new Error('Browser task closed');
        page.setPorts([...this.authorizedPorts]);
        await page.themeTo(page.theme, this.colorScheme);
        if (page.slowNetwork) await page.networkTo(true);
        signal.throwIfAborted();
        // A start tab may lose agent ownership while its engine is launching.
        assertOwnership?.();
        await page.navigate(page.url);
      })().finally(() => this.starting.delete(page.id));
      this.starting.set(page.id, pending);
    }
    await pending;
  }
  private launchForDisplay(page: BrowserTab, present: () => Promise<void>): void {
    // Installation belongs to the task, not a short layout RPC. Keep
    // heartbeats and input on other pages moving while this engine starts.
    const previous = this.displayStarting.get(page.id);
    if (previous) { previous.present = present; return; }
    const entry = { present };
    this.displayStarting.set(page.id, entry);
    void this.ensure(page).then(async () => {
      if (this.alive && this.tabs.get(page.id) === page) await entry.present();
    }).catch((error: unknown) => {
      if (!this.alive || this.tabs.get(page.id) !== page) return;
      page.loading = false;
      page.error =
        error instanceof BrowserStartError
          ? error.message
          : 'The browser could not start. Check the host setup, then Reload to retry.';
      this.revision++;
    }).finally(() => this.displayStarting.delete(page.id));
  }
  async create(
    by: 'you' | 'agent',
    sessionId: number | null,
    url: string,
    signal?: AbortSignal,
  ): Promise<BrowserTab> {
    if (url) this.authorize(url);
    if (this.tabs.size >= 12) throw new Error('Task browser tab limit reached');
    const tab = this.makeTab(by, sessionId);
    const previous = this.active;
    tab.url = url;
    tab.loading = !!url;
    this.tabs.set(tab.id, tab);
    if (
      by === 'you' ||
      !previous ||
      (this.page(previous).driver === 'agent' &&
        this.page(previous).agentSessionId === sessionId)
    ) {
      this.clearPicker();
      if (previous && !this.presentations.has(previous))
        void this.page(previous).layout(
          this.viewport.width,
          this.viewport.height,
          false,
        );
      this.active = tab.id;
    }
    this.revision++;
    const ownership = tab.ownership;
    const abort = () => {
      if (tab.ownership !== ownership) return;
      tab.takeover();
      this.revision++;
    };
    signal?.addEventListener('abort', abort, { once: true });
    try {
      signal?.throwIfAborted();
      if (!this.alive) throw new Error('Browser viewer disconnected');
      await this.ensure(
        tab,
        signal
          ? AbortSignal.any([signal, this.controller.signal])
          : this.controller.signal,
      );
      signal?.throwIfAborted();
      if (!this.alive) throw new Error('Browser viewer disconnected');
    } catch (error) {
      // An old launch must never destroy a tab the user has since taken over.
      if (tab.ownership === ownership) {
        await tab.destroy();
        this.tabs.delete(tab.id);
        if (this.active === tab.id) this.active = previous;
      } else if (!tab.started) {
        tab.loading = false;
        tab.error = 'Opening was interrupted. Reload explicitly to recover.';
      }
      throw error;
    } finally {
      signal?.removeEventListener('abort', abort);
    }
    if (this.active && this.active !== tab.id && !this.presentations.has(this.active))
      await this.page(this.active).layout(
        this.viewport.width,
        this.viewport.height,
        this.visible,
        this.interactive,
        this.pixelRatio,
      );
    return tab;
  }
  page(id: string): BrowserTab {
    const page = this.tabs.get(id);
    if (!page) throw new Error('Browser tab is no longer available');
    return page;
  }
  async select(id: string): Promise<void> {
    const selection = ++this.selectionRevision;
    const page = this.page(id);
    const previous = this.active;
    this.clearPicker();
    this.active = id;
    if (previous && previous !== id && !this.presentations.has(previous))
      // The old tab revokes visibility synchronously and owns its native
      // cleanup. A blocked renderer must not hold selection of another tab.
      void this.page(previous).layout(
        this.viewport.width,
        this.viewport.height,
        false,
      ).catch(() => undefined);
    await this.ensure(page);
    if (selection !== this.selectionRevision || !this.alive)
      throw new Error('Browser selection changed');
    if (!page.started) {
      this.revision++;
      return;
    }
    await page.themeTo(page.theme, this.colorScheme);
    if (selection !== this.selectionRevision || !this.alive)
      throw new Error('Browser selection changed');
    this.active = id;
    if (this.presentations.has(id)) { this.revision++; return; }
    await page.layout(
      this.viewport.width,
      this.viewport.height,
      this.visible,
      this.interactive,
      this.pixelRatio,
    );
    this.revision++;
  }
  async layout(
    width: number,
    height: number,
    visible: boolean,
    interactive = visible,
    pixelRatio = 1,
    colorScheme: 'light' | 'dark' = 'light',
  ): Promise<void> {
    const revision = ++this.layoutRevision,
      selected = this.active;
    this.viewport = { width, height };
    this.visible = visible;
    this.interactive = interactive;
    const changedScheme = this.colorScheme !== colorScheme;
    this.colorScheme = colorScheme;
    this.pixelRatio = pixelRatio;
    const page = this.active && !this.presentations.has(this.active) ? this.page(this.active) : undefined;
    if (visible && page) {
      if (!page.started && page.url && !page.error) {
        this.launchForDisplay(page, async () => {
          if (revision === this.layoutRevision && selected === this.active)
            await this.layout(width, height, visible, interactive, pixelRatio, colorScheme);
        });
        return;
      }
      if (
        revision !== this.layoutRevision ||
        selected !== this.active ||
        !this.alive
      )
        return;
      if (changedScheme && page.theme === 'system')
        await page.themeTo('system', this.colorScheme);
    }
    if (
      revision !== this.layoutRevision ||
      selected !== this.active ||
      !this.alive
    )
      return;
    if (page?.error && !page.started) return;
    await page?.layout(width, height, visible, interactive, pixelRatio);
  }
  async command(input: TaskBrowserCommand): Promise<TaskBrowserState> {
    if (input.kind === 'agent-request-complete' || input.kind === 'agent-request-cancel' || input.kind === 'agent-request-pick') { await this.interactions.viewer(input.kind, input.requestId, input.kind === 'agent-request-pick' && input.visual === 1); return this.state(); }
    if (input.kind === 'handoff') { const request = this.interactions.pending.find(request => this.relatedTabs.members(input.tabId).includes(request.tabId)); if (request) { await this.interactions.viewer('agent-request-complete', request.id); return this.state(); } }
    if (input.kind === 'move-tab') {
      const page = this.page(input.tabId);
      if (input.beforeTabId !== null) this.page(input.beforeTabId);
      if (input.beforeTabId === page.id) return this.state();
      const ordered = [...this.tabs.values()].filter(item => item !== page);
      ordered.splice(input.beforeTabId === null ? ordered.length : ordered.findIndex(item => item.id === input.beforeTabId), 0, page);
      this.tabs.clear(); for (const item of ordered) this.tabs.set(item.id, item);
    }
    else if (input.kind === 'dismiss-attention') this.attention = undefined;
    else if (input.kind === 'new-tab') {
      const page = await this.create('you', null, '', this.controller.signal);
      await this.select(page.id);
    } else if (input.kind === 'open') {
      const page = await this.create(
        'you',
        null,
        input.url,
        this.controller.signal,
      );
      await this.select(page.id);
    } else if (input.kind === 'pick') {
      const page = this.page(this.active!);
      page.takeover();
      this.clearPicker();
      this.picking = input.enabled;
      page.picking = input.enabled; page.visualPicking = input.visual === 1;
    } else if (input.kind === 'feedback') this.feedback = input.enabled;
    else {
      const page = this.page(input.tabId);
      if (input.kind === 'dialog-response') await page.workflows.respond(input.requestId, input.accept, input.text);
      else if (input.kind === 'cancel-workflow') await page.workflows.cancel(input.requestId);
      if (input.kind === 'navigate') this.authorize(input.url);
      if (input.kind === 'close' || (page.id === this.active && ['navigate', 'reload', 'recover', 'back', 'forward'].includes(input.kind))) this.clearPicker();
      if (input.kind === 'select') await this.select(page.id);
      else if (input.kind === 'close') {
        if (this.attention?.tabId === page.id) this.attention = undefined;
        this.relatedTabs.remove(page.id);
        this.interactions.pageClosed(page.id);
        await page.destroy();
        this.tabs.delete(page.id); this.presentations.delete(page.id);
        if (this.active === page.id) {
          this.active = [...this.tabs.keys()].at(-1) ?? null;
          if (this.active) await this.select(this.active);
        }
      } else if (input.kind === 'handoff') {
        if (page.workflows.snapshot().length) throw new Error('Resolve site requests before handing control back');
        const authentication = this.webAuthn.snapshot();
        if (authentication && page.documentUrl && new URL(page.documentUrl).origin === authentication.origin) throw new Error('Finish authentication before handing control back');
        this.handBackGroup(page, input.sessionId);
      }
      else if (input.kind === 'takeover') page.stopAgent();
      else if (input.kind === 'focus')
        page.takeover();
      else if (input.kind === 'navigate') {
        page.takeover();
        if (!page.started && !page.error) {
          page.url = input.url;
          await this.ensure(page);
          if (this.active === page.id) await this.select(page.id);
        } else await page.navigate(input.url);
      } else if (input.kind === 'recover') {
        await this.recover(page);
      } else if (input.kind === 'reload') {
        if (!page.url) return this.state();
        page.takeover();
        if (!page.started) {
          await page.resetEngine();
          await this.ensure(page);
          this.revision++;
          return this.state();
        }
        await page.themeTo(page.theme, this.colorScheme);
        if (page.slowNetwork) await page.networkTo(true);
        await page.reload();
      } else if (input.kind === 'back') {
        page.takeover();
        await page.back();
      } else if (input.kind === 'forward') {
        page.takeover();
        await page.forward();
      } else if (input.kind === 'width') {
        page.width = input.width;
        if (this.presentations.has(page.id)) { this.revision++; return this.state(); }
        await page.layout(
          input.width === 'phone' ? 390 : this.viewport.width,
          this.viewport.height,
          this.visible,
          this.interactive,
          this.pixelRatio,
        );
      } else if (input.kind === 'theme')
        await page.themeTo(input.theme, this.colorScheme);
      else if (input.kind === 'network') await page.networkTo(input.slow);
      else if (input.kind === 'outside')
        throw new Error('Open outside belongs to the viewing desktop');
    }
    this.revision++;
    return this.state();
  }
  input(
    tabId: string,
    generation: number,
    input: ViewerInput,
  ): Promise<{ generation: number; revision: number; clipboard?: string }> {
    const epoch = this.page(tabId).inputEpoch;
    let lane = this.inputLanes.get(tabId);
    if (!lane) {
      const created = new InputLane(8, () => {
        if (this.inputLanes.get(tabId) === created) this.inputLanes.delete(tabId);
      });
      lane = created;
      this.inputLanes.set(tabId, lane);
    }
    return lane.enqueue(() => this.deliverInput(tabId, generation, input, epoch));
  }
  private async deliverInput(
    tabId: string,
    generation: number,
    input: ViewerInput,
    epoch: number,
  ): Promise<{ generation: number; revision: number; clipboard?: string }> {
    const page = this.page(tabId);
    if (page.inputEpoch !== epoch) throw new Error('Browser presentation changed');
    if (input.kind === 'release') {
      if (page.generation !== generation || page.driver === 'agent') throw new Error('Browser control changed');
      await page.releaseInput();
      return { generation: page.generation, revision: this.revision };
    }
    if (
      this.isPresented(tabId) &&
      this.picked &&
      input.kind === 'pointer' &&
      input.type === 'up'
    )
      return { generation: page.generation, revision: this.revision };
    if (
      !this.canInput(tabId) ||
      this.picked
    )
      throw new Error('Browser input is no longer visible');
    const events = input.kind === 'batch' ? input.events : [input];
    let expected = generation,
      result: { clipboard?: string } = {};
    for (let index = 0; index < events.length; index++) {
      if (
        this.picked &&
        events
          .slice(index)
          .every(
            (event) =>
              event.kind === 'pointer' &&
              (event.type === 'up' || event.type === 'move'),
          )
      )
        break;
      if (
        !this.canInput(tabId) ||
        page.inputEpoch !== epoch ||
        this.picked
      )
        throw new Error('Browser input was interrupted');
      const accepted = page.driver === 'agent' ? expected + 1 : expected;
      result = await page.userInput(expected, events[index]);
      expected = page.generation;
      if (expected !== accepted && index < events.length - 1)
        throw new Error('Browser document or control changed during input');
    }
    return { generation: page.generation, revision: this.revision, ...result };
  }
  /** Human-only engine replacement. Closing the old target cancels its native
   * work; a timed-out CDP receipt alone would leave that work alive.
   */
  private recover(page: BrowserTab): Promise<void> {
    const pending = this.recoveries.get(page.id);
    if (pending) return pending;
    if (!page.url) return Promise.resolve();
    const operation = (async () => {
      page.takeover();
      await page.resetEngine();
      if (!this.alive || this.tabs.get(page.id) !== page) return;
      // A launch/navigation superseded by the reset must release its slot
      // before preparing the replacement, without reusing the old operation.
      await this.starting.get(page.id)?.catch(() => undefined);
      await this.ensure(page);
      if (!this.alive || this.tabs.get(page.id) !== page) return;
      const view = this.presentations.get(page.id);
      if (view) await this.layoutTab(page.id, view.width, view.height, view.visible, view.interactive, view.pixelRatio, view.colorScheme);
      else if (this.active === page.id)
        await this.layout(this.viewport.width, this.viewport.height, this.visible, this.interactive, this.pixelRatio, this.colorScheme);
    })().finally(() => {
      if (this.recoveries.get(page.id) === operation) this.recoveries.delete(page.id);
    });
    this.recoveries.set(page.id, operation);
    return operation;
  }
  /** A page without an opener that is none of our tabs either, once those that
   * are being opened had time to say so. */
  private closeUnowned(context: BrowserContext, page: Page): void {
    setTimeout(() => {
      if (this.disposed || this.ownedContext !== context || page.isClosed()) return;
      if (this.starting.size) { this.closeUnowned(context, page); return; }
      if (this.pool.isWindowAnchor(page) || [...this.tabs.values()].some(tab => tab.owns(page))) return;
      void page.close({ runBeforeUnload: false }).catch(() => undefined);
      this.attention = { kind: 'popup', message: 'A site opened a window that belongs to none of the tabs. It was closed.', outside: false };
      this.revision++;
    }, 1000).unref();
  }
  async destroy(): Promise<void> {
    if (this.disposed) return;
    this.interactions.dispose();
    this.codeEngine.dispose();
    this.disposed = true;
    this.controller.abort();
    this.listeners.clear();
    this.presentations.clear();
    this.displayStarting.clear();
    for (const lane of this.inputLanes.values()) lane.destroy();
    this.inputLanes.clear();
    // Closing the persistent context stops Chromium even when page or
    // extension cleanup is waiting for a reply from its browser process.
    const tabs = [...this.tabs.values()].map((page) => page.destroy());
    const auth = this.webAuthn.destroy();
    const context = this.ownedContext
      ? this.ownedContext.close()
      : this.context?.then((pending) => pending.close());
    this.network.close();
    await Promise.allSettled([...tabs, auth, context]);
    this.tabs.clear();
  }
}
