import {
  ChangeDetectionStrategy,
  Component,
  ElementRef,
  Injector,
  afterNextRender,
  computed,
  effect,
  inject,
  input,
  linkedSignal,
  output,
  signal,
  untracked,
} from '@angular/core';
import { TaskConfirmationComponent } from './task-confirmation.component';
import { EaseSwapComponent, FoldComponent, IconButtonComponent, IconComponent, SkeletonComponent } from '../ui';
import { AgentMarkComponent } from '../conversation/composer/agent-mark.component';
import { TaskPeekDirective, TaskToolActionsComponent, type TaskPeekProvider, type TaskToolRequest } from '../tasks';
import { VisibleTaskPreviewDirective } from './visible-task-preview.directive';
import { LeadTaskPageComponent } from './lead-task-page.component';
import { LeadSignalComponent } from './lead-signal.component';
import { count, entrySignal, joinWords, type LeadSignal } from './lead-signal';
import type { LeadEntryView, LeadMessageState, LeadTasksLead } from './lead.models';

export interface LeadTaskCard {
  readonly entry: LeadEntryView;
  readonly number: number;
  readonly signal: LeadSignal;
  /** The glyph alone; the state words carry the trailing facts. */
  readonly glyph: LeadSignal;
  /** The state in words (§4.5). */
  readonly state: string;
  readonly tone: 'attention' | 'failed' | 'running' | 'review' | 'done' | 'planned' | 'quiet';
  readonly canStop: boolean;
}

/** The card's state in words, from the entry's dominant signal (§3, §4.5). */
export function cardState(entry: LeadEntryView, signal: LeadSignal, numberOf: (entryKey: string) => number | undefined): Pick<LeadTaskCard, 'state' | 'tone'> {
  switch (signal.kind) {
    case 'attention': return { state: 'Waiting on you', tone: 'attention' };
    case 'failed': return { state: 'Failed · Retry?', tone: 'failed' };
    case 'running':
      return entry.longCommand
        ? { state: `Running ${entry.longCommand.command} · ${entry.longCommand.elapsed}`, tone: 'running' }
        : { state: entry.elapsed ? `Working · ${entry.elapsed}` : 'Working', tone: 'running' };
    case 'quiet': return { state: `Quiet · ${entry.quietFor ? `${entry.quietFor} · ` : ''}nothing running`, tone: 'quiet' };
    case 'asked': return { state: 'Asked the lead', tone: 'running' };
    case 'review': return { state: entry.pr ? `Ready for review · ${entry.pr}` : 'Ready for review', tone: 'review' };
    case 'done': return { state: signal.label, tone: 'done' };
    case 'planned': {
      if (entry.stage === 'starting') return { state: 'Starting', tone: 'planned' };
      if (entry.waitingOn === 'slot' && entry.queueReason) return { state: `Queued · ${entry.queueReason}`, tone: 'planned' };
      const after = (entry.after ?? []).map(key => numberOf(key)).filter((value): value is number => value !== undefined);
      return { state: after.length ? `Up next · after ${joinWords(after.map(String))}` : 'Up next', tone: 'planned' };
    }
    default:
      return { state: entry.elapsed ? `Reported · ${entry.elapsed}` : 'Reported', tone: 'done' };
  }
}

/**
 * The Tasks side view of a lead (§4.5): a one-line summary, then every entry
 * in plan order, never re-sorted. A card shows its agent, title and state in
 * words, the live line, then branch, diff and PR. Hover or focus replaces the
 * state with Message, Take over and Stop. A message opens a field under the
 * card; its lead sees it too.
 */
