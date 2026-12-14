import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  ElementRef,
  afterRenderEffect,
  computed,
  effect,
  inject,
  input,
  linkedSignal,
  output,
  signal,
  untracked,
  viewChild,
} from '@angular/core';
import { ButtonComponent, IconButtonComponent, KbdComponent, SkeletonComponent, StatusGlyphComponent } from '../../ui';
import { LeadMarkComponent } from '../lead-mark.component';
import { DecisionCardComponent } from './decision-card.component';
import type {
  BriefEvidence,
  Decision,
  DecisionAnswerIntent,
  DecisionEditorDraft,
  DecisionLifecycle,
  DecisionPhase,
  DecisionReviewProgress,
  SourceTarget,
} from './decision.models';
import { needsYouContext, needsYouTitle, type NeedsYouItem } from './needs-you';

/** How long a settled answer stays readable before the queue moves on. */
export const QUEUE_SETTLE_MS = 1000;
const SETTLED: ReadonlySet<DecisionPhase> = new Set(['sent', 'acted', 'conflict', 'withdrawn']);

interface Shown {
  readonly item: NeedsYouItem;
  /** Its position when it was last in `items`; the next item takes this index. */
  readonly index: number;
  /** No longer in `items`: kept on screen until the queue moves on. */
  readonly retained: boolean;
  /** Resolved by ID outside the loaded queue. Never replace it with a different item on refresh. */
  readonly pinned?: boolean;
}

/**
 * Needs you, one item at a time in the main area (⌘I, or a Needs you row). It
 * walks every item in sidebar order: lead decisions as a focused
 * `DecisionCard`, your sessions' questions through the owner's projected card
 * (or Open session), and stuck leads with Retry. After an answer settles it
 * moves on and announces the next item. J/K step when no text field has focus.
 */
