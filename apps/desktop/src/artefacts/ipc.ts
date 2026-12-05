import { isTaskArtefactId, taskArtefactFileType, type BackendResult, type TaskArtefactView } from '@elevenex/shared';
import type { BackendClient } from '../backend-client/client';
import { requestBackendJson } from '../backend-client/transport';
import { handleForWindow, type TrustedSender } from '../ipc';
import type { ArtefactFrames } from './frames';
import { artefactAddress, artefactDocument, artefactPage, positive } from './validation';

function validateScope(scopeId: string): void {
  if (typeof scopeId !== 'string' || !/^[a-f0-9-]{36}$/.test(scopeId)) throw new Error('A backend scope id is required.');
}
function validateRequestId(requestId: string): void {
  if (typeof requestId !== 'string' || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(requestId)) {
    throw new Error('An artefact request ID is required.');
  }
}

export function registerTaskArtefacts(client: BackendClient, frames: ArtefactFrames, trusted: TrustedSender, shellOrigin: string) {
  const opens = new Map<number, { scopeId: string; requestId: string; controller: AbortController }>();
  const close = (windowId: number) => {
    opens.get(windowId)?.controller.abort();
    opens.delete(windowId);
    frames.close(windowId);
  };
  const stopList = handleForWindow('task-artefact:list', trusted, (windowId, ...args) => {
    const [scopeId, taskId, after] = args;
    validateScope(scopeId);
    if (args.length > 3 || !positive(taskId) || (after !== undefined && !positive(after))) throw new Error('Invalid artefact page request.');
    const query = after === undefined ? '' : `?after=${after}`;
    return client.execute(windowId, scopeId, `artefacts:list:${taskId}${query}`, false, async (endpoint, signal) =>
      artefactPage(await requestBackendJson(endpoint, {
        path: `/api/desktop-workspace/tasks/${taskId}/artefacts${query}`, limit: 512 * 1024,
      }, signal), taskId, after));
  });
  const stopVersions = handleForWindow('task-artefact:versions', trusted, (windowId, ...args) => {
    const [scopeId, taskId, id, after] = args;
    validateScope(scopeId);
    if (args.length > 4 || !positive(taskId) || !isTaskArtefactId(id) ||
        (after !== undefined && !positive(after))) throw new Error('Invalid artefact versions request.');
    const query = after === undefined ? '' : `?after=${after}`;
    return client.execute(windowId, scopeId, `artefacts:versions:${taskId}/${id}${query}`, false, async (endpoint, signal) =>
      artefactPage(await requestBackendJson(endpoint, {
        path: `/api/desktop-workspace/tasks/${taskId}/artefacts/${id}/versions${query}`, limit: 512 * 1024,
      }, signal), taskId, after, id));
  });
  const stopOpen = handleForWindow('task-artefact:open', trusted, async (windowId, ...args): Promise<BackendResult<TaskArtefactView>> => {
    const [scopeId, input, requestId] = args;
    if (args.length !== 3) throw new Error('Invalid artefact open request.');
    validateScope(scopeId);
    validateRequestId(requestId);
    const address = artefactAddress(input);
    if (client.state(windowId).scope?.id !== scopeId) return { ok: false, error: { code: 'stale-scope', message: 'The connected machine changed.' } };
    close(windowId);
    const open = { scopeId, requestId, controller: new AbortController() };
    opens.set(windowId, open);
    const current = () => opens.get(windowId) === open && client.state(windowId).scope?.id === scopeId;
    const query = address.revision === undefined ? '' : `?revision=${address.revision}`;
    const result = await client.execute(windowId, scopeId, null, false, async (endpoint, signal) =>
      artefactDocument(await requestBackendJson(endpoint, {
        path: `/api/desktop-workspace/tasks/${address.taskId}/artefacts/${address.id}${query}`, limit: 8 * 1024 * 1024,
      }, signal), address), 10_000, open.controller.signal);
    if (!current()) {
      if (opens.get(windowId) === open) close(windowId);
      return { ok: false, error: { code: 'stale-scope', message: 'The artefact selection changed.' } };
    }
    if (!result.ok) { close(windowId); return result; }
    const { artefact, payload } = result.value;
    if (payload.kind !== 'html') { close(windowId); return { ok: true, value: { artefact, payload } }; }
    if (address.page && address.page !== payload.bundle?.entryPage &&
        !payload.bundle?.files.some(file => file.path === address.page && taskArtefactFileType(file.path) === 'text/html')) {
      close(windowId);
      return { ok: false, error: { code: 'http', status: 404, message: 'This page is unavailable in the saved version.' } };
    }
    const url = frames.show(windowId, payload.markup, shellOrigin, current, payload.bundle, address.page);
    return { ok: true, value: { artefact, payload: { kind: 'html', url } } };
  });
  const stopRelease = handleForWindow('task-artefact:release', trusted, (windowId, ...args) => {
    const [scopeId, requestId] = args;
    if (args.length !== 2) throw new Error('Invalid artefact release request.');
    validateScope(scopeId);
    validateRequestId(requestId);
    const open = opens.get(windowId);
    if (open?.scopeId === scopeId && open.requestId === requestId) close(windowId);
  });
  return {
    close,
    dispose() {
      for (const windowId of opens.keys()) close(windowId);
      stopList(); stopVersions(); stopOpen(); stopRelease();
    },
  };
}
