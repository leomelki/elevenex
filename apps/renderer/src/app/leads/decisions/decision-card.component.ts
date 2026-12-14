import {
  ChangeDetectionStrategy,
  Component,
  ElementRef,
  afterRenderEffect,
  computed,
  inject,
  input,
  linkedSignal,
  output,
  untracked,
  viewChild,
} from '@angular/core';
import { AutoHeightDirective, ButtonComponent, EaseSwapComponent, FoldComponent, IconComponent, KbdComponent, StatusGlyphComponent } from '../../ui';
import { AgentMarkComponent } from '../../conversation/agents';
import { LeadMarkComponent } from '../lead-mark.component';
import { ApprovalActionComponent } from './approval-action.component';
import { BriefComponent } from './brief.component';
import type {
  BriefEvidence,
  Decision,
  DecisionAnswerDraft,
  DecisionAnswerIntent,
  DecisionChoice,
  DecisionEditorDraft,
  DecisionLifecycle,
  DecisionOption,
  DecisionPhase,
  DecisionReviewProgress,
  DecisionSettledAnswer,
  SourceTarget,
} from './decision.models';
import { describeAge, formatAge } from './needs-you';

const CUSTOM = 'custom';
const RETRY = 'retry';

/** A pickable row: one of the lead's options, or (stuck) “Tell the lead to retry”. */
interface Pickable {
  readonly id: string;
  readonly label: string;
  readonly detail?: string;
  readonly suggested?: boolean;
}

/**
 * A decision a lead brings you. Draft: who asked and what waits on it, the
 * question, its brief, and the answer controls for its kind. Then Saving…,
 * Sent and Acted as one settled line that records the exact choice; a failed
 * save keeps the draft with Retry; a conflict or a withdrawal shows one quiet
 * line. The owner drives the lifecycle; the card owns only the draft.
 */
@Component({
  selector: 'ex-decision-card',
  imports: [
    AutoHeightDirective,
    ButtonComponent,
    EaseSwapComponent,
    FoldComponent,
    IconComponent,
    KbdComponent,
    StatusGlyphComponent,
    AgentMarkComponent,
    ApprovalActionComponent,
    BriefComponent,
    LeadMarkComponent,
  ],
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './decision-card.component.html',
  styleUrl: './decision-card.component.css',
  host: {
    '[class.focus]': "variant() === 'focus'",
    '[attr.data-phase]': 'phase()',
    '[attr.data-kind]': 'decision().kind',
    '(keydown)': 'keydown($event)',
    '(focusin)': 'noteFocus()',
  },
})
export class DecisionCardComponent {
  readonly decision = input.required<Decision>();
  /** The owner's answer lifecycle; null derives it from the decision's own state. */
  readonly lifecycle = input<DecisionLifecycle | null>(null);
  /** `inline` in the lead's chat; `focus` alone in the queue, brief excerpt open. */
  readonly variant = input<'inline' | 'focus'>('inline');
  /** Clock for ages (ms). Supplied by the owner so ages stay consistent. */
  readonly now = input<number>(Date.now());
  /** Distinct per mounted instance when the same decision shows twice (chat and queue). */
  readonly idPrefix = input('decision');
  readonly answer = output<DecisionAnswerIntent>();
  readonly initialDraft = input<DecisionEditorDraft | null>(null);
  readonly draftChange = output<DecisionEditorDraft>();
  readonly reviewAvailable = input(false);
  readonly readOnly = input(false);
  readonly reviewProgress = input<DecisionReviewProgress | null>(null);
  readonly approvalNote = input<string | null>(null);
  readonly approvalNoteChange = output<{ readonly decision: Decision; readonly text: string }>();
  readonly reviewRequested = output<Decision>();
  protected readonly viewed = computed(() => {
    const progress = this.reviewProgress(), decision = this.decision();
    return progress?.decisionId === Number(decision.id) && progress.version === decision.version ? progress : null;
  });
  readonly openLead = output<string>();
  readonly openSource = output<SourceTarget>();
  readonly openEvidence = output<BriefEvidence>();
  readonly openFile = output<string>();
  readonly openLink = output<string>();
  /** Add a note: the owner opens the lead's composer with the decision quoted. */
  readonly addNote = output<string>();
  readonly changePlan = output<string>();

  private readonly questionHeading = viewChild<ElementRef<HTMLElement>>('question');
  private readonly noteField = viewChild<ElementRef<HTMLInputElement>>('noteField');
  private readonly settledLine = viewChild<ElementRef<HTMLElement>>('settledLine');

  protected readonly custom = CUSTOM;

