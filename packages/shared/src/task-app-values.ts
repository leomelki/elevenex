import {
  TASK_APP_PICTURE_BYTES, TASK_APP_PICTURE_LIMITS, TASK_APP_PROBLEMS, TASK_APP_REFUSALS, TASK_APP_SIGHTS, TASK_APP_STATES,
  type TaskAppPicture, type TaskAppPrinted, type TaskAppRun, type TaskAppShown,
} from './task-apps';

/**
 * Reads what an engine says about apps. It may run on another machine, so
 * nothing is taken for granted. Everything throws on what it does not know.
 */
function unknown(name: string): Error { return new Error('Unexpected ' + name + ' of an app.'); }
type Fields = Readonly<Record<string, unknown>>;

function fields(value: unknown, name: string): Fields {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw unknown(name);
  return value as Fields;
}
function text(value: unknown, name: string, max: number): string {
  if (typeof value !== 'string' || value.length > max) throw unknown(name);
  return value;
}
function integer(value: unknown, name: string, min = 0): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min) throw unknown(name);
  return value;
}
function flag(value: unknown, name: string): boolean {
  if (typeof value !== 'boolean') throw unknown(name);
  return value;
}
function one<T extends string>(value: unknown, name: string, known: readonly T[]): T {
  const found = known.find(item => item === value);
  if (found === undefined) throw unknown(name);
  return found;
}
function optional<T>(value: unknown, read: (value: unknown) => T): T | null {
  return value === null || value === undefined ? null : read(value);
}

export function isTaskAppId(value: unknown): value is string {
  return typeof value === 'string' && /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/.test(value);
}

export function taskAppRun(value: unknown, taskId: number): TaskAppRun {
  const run = fields(value, 'row');
  if (!isTaskAppId(run['id']) || run['taskId'] !== taskId) throw unknown('row');
  const command = run['command'];
  if (!Array.isArray(command) || !command.length || command.length > 256) throw unknown('command');
  return {
    id: run['id'], taskId,
    sessionId: optional(run['sessionId'], value => integer(value, 'conversation', 1)),
    name: text(run['name'], 'name', 200),
    command: command.map(word => text(word, 'command', 32 * 1024)),
    folder: optional(run['folder'], value => text(value, 'folder', 4096)),
    state: one(run['state'], 'state', TASK_APP_STATES),
    // One that a newer engine knows is described by the rest.
    problem: TASK_APP_PROBLEMS.find(problem => problem === run['problem']) ?? null,
    detail: optional(run['detail'], value => text(value, 'detail', 4096)),
    exitCode: optional(run['exitCode'], value => integer(value, 'exit code', -(2 ** 31))),
    window: optional(run['window'], value => flag(value, 'window')),
    createdAt: text(run['createdAt'], 'time', 40),
    endedAt: optional(run['endedAt'], value => text(value, 'time', 40)),
  };
}
export function taskAppRuns(value: unknown, taskId: number): readonly TaskAppRun[] {
  const runs = fields(value, 'list')['apps'];
  if (!Array.isArray(runs) || runs.length > 256) throw unknown('list');
  return runs.map(run => taskAppRun(run, taskId));
}
export function taskAppPrinted(value: unknown): TaskAppPrinted {
  const printed = fields(value, 'output');
  return {
    text: text(printed['text'], 'output', 256 * 1024), next: integer(printed['next'], 'output'),
    more: flag(printed['more'], 'output'), gap: flag(printed['gap'], 'output'),
  };
}

const HEADER = 13;

function picture(bytes: Uint8Array): TaskAppPicture {
  if (bytes.length <= HEADER || bytes.length > TASK_APP_PICTURE_BYTES) throw unknown('picture');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const width = view.getUint16(8), height = view.getUint16(10), key = view.getUint8(12);
  const { width: widest, height: highest, pixels } = TASK_APP_PICTURE_LIMITS;
  if (width < 16 || height < 16 || width > widest || height > highest || width * height > pixels || key > 1) throw unknown('picture');
  return { number: view.getUint32(0), scene: view.getUint32(4), width, height, key: key === 1, data: bytes.subarray(HEADER) };
}

/** Something a view gets: a picture as bytes, everything else as text. */
export function taskAppShown(value: Uint8Array | string): TaskAppShown {
  if (typeof value !== 'string') return { type: 'picture', picture: picture(value) };
  const said = fields(JSON.parse(value), 'message');
  if ('refused' in said) return { type: 'refused', why: one(said['refused'], 'refusal', TASK_APP_REFUSALS) };
  return { type: 'sight', sight: one(said['sight'], 'sight', TASK_APP_SIGHTS), detail: optional(said['detail'], value => text(value, 'detail', 2048)) };
}
