import type { TaskTerminal, TaskTerminalAgent, TaskTerminalFrame, TaskTerminalList, TaskTerminalService, TaskTerminalSize } from './task-terminal';

/**
 * Reads what an engine says about terminals. It may run on another machine, so
 * nothing is taken for granted. Everything throws on what it does not know.
 */
class UnknownTerminalValue extends Error {
  constructor(name: string) { super('Unexpected ' + name + ' of a terminal.'); }
}
type Fields = Readonly<Record<string, unknown>>;

function fields(value: unknown, name: string): Fields {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new UnknownTerminalValue(name);
  return value as Fields;
}
function text(from: Fields, name: string, max = 8192): string {
  const value = from[name];
  if (typeof value !== 'string' || value.length > max) throw new UnknownTerminalValue(name);
  return value;
}
/** A line for people. A program can choose it, so it must not reorder or hide what is around it. */
function label(from: Fields, name: string): string {
  // eslint-disable-next-line no-control-regex -- Control and bidirectional characters are what this looks for.
  return text(from, name).replace(/[\u0000-\u001f\u007f-\u009f\u2028-\u202e\u2066-\u2069]/g, '');
}
function integer(from: Fields, name: string, min = 0, max = Number.MAX_SAFE_INTEGER): number {
  const value = from[name];
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) throw new UnknownTerminalValue(name);
  return value;
}
function flag(from: Fields, name: string): boolean {
  const value = from[name];
  if (typeof value !== 'boolean') throw new UnknownTerminalValue(name);
  return value;
}
function one<T extends string>(from: Fields, name: string, known: readonly T[]): T {
  const value = known.find(item => item === from[name]);
  if (value === undefined) throw new UnknownTerminalValue(name);
  return value;
}
function list<T>(from: Fields, name: string, max: number, read: (item: unknown) => T): readonly T[] {
  const value = from[name];
  if (!Array.isArray(value) || value.length > max) throw new UnknownTerminalValue(name);
  return value.map(read);
}
function optional<T>(from: Fields, name: string, read: (from: Fields, name: string) => T): T | null {
  return from[name] === null || from[name] === undefined ? null : read(from, name);
}
function id(from: Fields, name: string): string {
  const value = text(from, name, 36);
  if (!/^[a-f\d-]{36}$/.test(value)) throw new UnknownTerminalValue(name);
  return value;
}

export function taskTerminalSize(value: unknown): TaskTerminalSize {
  const size = fields(value, 'size');
  return { cols: integer(size, 'cols', 2, 500), rows: integer(size, 'rows', 1, 300) };
}

/** Becomes part of an address that the person opens. */
export function taskTerminalService(value: unknown): TaskTerminalService {
  const service = fields(value, 'service'), host = text(service, 'host', 45), path = text(service, 'path', 2048);
  if (host !== '::1' && !/^127(?:\.(?:\d|[1-9]\d|1\d\d|2[0-4]\d|25[0-5])){3}$/.test(host)) throw new UnknownTerminalValue('host');
  if (!/^\/(?!\/)[!"$-.0-;=@-[\]-~/<>]*$/.test(path)) throw new UnknownTerminalValue('path');
  return { port: integer(service, 'port', 1, 65535), host, protocol: one(service, 'protocol', ['http', 'https']), path };
}

function agent(value: unknown): TaskTerminalAgent {
  const from = fields(value, 'agent');
  return {
    handle: id(from, 'handle'), sessionId: integer(from, 'sessionId', 1),
    state: one(from, 'state', ['asking', 'starting', 'running', 'exited', 'stopped', 'declined', 'failed', 'lost']),
    keyboard: one(from, 'keyboard', ['person', 'agent']), shared: flag(from, 'shared'),
    proposal: optional(from, 'proposal', (from, name) => text(from, name, 64 * 1024)), detail: optional(from, 'detail', label),
  };
}

export function taskTerminal(value: unknown): TaskTerminal {
  const row = fields(value, 'row'), terminalId = integer(row, 'id', 1);
  return {
    id: terminalId, terminalId, taskId: integer(row, 'taskId', 1), generation: id(row, 'generation'),
    title: label(row, 'title'), activity: optional(row, 'activity', label),
    status: one(row, 'status', ['starting', 'idle', 'running', 'serving', 'failed', 'exited']), alive: flag(row, 'alive'),
    cwd: text(row, 'cwd', 32 * 1024), currentCwd: optional(row, 'currentCwd', (from, name) => text(from, name, 32 * 1024)),
    command: optional(row, 'command', (from, name) => text(from, name, 64 * 1024)),
    exitCode: optional(row, 'exitCode', (from, name) => integer(from, name, -2147483648, 4294967295)),
    services: list(row, 'services', 16, taskTerminalService), canRerun: flag(row, 'canRerun'),
    integration: one(row, 'integration', ['pending', 'active', 'disabled', 'unsupported']), unread: flag(row, 'unread'),
    agent: optional(row, 'agent', (from, name) => agent(from[name])),
  };
}

export function taskTerminalList(value: unknown): TaskTerminalList {
  const from = fields(value, 'list');
  return {
    terminals: list(from, 'terminals', 64, taskTerminal), limit: integer(from, 'limit', 1, 64),
    windowsBuild: optional(from, 'windowsBuild', integer),
    scripts: list(from, 'scripts', 1000, item => {
      const script = fields(item, 'script');
      return { name: text(script, 'name', 1024), command: text(script, 'command', 2048) };
    }),
  };
}

/** The length of the JSON as 32 bits, little-endian, the JSON, and the output as it was printed. */
export function taskTerminalFrame(bytes: Uint8Array, decode: (json: Uint8Array) => string): TaskTerminalFrame {
  if (bytes.length < 4) throw new UnknownTerminalValue('frame');
  const start = 4 + new DataView(bytes.buffer, bytes.byteOffset, 4).getUint32(0, true);
  if (start > bytes.length) throw new UnknownTerminalValue('frame');
  const from = fields(JSON.parse(decode(bytes.subarray(4, start))), 'frame'), data = bytes.subarray(start);
  switch (from['type']) {
    case 'output': {
      const at = integer(from, 'at');
      return { type: 'output', at, size: taskTerminalSize(from['size']), data, prompt: optional(from, 'prompt', integer),
        commands: list(from, 'commands', 32 * 1024, item => {
          const command = fields(Array.isArray(item) ? { id: item[0] as unknown, at: item[1] as unknown } : null, 'command');
          return [integer(command, 'id', 1), integer(command, 'at', at, at + data.length)] as const;
        }) };
    }
    case 'snapshot': return { type: 'snapshot', at: integer(from, 'at'), size: taskTerminalSize(from['size']), data };
    case 'row': return { type: 'row', row: taskTerminal(from['row']) };
    case 'control': return { type: 'control', writable: flag(from, 'writable') };
    case 'accepted': return { type: 'accepted', sequence: integer(from, 'sequence', 1) };
    case 'refused': return { type: 'refused', sequence: integer(from, 'sequence', 1), code: text(from, 'code', 80), message: label(from, 'message') };
    case 'closed': return { type: 'closed' };
    default: throw new UnknownTerminalValue('type');
  }
}
