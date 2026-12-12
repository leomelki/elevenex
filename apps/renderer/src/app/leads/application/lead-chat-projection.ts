/** Only durable lead markers identify synthetic prompts. A person's message is never classified by its wording. */
import type { SessionChatLeadUpdate } from '@elevenex/shared';
import type { ChatExchange, WorkStep } from '../../conversation';
import type { LeadActivityUpdate, WakeEvent, WakeKind } from '../activity/activity.models';

function silent(exchange: ChatExchange): boolean {
  const lead = exchange.lead;
  return lead?.update?.notable === false && exchange.status === 'done' &&
    (!exchange.answer.trim() || exchange.answerPhase === 'commentary') &&
    !lead.update.events.some(event => ['completed', 'reported', 'failed', 'asked'].includes(event.kind)) &&
    !lead.continuation && !lead.plan && !lead.goal && !lead.handoff && !lead.decisionIds?.length &&
    !exchange.error && !exchange.deferredWork?.failures && !exchange.filesTotal &&
    !exchange.steps.some(step => step.assistantPhase === 'final' || step.status === 'failed' || step.media?.length || step.images?.length || step.agentReply);
}

// Only known operations have a public label. MCP arguments, responses, prompts,
// reasoning and inspection handles stay out of the lead's work disclosure.
const actions = new Map([
  ['Lead board', 'Checked tasks'], ['Set plan', 'Updated plan'], ['Start tasks', 'Started tasks'],
  ['Message agent', 'Messaged agent'], ['Stop agent', 'Stopped agent'], ['Read session', 'Read conversation'],
  ['Ask user', 'Asked for a decision'], ['Request approval', 'Requested approval'],
  ['Answer agent', 'Answered agent'], ['Write brief', 'Prepared brief'], ['Notify user', 'Sent an update'],
  ['Show user', 'Shared work'], ['Finish goal', 'Updated goal'], ['Save task artefact', 'Saved artefact'],
]);
const categories: Partial<Record<WorkStep['kind'], string>> = {
  read: 'Read file', list: 'Listed files', search: 'Searched', edit: 'Edited file', create: 'Created file',
  run: 'Ran command', test: 'Ran checks', web: 'Checked the web', ask: 'Asked a question',
};

function publicStep(step: WorkStep): WorkStep[] {
  if (step.kind === 'think') return [];
  // An inter-agent message is addressed to the lead. A typed handback or
  // collected reply carries its own author and public Markdown.
  if (step.agentReply) {
    if (step.agentReply.delivery === 'message' && !step.agentReply.replyId) return [];
    return [{ id: step.id, kind: 'note', agentReply: step.agentReply, inlineResult: true }];
  }
  if (step.kind === 'say' || step.agentBoard) return [step];
  if (step.kind === 'note' && step.status !== 'failed' && !step.media?.length) return [];
  const name = step.verb ?? '';
  const verb = step.status === 'done' ? actions.get(name) ?? categories[step.kind] ?? 'Agent action'
    : actions.has(name) ? name : 'Agent action';
  // Keep the existing confined resolver addresses, never tool payloads.
  // Images the agent merely inspected stay inside the tool disclosure.
  return [{ id: step.id, kind: step.kind === 'note' ? 'tool' : step.kind, verb, status: step.status,
    ...(step.media?.length ? { media: step.media, inlineResult: true } : {}),
    ...(step.images?.length ? { images: step.images } : {}),
  }];
}

const publicActions = new Map([
  ['answered', 'Answered an agent'], ['started', 'Started work'], ['messaged', 'Messaged an agent'],
  ['stopped', 'Stopped work'], ['merged', 'Merged changes'], ['wrote_brief', 'Prepared a brief'],
]);

function activityLabel(exchange: ChatExchange, steps: readonly WorkStep[]): string | undefined {
  const actions = exchange.lead?.update?.actions?.map(action => publicActions.get(action)).filter(Boolean);
  if (exchange.status !== 'live' && actions?.length) return actions.slice(0, 2).join(' · ');
  for (let i = steps.length - 1; i >= 0; i--) {
    const step = steps[i]!;
    if (!step.verb || step.verb === 'Agent action') continue;
    if (exchange.status === 'live' && step.status === 'running') return 'Working · ' + step.verb;
    if (exchange.status === 'done' && step.status === 'done') return step.verb;
  }
  return undefined;
}

