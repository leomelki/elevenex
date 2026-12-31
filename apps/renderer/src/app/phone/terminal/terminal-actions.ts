import {
  taskTerminal, taskTerminalList, type TaskTerminal, type TaskTerminalList, type TaskTerminalOperation,
  type TaskTerminalScript, type WorkspaceSession,
} from '@elevenex/shared';
import { invalidResponse } from '../../backend/http/transport';
import type { Status } from '../../ui';
import type { EngineResource, PhoneTarget } from '../host/phone-engine';
import type { PhoneWorkspace } from '../phone-workspace';

export interface TerminalPlace extends PhoneTarget {
  readonly path: string;
  readonly runId?: string;
}

export function isCurrent(hub: PhoneWorkspace, place: TerminalPlace): boolean {
  const task = hub.task();
  return hub.scope() === place.scopeId && task?.id === place.taskId && task.state === 'ready' &&
    !hub.error() && hub.nav.key() === place.path;
}

export type TerminalRequest =
  | { readonly type: 'create'; readonly script?: TaskTerminalScript }
  | { readonly type: 'close'; readonly row: TaskTerminal }
  | { readonly type: 'act'; readonly row: TaskTerminal; readonly operation: TaskTerminalOperation; readonly conversation?: string };

export function terminalInventory(data: unknown, taskId: number): TaskTerminalList {
  const list = taskTerminalList(data);
  const ids = new Set<number>(), runs = new Set<string>();
  for (const row of list.terminals) {
    if (row.taskId !== taskId || ids.has(row.id)) throw invalidResponse();
    ids.add(row.id);
    // A chat handle and a generation are both valid deep links. Neither may identify a second row.
    for (const run of new Set([row.generation, row.agent?.handle])) {
      if (!run) continue;
      if (runs.has(run)) throw invalidResponse();
      runs.add(run);
    }
  }
  if (new Set(list.scripts.map(script => script.name)).size !== list.scripts.length ||
      list.scripts.some(script => !script.name || script.name.includes('\0'))) throw invalidResponse();
  return list;
}

export function identifies(row: TaskTerminal, runId: string): boolean {
  return row.generation === runId || row.agent?.handle === runId;
}

export function sameProgram(row: TaskTerminal, seen: TaskTerminal): boolean {
  return row.taskId === seen.taskId && row.id === seen.id && row.generation === seen.generation;
}

export function sameAudience(row: TaskTerminal, seen: TaskTerminal): boolean {
  return row.agent?.handle === seen.agent?.handle && row.agent?.sessionId === seen.agent?.sessionId &&
    row.agent?.shared === seen.agent?.shared;
}

export function terminalStatus(row: TaskTerminal): { glyph: Status; label: string } {
  if (row.agent?.state === 'asking') return { glyph: 'attention', label: 'Needs you' };
  const exit = row.exitCode == null ? '' : ' · ' + row.exitCode;
  switch (row.status) {
    case 'starting': return { glyph: 'queued', label: 'Starting' };
    case 'failed': return { glyph: 'failed', label: 'Failed' + exit };
    case 'serving': return { glyph: 'running', label: 'Serving' + (row.services[0] ? ' · ' + row.services[0].port : '') };
    case 'running': return { glyph: 'running', label: 'Running' };
    case 'idle': return { glyph: 'done', label: 'Idle' };
    case 'exited': return { glyph: 'done', label: row.agent?.state === 'declined' ? 'Declined' : 'Exited' + exit };
  }
}

/** Keep invisible controls from disguising a command, script name or working directory in a review. */
export function visibleText(text: string): string {
  return text.replace(/[\p{Cf}\p{Cc}\u2028\u2029]/gu, char =>
    char === '\n' ? char : '\\u{' + char.codePointAt(0)!.toString(16) + '}');
}

export function sharing(row: TaskTerminal, session: WorkspaceSession, typing: boolean): TerminalRequest {
  return { type: 'act', row, operation: { type: 'share', sessionId: session.id, typing }, conversation: session.name };
}

