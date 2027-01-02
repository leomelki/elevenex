import { readFile, stat } from 'node:fs/promises';
import { SESSION_CHAT_PROMPT_LIMIT, type SavedStartAttempt, type SavedStartPlace, type StartRequest, type StartWriting } from '@elevenex/shared';
import { chatText, presetId, requestId } from '@elevenex/shared/backend-http';
import { AtomicJsonFile } from '../atomic-json-file';
import { object, text } from './validation';

const MOST_BYTES = 16 * 1024 * 1024;
/** More than there can be windows, so that none of them is ever turned away. */
const MOST = 64;
const nothing: StartWriting = { draft: '', files: [], attempt: null };

function id(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) throw new Error('Invalid waiting resource.');
  return value;
}
function list<T>(value: unknown, most: number, read: (value: unknown) => T): readonly T[] {
  if (!Array.isArray(value) || value.length > most) throw new Error('Waiting writing exceeds its limit.');
  return value.map(read);
}
function flag(value: unknown): boolean {
  if (typeof value !== 'boolean') throw new Error('Invalid waiting writing.');
  return value;
}
function place(value: unknown): SavedStartPlace | null {
  if (value === null) return null;
  const raw = object(value, ['kind', 'id', 'name', 'path', 'clone']), name = text(raw['name'], 1000);
  switch (raw['kind']) {
    case 'project': return { kind: 'project', id: id(raw['id']), name };
    case 'text': return { kind: 'text', name };
    case 'repository': return { kind: 'repository', path: text(raw['path'], 4096), name };
    case 'setup': return { kind: 'setup', path: text(raw['path'], 4096), name, ...(raw['clone'] === undefined ? {} : { clone: text(raw['clone'], 4096) }) };
    default: throw new Error('Invalid waiting place.');
  }
}
function request(value: unknown): StartRequest {
  const raw = object(value, ['requestId', 'text', 'projectId', 'paths', 'preset', 'agent', 'files']);
  const words = (value: unknown) => value === null ? null : chatText(value, 1000);
  const agent = raw['agent'] === undefined ? undefined : object(raw['agent'], ['provider', 'model', 'reasoning', 'fast', 'permissionMode']);
  return {
    requestId: requestId(raw['requestId']), text: chatText(raw['text'], SESSION_CHAT_PROMPT_LIMIT),
    ...(raw['projectId'] === undefined ? {} : { projectId: id(raw['projectId']) }),
    ...(raw['paths'] === undefined ? {} : { paths: list(raw['paths'], 20, path => text(path, 4096)) }),
    ...(raw['preset'] === undefined ? {} : { preset: presetId(raw['preset']) }),
    ...(agent ? { agent: { provider: presetId(agent['provider']), model: words(agent['model']), reasoning: words(agent['reasoning']), fast: flag(agent['fast']),
      ...(agent['permissionMode'] === undefined ? {} : { permissionMode: words(agent['permissionMode']) }) } } : {}),
    ...(raw['files'] === undefined ? {} : { files: list(raw['files'], 8, value => {
      const file = object(value, ['id', 'name', 'size']), size = file['size'];
      if (typeof size !== 'number' || !Number.isSafeInteger(size) || size < 0) throw new Error('Invalid waiting file.');
      return { id: requestId(file['id']), name: text(file['name'], 255), size };
    }) }),
  };
}
function attempt(value: unknown): SavedStartAttempt | null {
  if (value === null) return null;
  const raw = object(value, ['request', 'sent', 'place', 'making', 'older']);
  return { request: request(raw['request']), sent: flag(raw['sent']), place: place(raw['place']),
    ...(raw['making'] === undefined ? {} : { making: flag(raw['making']) }), ...(raw['older'] === undefined ? {} : { older: flag(raw['older']) }) };
}
/** Disk and renderer input use the same bounded allowlist. */
export function startWriting(value: unknown): StartWriting {
  const raw = object(value, ['draft', 'files', 'attempt']);
  return { draft: chatText(raw['draft'], SESSION_CHAT_PROMPT_LIMIT * 4), files: list(raw['files'], 16, name => text(name, 255)), attempt: attempt(raw['attempt']) };
}

