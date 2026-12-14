import { ChangeDetectionStrategy, Component, DestroyRef, ElementRef, Injector, afterNextRender, computed, effect, inject, input, output, signal, untracked, viewChild } from '@angular/core';
import type { LeadDetail, LeadMessage, LeadResult } from '@elevenex/shared';
import { SessionChatComponent, type HostContinuation, type HostContinuationIntent } from '../../session-chat/session-chat.component';
import type { ChatSelection } from '../../session-chat/session-chat.store';
import { ButtonComponent, DropdownComponent, IconButtonComponent, SkeletonComponent, StatusGlyphComponent } from '../../ui';
import { WorkspaceStore } from '../../workspace/workspace.store';
import { PanelToolIntents } from '../../workspace/panel-tool-intents';
import { MARKDOWN_TASK_MENTIONS, taskNameMatcher, type MarkdownTaskMentions } from '../../conversation/markdown/markdown-task-mentions';
import { DecisionCardComponent } from '../decisions/decision-card.component';
import { LeadActivityComponent } from '../activity/lead-activity.component';
import { LeadWakeComponent } from '../activity/lead-wake.component';
import { LeadContinuationComponent } from '../activity/lead-continuation.component';
import type { WakeEvent } from '../activity/activity.models';
import { LeadPlanComponent } from '../lead-plan.component';
import { LeadToolHandoffComponent } from './lead-tool-handoff.component';
import type { LeadEntryView } from '../lead.models';
import type { SessionChatLeadGoal, SessionChatLeadPlan } from '@elevenex/shared';
import { LeadChatProjection, placedDecisions } from './lead-chat-projection';
import type { DecisionAnswerIntent, DecisionPhase, SourceTarget } from '../decisions/decision.models';
import { LeadShortcutsComponent } from './lead-shortcuts.component';
import { LeadStatusComponent } from './lead-status.component';
import { LeadFeedComponent } from './lead-feed.component';
import { messageCards } from './lead-feed-pane.component';
import { LeadFeedStore } from './lead-feed.store';
import { LeadHeaderComponent } from '../lead-header.component';
import { AUTONOMY_DETAILS, AUTONOMY_LABELS, LEAD_AUTONOMY_LEVELS, type LeadHeaderAction } from '../lead.models';
import { LeadsWorkspace } from './leads-workspace';
import { LeadsStore } from './leads.store';
import { WorkStartAgent } from './work-start-agent';

type LeadEditor = 'rename' | 'taskLimit' | 'budget' | 'rules' | 'close';
const taskLimits = [1, 2, 3, 4, 6, 8, 12] as const;
/** What the person sees while a lead starts: what is happening, in their words, never the engine's. */
const startupSteps: Record<NonNullable<LeadDetail['startup']>, { readonly label: string; readonly detail: string }> = {
  // Older engines prepare a read-only snapshot first.
  finding_ref: { label: 'Finding the default branch', detail: 'The lead reads a snapshot of it and never changes it.' },
  refreshing_ref: { label: 'Fetching the latest commits', detail: 'The lead reads a snapshot of the newest revision.' },
  waiting_for_checkout: { label: 'Waiting for the repository', detail: 'Another task is preparing a workspace in it.' },
  preparing_checkout: { label: 'Preparing a snapshot', detail: 'The lead reads it and never changes it; every change happens in a task.' },
  restoring_sessions: { label: 'Almost ready', detail: 'Opening the lead’s conversation.' },
  starting_agent: { label: 'Starting the lead', detail: 'It reads your goal, then plans the work. This takes a few seconds.' },
  sending_goal: { label: 'Sending your goal', detail: 'The chat opens as soon as the lead has it.' },
};
/** Startup copy while a lead moves to a new conversation rather than starting its goal. */
const continuationSteps: Partial<Record<NonNullable<LeadDetail['startup']>, { readonly label: string; readonly detail: string }>> = {
  starting_agent: { label: 'Starting a new conversation', detail: 'The lead reads a summary of the earlier one and its board, then carries on.' },
  sending_goal: { label: 'Handing over', detail: 'The chat opens as soon as the lead has the summary.' },
};
const settledPhases: ReadonlySet<DecisionPhase> = new Set(['sent', 'acted', 'conflict', 'withdrawn']);
/** How long an answered decision's one-line record stays above the chat before it folds away. */
const settledHoldMs = 4000;

