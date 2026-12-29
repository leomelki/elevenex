import { DatePipe } from '@angular/common';
import {
  ChangeDetectionStrategy, Component, ElementRef, Injector, afterNextRender, computed, inject, linkedSignal, output,
  signal, viewChild,
} from '@angular/core';
import type { InboxDecision, InboxEvent, InboxOutcome } from '@elevenex/shared';
import { ButtonComponent, DropdownComponent, FoldComponent, IconButtonComponent, IconComponent, SkeletonComponent, ToastComponent, TooltipDirective } from '../ui';
import { InboxActions, target } from './inbox-actions';
import { InboxActivityComponent } from './inbox-activity.component';
import { InboxComposerComponent } from './inbox-composer.component';
import { InboxControlsComponent } from './inbox-controls.component';
import { InboxLinePipe, ownerLabel } from './inbox-labels';
import { InboxMarkComponent, InboxStatusComponent } from './inbox-marks';
import { InboxProseComponent, type InboxSource } from './inbox-prose.component';
import { InboxSidebarComponent } from './inbox-sidebar.component';
import { InboxStore } from './inbox.store';

@Component({
  selector: 'ex-inbox',
  imports: [DatePipe, ButtonComponent, DropdownComponent, FoldComponent, IconButtonComponent, IconComponent, SkeletonComponent, ToastComponent,
    TooltipDirective, InboxActivityComponent, InboxComposerComponent, InboxControlsComponent, InboxMarkComponent, InboxStatusComponent,
    InboxLinePipe, InboxProseComponent, InboxSidebarComponent],
  templateUrl: './inbox.component.html',
  styleUrl: './inbox.component.css',
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { '(keydown)': 'shortcut($event)', '[class.list]': 'showList()' },
})
export class InboxComponent {
  readonly closed = output<void>();
  readonly sourceRequested = output<InboxSource>();
  protected readonly store = inject(InboxStore);
  protected readonly actions = inject(InboxActions);
  protected readonly ownerLabel = ownerLabel;
  private readonly injector = inject(Injector);
  private readonly root = inject<ElementRef<HTMLElement>>(ElementRef).nativeElement;
  private readonly paper = viewChild.required<ElementRef<HTMLElement>>('paper');
  private readonly composer = viewChild.required(InboxComposerComponent);
  protected readonly showList = signal(false);
  protected readonly activity = linkedSignal({ source: this.store.place, computation: () => false });
  protected readonly expanded = linkedSignal({ source: this.store.place, computation: () => false });
  protected readonly original = linkedSignal({ source: this.store.place, computation: () => false });
  protected readonly newProject = computed(() => {
    const place = this.store.place();
    return place?.kind === 'new' ? place.projectId : null;
  });
  protected readonly project = computed(() => {
    const row = this.store.summary(), id = this.newProject() ?? row?.projectId;
    return id ? this.store.projects().find(item => Number(item.id) === id) ?? { id: String(id), name: row?.project ?? '' } : null;
  });
  protected readonly projectOptions = computed(() => this.store.projects().map(project => ({ id: project.id, label: project.name })));
  protected readonly repoOptions = computed(() => this.store.repositories().map(repo => ({ id: String(repo.id), label: repo.name })));
  protected readonly projectView = computed(() => this.store.place()?.kind === 'project');
  protected readonly decisionId = linkedSignal({ source: this.store.place, computation: (): number | null => null });
  protected readonly decision = computed(() => {
    const decisions = this.store.detail()?.decisions;
    return decisions?.find(row => row.id === this.decisionId()) ?? decisions?.[0];
  });
  // Keep the result being read (and its feedback destination) pinned through newer publications.
  protected readonly result = linkedSignal({
    source: () => ({ place: this.store.place(), latest: this.store.detail()?.result }),
    computation: (next, previous): InboxEvent | undefined => {
      if (previous?.source.place === next.place && previous.value && previous.value.id !== next.latest?.id) return previous.value;
      return next.latest ?? undefined;
    },
  });
  protected readonly older = computed(() => this.result()?.id !== this.store.detail()?.result?.id || !!this.result()?.stale);
  protected readonly messages = computed(() => (this.store.detail()?.events ?? []).filter(event =>
    event.kind === 'message' || event.kind === 'reply' || event.kind === 'answer' || event.kind === 'correction' ||
    (event.kind === 'goal' && this.store.active()?.role === 'main')));
  protected readonly sources = computed(() => new Map(this.store.detail()?.events.map(event => [event.id, event])));
  protected readonly corrections = computed(() => this.store.detail()?.events.filter(event => event.kind === 'correction') ?? []);
  protected readonly projectRows = computed(() => this.store.work().items.filter(row => row.projectId === this.store.active()?.projectId));
  protected readonly issue = computed(() => this.store.detailError() || this.store.error());
  protected readonly queue = computed(() => [...this.store.attention().items].sort((a, b) =>
    Number(!!b.decisions || b.state === 'recovery') - Number(!!a.decisions || a.state === 'recovery')));
  protected readonly position = computed(() => this.queue().findIndex(row => row.id === this.store.selectedId()));
  protected readonly angles = Array.from({ length: 18 }, (_, i) => 'rotate(' + i * 10 + ')');

