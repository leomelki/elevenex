import { RemoteBrowserFiles } from './remote-files';
import { RemoteWebAuthn } from './remote-webauthn';
import type { WebAuthnBroker } from './webauthn-broker';
import { RemoteBrowserStream, RemoteBrowserTaken } from './remote-stream';
import type { MachineBrowserHost } from "./host";
import { remoteBrowserState } from "./remote-state";
import {
  RemoteBrowserPresentation,
  type RemotePresentationHost,
} from "./remote-presentation";
import { TaskBrowserNetwork } from "./network";
import type { RemoteManager } from "../remote/manager";
import {
  clipboard,
  screen,
  nativeTheme,
  shell,
  type BrowserWindow,
} from "electron";
import type {
  TaskBrowserCommand,
  TaskBrowserFrame,
  TaskBrowserLayout,
  TaskBrowserState,
  TaskBrowserStreamInput,
  TaskBrowserSurface,
} from "@elevenex/shared";
import type { BackendClient } from "../backend-client/client";
import { requestBackendJson } from "../backend-client/transport";
import { browserUrl, record } from "./validation";

/** One task connection and state owner; displays never own another task or viewer lease. */
export class RemoteTaskBrowser implements MachineBrowserHost {
  readonly engine = "machine";
  private readonly detached = new Map<string, { window: BrowserWindow; view: RemoteBrowserPresentation }>();
  private readonly panel: RemoteBrowserPresentation;
  private readonly files: RemoteBrowserFiles;
  private readonly webAuthn?: RemoteWebAuthn;
  private readonly layoutSequences = new Map<string, number>();
  private readonly ownerId: number;
  private readonly ownerWindow: BrowserWindow;
  private readonly network: TaskBrowserNetwork;
  private state?: TaskBrowserState;
  private stream?: RemoteBrowserStream;
  private revision = 0;
  private serverRevision = -1;
  private connectionRevision = 0;
  private disposed = false;
  private reconnect = true;
  private connecting?: Promise<void>;
  private pendingCommands = 0;
  private idleDeadline = 0;
  private timer?: ReturnType<typeof setTimeout>;
  private connection: NonNullable<TaskBrowserState["connection"]> = {
    phase: "idle",
  };
  get closed(): boolean {
    return this.disposed;
  }
  constructor(
    readonly scopeId: string,
    readonly taskId: number,
    window: BrowserWindow,
    private readonly client: BackendClient,
    private readonly changed: (state: TaskBrowserState) => void,
    private readonly selected: () => boolean,
    private readonly surfacesChanged: () => void,
    private readonly deliver: (frame: TaskBrowserFrame) => void,
    remote: RemoteManager,
    remoteNetwork = true,
    private readonly authenticator?: WebAuthnBroker,
  ) {
    this.ownerId = window.webContents.id;
    this.ownerWindow = window;
    if (authenticator) this.webAuthn = new RemoteWebAuthn(authenticator,
      origin => this.authenticationWindow(origin), body => this.request('webauthn', body));
    this.files = new RemoteBrowserFiles(window, () => !this.disposed && !this.reconnect && this.selected() && this.client.state(this.ownerId).scope?.id === this.scopeId,
      body => this.request('transfer', body, 20000),
      async (tabId, requestId) => { if (!this.disposed && !this.reconnect) this.accept(await this.request('command', { kind: 'cancel-workflow', tabId, requestId })); });
    this.network = new TaskBrowserNetwork(
      remoteNetwork,
      (port) => remote.browserForward(this.ownerId, port),
      () => !this.disposed && client.state(this.ownerId).scope?.id === scopeId,
      selected,
    );
    this.panel = this.createPresentation(window);
  }
  // The proxy identifies an origin, not a tab. Bind consent to a window
  // actually showing that origin and recheck it before releasing a result.
  private authenticationWindow(origin: string): BrowserWindow | undefined {
    if (this.disposed || this.reconnect || !this.selected() || !this.state ||
        this.client.state(this.ownerId).scope?.id !== this.scopeId) return;
    for (const tab of this.state.tabs) {
      if (!tab.url || tab.driver === 'agent' || new URL(tab.url).origin !== origin) continue;
      const detached = this.detached.get(tab.id);
      if (detached ? !detached.view.visible : tab.id !== this.state.active || !this.panel.visible) continue;
      const parent = detached?.window ?? this.ownerWindow;
      if (!parent.isDestroyed() && parent.isVisible() && !parent.isMinimized()) return parent;
    }
    return undefined;
  }
  private createPresentation(
    window: BrowserWindow,
    tabId?: string,
  ): RemoteBrowserPresentation {
    const host: RemotePresentationHost = {
      scopeId: this.scopeId,
      taskId: this.taskId,
      state: () => this.state,
      ready: () =>
        !this.disposed &&
        !this.reconnect &&
        this.selected() &&
        (tabId !== undefined || !this.detached.has(this.state?.active ?? "")),
      changed: () => this.emit(),
      layout: async (tab, box) => {
        const revision = this.connectionRevision;
        const key = tab ?? "panel",
          sequence = (this.layoutSequences.get(key) ?? 0) + 1;
        this.layoutSequences.set(key, sequence);
        try {
          this.accept(
            await this.request("layout", {
              ...box,
              ...(tab ? { tabId: tab } : {}),
              sequence,
            }),
          );
        } catch (error) {
          if (revision === this.connectionRevision) throw error;
        }
      },
      frame: (tab, after, requestId) => this.readFrame(tab, after, requestId),
      cancel: (requestId) => {
        this.stream?.cancel(requestId);
        this.client.cancel(this.ownerId, this.scopeId, requestId);
      },
      rejectVideo: requestId => this.stream?.video.fallback(requestId),
      synchronize: async () => this.accept(await this.request('state')),
      deliver: this.deliver,
      failed: (error) => this.fail(error),
    };
    return new RemoteBrowserPresentation(
      host,
      {
        visible: () =>
          !window.isDestroyed() && window.isVisible() && !window.isMinimized(),
        zoom: () => window.webContents.getZoomFactor(),
        pixelRatio: () =>
          Math.min(
            2,
            screen.getDisplayMatching(window.getBounds()).scaleFactor,
          ),
        colorScheme: () => (nativeTheme.shouldUseDarkColors ? "dark" : "light"),
      },
      tabId,
    );
  }
  private emit(): void {
    if (this.state && !this.disposed) {
      this.revision++;
      this.changed(this.snapshot());
      this.surfacesChanged();
    }
  }
  hasDetached(): boolean {
    return this.detached.size > 0;
  }
  detachTab(tabId: string, window: BrowserWindow): void {
    if (
      !this.state?.tabs.some((tab) => tab.id === tabId) ||
      this.detached.has(tabId)
    )
      throw new Error("Browser tab changed");
    // Hide the panel before transferring this tab's presentation authority.
    if (this.state.active === tabId) this.panel.hide();
    const view = this.createPresentation(window, tabId);
    this.detached.set(tabId, { window, view });
    view.update();
    this.panel.epoch++;
    this.emit();
  }
  returnTab(tabId: string): void {
    const view = this.detached.get(tabId)?.view;
    if (!view) return;
    view.destroy();
    this.detached.delete(tabId);
    const sequence = (this.layoutSequences.get(tabId) ?? 0) + 1;
    this.layoutSequences.set(tabId, sequence);
    if (!this.reconnect && !this.disposed)
      void this.request("layout", {
        tabId,
        detached: false,
        width: 800,
        height: 600,
        visible: false,
        interactive: false,
        pixelRatio: 1,
        sequence,
      }).catch((error) => this.fail(error));
    this.panel.epoch++;
    this.panel.reset();
    this.emit();
  }
  positionDetached(tabId: string, input: TaskBrowserLayout): void {
    this.detached.get(tabId)?.view.position(input);
    void this.ensureConnection();
  }
  hideDetached(tabId: string): void {
    this.detached.get(tabId)?.view.hide();
    this.webAuthn?.sync(this.state?.webAuthnRequest);
  }
  applicationInputDetached(tabId: string, x?: number, y?: number): void {
    this.detached.get(tabId)?.view.applicationInput(x, y);
  }
  detachedSurfaces(tabId: string): readonly TaskBrowserSurface[] {
    return this.detached.get(tabId)?.view.surfaces() ?? [];
  }
  detachedSnapshot(tabId: string, state = this.snapshot()): TaskBrowserState {
    return {
      ...state,
      active: tabId,
      picked: state.active === tabId ? state.picked : null,
      picking: state.active === tabId && state.picking,
      surfaceEpoch: this.detached.get(tabId)?.view.epoch ?? state.surfaceEpoch,
    };
  }
  /** Everything goes over the one connection that also makes the browser ours. */
  private async request(
    method: Parameters<RemoteBrowserStream["request"]>[0],
    body?: unknown,
    timeout = 20000,
  ): Promise<unknown> {
    if (this.disposed) throw new Error("Remote browser closed");
    if (!this.stream) throw new Error("Browser is not connected");
    const revision = this.connectionRevision;
    const value = await this.stream.request(method, body, timeout);
    if (revision !== this.connectionRevision)
      throw new Error("Browser connection changed; reconcile before retrying");
    return value;
  }
  /** The tabs, without starting a browser or taking it from whoever shows it. */
  private async initial(): Promise<unknown> {
    const result = await this.client.execute(this.ownerId, this.scopeId, null, false, (endpoint, signal) =>
      requestBackendJson(endpoint, { path: `/api/desktop-browser/runtime/tasks/${this.taskId}/initial`, limit: 6 * 1024 * 1024 }, signal));
    if (!result.ok)
      throw new Error(result.error.code === "http" ? result.error.message : "Browser connection interrupted. Reconnecting…");
    return result.value;
  }
  async restore(): Promise<void> {
    this.accept(await this.initial());
    this.schedule();
  }
  async refresh(): Promise<void> {
    // Reading metadata must not invalidate a live or opening viewer channel.
    // In particular, first-open layout and the automatic blank-tab command race.
    await this.connecting;
    if (!this.reconnect) {
      this.accept(await this.request("state"));
      return;
    }
    this.connection = { phase: "idle" };
    this.reconnect = true;
    this.accept(await this.initial());
  }
  snapshot(): TaskBrowserState {
    if (!this.state) throw new Error("Browser is connecting");
    return {
      ...this.state,
      capabilities: {
        embedded: false,
        audio: false,
        accessibility: false,
        filePicker: this.state.workflows === true,
        downloads: this.state.workflows === true,
      },
      revision: this.revision,
      surfaceEpoch: this.panel.epoch,
      connection: this.connection,
      tabs: this.state.tabs.map((tab) => ({
        ...tab,
        detached: this.detached.has(tab.id),
      })),
    };
  }
  private accept(value: unknown): void {
    if (this.disposed) return;
    const state = remoteBrowserState(value, this.scopeId, this.taskId);
    if (state.revision < this.serverRevision) return;
    if (this.serverRevision >= 0 && state.revision === this.state?.revision) return;
    this.serverRevision = state.revision;
    this.state = state;
    this.webAuthn?.sync(state.webAuthnRequest);
    for (const key of this.layoutSequences.keys())
      if (
        key !== "panel" &&
        !state.tabs.some((tab) => tab.id === key)
      )
        this.layoutSequences.delete(key);
    this.panel.update();
    for (const { view } of this.detached.values()) view.update();
    this.emit();
  }
  surfaces(): readonly TaskBrowserSurface[] {
    return this.detached.has(this.state?.active ?? "")
      ? []
      : this.panel.surfaces();
  }
  async command(input: TaskBrowserCommand): Promise<TaskBrowserState> {
    // A blank tab has no layout. Its first navigation may also spend several
    // seconds starting Chromium before there is a surface to keep us alive.
    this.pendingCommands++;
    try {
      const state = await this.runCommand(input);
      if (!this.visible() && !this.reconnect)
        this.idleDeadline = Date.now() + (input.kind === 'new-tab' ? 5000 : 1000);
      return state;
    } finally {
      this.pendingCommands--;
    }
  }
  private async runCommand(input: TaskBrowserCommand): Promise<TaskBrowserState> {
    await this.ensureConnection(true);
    if (this.disposed || this.reconnect || !this.selected())
      throw new Error(this.connection.message ?? 'Browser is not connected. Reconnect before trying again.');
    if (input.kind === 'choose-files' || input.kind === 'save-download') {
      const workflow = this.state?.tabs.find(tab => tab.id === input.tabId)?.workflows?.find(item => item.id === input.requestId);
      if (!workflow || (input.kind === 'choose-files' ? workflow.kind !== 'upload' : workflow.kind !== 'download')) throw new Error('Site request changed');
      await this.files.run(input.tabId, workflow);
      this.accept(await this.request('state'));
      return this.snapshot();
    }
    if (input.kind === 'move-tab') {
      // Ordering does not change any document, viewport or driver generation.
      this.accept(await this.request('command', input, 200000));
      return this.snapshot();
    }
    if (input.kind === "outside") {
      const tab = this.state?.tabs.find((tab) => tab.id === input.tabId);
      if (!tab) throw new Error("Browser tab closed");
      const actual = await this.network.outside(browserUrl(tab.url));
      if (
        !this.selected() ||
        this.disposed ||
        this.client.state(this.ownerId).scope?.id !== this.scopeId ||
        !this.state?.tabs.some((item) => item.id === tab.id)
      )
        throw new Error("Task changed");
      await shell.openExternal(actual);
      return this.snapshot();
    }
    this.accept(await this.request("command", input, 200000));
    this.pump();
    return this.snapshot();
  }
  presentation(_tabId: string, value: "embedded" | "stream"): void {
    if (value !== "stream")
      throw new Error("Machine browsers use streamed display");
  }
  async userInput(
    tabId: string,
    generation: number,
    input: TaskBrowserStreamInput,
  ): Promise<number> {
    const view = this.detached.get(tabId)?.view ?? this.panel;
    if (
      view.visible &&
      view.active === tabId &&
      this.state?.picked &&
      input.kind === "pointer" &&
      input.type === "up"
    )
      return (
        this.state.tabs.find((tab) => tab.id === tabId)?.generation ??
        generation
      );
    const revision = this.connectionRevision;
    const valid = () =>
      this.selected() &&
      !this.reconnect &&
      view.interactive &&
      view.active === tabId &&
      revision === this.connectionRevision &&
      !this.disposed;
    if (!valid()) throw new Error("Page is not interactive");
    if (input.kind === "clipboard" && input.operation === "paste")
      input = {
        kind: "text",
        text: (await clipboard.readText()).slice(0, 65536),
      };
    if (!valid()) throw new Error("Browser control changed");
    const reply = record(
      await this.request("input", { tabId, generation, input }, 15000),
    );
    if (!valid()) throw new Error("Browser control changed");
    if (
      typeof reply["clipboard"] === "string" &&
      reply["clipboard"].length <= 65536
    )
      clipboard.writeText(reply["clipboard"]);
    if (!Number.isSafeInteger(reply["generation"]))
      throw new Error("Invalid control receipt");
    const accepted = Number(reply["generation"]);
    if (Number.isSafeInteger(reply["revision"]))
      this.serverRevision = Math.max(
        this.serverRevision,
        Number(reply["revision"]),
      );
    if (this.state)
      this.state = {
        ...this.state,
        tabs: this.state.tabs.map((tab) =>
          tab.id === tabId && tab.generation <= accepted
            ? {
                ...tab,
                generation: accepted,
                driver: tab.driver === "needs" ? "needs" : "you",
                waiting: tab.waiting || tab.driver === "agent",
                target: undefined,
              }
            : tab,
        ),
      };
    // Ordinary input receipts do not invalidate navigation or layout signals.
    if (this.state?.tabs.some(tab => tab.id === tabId && (tab.generation !== generation || tab.driver !== 'you'))) this.emit();
    return accepted;
  }
  acknowledge(tabId: string, streamId: string, sequence: number, decoded = true): void {
    (this.detached.get(tabId)?.view ?? this.panel).acknowledge(
      tabId,
      streamId,
      sequence,
      decoded,
    );
  }
  position(input: TaskBrowserLayout): void {
    this.panel.position(input);
    void this.ensureConnection();
  }
  private pump(): void {
    this.panel.pump();
    for (const { view } of this.detached.values()) view.pump();
  }
  private visible(): boolean {
    return (
      this.panel.visible ||
      [...this.detached.values()].some(({ view }) => view.visible)
    );
  }
  private ensureConnection(forCommand = false): Promise<void> {
    if (
      this.disposed ||
      (!forCommand && !this.visible()) ||
      !this.selected() ||
      !this.reconnect ||
      this.connection.phase === "blocked"
    )
      return this.connecting ?? Promise.resolve();
    if (!this.connecting)
      this.connecting = this.establish()
        .catch((error) => this.fail(error))
        .finally(() => {
          this.connecting = undefined;
        });
    return this.connecting;
  }
  private async establish(): Promise<void> {
    if (this.disposed || !this.selected()) return;
    this.connection = { phase: "connecting", message: "Connecting browser…" };
    this.connectionRevision++;
    this.serverRevision = -1;
    this.layoutSequences.clear();
    this.panel.reset();
    for (const { view } of this.detached.values()) view.reset();
    this.reconnect = true;
    // Probe the viewer while the socket opens. A false UVPAA result still
    // opts in to forwarding: nearby phones and roaming keys are independent.
    const revision = this.connectionRevision;
    const platform = this.authenticator?.platformAvailable(this.ownerWindow);
    await this.openStream();
    const [state] = await Promise.all([
      this.request("state"),
      platform?.then(available => {
        if (this.disposed || revision !== this.connectionRevision) return;
        return this.request("authenticators", { platform: available });
      }),
    ]);
    if (this.disposed || revision !== this.connectionRevision) return;
    this.accept(state);
    this.reconnect = false;
    this.connection = { phase: 'ready' };
    this.emit();
    if (this.visible()) this.pump();
    // A command can establish before the first measured layout. maintain()
    // releases an unused viewer; do not disconnect before that command sends.
  }
  private async openStream(): Promise<void> {
    const revision = this.connectionRevision;
    let opened!: () => void, rejected!: (error: Error) => void;
    const ready = new Promise<void>((resolve, reject) => { opened = resolve; rejected = reject; });
    // ensureConnection already coalesces callers. A closing socket for an old
    // viewer must never satisfy a new viewer's open request.
    void this.client.execute(this.ownerId, this.scopeId, null, false, async (endpoint, signal) => {
      const stream = new RemoteBrowserStream(endpoint, this.taskId, signal, value => {
        if (!this.disposed && revision === this.connectionRevision) this.accept(value);
      });
      this.stream = stream;
      await stream.opened;
      opened();
      await stream.closed;
      return stream.taken;
    }, null).then(ended => {
      const error = ended.ok && ended.value ? new RemoteBrowserTaken('This browser is shown in another window or on another device now. Open it here again to continue.') : undefined;
      rejected(error ?? new Error('Browser stream interrupted'));
      if (!this.disposed && revision === this.connectionRevision && !this.reconnect) this.fail(error);
    });
    await ready;
  }
  /** Tries again while somebody wants to see the browser. */
  private schedule(): void {
    if (!this.disposed)
      this.timer = setTimeout(() => {
        void this.ensureConnection(this.pendingCommands > 0);
        this.schedule();
      }, 1200);
  }
  private fail(error?: unknown): void {
    this.webAuthn?.cancel();
    if (this.disposed) return;
    this.connectionRevision++;
    this.stream?.destroy();
    this.stream = undefined;
    this.connection =
      error instanceof RemoteBrowserTaken
        ? { phase: "blocked", message: error.message }
        : {
            phase: "connecting",
            message:
              "Browser connection interrupted. Reconnecting…",
          };
    this.reconnect = true;
    this.panel.reset();
    for (const { view } of this.detached.values()) view.reset();
    if (this.state)
      this.state = {
        ...this.state,
        tabs: this.state.tabs.map((tab) => ({
          ...tab,
          ready: false,
          error:
            tab.error ??
            "Browser disconnected. Reconnecting…",
        })),
      };
    this.emit();
  }
  private async readFrame(
    tabId: string,
    after: number,
    requestId: string,
  ): Promise<Omit<
    TaskBrowserFrame,
    "scopeId" | "taskId" | "tabId" | "streamId"
  > | null> {
    const revision = this.connectionRevision;
    const frame = await this.stream?.frames.next(tabId, after, requestId, this.state?.videoWindow);
    return frame && revision === this.connectionRevision ? frame : null;
  }
  maintain(): void {
    if (this.client.state(this.ownerId).scope?.id !== this.scopeId) {
      this.destroy();
      return;
    }
    this.panel.maintain();
    for (const { view } of this.detached.values()) view.maintain();
    this.webAuthn?.sync(this.state?.webAuthnRequest);
    if (this.visible()) this.idleDeadline = 0;
    else if (!this.reconnect && !this.connecting && !this.pendingCommands && Date.now() >= this.idleDeadline)
      this.disconnect();
  }
  applicationInput(x?: number, y?: number): void {
    this.panel.applicationInput(x, y);
  }
  hide(): void {
    this.panel.hide();
    this.webAuthn?.sync(this.state?.webAuthnRequest);
  }
  suspend(): void {
    this.hide();
    if (!this.visible()) this.disconnect();
  }
  revoke(): void {
    this.suspend();
    this.fail();
  }
  private disconnect(): void {
    this.webAuthn?.cancel();
    if (this.reconnect) return;
    this.connectionRevision++;
    this.idleDeadline = 0;
    this.connection = { phase: "idle" };
    this.reconnect = true;
    this.stream?.destroy();
    this.stream = undefined;
  }
  destroy(): void {
    if (this.disposed) return;
    this.disconnect();
    this.disposed = true;
    clearTimeout(this.timer);
    this.panel.destroy();
    for (const { view } of this.detached.values()) view.destroy();
    this.detached.clear();
    this.network.close();
    this.surfacesChanged();
  }
}
