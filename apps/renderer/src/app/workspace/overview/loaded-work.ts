import { WORK_SECTIONS, type LeadDecision, type LeadSummary, type WorkOverviewQuery, type WorkSection } from '@elevenex/shared';
import type { WorkspaceStore } from '../workspace.store';
import type { OverviewSection, OverviewItem } from './overview.models';

function passive(item: OverviewItem): boolean {
  return item.signal === 'failed' || item.signal === 'stuck';
}

/** Legacy session rows have no event time. Keep undated asks behind dated ones,
 * ahead of all failures, without borrowing the parent task's modification time. */
function compareLoaded(section: WorkSection, left: OverviewItem, right: OverviewItem): number {
  const attention = section === 'attention';
  if (attention && passive(left) !== passive(right)) return passive(left) ? 1 : -1;
  if ((left.at === null) !== (right.at === null)) return left.at === null ? 1 : -1;
  const time = left.at && right.at ? Date.parse(left.at) - Date.parse(right.at) : 0;
  const id = Number(left.key.split(':')[1]) - Number(right.key.split(':')[1]);
  return (attention ? 1 : -1) * (time || id || left.key.localeCompare(right.key));
}

/** Older hosts have no machine-wide index. Project only the bounded, already loaded navigation windows. */
export function loadedWork(
  workspace: WorkspaceStore, leads: readonly LeadSummary[], decisions: readonly LeadDecision[], query: WorkOverviewQuery,
): { readonly sections: readonly OverviewSection[] } {
  const groups: Record<WorkSection, OverviewItem[]> = { attention: [], results: [], progress: [], recent: [] };
  const names = new Map(workspace.projects().map(project => [Number(project.id), project.name]));
  const projectName = (id: number) => names.get(id) ?? 'Project #' + id;
  const filter = query.query?.toLowerCase();
  const add = (section: WorkSection, item: OverviewItem) => {
    if (query.projectId && item.destination.projectId !== query.projectId) return;
    if (filter && ![item.title, item.projectName, item.repoName, item.taskName, item.leadTitle]
      .some(name => name?.toLowerCase().includes(filter))) return;
    groups[section].push(item);
  };

  const workingLeads = new Set(leads.filter(lead => lead.thinking || lead.working > 0).map(lead => lead.id));
  for (const decision of decisions) {
    const { id, projectId, leadId, version, leadTitle } = decision;
    const task = decision.taskId ? workspace.taskRecord(decision.taskId) : null;
    add('attention', {
      key: 'decision:' + id, destination: { kind: 'decision', projectId, leadId, decisionId: id, version },
      projectName: projectName(projectId), title: leadTitle, taskName: task?.name,
      repoName: task?.repoName, signal: 'decision', decisionKind: decision.kind,
      text: decision.question, at: decision.createdAt, working: workingLeads.has(leadId), unread: false,
    });
  }
  for (const lead of leads) {
    const { id, projectId, title, working, ready, total, done, unread, health } = lead;
    const failed = health === 'failed' || health === 'stuck';
    const active = workingLeads.has(id);
    add(failed ? 'attention' : ready || unread ? 'results' : active ? 'progress' : 'recent', {
      key: 'lead:' + id, destination: { kind: 'lead', projectId, leadId: id },
      projectName: projectName(projectId), title, text: null, at: lead.updatedAt,
      signal: failed ? health : ready ? 'review' : unread ? 'unread' : active ? 'running'
        : lead.state === 'paused' ? 'paused' : lead.goalCompletedAt ? 'completed' : 'idle',
      working: active, unread, progress: { working, ready, total, done }, goalCompletedAt: lead.goalCompletedAt,
    });
  }
  for (const outline of workspace.tasks()) {
    if (outline.stage === 'closed' || workspace.taskOwners().has(outline.id)) continue;
    const task = workspace.taskRecord(Number(outline.id));
    if (!task) continue;
    const { id: taskId, projectId, name: taskName } = task;
    const context = { projectName: task.projectName ?? projectName(projectId), repoName: task.repoName, taskName };
    if (!outline.sessions.length) {
      const failed = task.state === 'failed', preparing = task.state === 'preparing';
      add(failed ? 'attention' : preparing ? 'progress' : 'recent', {
        ...context, key: 'task:' + taskId, title: taskName, signal: failed ? 'failed' : preparing ? 'preparing' : 'idle',
        destination: { kind: 'task', projectId, taskId, sessionId: null, actionable: false },
        text: null, at: task.updatedAt, working: false, unread: false,
      });
    }
    for (const session of outline.sessions) {
      if (session.local || session.kind === 'native-agent' || session.kind === 'side') continue;
      const sessionId = Number(session.id);
      if (!Number.isSafeInteger(sessionId) || sessionId <= 0 || workspace.sessionFacts().get(sessionId)?.waitingOn === 'lead') continue;
      const { status } = session;
      const actionable = status === 'attention', unread = status === 'review', working = status === 'running';
      add(actionable || status === 'failed' ? 'attention' : unread ? 'results' : working || status === 'queued' ? 'progress' : 'recent', {
        ...context, key: 'session:' + session.id, title: session.title,
        destination: { kind: 'task', projectId, taskId, sessionId, actionable },
        signal: status === 'review' ? 'unread' : status === 'done' ? 'idle' : status,
        text: null, at: null, working, unread,
      });
    }
  }

  const section = query.section, start = Number(query.cursor ?? 0), end = start + (query.limit ?? 6);
  const keys = section ? [section] : WORK_SECTIONS;
  for (const key of keys) groups[key].sort((a, b) => compareLoaded(key, a, b));
  return { sections: keys.map(key => ({
    section: key, items: groups[key].slice(start, end), count: groups[key].length, countExact: true,
    nextCursor: groups[key].length > end ? String(end) : null,
  })) };
}