function publicTurn(exchange: ChatExchange, projection: NonNullable<ChatExchange['projection']>): ChatExchange {
  const lead = exchange.lead;
  const steps = exchange.steps.flatMap(publicStep);
  // A later wake can resume a turn that already delivered a milestone. Preserve
  // explicit finals by record identity, including when a new live tip is progress.
  const prior = steps.filter(step => step.assistantPhase === 'final' && step.text?.trim());
  const progress = exchange.answerPhase === 'commentary' && !!prior.length;
  const answer = prior.length
    ? [...prior.map(step => step.text), ...(progress || !exchange.answer ? [] : [exchange.answer])].join('\n\n')
    : exchange.answer;
  const label = lead?.continuation ? lead.continuation.note || 'New conversation'
    : lead?.update ? projection.group ? projection.group.length + (projection.group.length === 1 ? ' task update' : ' task updates')
      : lead.update.events[0]?.title || 'Task update' : undefined;
  const planId = lead?.plan?.decisionId;
  const visible = prior.length ? steps.filter(step => step.assistantPhase !== 'final') : steps;
  if (progress && exchange.answerId) visible.push({ id: exchange.answerId, kind: 'say', text: exchange.answer });
  return {
    ...exchange,
    ...(planId ? { lead: { ...lead, decisionIds: [...new Set([...(lead?.decisionIds ?? []), planId])] } } : {}),
    ...(lead?.update || lead?.continuation ? { prompt: '', promptEditable: false, attachments: [], mentions: [] } : {}),
    steps: visible, answer,
    ...(prior.length ? { answerPhase: 'final', answerId: prior[0]!.id, streaming: !progress && exchange.streaming } : {}),
    projection: { ...projection, compactWork: true, workLabel: activityLabel(exchange, steps), ...(label ? { navigationLabel: label } : {}) },
  };
}

/**
 * Where each decision renders: the first visible turn that raised it. Later
 * turns that list the same decision never render a second interactive card.
 */
export function placedDecisions(exchanges: readonly ChatExchange[]): ReadonlyMap<number, string> {
  const placed = new Map<number, string>();
  for (const exchange of exchanges) {
    if (exchange.projection?.hidden) continue;
    for (const id of exchange.lead?.decisionIds ?? []) if (!placed.has(id)) placed.set(id, exchange.id);
  }
  return placed;
}

/** Owned by one lead view; its cache keeps projected identities stable between renders. */
export class LeadChatProjection {
  private readonly projected = new WeakMap<ChatExchange, ChatExchange>();
  private readonly activity = new WeakMap<readonly ChatExchange[], readonly LeadActivityUpdate[]>();
  private readonly wakes = new WeakMap<SessionChatLeadUpdate, readonly WakeEvent[]>();

  readonly project = (exchanges: readonly ChatExchange[]): readonly ChatExchange[] => {
    const result: ChatExchange[] = [];
    for (let index = 0; index < exchanges.length; index++) {
      const exchange = exchanges[index]!;
      if (silent(exchange)) {
        let end = index;
        while (end + 1 < exchanges.length && silent(exchanges[end + 1]!)) end++;
        const group = exchanges.slice(index, end + 1);
        result.push(this.withProjection(exchange, { replace: true, group }));
        for (const hidden of group.slice(1)) result.push(this.withProjection(hidden, { hidden: true }));
        index = end;
        continue;
      }
      const lead = exchange.lead;
      const before = !!(lead?.update || lead?.continuation);
      const after = !!(lead?.plan || lead?.goal || lead?.handoff || lead?.decisionIds?.length);
      result.push(this.withProjection(exchange, { ...(before ? { before: true } : {}), ...(after ? { after: true } : {}) }));
    }
    return result;
  };

  /** Memoized per folded run, so the Activity row keeps its input identity. */
  activityFor(exchange: ChatExchange): readonly LeadActivityUpdate[] {
    const group = exchange.projection?.group ?? [exchange];
    let updates = this.activity.get(group);
    if (!updates) { updates = activityUpdates(group); this.activity.set(group, updates); }
    return updates;
  }
  wakeFor(exchange: ChatExchange): readonly WakeEvent[] {
    const update = exchange.lead?.update;
    if (!update) return [];
    let events = this.wakes.get(update);
    if (!events) { events = wakeEvents(update); this.wakes.set(update, events); }
    return events;
  }

