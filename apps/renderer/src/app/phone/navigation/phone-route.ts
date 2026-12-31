import {
  isTaskAppId, isTaskArtefactFilePath, isTaskArtefactId, isTaskArtefactPart, isTaskReviewComparison, isTaskReviewPath,
  type SessionChatTarget, type TaskReviewComparison,
} from '@elevenex/shared';

export const phoneTabs = [
  { id: 'desk', label: 'Desk', icon: 'target' },
  { id: 'threads', label: 'Threads', icon: 'chat' },
  { id: 'projects', label: 'Projects', icon: 'folder' },
  { id: 'tools', label: 'Tools', icon: 'grid' },
] as const;
export type PhoneTab = typeof phoneTabs[number]['id'];

export type DeskRoute = { readonly screen: 'desk' | 'machine' } |
  ({ readonly screen: 'lead'; readonly question?: string } & SessionChatTarget);
export type WorkRoute = { readonly screen: 'projects' } |
  { readonly screen: 'project'; readonly projectId: number } |
  { readonly screen: 'task'; readonly taskId: number } |
  { readonly screen: 'new'; readonly projectId?: number; readonly mode?: 'task' | 'lead' } |
  { readonly screen: 'settings'; readonly projectId: number };
export type ThreadRoute = { readonly screen: 'thread'; readonly desk?: true } & SessionChatTarget;
export type CodeRoute = { readonly taskId: number } & (
  { readonly screen: 'changes'; readonly path?: string; readonly comparison?: TaskReviewComparison; readonly revision?: string } |
  { readonly screen: 'files'; readonly path?: string; readonly line?: number; readonly column?: number } |
  { readonly screen: 'git' }
);
export type TerminalRoute = { readonly screen: 'terminal'; readonly taskId: number; readonly runId?: string };
export type ViewerRoute = { readonly taskId: number } & (
  { readonly screen: 'browser'; readonly tabId?: string } |
  { readonly screen: 'apps'; readonly runId?: string } |
  { readonly screen: 'artefacts'; readonly id?: string; readonly revision?: number; readonly part?: string; readonly page?: string }
);
export type ToolRoute = CodeRoute | TerminalRoute | ViewerRoute;
export type PhoneRoute = DeskRoute | ThreadRoute | WorkRoute | ToolRoute |
  { readonly screen: 'threads' } | { readonly screen: 'tools' | 'switch'; readonly taskId?: number };

export function tabOf(route: PhoneRoute): PhoneTab {
  switch (route.screen) {
    case 'desk': case 'machine': case 'lead': return 'desk';
    case 'thread': return route.desk ? 'desk' : 'threads';
    case 'threads': return 'threads';
    case 'projects': case 'project': case 'task': case 'new': case 'settings': return 'projects';
    default: return 'tools';
  }
}

export function routePath(route: PhoneRoute): string {
  const { screen } = route;
  switch (screen) {
    case 'desk': case 'threads': case 'projects': case 'machine': return '/' + screen;
    case 'thread': return (route.desk ? '/desk' : '') + '/threads/' + route.taskId + '/' + route.sessionId;
    case 'lead': return '/desk/' + route.taskId + '/' + route.sessionId + query({ question: route.question });
    case 'project': return '/projects/' + route.projectId;
    case 'settings': return '/projects/' + route.projectId + '/settings';
    case 'new': return '/new' + query({ project: route.projectId, mode: route.mode });
    case 'task': return '/tasks/' + route.taskId;
    case 'switch': case 'tools': return '/' + screen + (route.taskId !== undefined ? '/' + route.taskId : '');
    default: {
      const { screen, taskId, ...detail } = route;
      return '/tools/' + taskId + '/' + screen + query(detail);
    }
  }
}

function query(fields: object): string {
  const result = new URLSearchParams();
  for (const [key, value] of Object.entries(fields)) if (value !== undefined) result.set(key, String(value));
  result.sort();
  return result.size ? '?' + result.toString() : '';
}