/**
 * The main area while a lead is selected: its header, settings strip, the
 * decisions it brought you, and its real conversation. Every intent goes to the
 * stores with the lead's own scope and version; nothing here is window-global.
 */
@Component({
  selector: 'ex-lead-view',
  providers: [{ provide: MARKDOWN_TASK_MENTIONS, useFactory: (): MarkdownTaskMentions => {
    const leads = inject(LeadsStore), tools = inject(PanelToolIntents);
    return { peek: tools.peek, matcher: computed(() => taskNameMatcher((leads.selectedDetail()?.entries ?? [])
      .filter(entry => entry.taskId !== null && entry.stage !== 'released').map(entry => ({
        taskId: String(entry.taskId), title: entry.title, branch: entry.branch ?? undefined, brief: entry.brief, line: entry.lastReport ?? undefined,
      })))), open: request => {
        const detail = leads.selectedDetail();
        if (detail?.entries.some(entry => String(entry.taskId) === request.taskId && entry.stage !== 'released')) tools.openTask(request, detail.id);
      } };
  } }],
  imports: [SessionChatComponent, LeadStatusComponent, LeadFeedComponent, LeadHeaderComponent, LeadShortcutsComponent, DecisionCardComponent, LeadActivityComponent, LeadWakeComponent, LeadContinuationComponent, LeadPlanComponent, LeadToolHandoffComponent, ButtonComponent, DropdownComponent, IconButtonComponent, SkeletonComponent, StatusGlyphComponent],
  templateUrl: './lead-view.component.html',
  styleUrl: './lead-view.component.css',
  changeDetection: ChangeDetectionStrategy.OnPush,
  // Escape closes a settings strip from any of its controls; one listener keeps the strips' containers non-interactive.
  host: { '(keydown.escape)': 'escapeEditor($event)' },
})
export class LeadViewComponent {
  readonly active = input(true);
  readonly panelOpen = input(false);
  readonly machineName = input('the machine');
  readonly reconnectAction = input('Reconnect');
  readonly panelToggle = output<void>();
  readonly findRequested = output<void>();
  readonly reconnectRequested = output<void>();
  /** An answer card's link to the agent session that asked. */
  readonly sourceRequested = output<SourceTarget>();

  protected readonly model = inject(LeadsWorkspace);
  protected readonly tools = inject(PanelToolIntents);
  protected readonly leads = this.model.leads;
  protected readonly decisions = this.model.decisions;
  protected readonly workspace = inject(WorkspaceStore);
  private readonly root = inject<ElementRef<HTMLElement>>(ElementRef).nativeElement;
  protected readonly autonomyLabels = AUTONOMY_LABELS;
  protected readonly taskLimits = taskLimits;