  /** Keep identity when nothing changed so OnPush rows and the Chat diff stay stable. */
  private withProjection(exchange: ChatExchange, projection: NonNullable<ChatExchange['projection']>): ChatExchange {
    const previous = this.projected.get(exchange);
    if (previous && sameProjection(previous.projection, projection)) return previous;
    const next = publicTurn(exchange, projection);
    this.projected.set(exchange, next);
    return next;
  }
}
function sameProjection(a: ChatExchange['projection'], b: ChatExchange['projection']): boolean {
  return !!a && !!b && a.hidden === b.hidden && a.replace === b.replace && a.before === b.before && a.after === b.after &&
    (a.group?.length ?? 0) === (b.group?.length ?? 0) && (a.group ?? []).every((item, index) => item === b.group?.[index]);
}

const wakeKinds: ReadonlyMap<string, WakeKind> = new Map<string, WakeKind>([
  ['agent_message', 'message'], ['git', 'git'], ['completed', 'reported'], ['reported', 'reported'], ['failed', 'failed'], ['asked', 'asked'], ['quiet', 'quiet'],
  ['long_command', 'long_command'], ['user_message', 'you'], ['user_answered', 'answered'], ['decision_answered', 'decision'],
  ['decision_withdrawn', 'decision'], ['task_released', 'released'], ['task_adopted', 'adopted'], ['task_started', 'started'], ['slot_free', 'started'],
]);

/** The event payload is addressed to the lead. Only report content and known
 * public facts belong here. Old transcripts also contain agent instructions. */
function wakeCopy(event: SessionChatLeadUpdate['events'][number]): Pick<WakeEvent, 'summary' | 'report'> {
  switch (event.kind) {
    case 'completed':
    case 'reported': {
      const first = event.summary.trim().split('\n', 1)[0]!.slice(0, 130);
      return event.summary.trim() === first ? { summary: first } : { summary: first, report: event.summary };
    }
    case 'asked': return { summary: event.summary.split('. Use lead_board', 1)[0]! };
    case 'agent_message': return { summary: 'The agent sent an update to the lead.' };
    case 'decision_answered': return { summary: 'Your answer was sent to the lead.' };
    case 'decision_withdrawn': return { summary: 'This request no longer needs an answer.' };
    case 'task_adopted': return { summary: 'The lead now directs this task.' };
    case 'task_released': return { summary: 'New questions and reports go to you.' };
    case 'task_started': return { summary: 'The agent started work.' };
    case 'long_command': return { summary: 'A command is still running.' };
    case 'user_message': return { summary: 'You sent the agent a message.' };
    case 'user_answered': return { summary: 'You answered the agent.' };
    case 'failed': return { summary: 'The task needs attention. Open the agent for details.' };
    case 'quiet': return { summary: 'No recent activity.' };
    case 'git': return { summary: event.summary };
    default: return { summary: 'Task status updated.' };
  }
}

export function wakeEvents(update: SessionChatLeadUpdate): readonly WakeEvent[] {
  return update.events.map(event => ({
    id: String(event.id),
    kind: wakeKinds.get(event.kind) ?? 'reported',
    task: { ...(event.taskId !== undefined ? { taskId: String(event.taskId) } : {}), title: event.title ?? event.entryKey ?? 'Lead' },
    ...(event.sessionId !== undefined ? { sessionId: String(event.sessionId) } : {}),
    ...wakeCopy(event),
    at: Date.parse(event.at) || 0,
  }));
}

/** The folded run as Activity updates: what woke the lead and any progress note. */
export function activityUpdates(group: readonly ChatExchange[]): readonly LeadActivityUpdate[] {
  return group.flatMap(exchange => {
    const update = exchange.lead?.update;
    if (!update) return [];
    const events = wakeEvents(update);
    return [{
      id: exchange.id,
      events,
      answer: exchange.answer,
      ...(update.actions?.length ? { actions: update.actions } : {}),
      at: exchange.startedAt ?? events.at(-1)?.at ?? 0,
    }];
  });
}
