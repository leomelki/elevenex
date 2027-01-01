import {
  ChangeDetectionStrategy, Component, DestroyRef, ElementRef, Injector, afterNextRender, computed, inject, input, signal,
  viewChild, type OnInit,
} from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import type { BackendResult, TaskTerminal, TaskTerminalList, TaskTerminalScript } from '@elevenex/shared';
import { ButtonComponent, IconComponent, StatusGlyphComponent } from '../../ui';
import { PhoneWorkspace } from '../phone-workspace';
import { ToolPageComponent } from '../tools/tool-page.component';
import {
  identifies, isCurrent, operationResource, operationResult, review, sameProgram, stillApplies,
  terminalInventory, terminalStatus, visibleText, type TerminalPlace, type TerminalRequest,
} from './terminal-actions';
import { TerminalMemory } from './terminal-memory';
import { TerminalRunComponent } from './terminal-run.component';

@Component({
  selector: 'ex-phone-terminal-workspace',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [ToolPageComponent, ButtonComponent, IconComponent, StatusGlyphComponent, TerminalRunComponent],
  templateUrl: './terminal-workspace.component.html',
  styleUrl: './terminal-workspace.component.css',
  host: {
    '(document:visibilitychange)': 'visibility()', '(window:blur)': 'interrupted()', '(keydown.escape)': 'escape($event)',
  },
})
export class TerminalWorkspaceComponent implements OnInit {
  readonly place = input.required<TerminalPlace>();
  protected readonly hub = inject(PhoneWorkspace);
  private readonly root = inject<ElementRef<HTMLElement>>(ElementRef).nativeElement;
  private readonly injector = inject(Injector);
  private readonly lifetime = new AbortController();
  private readonly memory = inject(TerminalMemory);
  private readonly viewer = viewChild(TerminalRunComponent);
  protected readonly notes = computed(() => this.memory.task(this.hub, this.place().taskId));
  protected readonly inventory = signal<TaskTerminalList | null>(null);
  protected readonly row = signal<TaskTerminal | null>(null);
  protected readonly runNotes = computed(() => {
    const row = this.row();
    return row ? this.notes().forRun(row) : null;
  });
  protected readonly endedDrafts = computed(() => {
    const list = this.inventory();
    return list ? this.notes().endedDrafts(list) : [];
  });
  protected readonly discard = signal<string | null>(null);
  protected readonly problem = signal('');
  protected readonly reading = signal(false);
  protected readonly review = signal<TerminalRequest | null>(null);
  protected readonly checking = signal(false);
  protected readonly locked = computed(() => this.checking() || !!this.notes().action());
  protected readonly query = signal('');
  protected readonly count = signal(24);
  protected readonly scripts = computed(() => {
    const query = this.query().trim().toLocaleLowerCase();
    return (this.inventory()?.scripts ?? []).filter(script => !query ||
      (script.name + ' ' + script.command).toLocaleLowerCase().includes(query));
  });
  protected readonly describe = review;
  protected readonly status = terminalStatus;
  protected readonly visibleText = visibleText;
  private request?: AbortController;
  private dirty = false;
  private retired = false;
  private focusBeforeReview?: HTMLElement;
  private rowVersion = 0;
  private interruption = 0;

  constructor() {
    this.hub.store.terminalChanges.pipe(takeUntilDestroyed()).subscribe(taskId => {
      if (this.place().taskId === taskId) void this.refresh();
    });
    inject(DestroyRef).onDestroy(() => {
      this.request?.abort();
      this.lifetime.abort();
    });
  }

  ngOnInit(): void { void this.refresh(); }

  protected visibility(): void {
    if (document.hidden) this.interrupted();
    else void this.refresh();
  }

  protected interrupted(): void { this.interruption++; }

  protected escape(event: Event): void {
    if (!this.review() || !this.current()) return;
    event.preventDefault();
    event.stopPropagation();
    this.cancel();
  }

  protected open(runId?: string): void {
    if (!this.current()) return;
    this.hub.nav.open({ screen: 'terminal', taskId: this.place().taskId, runId });
  }

  protected launch(script?: TaskTerminalScript): void { this.ask({ type: 'create', script }); }

  protected ask(request: TerminalRequest): void {
    const inventory = this.inventory();
    if (!inventory || !this.current() || this.review() || this.locked()) return;
    if (request.type !== 'create' && !this.matchesCurrent(request.row)) return;
    this.focusBeforeReview = document.activeElement instanceof HTMLElement ? document.activeElement : undefined;
    this.problem.set('');
    this.review.set(request);
    afterNextRender(() => this.root.querySelector<HTMLElement>('.confirm h2')?.focus(), { injector: this.injector });
  }

  protected cancel(): void {
    if (this.locked()) return;
    this.review.set(null);
    const previous = this.focusBeforeReview;
    afterNextRender(() => {
      if (this.current() && previous?.isConnected) previous.focus({ preventScroll: true });
    }, { injector: this.injector });
  }

