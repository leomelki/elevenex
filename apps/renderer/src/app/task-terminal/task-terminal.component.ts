import { afterRenderEffect, ChangeDetectionStrategy, Component, computed, DestroyRef, effect, ElementRef, inject, input, linkedSignal, output, signal, untracked, viewChild } from '@angular/core';
import type { TaskTerminal, TaskTerminalOperation, TaskTerminalPreferences, TaskTerminalSize, TerminalBrowserIntent } from '@elevenex/shared';
import type { Observable } from 'rxjs';
import { ELEVENEX_BRIDGE } from '../backend/backend-client.service';
import { WindowVisibilityService } from '../shell/window-visibility.service';
import { ButtonComponent, ToastComponent } from '../ui';
import { TerminalViewComponent, type TerminalTab } from '../views';
import { AgentTerminalControlsComponent } from './agent-terminal-controls.component';
import { TaskTerminalStore, type TerminalSelection } from './task-terminal.store';
import { TerminalConnection } from './terminal-connection';
import { prepareTerminalFonts, terminalCellSize, type TerminalCellSize } from './terminal-metrics';
import { TerminalShareMenuComponent } from './terminal-share-menu.component';
import { TerminalStylePolicy } from './terminal-style-nonce';
import type { TerminalSurface } from './terminal-surface';

/** A terminal that is or was on screen. What it shows survives being hidden. */
interface Screen {
  readonly surface: TerminalSurface;
  readonly terminalId: number;
  readonly taskId: number;
  connection?: TerminalConnection;
  /** The drawing of the last connection, which the next one goes on from. */
  settled: Promise<void>;
  /** What fits on screen. */
  room?: TaskTerminalSize;
  attempts: number;
}
/** Screens to keep. A terminal without one is drawn again by the engine. */
const SCREENS = 8;

export interface TerminalQuestion {
  readonly scopeId: string;
  readonly sessionId: number;
  readonly taskId: number;
  readonly command: string;
  readonly code: number;
  readonly output: string;
}
export interface TerminalBrowserState {
  readonly terminalId: number;
  readonly port?: number;
  readonly busy: boolean;
  readonly error: string;
  readonly url: string;
  readonly copyBusy?: boolean;
  readonly copied?: boolean;
}

