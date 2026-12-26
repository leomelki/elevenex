import type { BrowserWindow } from 'electron';
import type { EnvironmentSelection, TaskReviewWindowContext } from '@elevenex/shared';
import { handleForWindow, type TrustedSender } from '../ipc';
import type { BackendClient } from './client';
import { reviewWindowContext } from './task-review-values';

export function registerTaskReview(client: BackendClient, trusted: TrustedSender,
  open: (selection: EnvironmentSelection, configuration: string) => BrowserWindow): { dispose(): void; checkScope(window: number, scope: string, taskId?: number): void } {
  const windows = new Map<number, { window: BrowserWindow; configuration: string; context: TaskReviewWindowContext }>();
  function checkScope(window: number, scope: string, taskId?: number) {
    if (typeof scope !== 'string' || !/^[a-f0-9-]{36}$/.test(scope)) throw new Error('Invalid review scope.');
    const bound = windows.get(window);
    if (bound && (client.configurationIdentity(window, scope) !== bound.configuration ||
        (taskId !== undefined && taskId !== bound.context.taskId))) throw new Error('This review belongs to another task or machine.');
  }
  const cleanups = [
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
  return { checkScope, dispose() { cleanups.forEach(cleanup => cleanup()); windows.clear(); } };
}