/** Re-evaluate the exact reviewed intent against a fresh list. A close has no generation on the wire. */
export function stillApplies(request: TerminalRequest, list: TaskTerminalList): boolean {
  if (request.type === 'create') {
    const script = request.script;
    return list.terminals.length < list.limit && (!script ||
      list.scripts.some(item => item.name === script.name && item.command === script.command));
  }
  const seen = request.row, row = list.terminals.find(item => sameProgram(item, seen));
  if (!row || !sameAudience(row, seen) || row.agent?.keyboard !== seen.agent?.keyboard ||
      row.agent?.state !== seen.agent?.state || row.agent?.proposal !== seen.agent?.proposal ||
      row.command !== seen.command || row.alive !== seen.alive || row.cwd !== seen.cwd ||
      row.currentCwd !== seen.currentCwd || row.status !== seen.status) return false;
  if (request.type === 'close') return true;
  switch (request.operation.type) {
    case 'decide': return row.agent?.state === 'asking' && !!row.agent.proposal;
    case 'interrupt': return row.alive;
    case 'rerun': return row.canRerun;
    case 'share': return row.alive && (!row.agent || row.agent.shared);
    case 'take-keyboard': return row.alive && row.agent?.keyboard === 'agent';
    case 'hand-back': return row.alive && row.agent?.keyboard === 'person';
    case 'unshare': return !!row.agent?.shared;
  }
}

export function operationResource(request: TerminalRequest): EngineResource {
  if (request.type === 'create') {
    return { kind: 'terminals', body: request.script ? { script: request.script.name } : {} };
  }
  const { id: terminalId, generation } = request.row;
  return request.type === 'close' ? { kind: 'terminals', terminalId, close: true }
    : { kind: 'terminals', terminalId, body: { ...request.operation, generation } };
}

export function operationResult(data: unknown, request: TerminalRequest, taskId: number): TaskTerminal | null {
  if (request.type === 'create' || request.type === 'act' && request.operation.type === 'rerun') {
    const row = taskTerminal(data);
    // A script rerun replaces the generation. Repeating a failed shell command keeps it.
    if (row.taskId !== taskId || request.type === 'act' && row.id !== request.row.id) throw invalidResponse();
    return row;
  }
  if (!data || typeof data !== 'object') throw invalidResponse();
  if (request.type === 'act' && request.operation.type === 'share') {
    if (!('handle' in data) || typeof data.handle !== 'string' || !/^[a-f\d-]{36}$/.test(data.handle)) throw invalidResponse();
  } else if (!('accepted' in data) || data.accepted !== true) throw invalidResponse();
  return null;
}

export function contextText(value: unknown): string {
  if (!value || typeof value !== 'object' || !('text' in value) ||
      typeof value.text !== 'string' || value.text.length > 64 * 1024) throw invalidResponse();
  return value.text;
}

export function review(request: TerminalRequest) {
  const action = (label: string, effect: string, danger = false) => ({ label, effect, danger });
  if (request.type === 'create') {
    return request.script
      ? action('Run script', 'Start this project script in a new terminal on the computer.')
      : action('Open shell', 'Start an interactive shell in this task’s workspace on the computer.');
  }
  if (request.type === 'close') return action('Close terminal', request.row.alive
    ? 'End the program and remove this terminal for everyone. Unsaved work may be lost.'
    : 'Remove this terminal and its output for everyone.', true);
  const { operation, row } = request;
  switch (operation.type) {
    case 'interrupt': return action('Interrupt', 'Send Ctrl+C to the running program. Work in progress may stop.', true);
    case 'rerun': return action('Run again', row.alive
      ? 'Repeat the failed command in this shell.' : 'Restart this project script and replace the old output.');
    case 'decide': return operation.allow
      ? action('Run command', 'Let the agent run this command on the computer and use the keyboard.')
      : action('Decline', 'Reject this request. The command will not run.', true);
    case 'share': return action(operation.typing ? 'Share keyboard' : 'Share view',
      'The agent will see the current screen and new output. ' +
      (operation.typing ? 'It can type and run commands. Your typing will pause.' : 'You keep the keyboard.') +
      (row.agent ? ' This replaces the existing share.' : ''));
    case 'unshare': return action('Stop sharing', 'End the agent’s access. The program keeps running and you get the keyboard.');
    case 'take-keyboard': return action('Take over', row.agent?.shared
      ? 'The agent will still see output but can no longer type.' : 'The agent will stop seeing this terminal and typing until you hand it back.');
    case 'hand-back': return action('Hand back', 'The agent will see the current screen and can run commands. Your typing will pause.');
  }
}
