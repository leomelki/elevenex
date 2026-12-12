import { ChangeDetectionStrategy, Component, computed, input, output } from '@angular/core';
import { TaskPeekDirective, type TaskPeekProvider, type TaskToolRequest } from '../tasks';
import { entrySignal, progressTone, type LeadProgressTone } from './lead-signal';
import { type LeadEntryView } from './lead.models';

interface ProgressPill {
  readonly key: string;
  readonly tone: LeadProgressTone;
  readonly entry: LeadEntryView;
  readonly label: string;
}

/** “1 of 4 done · 2 ready”: the done part, then the ready part; a zero ready part is omitted. */
export function progressLabel(entries: readonly LeadEntryView[], leadTitle: string): string {
  const tones = entries.map(entry => progressTone(entry, leadTitle));
  const done = tones.filter(tone => tone === 'done').length;
  const ready = tones.filter(tone => tone === 'review').length;
  return [`${done} of ${entries.length} done`, ready ? `${ready} ready` : ''].filter(Boolean).join(' · ');
}

/**
 * A lead's progress in one glance (§4.3): one pill per entry in plan order,
 * colored running, attention, danger, review, done (muted ink) or planned
 * (dashed). Tasks you took over leave the bar. The visible label can be hidden
 * by the owner's shrink order; the accessible summary lists every state.
 */
@Component({
  selector: 'ex-lead-progress',
  imports: [TaskPeekDirective],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    @if (peek()) {
      <span class="interactive" role="group" [attr.aria-label]="summary()">
        @for (pill of visiblePills(); track pill.key) {
          <button type="button" class="inspect" [attr.aria-label]="pill.label" [exTaskPeek]="pill.entry" [peekProvider]="peek()" #preview="exTaskPeek"
            [attr.aria-expanded]="pill.entry.taskId ? preview.opened() : null" [attr.aria-controls]="preview.opened() ? preview.popupId : null"
            [peekBelow]="true" [peekOnClick]="true" (peekToolRequested)="toolRequested.emit($event)" (click)="!pill.entry.taskId && tasksRequested.emit()">
            <span class="pill" [attr.data-tone]="pill.tone"></span>
          </button>
        }
        <button type="button" class="overview" [attr.aria-label]="'Show all tasks. ' + summary()" (click)="tasksRequested.emit()">
          @if (pills().length > visiblePills().length) { <span>+{{ pills().length - visiblePills().length }}</span> }
          <span class="label">{{ text() }}</span>
        </button>
      </span>
    } @else {
      <span class="pills" aria-hidden="true">
        @for (pill of pills(); track pill.key) { <span class="pill" [attr.data-tone]="pill.tone"></span> }
      </span>
      @if (label()) { <span class="label" aria-hidden="true">{{ text() }}</span> }
      <span class="visually-hidden">{{ summary() }}</span>
    }
  `,
  styles: `
    :host { display: inline-flex; align-items: center; gap: var(--space-2); min-width: 0; }
    .pills { display: inline-flex; gap: 3px; flex: none; }
    .pill {
      width: 14px;
      height: 6px;
      border-radius: var(--radius-full);
      background: var(--line);
      transition: background-color var(--dur-slow) var(--ease-out), box-shadow var(--dur-slow) var(--ease-out);
    }
    .pill[data-tone='running'] { background: var(--running); }
    .pill[data-tone='attention'] { background: var(--attention); }
    .pill[data-tone='danger'] { background: var(--danger); }
    .pill[data-tone='review'] { background: var(--review); }
    .pill[data-tone='done'] { background: color-mix(in oklab, var(--ink-muted) 70%, transparent); }
    .pill[data-tone='idle'] { background: var(--line-strong); }
    .pill[data-tone='planned'] { background: transparent; box-shadow: inset 0 0 0 1px var(--line-strong); }
    .interactive, .inspect, .overview { display: inline-flex; align-items: center; }
    .inspect, .overview { border: 0; border-radius: var(--radius-xs); background: transparent; color: var(--ink-muted); font: inherit; cursor: pointer; min-height: var(--control-height); }
    .inspect { justify-content: center; min-width: var(--space-6); padding: 0 2px; }
    .overview { gap: var(--space-1); padding: 0 var(--space-1); font-size: var(--text-caption-size); }
    .overview:has(> .label:only-child) { display: var(--lead-progress-label-display, inline-flex); }
    .inspect:hover, .overview:hover { background: var(--surface-sunken); color: var(--ink); }
    /* Owners shrinking a header hide the label through this property; the accessible summary stays. */
    .label { display: var(--lead-progress-label-display, inline); min-width: 0; overflow: hidden; text-overflow: ellipsis; color: var(--ink-muted); font-size: var(--text-caption-size); font-variant-numeric: tabular-nums; white-space: nowrap; }
    .visually-hidden { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }
    @media (prefers-reduced-motion: reduce) { .pill { transition: none; } }
  `,
})
export class LeadProgressComponent {
  readonly entries = input<readonly LeadEntryView[]>([]);
  readonly leadTitle = input('');
  /** Show the visible label (“1 of 4 done · 2 ready”). */
  readonly label = input(true);
  readonly peek = input<TaskPeekProvider | null>(null);
  readonly toolRequested = output<TaskToolRequest>();
  readonly tasksRequested = output<void>();

  /** Tasks you took over are yours: they leave the lead's progress. */
  private readonly owned = computed(() => this.entries().filter(entry => entry.stage !== 'released'));
  protected readonly pills = computed<readonly ProgressPill[]>(() =>
    this.owned().map(entry => ({ key: entry.entryKey, entry, tone: progressTone(entry, this.leadTitle()), label: entry.title + ', ' + entryStateWords(entry, this.leadTitle()) })));
  protected readonly visiblePills = computed(() => this.pills().slice(0, 6));
  protected readonly text = computed(() => progressLabel(this.owned(), this.leadTitle()));
  /** Every state, for the tooltip and accessible name. */
  readonly summary = computed(() => {
    const entries = this.owned(), lead = this.leadTitle();
    const parts = new Map<string, number>();
    for (const entry of entries) {
      const words = entryStateWords(entry, lead);
      parts.set(words, (parts.get(words) ?? 0) + 1);
    }
    return [`${entries.length} ${entries.length === 1 ? 'task' : 'tasks'}`, ...[...parts].map(([words, amount]) => `${amount} ${words}`)].join(', ');
  });
}

function entryStateWords(entry: LeadEntryView, leadTitle: string): string {
  switch (entrySignal(entry, leadTitle).kind) {
    case 'attention': return 'waiting on you';
    case 'failed': return 'failed';
    case 'running': return 'working';
    case 'quiet': return 'quiet';
    case 'asked': return 'asked the lead';
    case 'unread': return 'with a new reply';
    case 'review': return 'ready for review';
    case 'done': return 'done';
    case 'planned': return 'planned';
    default: return entry.stage === 'reported' ? 'reported' : 'idle';
  }
}
