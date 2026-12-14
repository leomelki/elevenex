import { readWorkOverviewPage, WORK_SECTIONS, type WorkOverviewPage, type WorkOverviewQuery,
  type WorkOverviewRow, type WorkSection } from '@elevenex/shared';
import { invalidResponse } from './transport';

function expectedKey(row: WorkOverviewRow, section: WorkSection, query: WorkOverviewQuery): string {
  const target = row.destination;
  if (query.projectId && target.projectId !== query.projectId) throw invalidResponse();
  if (target.kind !== 'task' && !query.includeLeads) throw invalidResponse();
  if (target.kind === 'decision') {
    if (section !== 'attention' || row.signal !== 'decision' || !row.decisionKind) throw invalidResponse();
    return 'decision:' + target.decisionId;
  }
  if (row.signal === 'decision' || row.decisionKind) throw invalidResponse();
  if (target.kind === 'task') {
    if (target.actionable && (!target.sessionId || section !== 'attention' ||
        !['permission', 'question', 'attention'].includes(row.signal))) throw invalidResponse();
    return target.sessionId ? 'session:' + target.sessionId : 'task:' + target.taskId;
  }
  if ((target.rootId && (!target.messageId || target.rootId >= target.messageId)) ||
      (target.taskId && row.signal !== 'review')) throw invalidResponse();
  return 'lead:' + target.leadId;
}

export function parseWorkOverview(raw: unknown, query: WorkOverviewQuery): WorkOverviewPage {
  let page: WorkOverviewPage;
  try { page = readWorkOverviewPage(raw); } catch { throw invalidResponse(); }
  const expected = query.section ? [query.section] : WORK_SECTIONS;
  if (page.sections.length !== expected.length) throw invalidResponse();
  const seen = new Set<string>();
  for (const [index, group] of page.sections.entries()) {
    if (group.section !== expected[index] || group.items.length > (query.limit ?? 12) ||
        group.count < group.items.length || (group.nextCursor &&
          (!/^[a-zA-Z0-9_-]+$/.test(group.nextCursor) || group.nextCursor === query.cursor))) throw invalidResponse();
    for (const row of group.items) {
      const { progress } = row;
      if (seen.has(row.key) || row.key !== expectedKey(row, group.section, query) ||
          (progress && progress.ready + progress.working + progress.done > progress.total)) throw invalidResponse();
      seen.add(row.key);
    }
  }
  return page;
}
