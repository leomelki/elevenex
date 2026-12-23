import { appendFile, mkdir, readdir, readFile } from 'node:fs/promises';
import { dirname, join, sep } from 'node:path';
import type {
  SessionKey,
  SessionStore,
  SessionStoreEntry,
} from '@anthropic-ai/claude-agent-sdk';

/** Skips blank lines and a last line cut short by an interrupted write. */
export function parseTranscriptLines<T>(raw: string): T[] {
  const records: T[] = [];
  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      records.push(JSON.parse(line) as T);
    } catch {
      // Recover every complete record.
    }
  }
  return records;
}

/**
 * Lets the Agent SDK read and fork conversations in one project folder.
 *
 * SDK helpers such as `forkSession` always use this process's config folder.
 * Changing `CLAUDE_CONFIG_DIR` around a call would affect concurrent sessions,
 * so conversations stored elsewhere go through the SDK's store interface.
 */
export class ClaudeTranscriptStore implements SessionStore {
  constructor(private readonly projectDirectory: string) {}

  async load(key: SessionKey): Promise<SessionStoreEntry[] | null> {
    const raw = await ifExists(readFile(this.path(key), 'utf8'));
    return raw === undefined
      ? null
      : parseTranscriptLines<SessionStoreEntry>(raw);
  }

  async append(key: SessionKey, entries: SessionStoreEntry[]): Promise<void> {
    const path = this.path(key);
    await mkdir(dirname(path), { recursive: true });
    // Conversations can contain secrets. Match the permissions Claude uses.
    await appendFile(
      path,
      entries.map((entry) => `${JSON.stringify(entry)}\n`).join(''),
      { mode: 0o600 },
    );
  }

  async listSubkeys(key: { sessionId: string }): Promise<string[]> {
    const files = await ifExists(
      readdir(join(this.projectDirectory, key.sessionId), { recursive: true }),
    );
    return (files ?? [])
      .filter((file) => file.endsWith('.jsonl'))
      .map((file) => file.slice(0, -'.jsonl'.length).split(sep).join('/'));
  }

  private path({ sessionId, subpath }: SessionKey): string {
    return `${join(this.projectDirectory, sessionId, subpath ?? '')}.jsonl`;
  }
}

async function ifExists<T>(read: Promise<T>): Promise<T | undefined> {
  try {
    return await read;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}
