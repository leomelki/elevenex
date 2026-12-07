import type { TaskAttentionItem } from '../../tasks/outline/task-attention';
import type { TaskSession } from '../../tasks/task.models';
import type { Decision, DecisionAnswerDraft, DecisionSettledAnswer, DecisionSummary, StuckLead } from './decision.models';

/** One thing waiting on you, across leads and your own tasks. */
export type NeedsYouItem =
  | { readonly kind: 'decision'; readonly key: `decision:${string}`; readonly since: number; readonly decision: DecisionSummary }
  | {
      readonly kind: 'session';
      readonly key: `attention:${string}:${string}`;
      readonly since: number;
      readonly taskId: string;
      readonly session: TaskSession;
      readonly context: string;
    }
  | { readonly kind: 'stuck'; readonly key: `stuck:${string}`; readonly since: number; readonly stuck: StuckLead };

export interface NeedsYouSources {
  /** From `deriveTaskAttention`, in arrival order. */
  readonly attention: readonly TaskAttentionItem[];
  /** First time the owner observed each attention key (ms). Missing keys count as `now`. */
  readonly attentionSince?: ReadonlyMap<string, number>;
  readonly decisions: readonly DecisionSummary[];
  readonly stuck: readonly StuckLead[];
}

/**
 * Merges every source into one list, oldest first. Ties keep the input order
 * (stuck leads, then decisions, then your sessions) so the list never shuffles.
 */
export function mergeNeedsYou(sources: NeedsYouSources, now: number): NeedsYouItem[] {
  const items: NeedsYouItem[] = [
    ...sources.stuck.map((stuck): NeedsYouItem => ({ kind: 'stuck', key: `stuck:${stuck.lead.id}`, since: stuck.since, stuck })),
    ...sources.decisions.map((decision): NeedsYouItem => ({ kind: 'decision', key: `decision:${decision.id}`, since: decision.since, decision })),
    ...sources.attention.map((item): NeedsYouItem => ({
      kind: 'session',
      key: item.key,
      since: sources.attentionSince?.get(item.key) ?? now,
      taskId: item.taskId,
      session: item.session,
      context: item.context,
    })),
  ];
  // Array.prototype.sort is stable, so equal times keep the order above.
  return items.sort((a, b) => a.since - b.since);
}

/** The question line of an item, as its row and the queue show it. */
export function needsYouTitle(item: NeedsYouItem): string {
  switch (item.kind) {
    case 'decision': return item.decision.question;
    case 'session': return item.session.title;
    case 'stuck': return item.stuck.reason === 'delivery'
      ? `Updates can't reach ${item.stuck.lead.title}`
      : `${item.stuck.lead.title} stopped responding`;
  }
}

/** The second line: lead · task (· lead didn't answer), or project · task. */
export function needsYouContext(item: NeedsYouItem): string {
  switch (item.kind) {
    case 'decision': {
      const decision = item.decision;
      return [decision.lead.title, decision.source?.title, decision.escalatedBy === 'elevenex' ? "lead didn't answer" : null]
        .filter(Boolean).join(' · ');
    }
    case 'session': return item.context;
    case 'stuck': {
      const count = item.stuck.pendingUpdates;
      return [item.stuck.lead.title, count ? `${count} ${count === 1 ? 'update' : 'updates'} waiting` : null].filter(Boolean).join(' · ');
    }
  }
}

/** “now”, “4m”, “2h”, “3d”: compact and tabular. */
export function formatAge(since: number, now: number): string {
  const minutes = Math.max(0, Math.floor((now - since) / 60_000));
  if (minutes < 1) return 'now';
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  return hours < 24 ? `${hours}h` : `${Math.floor(hours / 24)}d`;
}

/** Words for the age in accessible names: “4 minutes ago”. */
export function describeAge(since: number, now: number): string {
  const minutes = Math.max(0, Math.floor((now - since) / 60_000));
  if (minutes < 1) return 'just now';
  const unit = (count: number, word: string): string => `${count} ${word}${count === 1 ? '' : 's'} ago`;
  if (minutes < 60) return unit(minutes, 'minute');
  const hours = Math.floor(minutes / 60);
  return hours < 24 ? unit(hours, 'hour') : unit(Math.floor(hours / 24), 'day');
}

/**
 * The settled record for a draft: the exact label you picked, never the
 * suggestion unless you delegated. Owners use it for the optimistic Sent state.
 */
export function settleDraft(decision: Pick<Decision, 'options' | 'approval' | 'lead'>, draft: DecisionAnswerDraft): DecisionSettledAnswer {
  return {
    label: choiceLabel(decision, draft),
    note: draft.note || undefined,
    delegated: draft.delegated,
    remember: draft.remember,
    by: 'user',
  };
}

function choiceLabel(decision: Pick<Decision, 'options' | 'approval' | 'lead'>, draft: DecisionAnswerDraft): string {
  const choice = draft.choice;
  if (!choice) return 'Its own call';
  switch (choice.kind) {
    case 'option': return choice.label;
    case 'custom': return choice.text;
    case 'approve': return decision.approval?.primaryLabel ?? 'Approve';
    case 'decline': return 'Decline';
    case 'start': return 'Start the plan';
    case 'retry': return `Tell ${decision.lead.title} to retry`;
  }
}
