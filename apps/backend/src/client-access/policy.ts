import { isSessionChatDeliveryId } from '@elevenex/shared';
import type { ClientPrincipal } from './session.service.js';

type ClientRoute =
  | { readonly access: 'info' | 'workspace' | 'stream' }
  | { readonly access: 'review'; readonly taskId: number };

const workspace = { access: 'workspace' } as const;
const prefix = '/api/client/v1/';

// Match the wire path literally. URL normalization (including dot removal)
// before authorization could otherwise select a different Nest handler.
export function clientRoute(method: string, url: string): ClientRoute | null {
  if (
    !url.startsWith(prefix) ||
    /[^\x21-\x7e]|[#\\]|%(?![\da-fA-F]{2})/.test(url)
  )
    return null;
  const query = url.indexOf('?');
  if (query >= 0 && (method !== 'GET' || url.length - query > 65536))
    return null;
  const resource = url.slice(prefix.length, query < 0 ? undefined : query);
  if (resource === 'info' && method === 'GET' && query < 0)
    return { access: 'info' };
  if (!resource.startsWith('desktop-workspace/')) return null;
  const path = resource.slice('desktop-workspace/'.length);
  if (
    method === 'GET' &&
    [
      'revision',
      'projects',
      'projects/name-availability',
      'task-search',
      'task-requests',
      'tasks',
      'branches',
      'folders',
    ].includes(path)
  )
    return workspace;
  if (method === 'POST' && ['projects', 'tasks', 'sessions'].includes(path))
    return workspace;

  const target = /^(projects|tasks)\/([1-9]\d{0,15})(?:\/(.+))?$/.exec(path);
  if (!target || !Number.isSafeInteger(Number(target[2]))) return null;
  const action = target[3] ?? '';
  if (!action && (method === 'GET' || method === 'PATCH')) return workspace;
  if (target[1] === 'projects') {
    return method === 'POST' &&
      ['repositories', 'archive', 'restore', 'delete'].includes(action)
      ? workspace
      : null;
  }
  const taskId = Number(target[2]);
  if (method === 'PATCH' && action === 'stage') return workspace;
  if (
    method === 'POST' &&
    [
      'commit-preview',
      'git',
      'keep-open',
      'retry',
      'reopen',
      'finish',
    ].includes(action)
  )
    return workspace;
  if (method === 'GET') {
    if (['git', 'close-preview', 'sessions'].includes(action)) return workspace;
    if (action === 'review/files' || action === 'review/file')
      return { access: 'review', taskId };
  }
  const session = /^sessions\/([1-9]\d{0,15})\/(.+)$/.exec(action);
  if (!session || !Number.isSafeInteger(Number(session[1]))) return null;
  const operation = session[2];
  if (
    method === 'POST' &&
    [
      'delete',
      'archive',
      'parent',
      'restore',
      'chat',
      'chat/attachments',
    ].includes(operation)
  )
    return workspace;
  if (method !== 'GET') return null;
  if (operation === 'chat/events') return { access: 'stream' };
  // DesktopChatService.changes also checks the session belongs to this task.
  if (operation === 'chat/changes') return { access: 'review', taskId };
  if (
    operation.startsWith('chat/delivery/') &&
    isSessionChatDeliveryId(operation.slice('chat/delivery/'.length))
  )
    return workspace;
  return [
    'chat',
    'chat/media',
    'chat/agent',
    'chat/turn-work',
    'chat/tool-details',
    'chat/catalog',
    'chat/slash',
    'chat/prompt-edit',
    'chat/content',
  ].includes(operation)
    ? workspace
    : null;
}

export function permits(
  principal: ClientPrincipal,
  route: ClientRoute,
): boolean {
  return (
    principal.role === 'workspace' ||
    (principal.role === 'review' &&
      (route.access === 'info' ||
        (route.access === 'review' && route.taskId === principal.taskId)))
  );
}