  protected readonly lead = this.leads.selectedLead;
  protected readonly detail = this.leads.selectedDetail;
  protected readonly header = this.model.header;
  protected readonly chatView = viewChild(SessionChatComponent);
  private readonly feedView = viewChild(LeadFeedComponent);
  private readonly feed = inject(LeadFeedStore);
  private readonly injector = inject(Injector);
  protected readonly activity = signal(false);
  protected readonly threaded = computed(() => this.feed.available && this.detail()?.threadedMessages === true && this.earlierSessionId() === null);
  protected readonly awaitingDetail = computed(() => this.feed.available && !this.detail());
  protected readonly destination = computed(() => {
    const view = this.leads.viewing();
    return view?.kind === 'lead' ? view.destination : undefined;
  });
  protected readonly showingFeed = computed(() => this.threaded() && !this.activity());
  protected inspectDelivery(message: LeadMessage): void {
    const lead = this.lead(), selection = this.chat();
    if (!this.showingFeed() || !this.active() || !selection || selection.scopeId !== this.leads.scopeId() ||
        lead?.id !== message.leadId || message.side || message.author !== 'user' ||
        (message.progress?.sessionId !== undefined && message.progress.sessionId !== selection.sessionId)) return;
    this.toggleActivity();
    afterNextRender(() => {
      if (this.active() && this.activity() && this.chat() === selection && document.activeElement === document.body)
        this.root.querySelector<HTMLButtonElement>('[data-back-to-messages]')?.focus({ preventScroll: true });
    }, { injector: this.injector });
  }

  protected toggleActivity(): void {
    this.continuing.set(false);
    this.activity.update(value => !value);
    if (!this.activity()) afterNextRender(() => this.feedView()?.focusComposer(), { injector: this.injector });
  }
  protected revealReply(id: string): void {
    const scroll = this.chatView()?.chat()?.scroll();
    // CDK restores focus to its menu trigger during selection.
    if (scroll) queueMicrotask(() => {
      if (this.active() && scroll === this.chatView()?.chat()?.scroll()) scroll.focusReply(id);
    });
  }
  private readonly headerView = viewChild(LeadHeaderComponent);
  /** One projection per mounted lead view; it folds silent update turns (plan §4.4). */
  protected readonly projection = new LeadChatProjection();
  private readonly planViews = new WeakMap<SessionChatLeadPlan, { detail: LeadDetail | null; entries: readonly LeadEntryView[] }>();
  protected readonly reviewLabel = computed(() => {
    const ready = this.detail()?.entries.filter(entry => entry.stage === 'ready' && entry.taskId !== null) ?? [];
    if (!ready.length) return null;
    const noun = ready.every(entry => entry.pr) ? 'PR' : 'task';
    return 'Review ' + ready.length + ' ' + noun + (ready.length > 1 ? 's' : '');
  });
  protected readonly editor = signal<LeadEditor | null>(null);
  private closeRequest = 0;
  protected readonly closeFailed = signal(false);
  protected readonly closePreview = signal<LeadResult<'leadsPreviewClose'> | null>(null);
  protected readonly detailError = computed(() => { const id = this.leads.selectedLeadId(); return id === null ? null : this.leads.detailErrors().get(id) ?? null; });
  protected readonly startupStep = computed(() => {
    const detail = this.detail(), stage = detail?.startup ?? 'starting_agent';
    return (detail?.continuing ? continuationSteps[stage] : undefined) ?? startupSteps[stage];
  });

  /** An earlier conversation of this lead, opened read only from its continuation divider. */
  protected readonly earlierSessionId = signal<number | null>(null);
  /** The host workspace scopes chat and its history, including after close. */
  protected readonly chat = computed<ChatSelection | null>(() => {
    const lead = this.lead(), scopeId = this.leads.viewing()?.scopeId, earlier = this.earlierSessionId();
    const pending = lead?.startupPending ?? !!this.detail()?.startup;
    if (lead && scopeId && earlier !== null && lead.checkoutWorkspaceId !== null)
      return { scopeId, taskId: lead.checkoutWorkspaceId, sessionId: earlier };
    return lead && scopeId && !pending && lead.sessionId !== null && lead.checkoutWorkspaceId !== null
      ? { scopeId, taskId: lead.checkoutWorkspaceId, sessionId: lead.sessionId } : null;
  }, { equal: (a, b) => a?.scopeId === b?.scopeId && a?.taskId === b?.taskId && a?.sessionId === b?.sessionId });

  protected readonly allowsArtefactsFromTask = (taskId: number): boolean =>
    this.detail()?.entries.some(entry => entry.taskId === taskId) ?? false;

