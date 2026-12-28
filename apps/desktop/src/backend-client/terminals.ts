import { taskTerminal, taskTerminalList, type TaskTerminalOperation, type TaskTerminalProgram } from '@elevenex/shared';
import { handleForWindow, handlePort, type TrustedSender } from '../ipc';
import type { BackendClient } from './client';
import { terminalProfile } from './terminal-launch-validation';
import type { TerminalLifetime } from './terminal-lifetime';
import { generation, integer, keys, object, size, terminalsPath, text } from './terminal-validation';
import { connectTerminalView } from './terminal-view';
import { invalidResponse, requestBackendJson } from './transport';

function program(value: Record<string, unknown>): TaskTerminalProgram {
  return { taskId: integer(value['taskId'], 1), terminalId: integer(value['terminalId'], 1), generation: generation(value['generation']) };
}
function flag(value: unknown): boolean {
  if (typeof value !== 'boolean') throw new Error('Invalid terminal option');
  return value;
}
function operation(value: Record<string, unknown>): TaskTerminalOperation {
  const type = value['type'];
  switch (type) {
    case 'interrupt': case 'rerun': case 'take-keyboard': case 'hand-back': case 'unshare': return { type };
    case 'share': return { type, sessionId: integer(value['sessionId'], 1), typing: flag(value['typing']) };
    case 'decide': return { type, allow: flag(value['allow']) };
    default: throw new Error('Invalid terminal action');
  }
}

/** Requests about terminals, and the channel for what one of them shows. */
export function registerTerminals(
  client: BackendClient, trusted: TrustedSender, lifetime: () => Pick<TerminalLifetime, 'owner' | 'track'>, diagnose?: (reason: string) => void,
): () => void {
  const stops = [
    handleForWindow('task-terminal:list', trusted, (window, scope, task) => {
      const path = terminalsPath(integer(task, 1));
      return client.execute(window, generation(scope), 'terminals:' + task, false, async (endpoint, signal) =>
        taskTerminalList(await requestBackendJson(endpoint, { path, limit: 4 * 1024 * 1024 }, signal)));
    }),
    handleForWindow('task-terminal:create', trusted, (window, scope, raw) => {
      const value = object(raw);
      keys(value, ['taskId', 'script', 'integration', 'size', 'profile']);
      const path = terminalsPath(integer(value['taskId'], 1)), app = lifetime();
      const body = {
        owner: app.owner,
        ...(value['script'] === undefined ? {} : { script: text(value['script'], 1024) }),
        ...(value['integration'] === undefined ? {} : { integration: flag(value['integration']) }),
        ...(value['size'] === undefined ? {} : { size: size(value['size']) }),
        ...(value['profile'] === undefined ? {} : { profile: terminalProfile(value['profile']) }),
      };
      return client.execute(window, generation(scope), null, true, async (endpoint, signal) => {
        const environment = client.state(window).scope?.environment;
        app.track(endpoint, environment?.kind === 'remote' ? environment.hostId : 'local');
        return taskTerminal(await requestBackendJson(endpoint, { path, method: 'POST', body, limit: 256 * 1024 }, signal));
      });
    }),
    handleForWindow('task-terminal:action', trusted, (window, scope, raw) => {
      const value = object(raw);
      keys(value, ['taskId', 'terminalId', 'generation', 'type', 'sessionId', 'typing', 'allow']);
      const { taskId, terminalId, generation: seen } = program(value), body = { ...operation(value), generation: seen };
      return client.execute(window, generation(scope), null, true, async (endpoint, signal) => {
        await requestBackendJson(endpoint, { path: terminalsPath(taskId, terminalId), method: 'POST', body }, signal);
        return { accepted: true as const };
      });
    }),
    handleForWindow('task-terminal:close', trusted, (window, scope, raw) => {
      const value = object(raw);
      keys(value, ['taskId', 'terminalId']);
      const path = terminalsPath(integer(value['taskId'], 1), integer(value['terminalId'], 1));
      return client.execute(window, generation(scope), null, true, async (endpoint, signal) => {
        await requestBackendJson(endpoint, { path, method: 'DELETE' }, signal);
        return { accepted: true as const };
      });
    }),
    handleForWindow('task-terminal:context', trusted, (window, scope, raw) => {
      const value = object(raw);
      keys(value, ['taskId', 'terminalId', 'generation']);
      const { taskId, terminalId, generation: seen } = program(value);
      const path = `${terminalsPath(taskId, terminalId)}/context?generation=${seen}`;
      return client.execute(window, generation(scope), path, false, async (endpoint, signal) => {
        const reply = object(await requestBackendJson(endpoint, { path, limit: 64 * 1024 }, signal));
        if (typeof reply['text'] !== 'string') throw invalidResponse();
        return reply['text'];
      });
    }),
    handlePort('task-terminal:view', trusted, (window, port, scope, raw) => {
      const value = object(raw);
      keys(value, ['taskId', 'terminalId', 'generation', 'after']);
      const shown = {
        taskId: integer(value['taskId'], 1), terminalId: integer(value['terminalId'], 1),
        generation: value['generation'] === null ? null : generation(value['generation']), after: integer(value['after']),
      };
      const lease = client.lease(window, generation(scope));
      if (!lease.ok) throw new Error(lease.error.message);
      connectTerminalView(port, lease.value, shown, diagnose);
    }),
  ];
  return () => { for (const stop of stops) stop(); };
}
