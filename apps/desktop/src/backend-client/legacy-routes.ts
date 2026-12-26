import { isSessionChatDeliveryId, WORKSPACE_PROJECT_IMAGE_LIMIT } from '@elevenex/shared';

export interface LegacyRoute {
  readonly bodyLimit: number;
  readonly responseLimit: number;
  readonly finishTaskId?: number;
  readonly reviewTaskId?: number;
}

const KiB = 1024;
const MiB = KiB * KiB;
const workspace = { bodyLimit: 0, responseLimit: 768 * KiB };
const change = { ...workspace, bodyLimit: 2 * MiB };

// Frozen compatibility policy for engines without authenticated client sessions.
// New endpoints belong exclusively in the engine's client routing policy.
export function legacyRoute(method: string, url: URL): LegacyRoute | null {
  if (url.hash || url.search.length > 64 * KiB) return null;
  if (method === 'GET' && url.pathname === '/api/info' && !url.search)
    return { bodyLimit: 0, responseLimit: 16 * KiB };
  const prefix = '/api/desktop-workspace/';
  if (!url.pathname.startsWith(prefix)) return null;
  const path = url.pathname.slice(prefix.length);
  if (method === 'GET') {
    if (path === 'projects')
      return { bodyLimit: 0, responseLimit: workspace.responseLimit + 100 * WORKSPACE_PROJECT_IMAGE_LIMIT };
    if (/^(revision|projects\/(name-availability|[1-9]\d{0,15})|task-search|task-requests|tasks|branches|folders)$/.test(path))
      return workspace;
  } else if (url.search) return null;
  if (method === 'POST' && /^(projects|tasks|sessions|projects\/[1-9]\d{0,15}\/(repositories|archive|restore|delete))$/.test(path))
    return change;
  if (method === 'PATCH' && /^projects\/[1-9]\d{0,15}$/.test(path)) return change;

  const task = /^tasks\/([1-9]\d{0,15})(?:\/(.+))?$/.exec(path);
  if (!task || !Number.isSafeInteger(Number(task[1]))) return null;
  const taskId = Number(task[1]);
  const action = task[2] ?? '';
  if (method === 'PATCH') return action === '' || action === 'stage' ? change : null;
  if (method === 'GET') {
    if (['', 'git', 'close-preview', 'sessions'].includes(action)) return workspace;
    if (action === 'review/files' || action === 'review/file')
      return { bodyLimit: 0, responseLimit: 4 * MiB, reviewTaskId: taskId };
  }
  if (method === 'POST') {
    if (action === 'finish') return { ...change, finishTaskId: taskId };
    if (['commit-preview', 'git', 'keep-open', 'retry', 'reopen'].includes(action)) return change;
    if (/^sessions\/[1-9]\d{0,15}\/(delete|archive|parent|restore)$/.test(action)) return change;
  }
  const chat = /^sessions\/[1-9]\d{0,15}\/chat(?:\/(.+))?$/.exec(action);
  if (!chat) return null;
  const resource = chat[1] ?? '';
  if (method === 'POST') return resource === '' || resource === 'attachments' ? change : null;
  if (method !== 'GET') return null;
  if (resource === 'changes') return { bodyLimit: 0, responseLimit: 512 * KiB, reviewTaskId: taskId };
  if (resource === 'events') return { bodyLimit: 0, responseLimit: 0 };
  if (resource === 'media') return { bodyLimit: 0, responseLimit: 28 * MiB };
  if (['', 'agent', 'turn-work', 'tool-details', 'catalog', 'slash', 'prompt-edit', 'content'].includes(resource)
      || (resource.startsWith('delivery/') && isSessionChatDeliveryId(resource.slice('delivery/'.length))))
    return { bodyLimit: 0, responseLimit: 4 * MiB };
  return null;
}
