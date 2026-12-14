import { DestroyRef, Injectable, computed, inject, linkedSignal, signal } from '@angular/core';
import { deriveTaskAttention, orderByArrival, type TaskAttentionItem, type TaskOutline } from '../../tasks';
import { WorkspaceStore } from '../../workspace/workspace.store';
import { mergeNeedsYou, type NeedsYouItem } from '../decisions/needs-you';
import type { LeadRowView } from '../lead.models';
import { DecisionsStore } from './decisions.store';
import { LeadsStore } from './leads.store';
import { decisionSummaryView, leadHeaderView, leadRowView, shortAge, type AgentFacts, type EntryContext } from './lead-views';

/** Attention arrival times are kept for the visible window only. */
const attentionMemory = 200;

/**
 * Derived, read-only composition of the workspace task window with lead and
 * decision state: which tasks are yours, the lead rows, and the merged Needs
 * you list. One instance per connected workspace; it owns only a minute clock
 * and first-seen times for attention rows.
 */
@Injectable()
export class LeadsWorkspace {
  private readonly workspace = inject(WorkspaceStore);
  readonly leads = inject(LeadsStore);
  readonly decisions = inject(DecisionsStore);

  /** Minute resolution is enough for ages (“4m”) and avoids re-rendering lists every second. */
  readonly now = signal(Date.now());

  constructor() {
    const timer = setInterval(() => this.now.set(Date.now()), 30_000);
    inject(DestroyRef).onDestroy(() => clearInterval(timer));
  }

  readonly enabled = this.leads.enabled;
  readonly overviewOpen = this.workspace.overviewOpen;

  /** The session stays available to resume while another view owns the main area. */
  readonly sidebarSessionId = computed(() => this.workspace.overviewOpen() || this.leads.viewing() ? null : this.workspace.selectedSessionId());

  private readonly taskById = computed(() => new Map(this.workspace.tasks().map(task => [task.id, task] as const)));

  /** Owners whose lead row is loaded; a task is only moved under a lead the sidebar can show. */
  private readonly shownOwners = computed(() => {
    const loaded = new Set(this.leads.summaries().map(lead => lead.id)), owners = new Map<string, number>();
    for (const [taskId, owner] of this.leads.owners()) if (loaded.has(owner.leadId)) owners.set(taskId, owner.leadId);
    return owners;
  });

  /** Task ownership comes from the task record and confirmed moves, independent of lead pagination. */
  readonly ownTasks = computed<readonly TaskOutline[]>(() => {
    const owners = this.leads.owners();
    return owners.size ? this.workspace.tasks().filter(task => !owners.has(task.id)) : this.workspace.tasks();
  });

  /** Tasks driven by a loaded lead, by ID, for the outline's standard task rows. */
  readonly ledTasks = computed<ReadonlyMap<string, TaskOutline>>(() => {
    const owners = this.shownOwners(), facts = this.workspace.sessionFacts(), tasks = new Map<string, TaskOutline>();
    // The clock only matters while some agent is quiet or running a long command.
    const now = facts.size ? this.now() : 0;
    for (const [id, task] of this.taskById()) if (owners.has(id)) tasks.set(id, withAgentLabels(task, facts, now));
    return tasks;
  });

  /** Led tasks, their agents' live facts and the minute clock, shared by every entry view. */
  private readonly entryContext = computed<EntryContext>(() => ({ tasks: this.ledTasks(), facts: this.workspace.sessionFacts(), now: this.now() }));

  readonly rows = computed<readonly LeadRowView[]>(() => {
    const projects = this.workspace.projects(), details = this.leads.details(), context = this.entryContext();
    return this.leads.summaries().map(lead => leadRowView(lead, details.get(lead.id) ?? null, projects, context,
      this.decisions.visibleCount(lead.id, lead.openDecisions)));
  });

  readonly header = computed(() => {
    const detail = this.leads.selectedDetail();
    if (!detail) return null;
    const repo = this.workspace.repositories().find(item => item.id === detail.repoId)?.name ?? '';
    return leadHeaderView(detail, this.workspace.projects(), repo, this.entryContext());
  });

  /** Your sessions that need you, in arrival order, with the time each was first seen. */
  private readonly attention = linkedSignal<readonly TaskAttentionItem[], AttentionWindow>({
    source: () => deriveTaskAttention(this.ownTasks(), { showProjects: this.workspace.activeProject() === 'all' }),
    computation: (next, previous) => {
      const now = Date.now(), since = new Map<string, number>();
      for (const item of next.slice(0, attentionMemory)) since.set(item.key, previous?.value.since.get(item.key) ?? now);
      return { items: orderByArrival(previous?.value.items, next), since };
    },
  });

