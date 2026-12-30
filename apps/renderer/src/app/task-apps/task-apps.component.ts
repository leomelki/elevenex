import { ChangeDetectionStrategy, Component, DestroyRef, computed, effect, inject, input, output, signal, untracked } from '@angular/core';
import type { Observable } from 'rxjs';
import { NgTemplateOutlet } from '@angular/common';
import type { TaskAppAction, TaskAppRun, TaskAppState } from '@elevenex/shared';
import { ELEVENEX_BRIDGE } from '../backend/backend-client.service';
import { sameBackendData } from '../backend/same-backend-data';
import { WindowVisibilityService } from '../shell/window-visibility.service';
import { ButtonComponent, FoldComponent, IconButtonComponent, IconComponent, TooltipDirective } from '../ui';
import { ViewTabsComponent, type ViewTab } from '../views';
import { AppStreamComponent } from './app-stream.component';
import { TaskAppSetupComponent } from './task-app-setup.component';
import { actionProblem, hostName, readProblem, type AppPlace, type AppProblem, type Failure } from './app-recovery';

interface AppTarget { readonly scopeId: string; readonly taskId: number }
interface RunLink extends AppTarget { readonly runId: string }
interface Snapshot extends AppTarget { readonly runs: readonly TaskAppRun[] }
/** A failed action stays visible only while the app is still in the state it failed in. */
interface ActionFailure { readonly problem: AppProblem; readonly state: TaskAppState }

const RECENT_TASKS = 4;
/** Ended apps that keep a tab: the last ones are looked at again, older ones hardly ever. */
const ENDED_TABS = 2;
/** Text kept of an output that is followed. */
const LONGEST_LOG = 256 * 1024;
/** Output is not announced, so an open log looks for more. */
const LOG_PAUSE = 1000;
/** A window of its own gets no announcements either. */
const LIST_PAUSE = 2500;

