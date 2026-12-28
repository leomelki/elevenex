import {
  isTaskAppId, taskAppPrinted, taskAppRun, taskAppRuns, TASK_APP_ACTIONS,
  type EnvironmentSelection, type TaskAppRun, type TaskAppWindowContext,
} from '@elevenex/shared';
import type { BrowserWindow } from 'electron';
import type { BackendClient } from '../backend-client/client';
import { invalidResponse, requestBackendJson } from '../backend-client/transport';
import { handleForWindow, handlePort, type TrustedSender } from '../ipc';
import { connectAppView } from './view';

/** 50 runs with the longest commands an engine accepts, as JSON. */
const LONGEST_LIST = 4 * 1024 * 1024;
const LONGEST_OUTPUT = 512 * 1024;
const MOST_WINDOWS = 8;

export function appsPath(taskId: number, runId?: string): string {
  if (!Number.isSafeInteger(taskId) || taskId < 1 || (runId !== undefined && !isTaskAppId(runId))) throw new Error('Invalid app');
  return `/api/desktop-workspace/tasks/${taskId}/apps${runId === undefined ? '' : '/' + runId}`;
}

/** What windows can do with the apps of a task, and the windows that show only one. */
export function registerTaskApps(
  client: BackendClient,
  trusted: TrustedSender,
  popOut: (selection: EnvironmentSelection, context: TaskAppWindowContext, configuration: string) => BrowserWindow,
): () => void {
  const companions = new Map<number, { readonly context: TaskAppWindowContext; readonly configuration: string; readonly window: BrowserWindow }>();

  /** The address of an app. A window that shows only one reaches no other. */
  function target(windowId: number, scope: string, taskId: number, runId?: string): string {
    const own = companions.get(windowId);
    if (own && (own.configuration !== client.configurationIdentity(windowId, scope) || taskId !== own.context.taskId
      || (runId !== undefined && runId !== own.context.runId))) throw new Error('Another app owns this window');
    return appsPath(taskId, runId);
  }
  function list(windowId: number, scope: string, taskId: number) {
    const path = target(windowId, scope, taskId);
    return client.execute(windowId, scope, path, false, async (endpoint, signal): Promise<readonly TaskAppRun[]> => {
      const runs = taskAppRuns(await requestBackendJson(endpoint, { path, limit: LONGEST_LIST }, signal), taskId);
      const own = companions.get(windowId);
      return own ? runs.filter(run => run.id === own.context.runId) : runs;
    });
  }

  const stops = [
    handleForWindow('task-app:list', trusted, list),
    handleForWindow('task-app:output', trusted, (windowId, scope, taskId, runId, after) => {
      if (after !== null && (!Number.isSafeInteger(after) || after < 0)) throw new Error('Invalid position');
      const path = `${target(windowId, scope, taskId, runId)}/output${after === null ? '' : '?after=' + after}`;
      return client.execute(windowId, scope, path, false, async (endpoint, signal) =>
        taskAppPrinted(await requestBackendJson(endpoint, { path, limit: LONGEST_OUTPUT }, signal)));
    }),
    handleForWindow('task-app:act', trusted, (windowId, scope, taskId, runId, action) => {
      const path = target(windowId, scope, taskId, runId);
      if (!TASK_APP_ACTIONS.includes(action)) throw new Error('Invalid app action');
      return client.execute(windowId, scope, null, true, async (endpoint, signal) => {
        const reply = await requestBackendJson(endpoint, { path, method: 'POST', body: { type: action }, limit: LONGEST_OUTPUT }, signal);
        if (action === 'again') return taskAppRun(reply, taskId);
        if (!reply || typeof reply !== 'object' || !('accepted' in reply) || reply.accepted !== true) throw invalidResponse();
        return null;
      });
    }),
    handlePort('task-app:view', trusted, (windowId, port, scope, taskId, runId) => {
      const path = target(windowId, scope, taskId, runId);
      const lease = client.lease(windowId, scope);
      if (!lease.ok) throw new Error(lease.error.message);
      connectAppView(port, lease.value, path);
    }),
    handleForWindow('task-app:window', trusted, windowId => companions.get(windowId)?.context ?? null),
    handleForWindow('task-app:pop-out', trusted, async (windowId, scope, taskId, runId) => {
      target(windowId, scope, taskId, runId);
      if (companions.has(windowId)) throw new Error('This window already shows only this app');
      const runs = await list(windowId, scope, taskId);
      const current = client.state(windowId).scope, configuration = client.configurationIdentity(windowId, scope);
      if (!runs.ok || !runs.value.some(run => run.id === runId) || current?.id !== scope || !configuration) throw new Error('App unavailable');
      for (const { window, context, configuration: other } of companions.values()) {
        if (configuration !== other || runId !== context.runId || taskId !== context.taskId) continue;
        window.restore(); window.show(); window.focus();
        return;
      }
      if (companions.size >= MOST_WINDOWS) throw new Error('Too many app windows');
      const context = { taskId, runId }, window = popOut(current.environment, context, configuration), id = window.webContents.id;
      companions.set(id, { context, configuration, window });
      window.once('closed', () => companions.delete(id));
    }),
  ];
  return () => { for (const stop of stops) stop(); };
}