interface Kept {
  readonly machine: string;
  identity: string;
  writing: StartWriting;
  /** The one window that shows it. Nobody else sends it. After a restart nobody has it yet. */
  window?: number;
}

/**
 * First messages that wait, and drafts of them, for every machine. They outlive their window: the next window on that
 * machine takes over what none has open. A file of its own, so that earlier releases keep reading theirs.
 */
export class StartWritingStore {
  private readonly writer: AtomicJsonFile;
  private kept: Kept[] = [];
  private damaged = false;
  constructor(private readonly path: string) { this.writer = new AtomicJsonFile(path, MOST_BYTES, true); }

  /** What belongs to a server that was removed is left out. Computers of the account are only known once it is signed in. */
  async load(machines: readonly string[]): Promise<void> {
    try {
      if ((await stat(this.path)).size > MOST_BYTES) throw new Error('Waiting writing exceeds its limit.');
      const raw = object(JSON.parse(await readFile(this.path, 'utf8')), ['version', 'starts']), known = new Set(['local', ...machines]);
      if (raw['version'] !== 1) throw new Error('Unknown waiting writing.');
      this.kept = list(raw['starts'], MOST, (value): Kept => {
        const row = object(value, ['machine', 'identity', 'writing']);
        return { machine: text(row['machine'], 64), identity: text(row['identity'], 64), writing: startWriting(row['writing']) };
      }).filter(row => known.has(row.machine) || /^[a-f0-9]{64}$/.test(row.machine));
    } catch (error) {
      // A damaged file stays as it is for repair.
      if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) this.damaged = true;
    }
  }

  read(window: number, machine: string, identity: string): StartWriting {
    this.assertReadable();
    const row = this.kept.find(row => row.machine === machine && row.window === window) ?? this.kept.find(row => row.machine === machine && row.window === undefined);
    if (!row) return nothing;
    row.window = window;
    if (row.identity === identity) return structuredClone(row.writing);
    // The machine has another destination now. Nothing goes there by itself, so the words are given back.
    const { draft, files, attempt } = row.writing;
    return structuredClone({ draft: [attempt?.request.text, draft].filter(Boolean).join('\n\n'), files: [...files, ...attempt?.request.files?.map(file => file.name) ?? []], attempt: null });
  }

  save(window: number, machine: string, identity: string, writing: StartWriting): Promise<void> {
    this.assertReadable();
    const row = this.kept.find(row => row.machine === machine && row.window === window);
    if (!writing.draft && !writing.files.length && !writing.attempt) {
      if (!row) return Promise.resolve();
      this.kept = this.kept.filter(other => other !== row);
    } else if (row) { row.writing = writing; row.identity = identity; }
    else {
      if (this.kept.length >= MOST) return Promise.reject(new Error('Too many messages are waiting.'));
      this.kept.push({ machine, identity, writing, window });
    }
    return this.write();
  }

  /** The window is gone. What it had is there for the next one. */
  release(window: number): void { for (const row of this.kept) if (row.window === window) row.window = undefined; }
  /** Somebody removed the machine. */
  async forget(machine: string): Promise<void> {
    if (this.damaged || !this.kept.some(row => row.machine === machine)) return;
    this.kept = this.kept.filter(row => row.machine !== machine);
    await this.write();
  }
  flush(): Promise<void> { return this.damaged ? Promise.resolve() : this.write(); }

  private write(): Promise<void> {
    return this.writer.write(JSON.stringify({ version: 1, starts: this.kept.map(({ machine, identity, writing }) => ({ machine, identity, writing })) }));
  }
  private assertReadable(): void { if (this.damaged) throw new Error('Waiting writing needs repair.'); }
}