const labels: Record<TaskAppState, string> = {
  asking: 'Awaiting launch', starting: 'Starting', running: 'Running', stopping: 'Stopping',
  exited: 'Exited', stopped: 'Stopped', declined: 'Declined', failed: 'Failed', lost: 'Ended with the engine',
};
/** Steady dot while running, spinner while changing state; ended apps stay quiet. */
const tabStatus: Record<TaskAppState, ViewTab['status']> = {
  asking: 'idle', starting: 'running', running: 'serving', stopping: 'running',
  exited: 'idle', stopped: 'idle', declined: 'idle', failed: 'failed', lost: 'idle',
};
function isActive(run: TaskAppRun): boolean {
  return run.state === 'asking' || run.state === 'starting' || run.state === 'running' || run.state === 'stopping';
}
/** Invisible characters that could disguise an argument; shown as escapes instead. */
const hiddenCharacters = /[\u061c\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/g;
/** Arguments made only of these characters read unambiguously without quotes. */
const plainArgument = /^[\w./:=@%+,-]+$/;
/**
 * One readable line that still shows where arguments begin and end: any that is empty or
 * contains spaces, quotes or other characters is quoted as JSON, which also escapes controls.
 */
function formatCommand(command: readonly string[]): string {
  return command
    .map(part => plainArgument.test(part) ? part : JSON.stringify(part))
    .join(' ')
    .replace(hiddenCharacters, c => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'));
}

/** The Apps panel: what agents started for a task, what they ask to start, and the picture of one of them. */
@Component({
  selector: 'ex-task-apps',
  imports: [AppStreamComponent, TaskAppSetupComponent, ButtonComponent, FoldComponent, IconButtonComponent, IconComponent, NgTemplateOutlet, TooltipDirective, ViewTabsComponent],
  templateUrl: './task-apps.component.html', styleUrl: './task-apps.component.css', changeDetection: ChangeDetectionStrategy.OnPush,
})
export class TaskAppsComponent {
  readonly scopeId = input<string | null>(null);
  readonly taskId = input<number | null>(null);
  readonly machine = input('');
  readonly remote = input(false);
  /** Tasks whose apps changed. Without it the list is read every few seconds. */
  readonly changes = input<Observable<number> | null>(null);
  readonly monitor = input(true);
  readonly viewerVisible = input(true);
  readonly link = input<RunLink | null>(null);
  readonly linkHandled = output<RunLink>();
  /** This window shows only one app. */
  readonly standalone = input(false);
  /** A Windows engine without the desktop session: apps cannot start until it switches. */
  readonly backgroundSession = input(false);
  /** The task has no apps to show. */
  readonly idle = output<void>();
  readonly desktopSessionRequested = output<void>();

  private readonly bridge = inject(ELEVENEX_BRIDGE);
  private readonly visibility = inject(WindowVisibilityService);
  private readonly snapshot = signal<Snapshot | null>(null, { equal: sameBackendData });
  private readonly current = computed(() => {
    const snapshot = this.snapshot();
    return snapshot && this.matches(snapshot) ? snapshot : null;
  });
  readonly runs = computed(() => this.current()?.runs ?? []);
  readonly hasActiveApp = computed(() => this.runs().some(isActive));
  readonly selected = signal('');
  readonly run = computed(() => this.runs().find(run => run.id === this.selected()));
  readonly tabs = computed<readonly ViewTab[]>(() => {
    let ended = 0;
    const shown = this.runs().filter(run => run.id === this.selected() || !this.standalone() && (isActive(run) || ended++ < ENDED_TABS));
    return shown.map(run => ({
      id: run.id, title: run.name, tip: `${run.name} · ${this.stateLabel(run)}`,
      icon: run.state === 'asking' ? 'hand' : 'window', status: tabStatus[run.state], statusLabel: this.stateLabel(run),
    }));
  });
  readonly command = computed(() => formatCommand(this.run()?.command ?? []));
  readonly loading = computed(() => this.monitor() && !this.current());
  readonly place = computed<AppPlace>(() => ({ machine: this.machine(), remote: this.remote() }));
  readonly host = computed(() => hostName(this.place()));
  readonly readFailure = signal<AppProblem | null>(null);
  private readonly actionFailure = signal<ActionFailure | null>(null);
  readonly actionProblem = computed(() => {
    const failure = this.actionFailure();
    return failure && this.run()?.state === failure.state ? failure.problem : null;
  });
  readonly feedback = signal('');
  readonly actual = signal(false);
  /** It is shown in a window of its own. */
  readonly detached = signal(false);
  readonly logsOpen = signal(false);
  readonly logs = signal<string | null>(null);
  readonly logsFailure = signal<AppProblem | null>(null);
  readonly busy = signal<TaskAppAction | 'pop-out' | null>(null);

  private readonly recent = new Map<number, { readonly snapshot: Snapshot; readonly selected: string }>();
  private target: AppTarget | null = null;
  private lastLink: RunLink | null = null;
  /** Of the task that is shown. Replies for an earlier one are dropped. */
  private generation = 0;
  private reading = false;
  private readAgain = false;
  private timer?: ReturnType<typeof setTimeout>;
  private logTimer?: ReturnType<typeof setTimeout>;
  private logPosition: number | null = null;
  private logReading = 0;

  constructor() {
    let monitored = false;
    effect(() => {
      const scopeId = this.scopeId(), taskId = this.taskId(), link = this.link();
      const monitor = this.monitor() && !this.visibility.hidden();
      untracked(() => {
        const resumed = monitor && !monitored;
        monitored = monitor;
        const changed = this.target?.scopeId !== (scopeId && taskId ? scopeId : undefined) || this.target?.taskId !== taskId;
        if (changed) this.show(scopeId && taskId ? { scopeId, taskId } : null);
        const linked = link !== null && link !== this.lastLink && this.matches(link);
        this.lastLink = link;
        if (linked) {
          this.select(link.runId);
          this.linkHandled.emit(link);
        }
        if (!monitor) clearTimeout(this.timer);
        else if (resumed || changed || linked) void this.refresh();
      });
    });
    effect(cleanUp => {
      const changes = this.changes()?.subscribe(task => { if (task === this.taskId()) void this.refresh(); });
      cleanUp(() => changes?.unsubscribe());
    });
    effect(() => {
      const following = this.logsOpen() && this.viewerVisible() && !this.visibility.hidden() && !!this.run();
      untracked(() => {
        this.logReading++;
        clearTimeout(this.logTimer);
        if (following) void this.readLogs();
      });
    });
    inject(DestroyRef).onDestroy(() => {
      this.generation++;
      this.logReading++;
      clearTimeout(this.timer);
      clearTimeout(this.logTimer);
    });
  }

  private matches(target: AppTarget): boolean {
    return target.scopeId === this.scopeId() && target.taskId === this.taskId();
  }

  private show(target: AppTarget | null): void {
    this.generation++;
    clearTimeout(this.timer);
    this.reading = this.readAgain = false;
    const previous = this.snapshot();
    if (target?.scopeId !== this.target?.scopeId) this.recent.clear();
    else if (previous?.runs.some(isActive)) {
      this.recent.set(previous.taskId, { snapshot: previous, selected: this.selected() });
      if (this.recent.size > RECENT_TASKS) this.recent.delete(this.recent.keys().next().value!);
    }
    const known = target && this.recent.get(target.taskId);
    if (target) this.recent.delete(target.taskId);
    this.target = target;
    this.snapshot.set(known?.snapshot ?? null);
    this.select(known?.selected ?? '');
    this.readFailure.set(null);
  }

  async refresh(): Promise<void> {
    const target = this.target, generation = this.generation;
    if (!target || !this.monitor() || this.visibility.hidden()) return;
    if (this.reading) { this.readAgain = true; return; }
    this.reading = true;
    clearTimeout(this.timer);
    const current = () => generation === this.generation && this.matches(target);
    let failure: Failure | null = null;
    try {
      const reply = await this.bridge.taskAppList(target.scopeId, target.taskId);
      if (!current()) return;
      if (reply.ok) this.take({ ...target, runs: reply.value }); else failure = reply.error;
    } catch { failure = 'interrupted'; }
    if (!current()) return;
    this.reading = false;
    // What is known stays on the screen while a connection is restored.
    this.readFailure.set(failure && !this.current() ? readProblem(failure, this.place()) : null);
    if (this.readAgain) {
      this.readAgain = false;
      void this.refresh();
    } else if (!this.changes()) this.timer = setTimeout(() => void this.refresh(), LIST_PAUSE);
  }

  private take(snapshot: Snapshot): void {
    const before = this.run();
    this.snapshot.set(snapshot);
    if (before?.problem !== this.run()?.problem) this.feedback.set('');
    // Follow the agent to the next app once the one that was looked at has ended.
    const shown = this.run(), next = snapshot.runs.find(isActive);
    const moveOn = shown ? !!next && !isActive(shown) && !!before && isActive(before) : !this.linked();
    if (moveOn && !this.standalone()) this.select((next ?? snapshot.runs[0])?.id ?? '');
    if (!snapshot.runs.length && !this.linked()) this.idle.emit();
  }
  /** Somebody followed a link to an app that is not in the list. */
  private linked(): boolean { return !!this.lastLink && this.lastLink.runId === this.selected(); }

  select(id: string): void {
    if (id === this.selected()) return;
    this.selected.set(id);
    this.busy.set(null);
    this.actionFailure.set(null);
    this.detached.set(false);
    this.actual.set(false);
    this.feedback.set('');
    this.logsOpen.set(false);
    this.logs.set(null);
    this.logPosition = null;
    this.logsFailure.set(null);
  }

  stateLabel(run: TaskAppRun): string {
    if (run.state === 'asking' && run.problem) return 'Setup required';
    return run.state === 'exited' && run.exitCode ? `Exited with code ${run.exitCode}` : labels[run.state];
  }

  async readLogs(): Promise<void> {
    const { scopeId, taskId } = this.target ?? {}, run = this.run();
    if (!scopeId || !taskId || !run) return;
    const reading = ++this.logReading;
    let failure: Failure | null = null, more = false;
    try {
      const reply = await this.bridge.taskAppOutput(scopeId, taskId, run.id, this.logPosition);
      if (reading !== this.logReading) return;
      if (reply.ok) {
        const { text, next, gap } = reply.value;
        this.logs.update(known => (gap || known === null ? text : known + text).slice(-LONGEST_LOG));
        this.logPosition = next;
        more = reply.value.more;
      } else failure = reply.error;
    } catch { failure = 'interrupted'; }
    if (reading !== this.logReading) return;
    this.logsFailure.set(failure && readProblem(failure, this.place()));
    if (!failure && (more || isActive(this.run() ?? run))) this.logTimer = setTimeout(() => void this.readLogs(), more ? 0 : LOG_PAUSE);
  }

  async act(action: TaskAppAction): Promise<void> {
    const run = this.run();
    if (!run) return;
    this.feedback.set('');
    await this.carryOut(action, run, async (scope, task) => {
      const reply = await this.bridge.taskAppAct(scope, task, run.id, action);
      if (reply.ok && action === 'help') {
        const what = run.problem?.startsWith('macos-') ? 'the Elevenex Agent window' : 'Settings';
        this.feedback.set(this.remote() ? `Sent to ${this.host()}. Continue on its screen.` : `Look for ${what}.`);
      }
      if (reply.ok && reply.value) {
        const started = reply.value;
        this.snapshot.update(known => known && { ...known, runs: [started, ...known.runs.filter(other => other.id !== started.id)] });
        this.select(started.id);
      }
      return reply.ok ? null : reply.error;
    });
    if (action !== 'help') void this.refresh();
  }
  async popOut(): Promise<void> {
    const run = this.run();
    if (run) await this.carryOut('pop-out', run, async (scope, task) => {
      await this.bridge.taskAppPopOut(scope, task, run.id);
      this.detached.set(true);
      return null;
    });
  }
  private async carryOut(action: TaskAppAction | 'pop-out', run: TaskAppRun, work: (scope: string, task: number) => Promise<Failure | null>): Promise<void> {
    const target = this.target, generation = this.generation;
    if (!target || this.busy()) return;
    this.busy.set(action);
    this.actionFailure.set(null);
    let failure: Failure | null;
    try { failure = await work(target.scopeId, target.taskId); }
    catch { failure = 'interrupted'; }
    if (generation !== this.generation || this.selected() !== run.id) return;
    this.busy.set(null);
    if (failure) this.actionFailure.set({ problem: actionProblem(action, failure, run.name, this.place()), state: run.state });
  }
  dismissAction(): void { this.actionFailure.set(null); }

  async copySetup(text: string): Promise<void> {
    const id = this.selected();
    let message = this.remote() ? `Steps copied. Send them to someone at ${this.host()}.` : 'Steps copied.';
    try { await this.bridge.writeClipboardText(text); }
    catch { message = 'Couldn\'t copy. Select the text instead.'; }
    if (id === this.selected()) this.feedback.set(message);
  }
}
