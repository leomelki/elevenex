import type { WorkspaceThread, WorkspaceThreadPage, WorkspaceThreadQuery } from '@elevenex/shared';
import { invalidResponse } from '../../backend/http/transport';
import { id, list, object, session, text } from '../../backend/http/workspace-values';

export function includesThread(view: WorkspaceThreadQuery['view'], status: WorkspaceThread['session']['status']): boolean {
  switch (view) {
    case 'archived': return status === 'archived';
    case 'all': return status !== 'archived';
    case 'running': return status === 'running' || status === 'queued';
    case 'unread': return status === 'review' || includesThread('attention', status);
    case 'attention': return status === 'attention' || status === 'failed';
  }
}

// Thread positions include a query checksum and exceed the sidebar's 64-character cursors.
function position(value: unknown): string {
  if (typeof value !== 'string' || !/^[\w.:-]{1,128}$/.test(value)) throw invalidResponse();
  return value;
}

export function threadPath({ view, query, cursor, limit = 50 }: WorkspaceThreadQuery): string {
  if (!['all', 'unread', 'attention', 'running', 'archived'].includes(view) || id(limit) > 100) throw invalidResponse();
  const params = new URLSearchParams({ view });
  if (query !== undefined) {
    if (text(query, 640).includes('\0') || new TextEncoder().encode(query).length > 640) throw invalidResponse();
    params.set('query', query);
  }
  if (cursor !== undefined) params.set('cursor', position(cursor));
  params.set('limit', String(limit));
  return '/api/desktop-workspace/threads?' + params;
}

export function threadPage(value: unknown, query: WorkspaceThreadQuery): WorkspaceThreadPage {
  const raw = object(value), seen = new Set<number>();
  const items = list(raw['items'], query.limit ?? 50, (item): WorkspaceThread => {
    const row = object(item), task = object(row['task']), conversation = session(row['session']);
    if (conversation.taskId !== id(task['id']) || seen.has(conversation.id) ||
        !includesThread(query.view, conversation.status) ||
        query.view !== 'archived' && conversation.archivedAt !== undefined) throw invalidResponse();
    seen.add(conversation.id);
    return { session: conversation, task: {
      id: conversation.taskId, projectId: id(task['projectId']), name: text(task['name'], 160),
      projectName: text(task['projectName'], 100), branchName: text(task['branchName'], 240),
    } };
  });
  const nextCursor = raw['nextCursor'] === null ? null : position(raw['nextCursor']);
  if (nextCursor === query.cursor) throw invalidResponse();
  return { items, nextCursor };
}