  constructor() {
    afterNextRender(() => this.paper().nativeElement.focus({ preventScroll: true }));
  }

  protected move(step: number): void {
    const queue = this.queue();
    if (!queue.length) return;
    const index = this.position();
    this.store.showOutcome(queue[index === -1 ? 0 : (index + step + queue.length) % queue.length]!.id);
    this.selected();
  }

  protected selected(writing = false): void {
    this.showList.set(false);
    this.activity.set(false);
    afterNextRender(() => {
      const paper = this.paper().nativeElement;
      paper.scrollTop = 0;
      if (writing || this.newProject()) this.composer().focus();
      else paper.focus({ preventScroll: true });
    }, { injector: this.injector });
  }

  protected list(): void {
    this.showList.set(true);
    afterNextRender(() => {
      const sidebar = this.root.querySelector('ex-inbox-sidebar');
      (sidebar?.querySelector<HTMLElement>('[aria-current]') ?? sidebar?.querySelector('button'))?.focus();
    }, { injector: this.injector });
  }

  protected write(kind?: 'decision' | 'result' | 'project' | 'outcome' | 'agent', steer = false): void {
    this.composer().focus(kind, steer);
  }

  protected viewResult(event: InboxEvent): void {
    this.result.set(event);
    this.selected();
    afterNextRender(() => this.write('result'), { injector: this.injector });
  }

  protected selectDecision(id: number): void {
    this.decisionId.set(id);
    afterNextRender(() => this.write('decision'), { injector: this.injector });
  }

  protected changeRepository(id: number): void {
    this.store.repositoryId.set(id);
    afterNextRender(() => this.composer().focus('new'), { injector: this.injector });
  }

  protected answer(row: InboxOutcome, decision: InboxDecision, text: string): void {
    void this.actions.submit({ kind: 'answer', ...target(row), requestId: crypto.randomUUID(), decisionId: decision.id, text });
  }
  protected accept(row: InboxOutcome, result: InboxEvent): void {
    if (this.older() || result.id !== row.resultId || row.state !== 'ready' || row.running || row.decisions) return;
    void this.actions.submit({ kind: 'accept', ...target(row), requestId: crypto.randomUUID(), resultId: result.id });
  }
  protected resume(row: InboxOutcome): void {
    void this.actions.submit({ kind: 'resume', ...target(row), requestId: crypto.randomUUID() });
  }

  protected shortcut(event: KeyboardEvent): void {
    if (event.defaultPrevented || event.isComposing || event.altKey || event.ctrlKey || event.metaKey ||
        !(event.target instanceof HTMLElement) || event.target.closest('input, textarea, select, [role=menu]')) return;
    const key = event.key.toLowerCase();
    if (key === 'escape') {
      if (this.showList()) this.selected();
      else if (this.activity()) this.activity.set(false);
      else this.closed.emit();
    } else if (key === 'n' && !event.repeat) { this.store.newGoal(); this.selected(); }
    else if (key === 'j' || key === 'k') this.move(key === 'j' ? 1 : -1);
    else if (key === '/' && !this.showList()) this.write();
    else return;
    event.preventDefault();
  }
}