function positive(value: string | null | undefined): number {
  const n = Number(value);
  if (!Number.isSafeInteger(n) || n < 1 || String(n) !== value) throw new Error('Invalid resource.');
  return n;
}

/** Never turn a malformed deep link into another target, even on a restored history entry. */
export function parseRoute(path: unknown): PhoneRoute | null {
  if (typeof path !== 'string' || path.length > 12_288 || !path.startsWith('/') || path.startsWith('//')) return null;
  try {
    const [address, params] = path.split('?'), [screen, first, second, third] = address!.slice(1).split('/');
    const search = new URLSearchParams(params);
    const field = (key: string) => search.get(key) ?? undefined;
    const number = (key: string) => search.has(key) ? positive(search.get(key)) : undefined;
    const checked = (route: PhoneRoute) => {
      // Only accept the fields this screen actually understands.
      search.sort();
      return routePath(route) === address + (search.size ? '?' + search.toString() : '') && path.split('?').length <= 2 ? route : null;
    };
    if (screen === 'machine' || screen === 'desk' && !first || screen === 'threads' && !first || screen === 'projects' && !first) {
      return checked({ screen });
    }
    if (screen === 'desk') {
      if (first === 'threads') return checked({ screen: 'thread', desk: true, taskId: positive(second), sessionId: positive(third) });
      const question = field('question');
      if (question !== undefined && (!question || question.length > 256)) return null;
      return checked({ screen: 'lead', taskId: positive(first), sessionId: positive(second), question });
    }
    if (screen === 'threads') return checked({ screen: 'thread', taskId: positive(first), sessionId: positive(second) });
    if (screen === 'projects') return checked({ screen: second ? 'settings' : 'project', projectId: positive(first) });
    if (screen === 'tasks') return checked({ screen: 'task', taskId: positive(first) });
    if (screen === 'new') {
      const mode = field('mode');
      if (mode !== undefined && mode !== 'task' && mode !== 'lead') return null;
      return checked({ screen, projectId: number('project'), mode });
    }
    if (screen === 'switch' || screen === 'tools' && !second) return checked({ screen, taskId: first ? positive(first) : undefined });
    if (screen !== 'tools') return null;
    const taskId = positive(first), file = field('path'), revision = field('revision');
    if (file !== undefined && !isTaskReviewPath(file)) return null;
    if (second === 'files') {
      const line = number('line'), column = number('column');
      if (column && !line || line && !file) return null;
      return checked({ screen: second, taskId, path: file, line, column });
    }
    if (second === 'git') return checked({ screen: second, taskId });
    if (second === 'changes') {
      const comparison = field('comparison');
      if (comparison !== undefined && !isTaskReviewComparison(comparison)) return null;
      if (revision !== undefined && !/^[a-f0-9]{64}$/.test(revision)) return null;
      return checked({ screen: second, taskId, path: file, revision, comparison });
    }
    if (second === 'artefacts') {
      const id = field('id'), part = field('part'), page = field('page');
      if (id !== undefined && !isTaskArtefactId(id) || part !== undefined && !isTaskArtefactPart(part) ||
          page !== undefined && !isTaskArtefactFilePath(page) || !id && (revision || part || page)) return null;
      return checked({ screen: second, taskId, id, revision: number('revision'), part, page });
    }
    const key = field(second === 'browser' ? 'tabId' : 'runId');
    if (key !== undefined && !/^[\w.:-]{1,160}$/.test(key)) return null;
    if (second === 'browser') return checked({ screen: second, taskId, tabId: key });
    if (key && second === 'apps' && !isTaskAppId(key)) return null;
    if (key && second === 'terminal' && !/^[a-f\d-]{36}$/.test(key)) return null;
    if (second === 'terminal' || second === 'apps') return checked({ screen: second, taskId, runId: key });
  } catch { /* Corrupt storage and invalid links are not destinations. */ }
  return null;
}
