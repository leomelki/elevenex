import type { BrowserWindow } from 'electron';
import type { EnvironmentSelection, TaskReviewRead, TaskReviewWindowContext } from '@elevenex/shared';
import { handleForWindow, type TrustedSender } from '../ipc';
import type { BackendClient } from './client';
import { requestBackendJson } from './transport';
import { requestId } from './session-chat-validation';
import { reviewRead, reviewPage, reviewFileRead, reviewFilePage, reviewWindowContext } from './task-review-values';

function queryFor(input: TaskReviewRead): URLSearchParams {
  const query = new URLSearchParams({ comparison: input.comparison, offset: String(input.offset) });
  if (input.revision) query.set('revision', input.revision);
  if (input.forceLoad) query.set('forceLoad', '1');
  return query;
}

export function registerTaskReview(client: BackendClient, trusted: TrustedSender,
  open: (selection: EnvironmentSelection, configuration: string) => BrowserWindow): () => void {
  const windows = new Map<number, { window: BrowserWindow; configuration: string; context: TaskReviewWindowContext }>();
  function checkScope(window: number, scope: string, taskId?: number) {
    if (typeof scope !== 'string' || !/^[a-f0-9-]{36}$/.test(scope)) throw new Error('Invalid review scope.');
    const bound = windows.get(window);
    if (bound && (client.configurationIdentity(window, scope) !== bound.configuration ||
        (taskId !== undefined && taskId !== bound.context.taskId))) throw new Error('This review belongs to another task or machine.');
  }
  const cleanups = [
    handleForWindow('task-review:list', trusted, (window, scope, value) => {
      const input = reviewRead(value);
      checkScope(window, scope, input.taskId);
      const query = queryFor(input);
      if (input.query) query.set('query', input.query);
      const path = `/api/desktop-workspace/tasks/${input.taskId}/review/files?${query}`;
      return client.execute(window, scope, `task-review:${input.requestId}:${path}`, false, async (endpoint, signal) =>
        reviewPage(await requestBackendJson(endpoint, { path, limit: 4 * 1024 * 1024 }, signal), input), 30000);
    }),
    handleForWindow('task-review:file', trusted, (window, scope, value) => {
      const input = reviewFileRead(value);
      checkScope(window, scope, input.taskId);
      const query = queryFor(input);
      query.set('path', input.path);
      if (input.fileRevision) query.set('fileRevision', input.fileRevision);
      if (input.forceFileLoad) query.set('forceFileLoad', '1');
      if (input.context) {
        query.set('edge', input.context.edge);
        query.set('skip', String(input.context.skip));
        query.set('count', String(input.context.count));
      }
      const path = `/api/desktop-workspace/tasks/${input.taskId}/review/file?${query}`;
      return client.execute(window, scope, `task-review:${input.requestId}:${path}`, false, async (endpoint, signal) =>
        reviewFilePage(await requestBackendJson(endpoint, { path, limit: 256 * 1024 }, signal), input), 30000);
    }),
    handleForWindow('task-review:cancel', trusted, (window, scope, id) => {
      checkScope(window, scope);
      client.cancel(window, scope, 'task-review:' + requestId(id));
    }),
    handleForWindow('task-review:window', trusted, (window, scope) => {
      checkScope(window, scope);
      return windows.get(window)?.context ?? null;
    }),
    handleForWindow('task-review:open-window', trusted, (window, scope, value) => {
      checkScope(window, scope);
      if (windows.has(window)) throw new Error('Already in a standalone review.');
      const context = reviewWindowContext(value), current = client.state(window).scope;
      const configuration = client.configurationIdentity(window, scope);
      if (!current || current.id !== scope || !configuration) throw new Error('The task machine changed.');
      for (const bound of windows.values()) {
        if (bound.configuration === configuration && JSON.stringify(bound.context) === JSON.stringify(context)) {
          if (bound.window.isMinimized()) bound.window.restore();
          bound.window.show();
          bound.window.focus();
          return;
        }
      }
      if (windows.size >= 8) throw new Error('Close a review window before opening another.');
      const companion = open(current.environment, configuration);
      const id = companion.webContents.id;
      windows.set(id, { window: companion, configuration, context });
      companion.once('closed', () => windows.delete(id));
    }),
  ];
  return () => { cleanups.forEach(cleanup => cleanup()); windows.clear(); };
}
