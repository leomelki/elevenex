import { describe, expect, it } from 'vitest';
import { deriveTaskAttention, orderByArrival } from '../../tasks/outline/task-attention';
import type { TaskOutline } from '../../tasks/task.models';
import type { Decision, DecisionSummary, StuckLead } from './decision.models';
import { formatAge, mergeNeedsYou, needsYouContext, needsYouTitle, settleDraft } from './needs-you';

const lead = { id: 'lead-1', title: 'Checkout revamp', project: { name: 'Payments', hue: 'ocean' as const } };
const minute = 60_000;
const now = 100 * minute;

function decision(id: string, since: number, extra: Partial<DecisionSummary> = {}): DecisionSummary {
  return { id, kind: 'question', lead, question: `Question ${id}`, since, version: 1, ...extra };
}

const tasks: readonly TaskOutline[] = [
  { id: 'task-a', title: 'Own task', project: { name: 'Web' }, sessions: [
    { id: 's1', title: 'Pick a palette?', status: 'attention' },
    { id: 's2', title: 'Running', status: 'running' },
  ] },
  { id: 'task-b', title: 'Closed', stage: 'closed', sessions: [{ id: 's3', title: 'Old question', status: 'attention' }] },
];

describe('needs you merge', () => {
  it('derives attention from open tasks with project context', () => {
    expect(deriveTaskAttention(tasks, { showProjects: true })).toEqual([
      { key: 'attention:task-a:s1', taskId: 'task-a', session: tasks[0]!.sessions[0], context: 'Web · Own task' },
    ]);
    expect(deriveTaskAttention(tasks, { showProjects: false })[0]?.context).toBe('Own task');
  });

  it('keeps arrival order across reorders', () => {
    const a = { key: 'a' }, b = { key: 'b' }, c = { key: 'c' };
    expect(orderByArrival([b, a], [a, b, c]).map(item => item.key)).toEqual(['b', 'a', 'c']);
  });

  it('merges every source oldest first with stable keys and ties in source order', () => {
    const attention = deriveTaskAttention(tasks, { showProjects: true });
    const stuck: StuckLead = { lead: { id: 'lead-2', title: 'Search' }, since: 10 * minute, reason: 'stopped', pendingUpdates: 3 };
    const items = mergeNeedsYou({
      attention,
      attentionSince: new Map([['attention:task-a:s1', 20 * minute]]),
      decisions: [decision('d2', 30 * minute), decision('d1', 10 * minute)],
      stuck: [stuck],
    }, now);
    expect(items.map(item => item.key)).toEqual(['stuck:lead-2', 'decision:d1', 'attention:task-a:s1', 'decision:d2']);
    // Unknown first-seen time counts as now: newest.
    expect(mergeNeedsYou({ attention, decisions: [decision('d1', 10 * minute)], stuck: [] }, now).at(-1)?.key).toBe('attention:task-a:s1');
  });

  it('words each kind for its row', () => {
    const [stuck, escalated] = mergeNeedsYou({
      attention: [],
      decisions: [decision('d1', 2, { escalatedBy: 'elevenex', source: { taskId: 't', sessionId: 's', title: 'Remove v1 coupons' } })],
      stuck: [{ lead, since: 1, reason: 'stopped', pendingUpdates: 1 }],
    }, now);
    expect(needsYouTitle(stuck!)).toBe('Checkout revamp stopped responding');
    expect(needsYouContext(stuck!)).toBe('Checkout revamp · 1 update waiting');
    expect(needsYouContext(escalated!)).toBe("Checkout revamp · Remove v1 coupons · lead didn't answer");
  });

  it('settles a draft to the exact label picked, not the suggestion', () => {
    const full: Pick<Decision, 'options' | 'approval' | 'lead'> = {
      lead,
      options: [{ id: 'shim', label: 'Keep it behind a shim', suggested: true }, { id: 'remove', label: 'Remove it now' }],
    };
    expect(settleDraft(full, { choice: { kind: 'option', optionId: 'remove', label: 'Remove it now' }, note: '', delegated: false, remember: false }))
      .toEqual({ label: 'Remove it now', note: undefined, delegated: false, remember: false, by: 'user' });
    expect(settleDraft(full, { choice: { kind: 'custom', text: 'Ask legal' }, note: 'today', delegated: false, remember: true }).label).toBe('Ask legal');
  });

  it('formats compact ages', () => {
    expect(formatAge(now, now)).toBe('now');
    expect(formatAge(now - 4 * minute, now)).toBe('4m');
    expect(formatAge(now - 130 * minute, now + 30 * minute)).toBe('2h');
  });
});