  /** Decisions rendered inline, keyed to the first visible turn that raised them. */
  protected readonly placed = computed(() => {
    if (!this.showingFeed()) return placedDecisions(this.chatView()?.exchanges() ?? []);
    const placed = new Map<number, string>();
    for (const pane of [this.feed.list(), this.feed.thread()]) {
      if (!pane || pane.target.leadId !== this.lead()?.id || pane.target.view !== 'main') continue;
      for (const message of pane.page()?.messages ?? []) {
        if (!message.cards) continue;
        const { lead, id } = messageCards(message);
        for (const decision of lead.decisionIds) if (!placed.has(decision)) placed.set(decision, id);
      }
    }
    return placed;
  },
    { equal: (a, b) => a.size === b.size && [...a].every(([id, turn]) => b.get(id) === turn) });
  /** Decisions answered while this view watched; their one-line record shows briefly, then folds away. */
  private readonly settling = signal<ReadonlySet<number>>(new Set());
  private readonly chosenDecision = signal<number | null>(null);
  protected readonly expandedDecision = signal<number | null>(null);
  protected readonly readOnly = computed(() => this.closed() || this.earlierSessionId() !== null || !this.leads.scopeId());
  protected readonly leadDecisions = computed(() => {
    const id = this.leads.selectedLeadId(), placed = this.placed(), settling = this.settling();
    if (id === null || this.closed() || this.earlierSessionId() !== null) return [];
    const lifecycles = this.decisions.lifecycles();
    const ids = new Set([
      ...this.decisions.forLead(id).map(decision => decision.id),
      ...[...placed.keys()].filter(key => {
        const record = this.decisions.record(key);
        return record?.leadId === id && record.state === 'open';
      }),
      ...[...lifecycles].filter(([decisionId, lifecycle]) => this.decisions.record(decisionId)?.leadId === id
        && (!settledPhases.has(lifecycle.phase) || settling.has(decisionId))).map(([decisionId]) => decisionId),
    ]);
    return [...ids].sort((a, b) => a - b).flatMap(decisionId => {
      const view = this.decisions.view(decisionId);
      return view ? [{ id: decisionId, inline: placed.has(decisionId), view, lifecycle: lifecycles.get(decisionId) ?? null }] : [];
    });
  });

  // The navigation row stays put while the conversation scrolls. A visible
  // option or button doesn't mean the person can see the question it answers.
  protected readonly currentDecision = computed(() => {
    const items = this.leadDecisions(), chosen = this.chosenDecision();
    const index = Math.max(0, items.findIndex(item => item.id === chosen));
    const item = items[index];
    return item ? { ...item, index, next: items[(index + 1) % items.length]?.id } : null;
  });

  protected readonly decisionCount = computed(() => {
    const lead = this.lead();
    return !lead || this.readOnly() ? 0 : this.decisions.visibleCount(lead.id, lead.openDecisions);
  });
  protected revealUpdate(): void {
    const lead = this.detail(), update = lead?.latestPublicUpdate;
    if (!lead || !update || !this.threaded() || !this.active()) return;
    void this.leads.openLead(lead.id, undefined, { messageId: update.messageId, rootId: update.rootId });
  }

  protected readonly decisionErrors = signal<ReadonlySet<number>>(new Set());