  protected readonly phase = computed<DecisionPhase>(() => {
    const lifecycle = this.lifecycle();
    if (lifecycle) return lifecycle.phase;
    const decision = this.decision();
    return decision.state === 'answered' ? 'sent' : decision.state === 'withdrawn' ? 'withdrawn' : 'draft';
  });
  /** Draft, saving and error keep the full card; the rest settle to one line. */
  protected readonly open = computed(() => ['draft', 'saving', 'error'].includes(this.phase()));
  // A second DOM event can arrive before the owner reflects 'saving'.
  private readonly sent = linkedSignal({ source: () => [this.decision().id, this.decision().version, this.phase()].join('/'), computation: () => false });
  protected readonly saving = computed(() => this.sent() || this.phase() === 'saving');
  protected readonly mismatched = computed(() => {
    const progress = this.viewed(), commit = this.decision().approval?.commit;
    return !!commit && !!progress && progress.head !== commit;
  });
  protected readonly heading = computed(() => this.decision().approval?.action || this.decision().question);
  protected readonly summary = computed(() => {
    const item = this.decision(), summary = item.approval?.summary;
    return summary && summary !== this.heading() ? summary : '';
  });
  protected readonly caption = computed(() => {
    switch (this.decision().kind) {
      case 'approval': return 'Approval';
      case 'plan': return 'Proposed plan';
      case 'stuck': return 'Agent blocked';
      default: return 'Question';
    }
  });
  protected readonly settled = computed<DecisionSettledAnswer | null>(() =>
    this.phase() === 'conflict' ? this.lifecycle()?.conflict ?? this.decision().answer ?? null
      : this.lifecycle()?.answer ?? this.decision().answer ?? null);

  protected readonly draft = linkedSignal<string, DecisionEditorDraft>({
    source: () => this.decision().id + '/' + this.decision().version,
    computation: () => untracked(() => {
      const { id, version } = this.decision(), saved = this.initialDraft();
      if (saved?.decisionId === id && saved.version === version) return saved;
      return { decisionId: id, version, picked: null, customText: '', note: '', noting: false, remember: false, lastSent: null };
    }),
  });
  protected readonly picked = computed(() => this.draft().picked);
  protected readonly customText = computed(() => this.draft().customText);
  protected readonly note = computed(() => this.decision().kind === 'approval' ? this.approvalNote() ?? this.draft().note : this.draft().note);
  protected readonly noting = computed(() => this.draft().noting || !!this.note());
  protected readonly remember = computed(() => this.draft().remember);

  protected readonly pickables = computed<readonly Pickable[]>(() => {
    const decision = this.decision();
    const options: Pickable[] = decision.options.map((option: DecisionOption) => ({ ...option }));
    if (decision.kind === 'stuck') options.push({ id: RETRY, label: `Tell ${decision.lead.title} to retry`, detail: 'It picks the question up again with your note.' });
    return options;
  });
  protected readonly canDelegate = computed(() => this.decision().kind === 'question');
  protected readonly canRemember = computed(() => this.canDelegate());
  protected readonly suggestion = computed(() => this.decision().options.find(option => option.suggested) ?? null);

  protected readonly choice = computed<DecisionChoice | null>(() => {
    const picked = this.picked();
    if (picked === CUSTOM) {
      const text = this.customText().trim();
      return text ? { kind: 'custom', text } : null;
    }
    if (picked === RETRY) return { kind: 'retry' };
    const option = this.decision().options.find(candidate => candidate.id === picked);
    return option ? { kind: 'option', optionId: option.id, label: option.label } : null;
  });

