import type { WorkSignal } from '@elevenex/shared';
import { projectFace } from '../../projects';
import type { ProjectMark } from '../../tasks';
import type { Status } from '../../ui';
import type { OverviewItem, OverviewRow } from './overview.models';

// "review" on a session glyph means unread. A branch ready for review is a distinct fact.
const signals: Record<WorkSignal, { label: string; glyph: Status | null }> = {
  decision: { label: 'Decision', glyph: 'attention' },
  permission: { label: 'Permission', glyph: 'attention' },
  question: { label: 'Question', glyph: 'attention' },
  attention: { label: 'Needs you', glyph: 'attention' },
  failed: { label: 'Failed', glyph: 'failed' },
  stuck: { label: 'Stuck', glyph: 'failed' },
  unread: { label: 'New reply', glyph: 'review' },
  review: { label: 'Ready for review', glyph: null },
  completed: { label: 'Reply received', glyph: 'done' },
  running: { label: 'Running', glyph: 'running' },
  preparing: { label: 'Preparing', glyph: 'running' },
  queued: { label: 'Queued', glyph: 'queued' },
  paused: { label: 'Paused', glyph: null },
  idle: { label: 'Idle', glyph: null },
};

function actionLabel(item: OverviewItem, reviewAvailable: boolean): string {
  const target = item.destination;
  if (target.kind === 'decision') {
    if (item.decisionKind === 'plan') return 'Review plan';
    return item.decisionKind === 'approval' ? 'Review' : 'Answer';
  }
  if (target.kind === 'task' && target.actionable && target.sessionId !== null) return item.signal === 'permission' ? 'Review' : 'Answer';
  if (target.kind === 'lead') {
    if (target.taskId && reviewAvailable) return 'Review changes';
    if (target.rootId) return 'Read thread';
  }
  if (item.signal === 'unread') return 'Read reply';
  return 'Open';
}

function stateLabel(item: OverviewItem): string {
  const { signal, progress } = item;
  let primary = signals[signal].label;
  if (signal === 'review' && progress?.ready) primary = progress.ready + ' ready for review';
  if (signal === 'completed' && item.destination.kind === 'lead')
    primary = item.goalCompletedAt ? 'Goal complete' : 'Published reply';
  if (item.decisionKind === 'approval') primary = 'Approval';
  if (item.decisionKind === 'plan') primary = 'Plan';
  if (item.decisionKind === 'question') primary = 'Question';
  const working = progress?.working ? progress.working + ' working' : item.working ? 'Running' : '';
  return [
    signal === 'running' && working ? working : primary,
    signal !== 'running' && working,
    item.unread && signal !== 'unread' && 'New reply',
    progress?.ready && signal !== 'review' ? progress.ready + ' ready' : '',
  ].filter(Boolean).join(' · ');
}

export function overviewRow(
  item: OverviewItem,
  scopeId: string,
  project: ProjectMark | undefined,
  reviewAvailable: boolean,
): OverviewRow {
  const { destination, progress } = item;
  // Only the engine supplies excerpts. In particular a completion timestamp is not a result summary.
  const text = item.text?.trim();
  const title = text || item.title;
  const context = [...new Set([item.leadTitle, destination.kind !== 'task' && item.title, item.taskName, item.title])]
    .filter(part => part && part !== title && part !== item.projectName).join(' · ');
  const at = item.at ? Date.parse(item.at) : NaN;
  return {
    key: item.key,
    target: { scopeId, destination },
    project: project ?? projectFace({ name: item.projectName, ...item.appearance }),
    title,
    context,
    action: actionLabel(item, reviewAvailable),
    signal: signals[item.signal].glyph,
    state: stateLabel(item),
    progress: progress && progress.total > 0 && progress.done > 0 ? progress : null,
    at: Number.isFinite(at) ? at : null,
  };
}