  constructor() {
    effect(onCleanup => {
      if (!this.chat() || !this.active()) return;
      const document = this.root.ownerDocument;
      if (!document.activeElement?.closest('[data-lead-focus]')) return;
      const frame = requestAnimationFrame(() => {
        if (document.activeElement === document.body) {
          this.chatView()?.focusComposer();
          this.feedView()?.focusComposer();
        }
      });
      onCleanup(() => cancelAnimationFrame(frame));
    });
    effect(() => {
      if (!this.destination()) return;
      this.earlierSessionId.set(null);
      this.activity.set(false);
      this.expandedDecision.set(null);
    });
    // A different lead resets local editing; a brief is fetched for each visible decision.
    effect(() => { this.leads.selectedLeadId(); untracked(() => { this.activity.set(false); this.chosenDecision.set(null); this.expandedDecision.set(null); this.editor.set(null); this.closePreview.set(null); this.decisionErrors.set(new Set()); this.earlierSessionId.set(null); this.continuing.set(false); }); });
    const selectedQuestion = computed(() => this.currentDecision()?.id);
    effect(() => {
      const ids = new Set([selectedQuestion(), ...this.placed().keys()]);
      untracked(() => {
        for (const id of ids) {
          if (id === undefined) continue;
          if (!this.decisions.record(id) && !this.decisionErrors().has(id)) void this.loadDecision(id);
          const briefId = this.decisions.record(id)?.briefId;
          if (briefId != null) void this.decisions.loadBrief(briefId);
        }
      });
    });
    // An answer settling here keeps its one-line record for a moment; a decision already settled elsewhere never pins.
    const holds = new Map<number, ReturnType<typeof setTimeout>>();
    let phases = new Map<number, DecisionPhase>();
    effect(() => {
      const lifecycles = this.decisions.lifecycles();
      untracked(() => {
        for (const [decisionId, lifecycle] of lifecycles) {
          const before = phases.get(decisionId);
          if (!settledPhases.has(lifecycle.phase) || before === undefined || settledPhases.has(before) || holds.has(decisionId)) continue;
          this.settling.update(ids => new Set([...ids, decisionId]));
          holds.set(decisionId, setTimeout(() => {
            holds.delete(decisionId);
            this.settling.update(ids => { const next = new Set(ids); next.delete(decisionId); return next; });
          }, settledHoldMs));
        }
        phases = new Map([...lifecycles].map(([decisionId, lifecycle]) => [decisionId, lifecycle.phase]));
      });
    });
    inject(DestroyRef).onDestroy(() => { for (const hold of holds.values()) clearTimeout(hold); });
  }

  /** Reads a decision a turn raised but the queue page doesn't hold (answered, or later pages). */
  protected async loadDecision(decisionId: number): Promise<void> {
    this.decisionErrors.update(errors => { const next = new Set(errors); next.delete(decisionId); return next; });
    const lead = this.leads.selectedLeadId();
    if (!await this.decisions.load(decisionId) && this.leads.selectedLeadId() === lead && !this.decisions.record(decisionId))
      this.decisionErrors.update(errors => new Set([...errors, decisionId].slice(-20)));
  }

  protected selectDecision(id: number): void {
    this.chosenDecision.set(id);
    this.expandedDecision.set(null);
  }

  protected toggleDecision(id: number): void {
    if (this.expandedDecision() === id) { this.expandedDecision.set(null); return; }
    this.selectDecision(id);
    if (this.placed().has(id)) { this.revealDecision(id); return; }
    this.expandedDecision.set(id);
    afterNextRender(() => {
      if (this.active() && this.expandedDecision() === id)
        this.root.querySelector<HTMLElement>('.lead-decisions ex-decision-card h3')?.focus({ preventScroll: true });
    }, { injector: this.injector });
  }