@Component({
  selector: 'ex-task-terminal',
  providers: [TaskTerminalStore],
  imports: [TerminalViewComponent, ButtonComponent, ToastComponent, AgentTerminalControlsComponent, TerminalShareMenuComponent],
  templateUrl: './task-terminal.component.html',
  styleUrl: './task-terminal.component.css',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class TaskTerminalComponent {
  readonly machineId = input('local');
  readonly selection = input<TerminalSelection | null>(null);
  readonly visible = input(false);
  readonly available = input(true);
  /** Tasks whose terminals the engine says have changed. */
  readonly changes = input<Observable<number> | null>(null);
  readonly sessionId = input<number | null>(null);
  /** Display name of the selected conversation for sharing labels. */
  readonly sessionTitle = input('');
  /** A terminal to show, by the agent's name for it or by number. */
  readonly link = input<(TerminalSelection & ({ readonly runId: string } | { readonly terminalId: number })) | null>(null);
  readonly linkHandled = output<void>();
  readonly restoreOnly = input(false);
  readonly restored = output<void>();
  readonly askAvailable = input(false);
  /** External-browser handoff feedback belongs to the selected task/terminal. */
  readonly browserState = input<TerminalBrowserState | null>(null);
  readonly question = output<TerminalQuestion>();
  readonly browserRequested = output<TerminalBrowserIntent>();
  readonly browserCopyRequested = output<TerminalBrowserIntent>();
  readonly lastClosed = output<void>();

  readonly store = inject(TaskTerminalStore);
  private readonly bridge = inject(ELEVENEX_BRIDGE);
  private readonly styles = inject(TerminalStylePolicy);
  private readonly visibility = inject(WindowVisibilityService);
  private readonly element = inject<ElementRef<HTMLElement>>(ElementRef);
  private readonly host = viewChild<ElementRef<HTMLElement>>('surface');

  readonly current = this.store.current;
  readonly notice = signal('');
  private readonly presenting = computed(() => this.visible() && !this.visibility.hidden());
  private readonly reachable = computed(() => this.available() && this.store.connected());
  readonly searchResult = signal('');
  readonly searchMatches = signal<number | null>(null);

  private readonly screens = new Map<number, Screen>();
  private attached?: Screen;
  private attachedKey = '';
  /** Counts attachments. Work for an earlier one is dropped. */
  private epoch = 0;
  private retry?: ReturnType<typeof setTimeout>;
  private focusOnAttach = false;
  /** A minimized window gives the focus back to the terminal that had it. */
  private focusedKey = '';

  readonly preferences = signal<TaskTerminalPreferences>({ profile: null, prediction: 'auto' });
  private preferencesRead?: Promise<void>;

  private readonly opening = signal(false);
  private readonly startupPending = computed(() => this.visible() && this.reachable() && !this.current() && !this.store.error() &&
    (this.opening() || this.store.loading() || this.store.busy()));
  private readonly startupDelayElapsed = signal(false);
  protected readonly showStartup = computed(() => this.startupPending() && this.startupDelayElapsed());
  /** Measured xterm cell, so the startup skeleton occupies the cells the shell will paint. */
  protected readonly startupCell = signal<TerminalCellSize | undefined>(undefined);

  readonly animateTabs = signal(false);
  readonly tabs = computed<readonly TerminalTab[]>(() => (this.store.snapshot()?.terminals ?? []).map(row => this.tab(row)));
  protected readonly scripts = computed(() => (this.store.snapshot()?.scripts ?? []).map(({ name, command }) => ({ id: name, name, cmd: command })));
  readonly failure = computed(() => {
    const row = this.current();
    return row?.status === 'failed' && row.exitCode !== null && row.agent?.state !== 'lost' ? { code: row.exitCode, cmd: row.command ?? row.title } : null;
  });
  readonly disabled = computed(() => !this.reachable() || this.store.busy() || this.store.loading() || this.opening() && !this.current());
  /** A person's own live terminal can be offered to the selected conversation. */
  readonly shareTarget = computed(() => {
    const terminal = this.current(), sessionId = this.sessionId();
    return terminal?.alive && sessionId && (!terminal.agent || terminal.agent.shared) ? { terminal, sessionId } : null;
  });

  constructor() {
    this.showStartupLater();
    this.followSelection();
    this.followLink();
    this.openOnce();
    this.followCurrent();
    inject(DestroyRef).onDestroy(() => {
      this.detach();
      this.forgetScreens(() => true);
    });
  }

  private tab(row: TaskTerminal): TerminalTab {
    const title = row.activity ?? row.title, service = row.services[0], browser = this.browserState();
    const detail = row.agent ? `${title} · Conversation #${row.agent.sessionId}` : title === row.title ? title : `${title} · ${row.title}`;
    return {
      id: String(row.id), title: service ? `${title} :${service.port}` : title,
      tip: `${detail} · ${row.alive || row.status === 'starting' ? row.status : row.exitCode === null ? 'ended' : 'exited with ' + row.exitCode}`,
      cwd: row.currentCwd ?? row.cwd, ...(row.command ? { cmd: row.command } : {}),
      // Without its shell's word, "running" would be shown at an empty prompt as well.
      status: row.agent?.state === 'asking' ? 'attention' : row.status === 'starting' ? 'running' : row.status === 'exited' || row.status === 'running' && !row.agent && row.integration !== 'active' ? 'idle' : row.status,
      ...(service ? { port: service.port, url: `${service.protocol}://${service.host.includes(':') ? `[${service.host}]` : service.host}:${service.port}${service.path}` } : {}),
      ...(browser?.terminalId === row.id && (browser.port === undefined || browser.port === service?.port) ? { browser } : {}),
      unread: row.unread && row.id !== this.store.active(),
    };
  }

  private showStartupLater(): void {
    effect(onCleanup => {
      this.startupDelayElapsed.set(false);
      if (!this.startupPending()) return;
      let active = true;
      const timer = setTimeout(() => this.startupDelayElapsed.set(true), 150);
      // Measure during the reveal delay, after the bundled font is ready.
      void prepareTerminalFonts().then(() => { if (active) this.startupCell.set(terminalCellSize(this.element.nativeElement)); });
      onCleanup(() => { active = false; clearTimeout(timer); });
    });
  }

  private followSelection(): void {
    let machine = '';
    // Nothing is read before the panel is opened for the first time.
    const started = linkedSignal<boolean, boolean>({ source: this.visible, computation: (visible, previous) => visible || previous?.value === true });
    afterRenderEffect(() => {
      const next = this.machineId(), selected = started() ? this.selection() : null;
      untracked(() => {
        if (machine !== next) {
          machine = next;
          this.detach();
          this.forgetScreens(() => true);
          this.store.reset();
        }
        if (this.store.selection()?.taskId !== selected?.taskId) this.animateTabs.set(false);
        this.store.select(selected);
      });
    });
    afterRenderEffect(onCleanup => {
      const target = this.store.selection(), changes = this.changes();
      if (!target || !this.reachable()) return;
      untracked(() => void this.store.refresh());
      const subscription = changes?.subscribe(task => { if (task === target.taskId) void this.store.refresh(); });
      onCleanup(() => subscription?.unsubscribe());
    });
    afterRenderEffect(() => {
      const scope = this.store.selection()?.scopeId;
      if (scope) untracked(() => { this.preferencesRead = this.readPreferences(scope); });
    });
    afterRenderEffect(onCleanup => {
      const list = this.store.snapshot(), task = this.store.selection()?.taskId;
      if (!list) return;
      const there = new Set(list.terminals.map(row => row.id));
      this.forgetScreens(screen => screen.taskId === task && !there.has(screen.terminalId));
      if (this.animateTabs()) return;
      // Tabs that were there from the start do not enter.
      const frame = requestAnimationFrame(() => this.animateTabs.set(true));
      onCleanup(() => cancelAnimationFrame(frame));
    });
  }

  private followLink(): void {
    afterRenderEffect(onCleanup => {
      const link = this.link(), target = this.store.selection();
      if (!link || !this.presenting() || !this.reachable() || link.scopeId !== target?.scopeId || link.taskId !== target.taskId) return;
      let wanted = true;
      onCleanup(() => { wanted = false; });
      untracked(() => void this.store.refresh().then(read => {
        if (!wanted) return;
        const row = this.store.snapshot()?.terminals.find(row => 'terminalId' in link ? row.id === link.terminalId : row.agent?.handle === link.runId);
        if (row) this.store.active.set(row.id);
        else if (read) this.store.error.set('This terminal is no longer available.');
        this.linkHandled.emit();
      }));
    });
  }

  /** Showing a task without terminals opens one: once each time the panel is
   * opened, and once more if the engine that had them was replaced. */
  private openOnce(): void {
    const opened = linkedSignal<{ key: string; presenting: boolean }, string>({
      source: () => {
        const target = this.store.selection();
        return { key: this.visible() && target ? `${target.scopeId}:${target.taskId}` : '', presenting: this.presenting() };
      },
      computation: ({ key, presenting }, previous) => presenting || previous?.value === key ? key : '',
    });
    let last = '', tried = false;
    afterRenderEffect(onCleanup => {
      const key = opened(), reachable = this.reachable();
      if (key !== last) { last = key; tried = false; }
      if (!key || !reachable || tried) return;
      tried = true;
      const controller = new AbortController();
      onCleanup(() => { controller.abort(); this.opening.set(false); });
      untracked(() => {
        this.opening.set(true);
        void this.open(controller.signal).finally(() => { if (!controller.signal.aborted) this.opening.set(false); });
      });
    });
  }
  private async open(signal: AbortSignal): Promise<void> {
    const restoring = this.restoreOnly(), linked = !!this.link();
    const read = await this.store.refresh();
    if (restoring && !signal.aborted) this.restored.emit();
    if (restoring || linked || !read || signal.aborted || this.store.busy() || this.store.snapshot()?.terminals.length) return;
    await this.create(undefined, signal);
  }

  private followCurrent(): void {
    afterRenderEffect(() => {
      const row = this.current(), host = this.host()?.nativeElement, target = this.store.selection();
      const visibleKey = row && host && target && this.visible() && this.reachable() ? `${target.scopeId}:${row.id}:${row.generation}` : '';
      const key = this.presenting() ? visibleKey : '';
      // Attaching reads and writes the rows, which must not attach it anew.
      untracked(() => {
        if (this.focusedKey !== visibleKey) this.focusedKey = '';
        if (key === this.attachedKey) return;
        if (!key && visibleKey && this.attached?.surface.terminal.textarea === document.activeElement) this.focusedKey = visibleKey;
        this.detach();
        this.attachedKey = key;
        if (key && row && host && target) void this.attach(row, target, host);
      });
    });
  }

  private detach(): void {
    this.epoch++;
    clearTimeout(this.retry);
    this.attachedKey = '';
    const screen = this.attached;
    this.attached = undefined;
    if (!screen) return;
    this.disconnect(screen);
    screen.surface.detach();
  }
  private disconnect(screen: Screen): void {
    if (!screen.connection) return;
    screen.settled = screen.connection.settled();
    screen.connection.dispose();
    screen.connection = undefined;
  }
  private forgetScreens(which: (screen: Screen) => boolean): void {
    for (const [id, screen] of this.screens) {
      if (!which(screen)) continue;
      if (screen === this.attached) this.detach();
      this.disconnect(screen);
      screen.surface.dispose();
      this.screens.delete(id);
    }
  }

  private async attach(row: TaskTerminal, target: TerminalSelection, host: HTMLElement): Promise<void> {
    const { epoch } = this;
    let screen = this.screens.get(row.id);
    if (!screen) {
      const { TerminalSurface } = await import('./terminal-surface');
      await prepareTerminalFonts();
      if (epoch !== this.epoch) return;
      screen = { surface: this.surface(TerminalSurface, row.id), terminalId: row.id, taskId: row.taskId, settled: Promise.resolve(), attempts: 0 };
    }
    this.screens.delete(row.id);
    this.screens.set(row.id, screen);
    if (this.screens.size > SCREENS) {
      const oldest = this.screens.keys().next().value;
      this.forgetScreens(screen => screen.terminalId === oldest);
    }
    this.attached = screen;
    this.notice.set('');
    const { surface } = screen, build = this.store.snapshot()?.windowsBuild;
    if (build) surface.terminal.options.windowsPty = { backend: 'conpty', buildNumber: build };
    surface.localEcho.setEnabled(this.preferences().prediction === 'auto');
    surface.setEnded(!row.alive && row.status !== 'starting');
    surface.attach(host);
    const restore = this.focusedKey === this.attachedKey && document.activeElement === document.body;
    this.focusedKey = '';
    if (this.focusOnAttach || restore) { this.focusOnAttach = false; surface.focus(); }
    screen.attempts = 0;
    await this.connect(screen, target, epoch);
  }
  private surface(Surface: typeof TerminalSurface, id: number): TerminalSurface {
    const screen = () => this.screens.get(id);
    return new Surface(
      data => screen()?.connection?.input(data) ?? false,
      room => {
        const shown = screen();
        if (!shown) return;
        shown.room = room;
        shown.connection?.resize(room);
      },
      () => this.styles.retain(),
      { binary: data => { screen()?.connection?.input(data, true); }, focused: () => screen()?.connection?.focus() },
    );
  }

  private async connect(screen: Screen, target: TerminalSelection, epoch: number): Promise<void> {
    // What the last connection brought is still being drawn, and counts.
    await screen.settled;
    if (epoch !== this.epoch) return;
    const { surface } = screen, current = () => epoch === this.epoch && screen.connection === connection;
    const connection: TerminalConnection = new TerminalConnection(this.bridge, target.scopeId,
      { taskId: target.taskId, terminalId: screen.terminalId, generation: surface.generation, after: surface.at }, surface, {
        row: row => {
          if (!current()) return;
          screen.attempts = 0;
          this.notice.set('');
          surface.setEnded(!row.alive && row.status !== 'starting');
          this.store.accept(row);
        },
        writable: writable => { if (current()) surface.setEnabled(writable); },
        notice: message => { if (current()) this.notice.set(message); },
        ended: lost => {
          if (!current()) return;
          this.disconnect(screen);
          surface.setEnabled(false);
          // It was closed or started anew, and the list knows which.
          if (!lost) return void this.store.refresh();
          if (screen.attempts) this.notice.set('Terminal connection lost. Reconnecting…');
          this.retry = setTimeout(() => void this.connect(screen, target, epoch), Math.min(15_000, 250 * 2 ** screen.attempts++));
        },
      });
    screen.connection = connection;
    if (screen.room) connection.resize(screen.room);
    if (surface.terminal.element?.contains(document.activeElement)) connection.focus();
  }

  async create(script?: string, opening?: AbortSignal): Promise<void> {
    const target = this.store.selection(), host = this.host()?.nativeElement;
    await this.preferencesRead;
    const { initialTerminalSize } = await import('./terminal-surface');
    await prepareTerminalFonts();
    if (opening?.aborted || target !== this.store.selection()) return;
    // A terminal that opens by itself may be late, and the person elsewhere by then.
    if (!opening) this.focusOnAttach = true;
    const size = host && initialTerminalSize(host), { profile } = this.preferences();
    if (!await this.store.create({ ...(size ? { size } : {}), ...(script ? { script } : profile ? { profile } : {}) })) this.focusOnAttach = false;
  }
  private async readPreferences(scope: string): Promise<void> {
    const reply = await this.bridge.taskTerminalPreferences(scope).catch(() => undefined);
    if (!reply?.ok || this.store.selection()?.scopeId !== scope) return;
    this.preferences.set(reply.value);
    for (const { surface } of this.screens.values()) surface.localEcho.setEnabled(reply.value.prediction === 'auto');
  }

  interrupt(id: string): void {
    const row = this.store.snapshot()?.terminals.find(row => row.id === Number(id));
    if (row) void this.store.act(row, { type: 'interrupt' });
  }
  rerun(id: string): void {
    const row = this.store.snapshot()?.terminals.find(row => row.id === Number(id));
    if (row) void this.store.act(row, { type: 'rerun' });
  }
  async act(row: TaskTerminal, operation: TaskTerminalOperation): Promise<void> {
    if (await this.store.act(row, operation) && operation.type === 'take-keyboard' && this.attached?.terminalId === row.id) this.attached.surface.focus();
  }
  async close(id: string): Promise<void> {
    const closing = this.store.close(Number(id));
    if (this.visible() && this.store.snapshot()?.terminals.length === 0) this.lastClosed.emit();
    await closing;
  }
  selected(id: string): void {
    this.searchResult.set('');
    this.searchMatches.set(null);
    if (this.store.active() === Number(id)) this.attached?.surface.focus();
    else {
      this.focusOnAttach = true;
      this.store.active.set(Number(id));
    }
  }
  dismissNotice(): void {
    this.notice.set('');
    this.attached?.surface.focus();
  }
  find({ query, backwards }: { query: string; backwards: boolean }): void {
    const found = this.attached?.surface.search(query, backwards), result = query ? found : undefined;
    this.searchMatches.set(result ? result.matches : null);
    this.searchResult.set(!result ? '' : result.matches ? `${result.current} of ${result.matches}${result.matches === 1000 ? '+' : ''}` : 'No results');
  }

  async ask(): Promise<void> {
    const row = this.current(), target = this.store.selection(), sessionId = this.sessionId();
    if (!row || !target || !sessionId || row.exitCode === null) return;
    const { taskId, id: terminalId, generation } = row;
    const reply = await this.bridge.taskTerminalContext(target.scopeId, { taskId, terminalId, generation }).catch(() => undefined);
    if (!reply?.ok || target !== this.store.selection() || sessionId !== this.sessionId() || this.current()?.generation !== generation) return;
    this.question.emit({ sessionId, scopeId: target.scopeId, taskId, command: row.command ?? row.title, code: row.exitCode, output: reply.value });
  }
  openPort(port: number, copy = false): void {
    const target = this.store.selection(), row = this.current();
    if (target && row?.services.some(service => service.port === port))
      (copy ? this.browserCopyRequested : this.browserRequested).emit({ ...target, terminalId: row.id, port });
  }
}