  /** The queue can receive cross-project decisions even outside the selected project. */
  readonly needsYou = computed<readonly NeedsYouItem[]>(() => {
    const projects = this.workspace.projects(), tasks = this.workspace.tasks();
    if (!this.enabled()) return [];
    const attention = this.attention();
    return mergeNeedsYou({
      attention: attention.items,
      attentionSince: attention.since,
      decisions: this.decisions.open().map(decision => decisionSummaryView(decision, tasks, projects)),
      stuck: [],
    }, this.now());
  }, { equal: (a, b) => a.length === b.length && a.every((item, index) => item.key === b[index]?.key && item.since === b[index]?.since && sameItem(item, b[index]!)) });

  /** The sidebar always describes the current project. Overview covers the whole machine. */
  readonly sidebarNeedsYou = computed(() => {
    const project = this.workspace.activeProject();
    const items = this.needsYou();
    if (project === 'all') return items;
    const local = new Set(this.decisions.open().filter(row => String(row.projectId) === project).map(row => String(row.id)));
    return items.filter(row => row.kind !== 'decision' || local.has(row.decision.id));
  });

  /**
   * The selected session's relationship to a lead (plan §4.7): who sees what
   * you send, and whether its pending question is with the lead or with you.
   */
  readonly selectedSessionLead = computed(() => {
    const selected = this.workspace.selected();
    if (!selected || !this.enabled()) return null;
    const leadId = this.leads.owners().get(String(selected.taskId))?.leadId;
    const lead = leadId === undefined ? null : this.leads.summaries().find(item => item.id === leadId) ?? this.leads.details().get(leadId);
    if (!lead) return null;
    const decision = this.decisions.open().find(item => item.sourceSessionId === selected.sessionId && item.leadId === lead.id);
    return {
      leadId: lead.id, title: lead.title,
      askedLead: this.workspace.sessionFacts().get(selected.sessionId)?.waitingOn === 'lead',
      decisionId: decision?.id ?? null,
    };
  });
  readonly composerNote = computed(() => { const lead = this.selectedSessionLead(); return lead ? `${lead.title} sees what you send here` : ''; });
  readonly requestNote = computed(() => {
    const lead = this.selectedSessionLead();
    if (!lead) return null;
    if (lead.decisionId !== null) return { text: `${lead.title} brought this to you as a decision`, action: 'Open decision' };
    return lead.askedLead ? { text: `${lead.title} is on it · you can still answer here` } : null;
  }, { equal: (a, b) => a?.text === b?.text && a?.action === b?.action });

  /** The lead behind the queue's current item (selected key, or the oldest item). */
  readonly queueLeadId = computed(() => {
    const view = this.leads.viewing();
    if (view?.kind !== 'queue') return null;
    const item = view.key === null ? this.needsYou()[0] : this.needsYou().find(entry => entry.key === view.key);
    if (item?.kind === 'decision') return Number(item.decision.lead.id);
    if (item?.kind === 'stuck') return Number(item.stuck.lead.id);
    if (view.key?.startsWith('decision:')) return this.decisions.record(Number(view.key.slice(9)))?.leadId ?? null;
    return null;
  });

  /** “4 leads, 9 agents working” for the empty queue. */
  readonly runningSummary = computed(() => {
    const leads = this.leads.summaries().filter(lead => lead.state === 'active');
    const agents = leads.reduce((sum, lead) => sum + lead.working, 0);
    if (!leads.length) return '';
    return `${leads.length} ${leads.length === 1 ? 'lead' : 'leads'}, ${agents} ${agents === 1 ? 'agent' : 'agents'} working`;
  });
}

/** Quiet and long-command agents keep their running glyph; the trailing text says why (plan §3.2). */
function withAgentLabels(task: TaskOutline, facts: ReadonlyMap<number, AgentFacts>, now: number): TaskOutline {
  let changed = false;
  const sessions = task.sessions.map(session => {
    const fact = facts.get(Number(session.id));
    if (!fact || session.status !== 'running') return session;
    const longSince = fact.longCommand ? Date.parse(fact.longCommand.startedAt) : NaN;
    const command = fact.longCommand && fact.longCommand.command.length > 24 ? fact.longCommand.command.slice(0, 23) + '…' : fact.longCommand?.command;
    const meta = command && !Number.isNaN(longSince) ? `${command} · ${shortAge(now - longSince)}`
      : fact.quietSinceMs !== undefined ? 'quiet ' + shortAge(now - fact.quietSinceMs) : null;
    if (!meta || meta === session.meta) return session;
    changed = true;
    return { ...session, meta };
  });
  return changed ? { ...task, sessions } : task;
}

interface AttentionWindow {
  readonly items: readonly TaskAttentionItem[];
  readonly since: ReadonlyMap<string, number>;
}

function sameItem(a: NeedsYouItem, b: NeedsYouItem): boolean {
  if (a.kind === 'decision' && b.kind === 'decision') return a.decision.version === b.decision.version && a.decision.source?.title === b.decision.source?.title;
  if (a.kind === 'session' && b.kind === 'session') return a.session === b.session && a.context === b.context;
  if (a.kind === 'stuck' && b.kind === 'stuck') return a.stuck.lead.title === b.stuck.lead.title && a.stuck.reason === b.stuck.reason;
  return false;
}