@Component({
  selector: 'ex-lead-tasks',
  imports: [TaskConfirmationComponent, EaseSwapComponent, FoldComponent, IconButtonComponent, IconComponent, SkeletonComponent, AgentMarkComponent, LeadSignalComponent, TaskToolActionsComponent, TaskPeekDirective, VisibleTaskPreviewDirective, LeadTaskPageComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './lead-tasks.component.html',
  styleUrl: './lead-tasks.component.css',
  host: { '(focusin)': 'remember($event)' },
})
export class LeadTasksComponent {
  readonly lead = input.required<LeadTasksLead>();
  /** Plan order. Released entries are left out: they are yours now. */
  readonly entries = input<readonly LeadEntryView[]>([]);
  readonly selectedTask = input<string | null>(null);
  readonly inspect = input(false);
  /** The owner is still reading the entries: skeleton cards instead of an empty plan. */
  readonly loading = input(false);
  /** Messages in flight or failed, by task ID. A settled message is absent. */
  readonly messageStates = input<ReadonlyMap<string, LeadMessageState>>(new Map());
  readonly moving = input<ReadonlySet<number>>(new Set());
  readonly disabled = input(false);
  readonly stoppedTask = input<string | null>(null);
  readonly openTask = output<string>();
  readonly peek = input<TaskPeekProvider | null>(null);
  readonly pageVersions = input<ReadonlyMap<string, string>>(new Map());
  readonly toolRequested = output<TaskToolRequest>();
  readonly openDecision = output<string>();
  readonly messageRequested = output<{ readonly taskId: string; readonly text: string }>();
  readonly takeOver = output<string>();
  readonly stopRequested = output<string>();

  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef).nativeElement;
  private readonly injector = inject(Injector);
  /** The open message field, by entry key, and its retained draft. */
  protected readonly messaging = linkedSignal({ source: () => this.lead().id, computation: (): string | null => null });
  protected readonly drafts = linkedSignal({ source: () => this.lead().id, computation: (): ReadonlyMap<string, string> => new Map() });
  /** Sends awaiting their outcome, by entry key. */
  private readonly pending = linkedSignal({ source: () => this.lead().id, computation: (): ReadonlySet<string> => new Set() });
  private readonly requested = signal<{ key: string; identity: string; kind: 'take' | 'stop' } | null>(null);
  protected readonly confirmation = computed(() => {
    const request = this.requested(), card = this.cards().find(item => item.entry.entryKey === request?.key);
    if (!request || !card || this.disabled() || this.identity(card) !== request.identity ||
      (request.kind === 'stop' && !card.canStop)) return null;
    return request;
  });
  private focusKey: string | null = null;
  private order: readonly string[] = [];

  protected readonly cards = computed<readonly LeadTaskCard[]>(() => {
    const entries = this.entries().filter(entry => entry.stage !== 'released');
    const numbers = new Map(entries.map((entry, index) => [entry.entryKey, index + 1]));
    const titles = new Map(entries.map(entry => [entry.entryKey, entry.title]));
    return entries.map((entry, index) => {
      const signal = entrySignal(entry, this.lead().title, key => titles.get(key));
      return {
        entry,
        number: index + 1,
        signal,
        glyph: { kind: signal.kind, label: signal.label },
        ...cardState(entry, signal, key => numbers.get(key)),
        canStop: !!entry.taskId && (signal.kind === 'running' || signal.kind === 'quiet' || signal.kind === 'asked'),
      };
    });
  });
  protected readonly summary = computed(() => {
    const cards = this.cards();
    if (!cards.length) return 'No tasks yet';
    const tally = (...tones: LeadTaskCard['tone'][]) => cards.filter(card => tones.includes(card.tone)).length;
    const waiting = tally('attention'), failed = tally('failed'), working = tally('running', 'quiet');
    const ready = tally('review'), next = tally('planned');
    return [
      count(cards.length, 'task', 'tasks'),
      waiting && `${waiting} waiting on you`,
      failed && `${failed} failed`,
      working && `${working} working`,
      ready && `${ready} ready`,
      next && `${next} next`,
    ].filter(Boolean).join(' · ');
  });

  constructor() {
    effect(() => {
      if (this.requested() && !this.confirmation()) this.requested.set(null);
    });
    // Input signals update on the owner's next change detection, so the outcome is read here, not in send().
    // `sending` keeps the draft; removal settles it; an error keeps it for Retry.
    // An owner that never reports a state settles at once.
    effect(() => {
      const pending = this.pending(), states = this.messageStates(), cards = this.cards();
      if (!pending.size) return;
      untracked(() => {
        const next = new Set(pending);
        for (const key of pending) {
          const taskId = cards.find(card => card.entry.entryKey === key)?.entry.taskId;
          const state = taskId ? states.get(taskId) : undefined;
          if (state === 'sending') continue;
          next.delete(key);
          if (!state) this.settle(key);
        }
        if (next.size !== pending.size) this.pending.set(next);
      });
    });
    // A card that leaves (taken over) passes focus to the next card, never to <body>.
    effect(() => {
      const keys = this.cards().map(card => card.entry.entryKey);
      untracked(() => {
        const previous = this.order, focused = this.focusKey;
        this.order = keys;
        if (this.messaging() && !keys.includes(this.messaging()!)) this.messaging.set(null);
        if (!focused || keys.includes(focused)) return;
        const index = previous.indexOf(focused);
        const next = keys.find(key => previous.indexOf(key) > index) ?? keys.at(-1);
        afterNextRender({ write: () => this.focusCard(next) }, { injector: this.injector });
      });
    });
  }

  private identity(card: LeadTaskCard): string {
    const entry = card.entry;
    return JSON.stringify([this.lead().id, entry.taskId, entry.agentSessionId, entry.ownershipVersion, entry.stage]);
  }

  protected request(card: LeadTaskCard, kind: 'take' | 'stop'): void {
    this.messaging.set(null);
    this.requested.set({ kind, key: card.entry.entryKey, identity: this.identity(card) });
  }

  protected cancel(): void {
    const pending = this.confirmation();
    if (!pending) return;
    this.requested.set(null);
    this.host.querySelector<HTMLButtonElement>('[data-entry-key="' + CSS.escape(pending.key) +
      '"] [data-task-action="' + pending.kind + '"] button')?.focus();
  }

  protected confirm(card: LeadTaskCard): void {
    const pending = this.confirmation(), taskId = card.entry.taskId;
    if (!pending || !taskId || pending.identity !== this.identity(card) ||
      this.messageState(card) === 'sending' || this.moving().has(Number(taskId))) return;
    this.cancel();
    if (pending.kind === 'stop') this.stopRequested.emit(taskId);
    else this.takeOver.emit(taskId);
  }

  protected messageState(card: LeadTaskCard): LeadMessageState | undefined {
    return card.entry.taskId ? this.messageStates().get(card.entry.taskId) : undefined;
  }

  protected messageError(card: LeadTaskCard): string | null {
    const state = this.messageState(card);
    return state && state !== 'sending' ? state.error : null;
  }

  protected draft(card: LeadTaskCard): string {
    return this.drafts().get(this.destination(card)) ?? '';
  }

  private destination(card: LeadTaskCard): string {
    const { taskId, agentSessionId, ownershipVersion } = card.entry;
    return [taskId, agentSessionId, ownershipVersion].join('/');
  }

  protected setDraft(card: LeadTaskCard, event: Event): void {
    const value = event.target instanceof HTMLInputElement ? event.target.value : '';
    this.drafts.update(drafts => new Map(drafts).set(this.destination(card), value));
  }

  protected toggleMessage(card: LeadTaskCard): void {
    const key = card.entry.entryKey;
    this.requested.set(null);
    const opening = this.messaging() !== key;
    this.messaging.set(opening ? key : null);
    if (opening) afterNextRender({ write: () => this.host.querySelector<HTMLInputElement>(`[data-message="${CSS.escape(key)}"]`)?.focus() }, { injector: this.injector });
  }

  protected closeMessage(card: LeadTaskCard): void {
    this.messaging.set(null);
    this.focusTrigger(card.entry.entryKey);
  }

  protected send(card: LeadTaskCard): void {
    const text = this.draft(card).trim();
    const taskId = card.entry.taskId;
    if (!text || !taskId || this.disabled() || this.pending().has(card.entry.entryKey) ||
      this.moving().has(Number(taskId)) || this.messageState(card) === 'sending') return;
    this.pending.update(pending => new Set(pending).add(card.entry.entryKey));
    this.messageRequested.emit({ taskId, text });
  }

  private settle(entryKey: string): void {
    const card = this.cards().find(item => item.entry.entryKey === entryKey);
    if (card) this.drafts.update(drafts => { const next = new Map(drafts); next.delete(this.destination(card)); return next; });
    if (this.messaging() !== entryKey) return;
    // The field folds and becomes inert: return focus to its Message trigger rather than <body>.
    const field = this.host.querySelector(`[data-message="${CSS.escape(entryKey)}"]`);
    const refocus = !!field && field === this.host.ownerDocument.activeElement;
    this.messaging.set(null);
    if (refocus) afterNextRender({ write: () => this.focusTrigger(entryKey) }, { injector: this.injector });
  }

  private focusTrigger(entryKey: string): void {
    this.host.querySelector<HTMLElement>(`[data-message-trigger="${CSS.escape(entryKey)}"] button`)?.focus();
  }

  protected remember(event: FocusEvent): void {
    const target = event.target instanceof HTMLElement ? event.target.closest<HTMLElement>('[data-entry-key]') : null;
    this.focusKey = target?.dataset['entryKey'] ?? null;
  }

  private focusCard(key: string | undefined): void {
    const active = this.host.ownerDocument.activeElement;
    if (active && active !== this.host.ownerDocument.body && !this.host.contains(active)) return;
    const card = key ? this.host.querySelector<HTMLElement>(`[data-entry-key="${CSS.escape(key)}"] .open`) : null;
    (card ?? this.host.querySelector<HTMLElement>('.summary, .empty'))?.focus();
  }
}
