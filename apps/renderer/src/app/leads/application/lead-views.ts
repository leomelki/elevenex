/**
 * Pure mappings from bounded platform records (`@elevenex/shared` leads
 * contracts) and the loaded task window into the lead family's view models.
 * No platform calls and no clocks: callers pass `now`.
 */
import { isTaskReviewPath, parseTaskArtefactLink } from '@elevenex/shared';
import type { LeadBrief, LeadDecision, LeadDetail, LeadPlanEntry, LeadSummary } from '@elevenex/shared';
import type { Project, ProjectMark, TaskOutline, TaskSession } from '../../tasks';
import type { Brief, Decision, DecisionAnswerDraft, DecisionSettledAnswer, DecisionSummary } from '../decisions/decision.models';
import type { LeadEntryView, LeadHeaderView, LeadRef, LeadRowView } from '../lead.models';

export function leadProject(projectId: number, projects: readonly Project[]): ProjectMark {
  const project = projects.find(item => item.id === String(projectId));
  return project ?? { name: 'Project #' + projectId };
}

export function leadRef(lead: Pick<LeadSummary, 'id' | 'title' | 'projectId'>, projects: readonly Project[]): LeadRef {
  return { id: String(lead.id), title: lead.title, project: leadProject(lead.projectId, projects) };
}

/** “3 working”, “1 decision” — count nouns that omit zero parts. */
export function countNoun(count: number, singular: string, plural = singular + 's'): string | null {
  return count > 0 ? `${count} ${count === 1 ? singular : plural}` : null;
}

/** The caption the platform wrote, or count nouns when it is empty (plan §3.3). */
function leadCaption(lead: LeadSummary, decisions: number, health: LeadSummary['health']): string {
  if (health === 'failed') return 'Lead error';
  if (lead.health === 'ok' && decisions === lead.openDecisions && lead.caption) return lead.caption;
  if (lead.state === 'paused') return lead.pendingUpdates ? `Paused · ${countNoun(lead.pendingUpdates, 'update')} waiting` : 'Paused';
  if (lead.goalState === 'planning') return 'Planning the work';
  return [countNoun(decisions, 'decision'), countNoun(lead.working, 'working', 'working'), countNoun(lead.ready, 'ready for review', 'ready for review')]
    .filter(Boolean).join(' · ') || (lead.goalState === 'done' ? 'Goal done' : 'Waiting for updates');
}

export function leadRowView(lead: LeadSummary, detail: LeadDetail | null, projects: readonly Project[], context: EntryContext, decisions = lead.openDecisions): LeadRowView {
  const health = detail?.version === lead.version && detail.error === 'The lead was stopped.' ? 'ok' : lead.health;
  return {
    id: String(lead.id),
    title: lead.title,
    project: leadProject(lead.projectId, projects),
    health,
    goal: lead.goalState,
    goalCompleted: !!lead.goalCompletedAt,
    // Older engines omit the live turn flag; planning is the closest durable fact.
    thinking: lead.thinking ?? (lead.goalState === 'planning' && lead.health === 'ok' && lead.state === 'active'),
    decisions,
    working: lead.working,
    readyForReview: lead.ready,
    unread: lead.unread,
    caption: leadCaption(lead, decisions, health),
    ...(detail ? { entries: detail.entries.map(entry => leadEntryView(entry, detail.entries, context)) } : {}),
  };
}

/** Live facts the engine reports for an agent session (plan §8 workspace stream). */
export interface AgentFacts {
  readonly waitingOn?: 'lead';
  /** Epoch ms of the last activity while the agent is quiet. */
  readonly quietSinceMs?: number;
  readonly longCommand?: { readonly command: string; readonly startedAt: string };
}

/** Context shared by every entry of one render: the loaded task window, agent facts and the clock. */
export interface EntryContext {
  readonly tasks: ReadonlyMap<string, TaskOutline>;
  readonly facts: ReadonlyMap<number, AgentFacts>;
  readonly now: number;
}