  /** Reveal the original card without creating a second answer control. */
  protected revealDecision(decisionId: number): void {
    const card = this.root.querySelector<HTMLElement>(`[data-lead-decision="${decisionId}"]`);
    if (!card) { this.leads.open('queue', { key: 'decision:' + decisionId }); return; }
    if (this.feedView()?.revealMainCard(card)) {
      requestAnimationFrame(() => { if (card.isConnected) this.revealDecision(decisionId); });
      return;
    }
    card.scrollIntoView({ block: 'nearest', behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' });
    card.querySelector<HTMLElement>('[tabindex="-1"], h2, h3, [role="radiogroup"] input')?.focus({ preventScroll: true });
  }
  protected changePlanDecision(decisionId: string): void { this.addNote(decisionId); }

  /** The lead's persisted autonomy in its composer, labelled; never a window-global mode. */
  protected readonly autonomyControl = computed(() => {
    const lead = this.lead();
    return lead ? { label: 'Autonomy', value: lead.autonomy, busy: this.leads.busy(),
      choices: LEAD_AUTONOMY_LEVELS.map(level => ({ id: level, label: AUTONOMY_LABELS[level], detail: AUTONOMY_DETAILS[level] })) } : null;
  });
  protected setAutonomy(value: string): void {
    const lead = this.lead(), level = LEAD_AUTONOMY_LEVELS.find(item => item === value);
    if (lead && level && level !== lead.autonomy && !this.readOnly()) void this.leads.update(lead.id, { autonomy: level });
  }

  /**
   * A started lead on an engine that supports it can continue in a new
   * conversation, from the agent menu's Fork to… and Compact.
   */
  protected readonly conversationAvailable = computed(() => this.leads.newConversationSupported &&
    this.detail()?.newConversation === true && !!this.chat() && this.earlierSessionId() === null &&
    !this.closed() && !!this.leads.scopeId());
  /** The composer is writing the first message of the lead's next conversation. */
  private readonly continuing = signal(false);
  /** The next conversation's agent, read from the machine's lead hosts while continuing. */
  private readonly nextAgent = new WorkStartAgent(() => this.continuing(), () => this.detail()?.leadAgent.provider ?? 'codex');
  protected readonly continuation = computed<HostContinuation | null>(() => {
    if (!this.continuing() || !this.conversationAvailable()) return null;
    const next = this.nextAgent;
    return {
      agent: next.agent(), harnesses: next.harnesses(), modelsLoading: next.loading(), modelsError: next.error(),
      modelsRefreshAvailable: next.available, reasoningAvailable: next.reasoningAvailable(), fastAvailable: next.fastAvailable(),
      ready: !next.initializing(), busy: this.leads.busy() || !!this.leads.uncertain(),
    };
  });
  protected continuationIntent(intent: HostContinuationIntent): void {
    switch (intent.kind) {
      case 'open': {
        const detail = this.detail();
        if (!detail || !this.conversationAvailable()) return;
        if (!this.continuing()) this.nextAgent.restore(detail.leadAgent);
        this.continuing.set(true);
        return;
      }
      case 'agent': this.nextAgent.change(intent.agent); return;
      case 'refresh': this.nextAgent.refresh(); return;
      case 'cancel': this.continuing.set(false); return;
      case 'start': void this.startConversation(intent.note);
    }
  }
  private async startConversation(note: string): Promise<void> {
    const lead = this.lead(), view = this.chatView();
    if (!lead || !this.continuation()) return;
    const leadAgent = { provider: this.nextAgent.hostProvider(), ...this.nextAgent.settings() };
    if (await this.leads.newConversation(lead.id, leadAgent, note)) this.continuing.set(false);
    else view?.restoreDraft(note);
  }
  protected openEarlier(sessionId: number): void {
    if (this.closing()) return;
    this.closeEditor();
    this.continuing.set(false);
    this.earlierSessionId.set(sessionId);
  }

  /** A closed lead keeps its chat, plan and rules readable; nothing can change it. */
  protected readonly closed = computed(() => this.lead()?.state === 'closed');

  protected async act(action: LeadHeaderAction): Promise<void> {
    const lead = this.lead();
    if (!lead) return;
    if (this.readOnly() && action.kind !== 'rules') return;
    switch (action.kind) {
      case 'autonomy': await this.leads.update(lead.id, { autonomy: action.autonomy }); return;
      case 'pause': await this.leads.pause(lead.id); return;
      case 'resume': await this.leads.resume(lead.id); return;
      case 'rules': this.editor.set('rules'); await this.leads.loadRules(lead.id); if (this.editor() === 'rules') this.focusEditor(); return;
      case 'close': {
        const request = ++this.closeRequest;
        this.editor.set('close'); this.closePreview.set(null); this.closeFailed.set(false);
        this.focusEditor();
        const preview = await this.leads.previewClose(lead.id);
        if (request === this.closeRequest && this.lead()?.id === lead.id && this.editor() === 'close') {
          this.closePreview.set(preview);
          this.closeFailed.set(!preview);
        }
        return;
      }
      default: this.editor.set(action.kind);
    }
    this.focusEditor();
  }

  protected async rename(title: string): Promise<void> {
    const lead = this.lead(), value = title.trim();
    if (!lead || !value || value === lead.title) { this.closeEditor(); return; }
    if (await this.leads.update(lead.id, { title: value.slice(0, 200) })) this.closeEditor();
  }
  protected readonly taskLimitOptions = taskLimits.map(limit => ({ id: String(limit), label: `${limit} at once` }));
  protected async setTaskLimit(value: string): Promise<void> {
    const lead = this.lead(), limit = Number(value);
    if (lead && taskLimits.some(option => option === limit) && await this.leads.update(lead.id, { taskLimit: limit })) this.closeEditor();
  }
  protected async setBudget(value: string): Promise<void> {
    const lead = this.lead(), text = value.trim(), budget = text === '' ? null : Number(text);
    if (!lead || (budget !== null && (!Number.isFinite(budget) || budget < 0 || budget > 1e6))) return;
    if (await this.leads.update(lead.id, { budgetUsd: budget })) this.closeEditor();
  }
  /** Stopping work can take a while; say so instead of only disabling the buttons. */
  protected readonly closing = signal(false);
  /** An unconfirmed earlier change blocks edits until “Check now” reconciles it. */
  protected readonly closeChanged = computed(() => {
    const preview = this.closePreview(), lead = this.lead();
    return !!preview && (preview.leadId !== lead?.id || preview.version !== lead.version);
  });
  protected readonly closeBlocked = computed(() => this.readOnly() || !this.closePreview() || this.closing() ||
    this.closeChanged() || this.leads.busy() || !!this.leads.uncertain());
  protected async close(openTasks: 'stop' | 'release'): Promise<void> {
    const lead = this.lead();
    const preview = this.closePreview();
    if (!lead || !preview || this.editor() !== 'close' || this.closeBlocked()) return;
    this.closing.set(true);
    try {
      if (await this.leads.close(lead.id, openTasks, preview.version) && this.lead()?.id === lead.id) this.editor.set(null);
    } finally { this.closing.set(false); }
  }
  protected retry(): void { const lead = this.lead(); if (lead) void this.leads.retry(lead.id); }

  protected answer(intent: DecisionAnswerIntent): void {
    const id = Number(intent.decisionId);
    if (!this.readOnly() && this.decisions.record(id)?.leadId === this.lead()?.id)
      void this.decisions.answer(id, intent.draft, intent.version);
  }

  protected hideDecisions(event: Event): void {
    if (this.expandedDecision() === null || event.defaultPrevented) return;
    event.preventDefault();
    event.stopPropagation();
    this.expandedDecision.set(null);
    this.root.querySelector<HTMLButtonElement>('.decision-toggle')?.focus();
  }

  /** “Add a note” stages the decision, quoted, in the lead's composer draft. */
  protected addNote(decisionId: string): void {
    const view = this.decisions.view(Number(decisionId)), lifecycle = this.decisions.lifecycles().get(Number(decisionId));
    if (!view) return;
    const chosen = lifecycle?.answer?.label ?? view.answer?.label;
    const quote = [`> ${view.question}`, ...(chosen ? [`> You chose: ${chosen}`] : [])].join('\n');
    if (this.feedView()) { this.feedView()?.stageNote(quote); return; }
    if (this.threaded() && this.activity()) {
      const leadId = this.lead()?.id;
      this.toggleActivity();
      afterNextRender(() => {
        if (leadId === this.lead()?.id) this.feedView()?.stageNote(quote);
      }, { injector: this.injector });
      return;
    }
    if (!this.chatView()?.stageArtefactReference(quote)) return;
    requestAnimationFrame(() => this.root.querySelector<HTMLTextAreaElement>('ex-composer textarea')?.focus({ preventScroll: true }));
  }

  /** A plan card is a record: no live state, only order, briefs and dependencies. */
  protected planEntries(plan: SessionChatLeadPlan): readonly LeadEntryView[] {
    const detail = this.detail(), cached = this.planViews.get(plan);
    if (cached && detail === cached.detail) return cached.entries;
    const started = new Map(detail?.entries.map(entry => [entry.entryKey, entry.taskId]));
    const entries = plan.entries.map(entry => {
      const taskId = entry.taskId ?? started.get(entry.entryKey);
      return { entryKey: entry.entryKey, title: entry.title, stage: 'planned' as const,
        ...(entry.origin ? { origin: entry.origin } : {}), taskId: taskId ? String(taskId) : null,
        ...(entry.brief ? { brief: entry.brief } : {}), ...(entry.after?.length ? { after: entry.after } : {}) };
    });
    this.planViews.set(plan, { detail, entries });
    return entries;
  }
  protected openTask(taskId: string): void {
    const task = this.model.ledTasks().get(taskId), entry = this.detail()?.entries.find(item => String(item.taskId) === taskId);
    const sessionId = entry?.agentSessionId ?? task?.sessions.find(item => !item.local && !item.parentId)?.id ?? task?.sessions[0]?.id;
    if (!this.closed() && entry && entry.stage !== 'released' && sessionId) this.sourceRequested.emit({ taskId, sessionId: String(sessionId) });
  }
  protected openWake(event: WakeEvent): void {
    if (event.task.taskId && event.sessionId) this.sourceRequested.emit({ taskId: event.task.taskId, sessionId: event.sessionId });
  }
  protected goalLine(goal: SessionChatLeadGoal): string {
    const minutes = Math.max(1, Math.round(goal.durationSec / 60));
    const parts = goal.state === 'done'
      ? ['Goal done', `${goal.tasks} ${goal.tasks === 1 ? 'task' : 'tasks'}`, `${goal.merged} ${goal.merged === 1 ? 'PR' : 'PRs'} merged`]
      : ['Ready for your review', `${goal.tasks - goal.merged} ${goal.tasks - goal.merged === 1 ? 'PR' : 'PRs'}`];
    if (goal.decisions) parts.push(`${goal.decisions} ${goal.decisions === 1 ? 'decision' : 'decisions'} from you`);
    parts.push(minutes < 60 ? `${minutes} min` : `${Math.round(minutes / 60)} h`);
    return parts.join(' · ');
  }

  /**
   * Closes the settings strip. When focus was inside it (Escape, Cancel, Done or
   * a saved change), it returns to ⋯, which opened the strip, rather than `<body>`.
   */
  protected closeEditor(): void {
    if (this.closing()) return;
    this.closeRequest++;
    const active = this.root.ownerDocument.activeElement;
    const hadFocus = !!active && !!this.root.querySelector('[data-lead-editor]')?.contains(active);
    this.editor.set(null);
    if (hadFocus) requestAnimationFrame(() => this.headerView()?.focusActions());
  }

  protected escapeEditor(event: Event): void {
    if (!this.editor() || !(event.target instanceof Element) || !event.target.closest('[data-lead-editor]')) return;
    event.preventDefault();
    this.closeEditor();
  }

  private focusEditor(): void {
    requestAnimationFrame(() => this.root.querySelector<HTMLElement>('[data-lead-editor] input, [data-lead-editor] select, [data-lead-editor] button')?.focus({ preventScroll: true }));
  }
}
