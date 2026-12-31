import {
  ChangeDetectionStrategy, Component, DestroyRef, computed, effect, inject, input, signal, untracked,
} from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import {
  taskAppRun, taskAppRuns, type TaskAppAction, type TaskAppProblem, type TaskAppRun, type TaskAppState,
} from '@elevenex/shared';
import { accepted } from '../../../backend/http/workspace-values';
import { invalidResponse } from '../../../backend/http/transport';
import { ButtonComponent, IconComponent, StatusGlyphComponent, type Status } from '../../../ui';
import type { ViewerRoute } from '../../navigation/phone-route';
import { ViewerMemory } from '../viewer-memory';
import { ViewerSession } from '../viewer-session';
import { AppOutputComponent } from './app-output.component';
import { AppScreenComponent } from './app-screen.component';

const labels: Record<TaskAppState, string> = {
  asking: 'Awaiting launch', starting: 'Starting', running: 'Running', stopping: 'Stopping',
  exited: 'Exited', stopped: 'Stopped', declined: 'Declined', failed: 'Failed', lost: 'Ended with the engine',
};
const setup: Record<TaskAppProblem, string> = {
  'missing-helper': 'Update Elevenex on the computer to run apps.',
  'windows-session': 'Sign in and unlock the Windows desktop.',
  'windows-capture': 'Check Windows graphics drivers and video encoding support. You can still read output.',
  'macos-session': 'Sign in and unlock the Mac.',
  'macos-screen-recording': 'Elevenex Agent needs Screen Recording access on the Mac to show this window.',
  'macos-accessibility': 'Elevenex Agent needs Accessibility access on the Mac for input. You can still watch.',
  'macos-desktop-connection': 'Check the Elevenex Agent connection on the unlocked Mac.',
  'linux-display-tools': 'The computer needs python3, xvfb, dbus and ffmpeg for a private display.',
};
const allowed: Record<TaskAppAction, string> = {
  allow: 'Launch', decline: 'Decline', again: 'Launch again', stop: 'Stop app', help: 'Open setup on computer',
};

function possible(run: TaskAppRun, action: TaskAppAction): boolean {
  switch (action) {
    case 'allow': case 'decline': return run.state === 'asking';
    case 'stop': return run.state === 'running' || run.state === 'starting';
    case 'help': return (run.state === 'asking' || run.state === 'running') &&
      ['windows-capture', 'macos-screen-recording', 'macos-accessibility', 'macos-desktop-connection'].includes(run.problem ?? '');
    case 'again': return !['asking', 'running', 'starting', 'stopping'].includes(run.state);
  }
}

