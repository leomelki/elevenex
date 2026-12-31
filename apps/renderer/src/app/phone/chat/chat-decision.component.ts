import { ChangeDetectionStrategy, Component, DestroyRef, computed, inject, input, linkedSignal, signal } from '@angular/core';
import type { SessionChatAction, SessionChatQuestion } from '@elevenex/shared';
import { sameBackendData } from '../../backend/same-backend-data';
import { MarkdownComponent, safeMarkdownTarget } from '../../conversation';
import { ButtonComponent, IconComponent, StatusGlyphComponent } from '../../ui';
import { ChatSession, type ChatPanel } from './chat-session';
import type { QuestionDraft } from './chat-writing';

type Decision = Extract<ChatPanel, { kind: 'decision' }>;
type Response = Extract<SessionChatAction, { type: 'permission' | 'answer' }>;

function readPlan(input: string): string | null {
  try {
    const value: unknown = JSON.parse(input);
    return value && typeof value === 'object' && Object.keys(value).length === 1 && 'plan' in value &&
      typeof value.plan === 'string' && value.plan.trim() ? value.plan : null;
  } catch { return null; }
}

@Component({
  selector: 'ex-phone-chat-decision',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [ButtonComponent, IconComponent, MarkdownComponent, StatusGlyphComponent],
  templateUrl: './chat-decision.component.html',
  styleUrls: ['./panel-content.css', './chat-decision.component.css'],
})
export class ChatDecisionComponent {
  readonly review = input.required<Decision>();
  protected readonly session = inject(ChatSession);
  private readonly destroy = inject(DestroyRef);
  protected readonly submitted = computed(() => {
    const { target, decision } = this.review(), receipt = this.session.writing()?.receipt();
    return receipt && this.session.matches(target) && receipt.kind === decision.kind && receipt.id === decision.request.id
      ? receipt.label : '';
  });
  protected readonly busy = signal(false);
  protected readonly remember = signal(false);
  protected readonly composing = signal(false);
  // Once superseded, this form stays inert even if an old ID appears again.
  protected readonly current = linkedSignal<boolean, boolean>({
    source: () => {
      const { target, decision, provider } = this.review();
      return this.session.matches(target) && this.session.chat.state()?.provider === provider &&
        sameBackendData(decision, this.session.decision());
    },
    computation: (matches, previous) => matches && previous?.value !== false,
  });
  protected readonly allowed = computed(() => this.current() && this.session.writable() && !this.busy() &&
    !!this.review().decision.request.id && !this.submitted() && !this.composing());
  protected readonly plan = computed(() => {
    const entry = this.review().decision;
    return entry.kind === 'permission' && entry.request.title === 'Review plan' && !entry.request.allowAlways
      ? readPlan(entry.request.input) : null;
  });
  protected readonly question = computed(() => {
    const entry = this.review().decision;
    return entry.kind === 'question' ? entry.request : null;
  });
  protected readonly validLink = computed(() => safeMarkdownTarget(this.question()?.url || '') === 'web');
  protected readonly canConfirm = computed(() => {
    const request = this.question();
    return !!request && !request.questions.length && (request.decision?.kind === 'confirm' && !request.url ||
      !request.decision && this.validLink());
  });
  protected readonly values = computed(() => {
    const saved = this.session.writing()?.answers();
    return saved && sameBackendData(saved.request, this.question()) ? saved.values : new Map<string, QuestionDraft>();
  });
  protected readonly answers = computed(() => {
    const questions = this.question()?.questions ?? [];
    if (!questions.length || new Set(questions.map(q => q.id)).size !== questions.length) return null;
    const entries: [string, string[]][] = [];
    for (const q of questions) {
      const row = this.values().get(q.id);
      if (!row || !q.id) return null;
      const given = [...new Set([...row.selected, row.custom.trim()].filter(Boolean))];
      if (!given.length || given.length > (q.multiple ? 30 : 1)) return null;
      entries.push([q.id, given]);
    }
    return Object.fromEntries(entries);
  });

  protected choose(question: SessionChatQuestion, label: string): void {
    const values = this.values().get(question.id), selected = values?.selected ?? [];
    const next = question.multiple
      ? (selected.includes(label) ? selected.filter(value => value !== label) : [...selected, label]) : [label];
    this.update(question, { selected: next, custom: question.multiple ? values?.custom ?? '' : '' });
  }

  protected custom(question: SessionChatQuestion, text: string): void {
    const selected = this.values().get(question.id)?.selected ?? [];
    this.update(question, { selected: question.multiple || !text.trim() ? selected : [], custom: text });
  }

  private update(question: SessionChatQuestion, value: QuestionDraft): void {
    const request = this.question();
    if (!request || !this.current() || this.busy()) return;
    this.session.writing()?.answers.set({ request, values: new Map(this.values()).set(question.id, value) });
  }

  protected approve(choice: 'approved' | 'always' | 'denied'): void {
    const { decision } = this.review();
    if (decision.kind !== 'permission' || choice === 'always' && (!this.remember() || !decision.request.allowAlways)) return;
    void this.respond({ type: 'permission', id: decision.request.id, decision: choice },
      choice === 'denied' ? 'Declined' : choice === 'always' ? 'Approved and remembered' : 'Approved once');
  }

  protected answer(decline = false): void {
    const request = this.question(), answers = this.answers();
    if (!request) return;
    if (!decline && !this.canConfirm() && (!answers || request.decision || request.url)) return;
    void this.respond({ type: 'answer', id: request.id, answers: decline ? {} : answers ?? {}, ...(decline ? { decline } : {}) },
      decline ? 'Declined' : this.canConfirm() ? 'Confirmed' : 'Answers sent');
  }

  private async respond(response: Response, receipt: string): Promise<void> {
    const panel = this.review(), notes = this.session.writing();
    if (!notes || !this.allowed() || this.session.panel() !== panel || !this.session.matches(panel.target) ||
        !sameBackendData(this.session.decision(), panel.decision)) return;
    this.busy.set(true);
    const ok = await this.session.chat.perform(response);
    // Settle only the captured entry, even if the request outlived this screen.
    if (ok) {
      notes.receipt.set({ kind: panel.decision.kind, id: response.id, label: receipt });
      if (panel.decision.kind === 'question' && sameBackendData(notes.answers()?.request, panel.decision.request)) {
        notes.answers.set(null);
      }
    }
    if (this.destroy.destroyed || this.session.panel() !== panel) return;
    this.busy.set(false);
    if (!ok && !this.session.chat.error() && this.session.matches(panel.target)) {
      this.session.notify('The response was not confirmed. Check the conversation.');
    }
  }
}