@Component({
  selector: 'ex-decision-queue',
  imports: [ButtonComponent, IconButtonComponent, KbdComponent, SkeletonComponent, StatusGlyphComponent, LeadMarkComponent, DecisionCardComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './decision-queue.component.html',
  styleUrl: './decision-queue.component.css',
  host: { '(keydown)': 'keydown($event)' },
})
export class DecisionQueueComponent {
  /** While covered by Overview, retain the draft without moving focus or advancing. */
  readonly active = input(true);
  readonly items = input<readonly NeedsYouItem[]>([]);
  /** The owner's selection; null opens the first item. */
  readonly currentKey = input<string | null>(null);
  /** The full current decision (the owner loads it by id). */
  readonly decision = input<Decision | null>(null);
  readonly initialDraft = input<DecisionEditorDraft | null>(null);
  readonly draftChange = output<DecisionEditorDraft>();
  readonly decisionLoading = input(false);
  readonly reviewAvailable = input(false);
  readonly reviewProgress = input<DecisionReviewProgress | null>(null);
  readonly approvalNote = input<string | null>(null);
  readonly approvalNoteChange = output<{ readonly decision: Decision; readonly text: string }>();
  readonly reviewRequested = output<Decision>();
  readonly decisionError = input<string | null>(null);
  /** The answer lifecycle of the current decision. */
  readonly lifecycle = input<DecisionLifecycle | null>(null);
  /** What is still running when nothing waits on you (“4 leads, 9 agents working”). */
  readonly runningSummary = input<string | null>(null);
  /** The owner projects `[exQueueSessionCard]` for the current session item. */
  readonly sessionCard = input(false);
  readonly now = input<number>(Date.now());

  readonly currentChange = output<string | null>();
  readonly answer = output<DecisionAnswerIntent>();
  readonly openLead = output<string>();
  readonly openSession = output<SourceTarget>();
  readonly retryLead = output<string>();
  readonly retryDecision = output<string>();
  readonly addNote = output<string>();
  readonly openEvidence = output<BriefEvidence>();
  readonly openFile = output<string>();
  readonly openLink = output<string>();
  readonly changePlan = output<string>();

  private readonly card = viewChild(DecisionCardComponent);
  private readonly itemHeading = viewChild<ElementRef<HTMLElement>>('itemHeading');
  private readonly emptyHeading = viewChild<ElementRef<HTMLElement>>('emptyHeading');

  /** The item on screen, retained after it leaves `items` until the queue moves on. */
  protected readonly shown = linkedSignal<{ items: readonly NeedsYouItem[]; key: string | null; decision: Decision | null }, Shown | null>({
    source: () => ({ items: this.items(), key: this.currentKey(), decision: this.decision() }),
    computation: ({ items, key, decision }, previous) => {
      const index = key === null ? 0 : items.findIndex(item => item.key === key);
      if (index >= 0 && items[index]) return { item: items[index], index, retained: false };
      const before = previous?.value;
      if (before && key !== null && before.item.key === key && !before.pinned &&
          (decision?.state !== 'open' || SETTLED.has(this.lifecycle()?.phase ?? 'draft')))
        return { ...before, retained: true };
      if (decision && key === 'decision:' + decision.id) {
        return { item: { kind: 'decision', key: `decision:${decision.id}`, since: decision.since, decision },
          index: items.length, retained: false, pinned: true };
      }
      return null;
    },
  });
  protected readonly position = computed(() => {
    const shown = this.shown();
    const total = this.items().length + (shown?.retained || shown?.pinned ? 1 : 0);
    return shown ? { index: shown.index + 1, total } : { index: 0, total };
  });
  protected readonly currentDecision = computed(() => {
    const shown = this.shown()?.item;
    const decision = this.decision();
    return shown?.kind === 'decision' && decision?.id === shown.decision.id ? decision : null;
  });
  protected readonly stale = computed(() => {
    const shown = this.shown(), current = this.currentDecision();
    return !shown || shown.retained || shown.item.kind !== 'decision' ||
      current?.version !== shown.item.decision.version || current.lead.id !== shown.item.decision.lead.id;
  });
  protected readonly announcement = signal('');

  /** Set by stepping or advancing; the next render focuses the new item's heading. */
  private focusPending = false;

  constructor() {
    const destroy = inject(DestroyRef);
    let timer: ReturnType<typeof setTimeout> | undefined;
    destroy.onDestroy(() => clearTimeout(timer));
    // Move on once the shown item settles (answered, withdrawn, conflict) or leaves the list.
    effect(onCleanup => {
      const shown = this.shown();
      if (!this.active() || !shown || shown.pinned) return;
      const phase = shown.item.kind === 'decision' ? this.lifecycle()?.phase ?? null : null;
      const settled = shown.retained || (phase !== null && SETTLED.has(phase));
      if (!settled) return;
      timer = setTimeout(() => untracked(() => this.advance()), QUEUE_SETTLE_MS);
      onCleanup(() => clearTimeout(timer));
    });
    afterRenderEffect(() => {
      // Track what can change the focus target.
      this.shown();
      this.currentDecision();
      this.decisionLoading();
      this.decisionError();
      if (this.active() && this.focusPending) untracked(() => this.focusNow());
    });
  }

  /**
   * Moves focus into the queue: the current card's question, else the item's
   * heading, else the empty state's. Owners call it when the queue opens (⌘I);
   * while the current decision loads, focus lands as soon as it renders.
   */
  focusCurrent(): void {
    this.focusPending = true;
    this.focusNow();
  }

  private focusNow(): void {
    if (!this.active()) return;
    const shown = this.shown();
    if ((!shown || shown.item.kind === 'decision') && !this.currentDecision() && this.decisionLoading()) return;
    const card = this.card();
    const target = card ? null : (this.itemHeading() ?? this.emptyHeading())?.nativeElement;
    if (!card && !target) return;
    this.focusPending = false;
    if (card) card.focusQuestion();
    else target!.focus();
  }

  protected title(item: NeedsYouItem): string { return needsYouTitle(item); }
  protected context(item: NeedsYouItem): string { return needsYouContext(item); }

  protected step(delta: 1 | -1): void {
    const items = this.items();
    const shown = this.shown();
    if (!items.length) return;
    const from = shown ? (shown.retained ? shown.index - (delta > 0 ? 1 : 0) : shown.index) : -1;
    const next = items[Math.max(0, Math.min(items.length - 1, from + delta))];
    if (!next || next.key === shown?.item.key) return;
    this.focusPending = true;
    this.announce(next, items.indexOf(next));
    this.currentChange.emit(next.key);
  }

  protected keydown(event: KeyboardEvent): void {
    if (event.defaultPrevented || event.isComposing || event.repeat || event.metaKey || event.ctrlKey || event.altKey) return;
    const target = event.target;
    if (target instanceof HTMLInputElement && (target.type === 'text' || target.type === 'search') || target instanceof HTMLTextAreaElement ||
      target instanceof HTMLElement && target.isContentEditable) return;
    const key = event.key.toLowerCase();
    if (key === 'j') { event.preventDefault(); this.step(1); }
    else if (key === 'k') { event.preventDefault(); this.step(-1); }
    else if (event.key === 'Enter' && !(target instanceof HTMLButtonElement || target instanceof HTMLInputElement)) {
      // The fallback for your own session's question: ↵ opens it (its button shows the hint).
      const item = this.shown()?.item;
      if (item?.kind === 'session' && !this.sessionCard()) {
        event.preventDefault();
        this.openSession.emit({ taskId: item.taskId, sessionId: item.session.id });
      }
    }
  }

  protected source(item: NeedsYouItem): SourceTarget | null {
    if (item.kind === 'session') return { taskId: item.taskId, sessionId: item.session.id };
    if (item.kind === 'decision' && item.decision.source) return { taskId: item.decision.source.taskId, sessionId: item.decision.source.sessionId };
    return null;
  }

  private advance(): void {
    if (!this.active()) return;
    const shown = this.shown();
    if (!shown) return;
    const items = this.items();
    // A retained item's successor now sits at its old index; otherwise take the one after it.
    const nextIndex = shown.retained ? shown.index : shown.index + 1;
    const next = items[nextIndex] ?? items.filter(item => item.key !== shown.item.key).at(-1) ?? null;
    this.focusPending = true;
    if (next) this.announce(next, items.indexOf(next));
    else this.announcement.set(['Nothing waiting on you', this.runningSummary()].filter(Boolean).join('. '));
    this.currentChange.emit(next?.key ?? null);
  }

  private announce(item: NeedsYouItem, index: number): void {
    this.announcement.set(`${index + 1} of ${this.items().length}: ${needsYouTitle(item)}`);
  }
}
