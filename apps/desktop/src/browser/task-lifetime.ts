import { setTimeout as delay } from 'node:timers/promises';
import type { BackendClient } from '../backend-client/client';
import { requestBackendJson } from '../backend-client/transport';
import { record } from './validation';

/** The engine answers within a minute, or as soon as the task is closed. */
const ANSWER_MS = 90_000;
const AGAIN_MS = 2000;
const GRACE_MS = 30_000;

/** Cached and detached tabs need a task lifetime even when the workspace UI is absent. */
export function watchTaskBrowser(
  client: BackendClient,
  windowId: number,
  scopeId: string,
  taskId: number,
  retire: () => void,
): () => void {
  const lifetime = new AbortController();
  const follow = async (): Promise<void> => {
    let failing: number | undefined;
    while (!lifetime.signal.aborted) {
      const reply = await client.execute(windowId, scopeId, 'task-browser-lifetime:' + taskId, false, async (endpoint, signal) =>
        record(await requestBackendJson(endpoint, { path: `/api/desktop-browser/tasks/${taskId}/closed`, limit: 4096 }, signal))['closed'] === true,
      ANSWER_MS, lifetime.signal);
      if (lifetime.signal.aborted) return;
      const now = performance.now();
      if (reply.ok && !reply.value) { failing = undefined; continue; }
      failing ??= now;
      const gone = reply.ok || (reply.error.code === 'http' && (reply.error.status === 404 || reply.error.status === 409));
      if (gone || now - failing >= GRACE_MS) {
        lifetime.abort();
        retire();
        return;
      }
      await delay(AGAIN_MS, undefined, { signal: lifetime.signal }).catch(() => undefined);
    }
  };
  void follow();
  return () => lifetime.abort();
}