/** Reveal argument boundaries, control characters and text direction before a launch. */
function argument(word: string): string {
  return (/^[\w./:=@%+,-]+$/.test(word) ? word : JSON.stringify(word))
    .replace(/[\u061c\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/g,
      c => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'));
}

export function runsFor(value: unknown, taskId: number): readonly TaskAppRun[] {
  const runs = taskAppRuns(value, taskId);
  if (new Set(runs.map(run => run.id)).size !== runs.length) throw invalidResponse();
  return runs;
}

@Component({
  selector: 'ex-phone-apps',
  imports: [AppOutputComponent, AppScreenComponent, ButtonComponent, IconComponent, StatusGlyphComponent],
  providers: [ViewerSession],
  templateUrl: './apps.component.html',
  styleUrl: './apps.component.css',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class AppsComponent {
  readonly route = input.required<Extract<ViewerRoute, { screen: 'apps' }>>();
  private readonly session = inject(ViewerSession);
  protected readonly hub = this.session.hub;
  private readonly place = inject(ViewerMemory).visit(this.hub);
  protected readonly machine = this.hub.connection.machine()?.name ?? 'the computer';
  protected readonly list = signal<readonly TaskAppRun[] | null>(null);
  protected readonly selected = computed(() => this.list()?.find(run => run.id === this.route().runId));
  protected readonly showingOutput = signal(!!this.place.output);
  protected readonly error = signal('');
  protected readonly notice = signal(this.place.unconfirmed ? 'The last request may have completed. Check this run and the app list.' : '');
  protected readonly busy = signal(false);
  protected readonly refreshing = signal(false);
  protected readonly actions = allowed;
  protected readonly setup = setup;
  protected readonly possible = possible;
  protected readonly argument = argument;
  protected readonly command = computed(() => this.selected()?.command.map(argument).join(' '));
  protected readonly confirmation = signal<{ run: TaskAppRun; action: TaskAppAction } | null>(null);
  private loading?: AbortController;
  private again = false;

  constructor() {
    this.hub.store.leadChanges.pipe(takeUntilDestroyed()).subscribe(change => {
      if (change.reset || change.apps.includes(this.session.target.taskId)) void this.refresh();
    });
    effect(() => {
      const visible = this.session.visible();
      untracked(() => {
        if (visible) void this.refresh();
        else {
          this.loading?.abort();
          this.loading = undefined;
          this.confirmation.set(null);
        }
      });
    });
    inject(DestroyRef).onDestroy(() => this.loading?.abort());
  }

  protected status(run: TaskAppRun): Status {
    switch (run.state) {
      case 'asking': return 'attention';
      case 'running': case 'starting': case 'stopping': return 'running';
      case 'failed': case 'lost': return 'failed';
      default: return run.exitCode ? 'failed' : 'done';
    }
  }

  protected label(run: TaskAppRun): string {
    if (run.state === 'asking' && run.problem) return 'Setup required';
    return run.state === 'exited' && run.exitCode !== null ? 'Exited · code ' + run.exitCode : labels[run.state];
  }

  protected toggleOutput(): void {
    this.showingOutput.set(this.place.output = !this.showingOutput());
  }

  protected async refresh(): Promise<void> {
    if (!this.session.current() || !this.session.visible()) return;
    if (this.loading || this.busy()) { this.again = true; return; }
    this.again = false;
    const controller = this.loading = new AbortController();
    this.refreshing.set(true);
    const result = await this.session.read({ kind: 'apps' }, value => runsFor(value, this.session.target.taskId),
      controller.signal, 4 * 1024 * 1024);
    if (controller.signal.aborted || !this.session.current()) return;
    this.loading = undefined;
    this.refreshing.set(false);
    this.error.set(result.ok ? '' : result.error.message);
    if (result.ok) {
      const old = this.selected();
      this.list.set(result.value);
      const run = this.selected();
      if (old && (!run || run.state !== old.state || run.problem !== old.problem ||
          run.sessionId !== old.sessionId || run.name !== old.name || run.folder !== old.folder ||
          JSON.stringify(run.command) !== JSON.stringify(old.command))) {
        this.confirmation.set(null);
      }
    }
    if (this.again) void this.refresh();
  }

  protected ask(run: TaskAppRun, action: TaskAppAction): void {
    if (run === this.selected() && possible(run, action) && this.session.current() && !this.busy() && !this.error()) {
      this.confirmation.set({ run, action });
      this.notice.set('');
    }
  }

  protected async confirm(): Promise<void> {
    const pending = this.confirmation(), run = this.selected();
    if (!pending || !run || pending.run.id !== run.id || !possible(run, pending.action) || this.busy() ||
        this.error() || !this.session.current() || !this.session.visible()) return;
    const { action } = pending;
    const { target } = this.session;
    this.confirmation.set(null);
    this.loading?.abort();
    this.loading = undefined;
    this.refreshing.set(false);
    this.busy.set(true);
    // Mutations outlive reads. A departure or unknown outcome always requires a fresh list.
    this.place.unconfirmed = true;
    try {
      const reply = await this.hub.connection.engine.request(target, { kind: 'apps', runId: run.id, body: { type: action } }, value => {
        if (action !== 'again') { accepted(value); return null; }
        const next = taskAppRun(value, target.taskId);
        if (next.id === run.id || next.sessionId !== run.sessionId || next.name !== run.name || next.folder !== run.folder ||
            JSON.stringify(next.command) !== JSON.stringify(run.command)) throw invalidResponse();
        return next;
      }, { limit: 512 * 1024 });
      if (!this.session.current()) return;
      if (reply.ok) {
        this.place.unconfirmed = false;
        if (reply.value) this.hub.nav.open({ screen: 'apps', taskId: target.taskId, runId: reply.value.id });
        else if (action === 'help') this.notice.set('Continue on ' + this.machine + '.');
      } else {
        this.place.unconfirmed = reply.error.code === 'outcome-unknown' || reply.error.code === 'unavailable' || (reply.error.status ?? 0) >= 500;
        this.notice.set(this.place.unconfirmed ? 'The request may have completed. Check this run and the app list.' : reply.error.message);
      }
    } catch {
      if (this.session.current()) this.notice.set('No answer. Check the app list before trying again.');
    } finally {
      if (this.session.current()) {
        this.busy.set(false);
        void this.refresh();
      }
    }
  }
}