  protected readonly age = computed(() => formatAge(this.decision().since, this.now()));
  protected readonly ageName = computed(() => describeAge(this.decision().since, this.now()));
  protected readonly waiting = computed(() => {
    const blocks = this.decision().blocks;
    return blocks ? `${blocks} ${blocks === 1 ? 'agent waits' : 'agents wait'}` : 'Nothing waits on it';
  });
  protected readonly actedAge = computed(() => {
    const at = this.lifecycle()?.actedAt;
    return at === undefined ? null : formatAge(at, this.now());
  });
  protected readonly sendLabel = computed(() => {
    if (this.saving()) return 'Sending…';
    return this.choice() ? 'Send' : 'Pick one';
  });
  /** One polite announcement per state change; history renders without announcing. */
  protected readonly announcement = computed(() => {
    const lead = this.decision().lead.title;
    switch (this.phase()) {
      case 'saving': return 'Sending your answer';
      case 'sent': return `Sent to ${lead}`;
      case 'acted': return `${lead} acted on your answer`;
      case 'error': return `Couldn't send. ${this.lifecycle()?.error ?? ''}`.trim();
      case 'conflict': return 'Answered in another window';
      case 'withdrawn': return 'Decision withdrawn';
      default: return '';
    }
  });

  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef).nativeElement;
  /** Whether focus was inside the card's draft when it last rendered open. */
  private focusWithin = false;

  constructor() {
    // Settling removes the draft's controls; keep focus on the card's settled line
    // rather than letting it fall to <body>.
    afterRenderEffect(() => {
      const open = this.open();
      const active = this.host.ownerDocument.activeElement;
      if (open) { this.focusWithin = !!active && this.host.contains(active); return; }
      const lost = !active || active === this.host.ownerDocument.body;
      if (this.focusWithin && lost) this.settledLine()?.nativeElement.focus({ preventScroll: true });
      this.focusWithin = false;
    });
  }

  protected noteFocus(): void { if (this.open()) this.focusWithin = true; }

  /** Moves focus to the question (draft) or the settled line, never to <body>. */
  focusQuestion(): void {
    const target = this.questionHeading()?.nativeElement ?? this.settledLine()?.nativeElement;
    target?.focus({ preventScroll: false });
  }

  protected pick(id: string): void { this.patch({ picked: id }); }
  protected setCustom(text: string): void { this.patch({ customText: text, picked: CUSTOM }); }
  protected setNote(note: string): void {
    this.patch({ note });
    if (this.decision().kind === 'approval') this.approvalNoteChange.emit({ decision: this.decision(), text: note });
  }
  protected toggleRemember(): void { this.patch({ remember: !this.remember() }); }

  protected openNote(): void {
    this.patch({ noting: true });
    // The field becomes focusable once the fold opens in the next frame.
    requestAnimationFrame(() => this.noteField()?.nativeElement.focus());
  }

  protected keydown(event: KeyboardEvent): void {
    if (this.readOnly() || event.repeat || event.isComposing || event.defaultPrevented || !this.open() || this.saving() || event.metaKey || event.ctrlKey || event.altKey) return;
    const target = event.target;
    if (target instanceof HTMLElement && target.closest('details, ex-approval-action section, [contenteditable=true]')) return;
    const typing = target instanceof HTMLInputElement && target.type === 'text' || target instanceof HTMLTextAreaElement;
    const kind = this.decision().kind;
    if (typing) {
      if (event.key === 'Enter' && !event.shiftKey && kind !== 'approval') { event.preventDefault(); this.send(); }
      return;
    }
    if (kind === 'approval') {
      // 1 and 2 move focus to the buttons; only activating a button answers.
      const button = event.key === '1' ? 'approve' : event.key === '2' ? 'decline' : null;
      if (button) {
        event.preventDefault();
        (event.currentTarget as HTMLElement).querySelector<HTMLButtonElement>(`[data-answer="${button}"]`)?.focus();
      }
      return;
    }
    if (kind === 'plan') return;
    const index = Number(event.key) - 1;
    const pickable = Number.isInteger(index) && index >= 0 ? this.pickables()[index] : undefined;
    if (pickable) {
      event.preventDefault();
      this.pick(pickable.id);
      (event.currentTarget as HTMLElement).querySelector<HTMLInputElement>(`input[data-option="${pickable.id}"]`)?.focus();
    } else if (event.key === 'Enter' && !(target instanceof HTMLButtonElement) &&
      !(target instanceof HTMLInputElement && target.type === 'checkbox') && this.choice()) {
      event.preventDefault();
      this.send();
    } else if (event.key.toLowerCase() === 'l' && this.canDelegate()) {
      event.preventDefault();
      this.host.querySelector<HTMLButtonElement>('[data-delegate]')?.focus();
    }
  }

  protected send(): void {
    const choice = this.choice();
    if (!choice || this.saving()) return;
    this.emit({ choice, note: this.note().trim(), delegated: false, remember: this.canRemember() && this.remember() });
  }

  protected delegate(): void {
    if (this.saving()) return;
    const suggestion = this.suggestion();
    this.emit({
      choice: suggestion ? { kind: 'option', optionId: suggestion.id, label: suggestion.label } : null,
      note: this.note().trim(),
      delegated: true,
      remember: this.remember(),
    });
  }

  protected respond(choice: DecisionChoice): void {
    if (this.saving()) return;
    this.emit({ choice, note: this.note().trim(), delegated: false, remember: false });
  }

  /** Retry re-sends exactly the answer that failed to save. */
  protected retry(): void {
    const draft = this.draft().lastSent;
    if (draft && this.decision().kind !== 'approval') this.emit(draft);
  }

  protected source(): SourceTarget | null {
    const source = this.decision().source;
    return source ? { taskId: source.taskId, sessionId: source.sessionId } : null;
  }

  protected text(event: Event): string { return event.target instanceof HTMLInputElement ? event.target.value : ''; }

  private emit(draft: DecisionAnswerDraft): void {
    const decision = this.decision();
    if (this.readOnly() || this.saving() || !this.open() || decision.state !== 'open' || (draft.choice?.kind === 'approve' && this.mismatched())) return;
    this.sent.set(true);
    this.patch({ lastSent: draft });
    this.answer.emit({ decisionId: decision.id, version: decision.version, draft });
  }

  private patch(change: Partial<Omit<DecisionEditorDraft, 'decisionId' | 'version'>>): void {
    this.draft.update(draft => ({ ...draft, ...change }));
    // Approval notes already belong to the versioned review. Never restore an approval intent.
    if (this.decision().kind !== 'approval') this.draftChange.emit(this.draft());
  }
}