/** Facts of one plan entry; the started task's session rows supply execution and unread. */
export function leadEntryView(entry: LeadPlanEntry, entries: readonly LeadPlanEntry[], context: EntryContext): LeadEntryView {
  const task = entry.taskId === null ? undefined : context.tasks.get(String(entry.taskId));
  const session = task ? agentSession(task, entry.agentSessionId) : undefined;
  const facts = entry.agentSessionId === null ? undefined : context.facts.get(entry.agentSessionId);
  const quietSince = session?.status === 'running' ? facts?.quietSinceMs : undefined;
  const execution = quietSince !== undefined ? 'quiet' : session ? sessionExecution(session) : entry.stage === 'failed' ? 'failed' : undefined;
  const after = entry.after.filter(key => entries.some(other => other.entryKey === key));
  const longSince = facts?.longCommand ? Date.parse(facts.longCommand.startedAt) : NaN;
  return {
    entryKey: entry.entryKey,
    title: entry.title,
    stage: entry.stage,
    origin: entry.origin,
    taskId: entry.taskId === null ? null : String(entry.taskId),
    ownershipVersion: entry.ownershipVersion,
    agentSessionId: entry.agentSessionId,
    ...(session?.agentSelection?.provider ? { agent: {
      harness: session.agentSelection.provider, mark: session.agentSelection.provider[0]!.toUpperCase(), label: session.agentSelection.provider,
    } } : {}),
    ...(entry.brief ? { brief: firstLine(entry.brief) } : {}),
    ...(execution ? { execution } : {}),
    waitingOn: facts?.waitingOn === 'lead' ? 'lead' : session?.status === 'attention' ? 'you' : entry.stage === 'queued' ? (after.length ? 'task' : 'slot') : 'none',
    ...(quietSince !== undefined ? { quietFor: shortAge(context.now - quietSince) } : {}),
    ...(facts?.longCommand && !Number.isNaN(longSince) ? { longCommand: { command: clip(facts.longCommand.command, 80), elapsed: shortAge(context.now - longSince) } } : {}),
    ...(entry.pr ? { pr: '#' + entry.pr.number, prUrl: pullRequestUrl(entry.pr.url) } : {}),
    ...(session?.unread ? { unread: true } : {}),
    ...(after.length ? { after } : {}),
    ...(entry.queueReason ? { queueReason: entry.queueReason } : {}),
    ...(entry.lastReport ? { line: firstLine(entry.lastReport) } : {}),
    ...(entry.stage === 'failed' && entry.lastReport ? { error: firstLine(entry.lastReport) } : {}),
    ...(entry.branch ? { branch: entry.branch } : {}),
    ...(session?.diff ? { diff: session.diff } : {}),
  };
}

export function pullRequestUrl(value: string): string | undefined {
  try {
    const url = new URL(value);
    if ((url.protocol === 'https:' || url.protocol === 'http:') && !url.username && !url.password) return url.href;
  } catch { /* Older records can have just a PR number. */ }
  return undefined;
}

/** The entry's own agent session, or the oldest main session of an adopted task. */
function agentSession(task: TaskOutline, sessionId: number | null): TaskSession | undefined {
  return (sessionId !== null ? task.sessions.find(session => session.id === String(sessionId)) : undefined) ??
    task.sessions.find(session => !session.local && session.kind !== 'native-agent' && !session.parentId) ?? task.sessions[0];
}

/** “14m”, “2h”: compact elapsed time for row trailing text. */
export function shortAge(ms: number): string {
  const minutes = Math.max(1, Math.floor(ms / 60_000));
  return minutes < 60 ? minutes + 'm' : Math.floor(minutes / 60) + 'h';
}
function clip(text: string, max: number): string { return text.length > max ? text.slice(0, max - 1) + '…' : text; }

function sessionExecution(session: TaskSession): LeadEntryView['execution'] {
  switch (session.status) {
    case 'running': return 'running';
    case 'failed': return 'failed';
    case 'attention': return 'idle';
    default: return 'idle';
  }
}

function firstLine(text: string): string {
  const line = text.split(/\r?\n/, 1)[0]?.trim() ?? '';
  return line.length > 200 ? line.slice(0, 199) + '…' : line;
}

