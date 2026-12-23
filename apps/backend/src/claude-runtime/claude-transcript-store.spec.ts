import { appendFile, mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ClaudeTranscriptStore } from './claude-transcript-store.js';

describe('ClaudeTranscriptStore', () => {
  let directory: string;
  let store: ClaudeTranscriptStore;
  const main = { projectKey: 'ignored', sessionId: 'parent' };

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'claude-store-'));
    store = new ClaudeTranscriptStore(directory);
  });
  afterEach(() => rm(directory, { recursive: true, force: true }));

  it('uses the same files as Claude Code', async () => {
    await store.append(main, [{ type: 'user', uuid: 'one' }]);
    await store.append(main, [{ type: 'assistant', uuid: 'two' }]);
    const path = join(directory, 'parent.jsonl');
    expect(await readFile(path, 'utf8')).toBe(
      '{"type":"user","uuid":"one"}\n{"type":"assistant","uuid":"two"}\n',
    );
    if (process.platform !== 'win32')
      expect((await stat(path)).mode & 0o777).toBe(0o600);
    // An interrupted write leaves a partial last line.
    await appendFile(path, '{"type":"us');
    expect(await store.load(main)).toEqual([
      { type: 'user', uuid: 'one' },
      { type: 'assistant', uuid: 'two' },
    ]);
  });

  it('lists nested subagents and reports missing conversations', async () => {
    expect(await store.load(main)).toBeNull();
    expect(await store.listSubkeys(main)).toEqual([]);
    for (const subpath of ['subagents/agent-one', 'subagents/flow/agent-two'])
      await store.append({ ...main, subpath }, [{ type: 'user' }]);
    expect((await store.listSubkeys(main)).sort()).toEqual([
      'subagents/agent-one',
      'subagents/flow/agent-two',
    ]);
  });
});