  protected changed(row: TaskTerminal): void {
    if (!this.current() || !this.matchesCurrent(row)) return;
    this.rowVersion++;
    this.row.set(row);
  }

  protected closed(): void {
    this.retired = true;
    this.row.set(null);
    if (!this.locked()) this.review.set(null);
    void this.refresh();
  }

  /** One read plus a trailing invalidation. An inventory update never detaches a live xterm. */
  protected async refresh(reconcile = false): Promise<void> {
    if (!this.current()) return;
    if (this.request || this.checking() || document.hidden) { this.dirty = true; return; }
    this.dirty = false;
    const controller = this.request = new AbortController();
    const version = this.rowVersion;
    this.reading.set(true);
    try {
      const result = await this.read(controller.signal);
      if (controller.signal.aborted || !this.current()) return;
      if (result.ok) {
        this.apply(result.value, version);
        if (reconcile && this.notes().action() === 'unknown') this.notes().action.set(null);
      } else this.problem.set(result.error.message);
    } catch {
      if (this.current() && !controller.signal.aborted) this.problem.set('Couldn’t read these terminals. Try refreshing.');
    } finally {
      if (this.request === controller) {
        this.request = undefined;
        this.reading.set(false);
        if (this.dirty) void this.refresh();
      }
    }
  }

  protected async confirm(): Promise<void> {
    const request = this.review();
    if (!request || !this.current() || this.locked() || document.hidden) return;
    this.checking.set(true);
    this.request?.abort();
    this.request = undefined;
    this.reading.set(false);
    const place = this.place(), signal = this.lifetime.signal, notes = this.notes();
    const interruption = this.interruption, version = this.rowVersion;
    let dispatched = false;
    try {
      const result = await this.read(signal);
      if (!this.current()) return;
      if (!result.ok) { this.problem.set(result.error.message); return; }
      if (document.hidden || interruption !== this.interruption) {
        this.problem.set('Review the action again after returning. Nothing was sent.');
        return;
      }
      const current = this.row();
      if (this.review() !== request || !stillApplies(request, result.value) || request.type !== 'create' &&
          (!current || !stillApplies(request, { ...result.value, terminals: [current] }))) {
        this.apply(result.value, version);
        this.problem.set('The terminal or script changed. Review it again. Nothing was sent.');
        return;
      }
      notes.action.set('pending');
      dispatched = true;
      const reply = await this.hub.connection.engine.request(place, operationResource(request),
        value => operationResult(value, request, place.taskId), { signal });
      if (!this.current()) { notes.action.set('unknown'); return; }
      notes.action.set(null);
      if (!reply.ok) {
        if (reply.error.code === 'outcome-unknown' || reply.error.code === 'transport' ||
            reply.error.code === 'timeout' || reply.error.code === 'stale-scope') notes.action.set('unknown');
        else if (request.type === 'close' && reply.error.reason === 'stale-terminal') {
          this.problem.set('The terminal restarted. Open All terminals to review the new run.');
        } else if (request.type === 'close' && (reply.error.status === 400 || reply.error.status === 405)) {
          this.problem.set('Update Elevenex on the computer to close this run safely from your phone.');
        } else this.problem.set(reply.error.message);
        return;
      }
      if (request.type === 'act') this.viewer()?.completed(request.operation.type);
      if (request.type === 'close') {
        this.open();
      } else if (reply.value) {
        this.open(reply.value.generation);
      } else if (request.type === 'act' && (request.operation.type === 'unshare' || request.operation.type === 'share')) {
        // The old handle stops resolving once a share changes. Keep this generation.
        this.open(request.row.generation);
      }
    } catch {
      if (dispatched) notes.action.set('unknown');
      else if (this.current()) this.problem.set('Couldn’t verify this action. Nothing was sent.');
    } finally {
      if (this.current()) {
        this.checking.set(false);
        this.review.set(null);
        void this.refresh();
      }
    }
  }

  private read(signal: AbortSignal): Promise<BackendResult<TaskTerminalList>> {
    const place = this.place();
    return this.hub.connection.engine.request(place, { kind: 'terminals' }, data => terminalInventory(data, place.taskId),
      { signal, limit: 4 * 1024 * 1024 });
  }

  private apply(list: TaskTerminalList, version: number): void {
    this.notes().reconcile(list);
    this.inventory.set(list);
    const id = this.place().runId;
    if (!id || this.retired) return;
    const row = list.terminals.find(item => identifies(item, id)), previous = this.row();
    if (!row || previous && !sameProgram(row, previous)) {
      if (previous) this.closed();
      return;
    }
    if (version === this.rowVersion) this.row.set(row);
  }

  private matchesCurrent(row: TaskTerminal): boolean {
    const current = this.row();
    return !!current && sameProgram(row, current) && identifies(row, this.place().runId!);
  }

  private current(): boolean {
    return !this.lifetime.signal.aborted && isCurrent(this.hub, this.place());
  }
}
