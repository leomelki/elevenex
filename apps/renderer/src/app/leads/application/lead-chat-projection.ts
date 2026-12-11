/**
 * The lead's chat (plan §4.4, §9.5): consecutive silent update turns fold into
 * one Activity line; a notable update shows its wake rows in place of the
 * update message, then the full turn; a plan or goal record follows its turn.
 * Pure and driven only by durable markers (`ChatExchange.lead`), never by text.
 */
import type { SessionChatLeadUpdate } from '@elevenex/shared';
import type { ChatExchange } from '../../conversation';
import type { LeadActivityUpdate, WakeEvent, WakeKind } from '../activity/activity.models';

/** A live update turn may still become notable: it stays in full until it settles. */
function silent(exchange: ChatExchange): boolean {
  return !!exchange.lead?.update && exchange.lead.update.notable === false && exchange.status !== 'live' &&
    !exchange.lead.plan && !exchange.lead.goal && !exchange.lead.handoff && !exchange.lead.decisionIds?.length;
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
  if (!exchanges.some(exchange => exchange.lead)) return exchanges;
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
    // A hand-over prompt shows as a divider and the person's note, never its agent-facing text.
    const update = !!exchange.lead?.update || !!exchange.lead?.continuation, after = !!(exchange.lead?.plan || exchange.lead?.goal || exchange.lead?.handoff || exchange.lead?.decisionIds?.length);
    result.push(update || after ? this.withProjection(exchange, { ...(update ? { before: true } : {}), ...(after ? { after: true } : {}) }) : exchange);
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
    const next = { ...exchange, projection };
    this.projected.set(exchange, next);
    return next;
  }
}
function sameProjection(a: ChatExchange['projection'], b: ChatExchange['projection']): boolean {
  return !!a && !!b && a.hidden === b.hidden && a.replace === b.replace && a.before === b.before && a.after === b.after &&
    (a.group?.length ?? 0) === (b.group?.length ?? 0) && (a.group ?? []).every((item, index) => item === b.group?.[index]);
}

const wakeKinds: ReadonlyMap<string, WakeKind> = new Map<string, WakeKind>([
  ['completed', 'reported'], ['reported', 'reported'], ['failed', 'failed'], ['asked', 'asked'], ['quiet', 'quiet'],
  ['long_command', 'long_command'], ['user_message', 'you'], ['user_answered', 'answered'], ['decision_answered', 'decision'],
  ['decision_withdrawn', 'decision'], ['task_released', 'released'], ['task_adopted', 'adopted'], ['task_started', 'started'], ['slot_free', 'started'],
]);

/** The wake rows of one update; unknown notice kinds read as reports, never dropped. */
export function wakeEvents(update: SessionChatLeadUpdate): readonly WakeEvent[] {
  return update.events.map(event => ({
    id: String(event.id),
    kind: wakeKinds.get(event.kind) ?? 'reported',
    task: { ...(event.taskId !== undefined ? { taskId: String(event.taskId) } : {}), title: event.title ?? event.entryKey ?? 'Lead' },
    ...(event.sessionId !== undefined ? { sessionId: String(event.sessionId) } : {}),
    summary: event.summary,
    at: Date.parse(event.at) || 0,
  }));
}

/** The folded run as Activity updates: what woke the lead and its one-line answer. */
export function activityUpdates(group: readonly ChatExchange[]): readonly LeadActivityUpdate[] {
  return group.flatMap(exchange => {
    const update = exchange.lead?.update;
    if (!update) return [];
    const events = wakeEvents(update);
    return [{
      id: exchange.id,
      events,
      answer: firstLine(exchange.answer),
      ...(update.actions?.length ? { actions: update.actions } : {}),
      at: exchange.startedAt ?? events.at(-1)?.at ?? 0,
    }];
  });
}

function firstLine(text: string): string {
  const line = text.trim().split(/\r?\n/, 1)[0] ?? '';
  return line.length > 200 ? line.slice(0, 199) + '…' : line;
}
