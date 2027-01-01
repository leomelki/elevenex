import type { BackendApi, WorkspaceChange, WorkspaceDoing, WorkspaceOpenedTerminal } from '@elevenex/shared';
import type { HttpClient } from './client';
import { followEvents } from './event-stream';
import { invalidResponse } from './transport';
import { activity, gitSummary, id, list, object, optional, parseWorkspaceTask, session, text, uuid, workspacePosition } from './workspace-values';

/** A few hundred rows of the largest size. The engine sends `reset` before that. */
const largestChange = 2 * 1024 * 1024;

function opened(value: unknown): WorkspaceOpenedTerminal {
  const raw = object(value);
  return { runId: uuid(raw['runId']), taskId: id(raw['taskId']), sessionId: id(raw['sessionId']) };
}

const doing = (value: unknown): readonly WorkspaceDoing[] => list(value, 65, item => {
  const raw = object(item);
  return { session: id(raw['session']), detail: text(raw['detail'], 1200) };
});

export function parseWorkspaceChange(at: string, value: unknown): WorkspaceChange {
  const raw = object(value);
  const some = <T>(name: string, parse: (value: unknown) => T) => raw[name] === undefined ? [] : list(raw[name], 1000, parse);
  return {
    at: workspacePosition(at),
    reset: raw['reset'] === true,
    projects: raw['projects'] === true,
    tasks: some('tasks', parseWorkspaceTask),
    sessions: some('sessions', session),
    gone: some('gone', id),
    ...(raw['leads'] === undefined ? {} : { leads: some('leads', id) }),
    terminals: some('terminals', id),
    apps: some('apps', id),
    artefacts: some('artefacts', id),
    opened: some('opened', opened),
    gitFailed: raw['gitFailed'] === true,
    ...optional(raw, 'activity', activity),
    ...optional(raw, 'git', gitSummary),
    ...optional(raw, 'doing', doing),
  };
}

export function workspaceEvents(client: HttpClient, ...[scope, watch, receive]: Parameters<BackendApi['workspaceEvents']>): { close(): void } {
  let after = workspacePosition(watch.after);
  const lease = client.openStream(scope, 'workspace');
  if (!lease.ok) return { close() {} };
  const path = '/api/desktop-workspace/events' + (watch.task === undefined ? '' : '?task=' + id(watch.task));
  void followEvents(lease.value, {
    limit: largestChange,
    request: () => ({ path, after }),
    received(frame) {
      if (frame.event !== 'change') throw invalidResponse();
      let value: unknown;
      try { value = JSON.parse(frame.data); }
      catch { throw invalidResponse(); }
      const change = parseWorkspaceChange(frame.id, value);
      after = change.at;
      receive({ type: 'change', change });
      return true;
    },
    interrupted: () => receive({ type: 'reconnecting' }),
    refusal: () => 'Could not follow the workspace.',
  }).then(error => {
    // An answer that cannot be read, or access that ended. The window says so
    // and the next look at it begins anew.
    if (error) receive({ type: 'closed', error });
  }).finally(lease.value.close);
  return { close: lease.value.close };
}