export function leadHeaderView(detail: LeadDetail, projects: readonly Project[], repoName: string, context: EntryContext): LeadHeaderView {
  const completed = detail.goalCompletedAt || detail.goalState === 'done';
  const completedTime = detail.goalCompletedAt ? Date.parse(detail.goalCompletedAt) : NaN;
  return {
    id: String(detail.id),
    title: detail.title,
    project: leadProject(detail.projectId, projects),
    thinking: detail.thinking ?? (detail.goalState === 'planning' && detail.health === 'ok'),
    ...(detail.state !== 'closed' && completed ? { goalCompletion: {
      time: Number.isFinite(completedTime) ? completionTime.format(completedTime) : undefined,
      followUp: detail.working > 0,
    } } : {}),
    repository: repoName,
    checkout: detail.checkoutRef && detail.checkoutCommit ? {
      repo: repoName,
      ref: detail.checkoutRef.replace(/^refs\/remotes\/origin\//, ''),
      commit: detail.checkoutCommit.slice(0, 7),
      freshness: freshness(detail.checkoutRefreshedAt, context.now),
    } : undefined,
    entries: detail.entries.map(entry => leadEntryView(entry, detail.entries, context)),
    autonomy: detail.autonomy,
    paused: detail.state === 'paused',
    taskLimit: detail.taskLimit,
    rulesCount: detail.rulesCount,
    ...(detail.spendUsd !== null ? { spend: `about $${detail.spendUsd.toFixed(2)}` } : {}),
  };
}

const completionTime = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' });

function freshness(at: string | null, now: number): string {
  const time = at ? Date.parse(at) : NaN;
  if (Number.isNaN(time)) return 'preparing the checkout';
  const minutes = Math.max(0, Math.round((now - time) / 60_000));
  return minutes < 1 ? 'refreshed just now' : minutes < 60 ? `refreshed ${minutes} min ago` : `refreshed ${Math.round(minutes / 60)} h ago`;
}

/** Older engines also send lead health alerts on the decision feed. */
export function isLeadHealthAlert(decision: LeadDecision): boolean {
  return decision.kind === 'stuck' && decision.escalatedBy === 'elevenex' &&
    decision.entryId === null && decision.sourceSessionId === null;
}

function sourceTitle(decision: LeadDecision, tasks: readonly TaskOutline[]): string {
  return tasks.find(task => task.id === String(decision.taskId))?.title ?? 'a task';
}

export function decisionSummaryView(decision: LeadDecision, tasks: readonly TaskOutline[], projects: readonly Project[]): DecisionSummary {
  return {
    id: String(decision.id),
    kind: decision.kind,
    lead: leadRef({ id: decision.leadId, title: decision.leadTitle, projectId: decision.projectId }, projects),
    question: decision.question,
    ...(decision.kind === 'approval' && decision.taskId !== null ? { reviewTaskId: String(decision.taskId) } : {}),
    ...(decision.taskId !== null && decision.sourceSessionId !== null ? { source: {
      taskId: String(decision.taskId), sessionId: String(decision.sourceSessionId), title: sourceTitle(decision, tasks),
    } } : {}),
    since: Date.parse(decision.createdAt) || 0,
    escalatedBy: decision.escalatedBy,
    version: decision.version,
  };
}

export function briefView(brief: LeadBrief, taskId: number | null = null): Brief {
  return {
    id: String(brief.id),
    title: brief.title,
    summary: brief.summary,
    evidence: brief.evidence.map(item => {
      if (taskId === null) return item;
      if (item.kind === 'file') {
        const path = item.target ?? item.label;
        if (isTaskReviewPath(path) && !path.includes(':')) return { ...item, resource: { taskId, path } };
      }
      if (item.kind === 'artefact' && item.target) {
        const artefact = parseTaskArtefactLink(item.target);
        if (artefact?.taskId === taskId) return { ...item, resource: { taskId, artefact } };
      }
      return item;
    }),
    ...(brief.excerpt?.length ? { excerpt: { label: 'Excerpt', lines: brief.excerpt } } : {}),
    source: brief.source,
  };
}

/** Option IDs are positional: the platform keeps options in a fixed order per version. */
export function decisionView(decision: LeadDecision, brief: LeadBrief | null, tasks: readonly TaskOutline[], projects: readonly Project[]): Decision {
  const approval = decision.kind === 'approval';
  const ownBrief = brief?.leadId === decision.leadId ? brief : null;
  return {
    ...decisionSummaryView(decision, tasks, projects),
    brief: ownBrief ? briefView(ownBrief, decision.taskId) : null,
    options: approval ? [] : decision.options.map((option, index) => ({
      id: String(index), label: option.label, ...(option.detail ? { detail: option.detail } : {}), ...(option.suggested ? { suggested: true } : {}),
    })),
    ...(approval ? { approval: approvalView(decision, ownBrief) } : {}),
    blocks: 0,
    state: decision.state === 'drafting' ? 'open' : decision.state,
    ...(decision.answer ? { answer: settledAnswer(decision) } : {}),
    ...(decision.withdrawReason ? { withdrawnReason: decision.withdrawReason } : {}),
  };
}

/** Irreversible actions on shared history are never one keystroke away (plan §4.6). */
const consequences = new Map([
  ['merge', 'Squash the pull request into the target branch. This changes shared history.'],
  ['force_push', 'Replace the remote branch with the approved commit. Remote commits may be removed.'],
  ['delete_branch', 'Remove the branch from the remote repository. Other people may still use it.'],
  ['delete', 'Remove the named target. This may be irreversible.'],
  ['push', 'Publish the approved commit to the remote branch.'],
  ['draft_pr', 'Open a draft pull request visible to repository collaborators.'],
]);

function approvalCommit(brief: LeadBrief | null): string | undefined {
  return brief?.evidence.find(item => item.kind === 'metric' && item.label === 'Exact commit' &&
    /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(item.detail ?? ''))?.detail;
}

/**
 * The exact action and its checked target from the engine. Older engines send
 * only the question; then every approval is treated as deliberate.
 */
function approvalView(decision: LeadDecision, brief: LeadBrief | null = null): NonNullable<Decision['approval']> {
  const action = decision.approvalAction;
  if (!action) return { action: decision.question, primaryLabel: decision.options[0]?.label ?? 'Approve', deliberate: true,
    ...(decision.options[0]?.detail ? { summary: decision.options[0].detail } : {}) };
  const operation = action.action.toLowerCase().replaceAll('-', '_');
  const verb = action.action.replace(/[_-]+/g, ' ');
  const label = verb.charAt(0).toUpperCase() + verb.slice(1);
  return {
    action: label + ' ' + action.target,
    summary: action.summary,
    primaryLabel: decision.options[0]?.label ?? label + ' ' + (action.target.split(/\s+/, 1)[0] ?? ''),
    consequence: consequences.get(operation) ?? 'Authorize this request once for the named target.',
    commit: approvalCommit(brief),
    deliberate: operation !== 'push' && operation !== 'draft_pr',
  };
}

/** The recorded answer: exactly the text that was chosen. */
export function settledAnswer(decision: LeadDecision): DecisionSettledAnswer {
  const answer = decision.answer;
  if (!answer) return { label: '', delegated: false, remember: false };
  return {
    label: answer.delegated && !answer.choice ? 'Its own call' : answerLabel(decision, answer.choice),
    ...(answer.note ? { note: answer.note } : {}),
    delegated: answer.delegated,
    remember: answer.remember,
  };
}

function answerLabel(decision: LeadDecision, choice: string): string {
  switch (choice) {
    case 'approve': return decision.kind === 'approval' ? approvalView(decision).primaryLabel : decision.options[0]?.label ?? 'Approve';
    case 'decline': return 'Decline';
    case 'start': return 'Start the plan';
    case 'retry': return `Tell ${decision.leadTitle} to retry`;
    default: return choice;
  }
}

/**
 * The `choice` string sent to the platform. An option is recorded by its exact
 * label (the label is the record); non-option actions use reserved words.
 */
export function answerChoice(decision: Pick<Decision, 'options'>, draft: DecisionAnswerDraft): string {
  const choice = draft.choice;
  if (!choice) return '';
  switch (choice.kind) {
    case 'option': return decision.options.find(option => option.id === choice.optionId)?.label ?? choice.label;
    case 'custom': return choice.text;
    default: return choice.kind;
  }
}
