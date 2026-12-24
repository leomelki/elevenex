import { mkdir, mkdtemp, rename, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import type { SettingsService } from '../settings/settings.service.js';
import { CodexHistoryService } from './codex-history.service.js';
import { codexHome } from './codex-home.js';

jest.mock('../settings/settings.service.js', () => ({
  SettingsService: class SettingsService {},
}));
jest.mock('node:os', () => ({
  ...jest.requireActual<typeof import('node:os')>('node:os'),
  homedir: jest.fn(),
}));

const THREAD = '01a2a518-546d-7941-9a65-a6a03c3eb831';
const FILE = `rollout-2026-12-23T23-49-24-${THREAD}.jsonl`;
const configured = process.env.CODEX_HOME;

describe('Codex homes', () => {
  let root: string;
  let work: string;
  let remembered: string[];
  const createHistory = () =>
    new CodexHistoryService(undefined, {
      getAgentDirectories: () => remembered,
      rememberAgentDirectory: (_provider: string, directory: string) => {
        remembered.push(directory);
        return Promise.resolve();
      },
    } as unknown as SettingsService);
  const messages = async (history: CodexHistoryService) =>
    (await history.getHistory(THREAD)).map(
      (item) => item.notice?.kind ?? item.content,
    );
  const save = async (home: string) => {
    const directory = join(home, 'sessions', '2026', '12', '23');
    await mkdir(directory, { recursive: true });
    const timestamp = '2026-12-23T22:49:24.000Z';
    const user = (message: string) => ({
      timestamp,
      type: 'event_msg',
      payload: { type: 'user_message', message },
    });
    await writeFile(
      join(directory, FILE),
      [
        { timestamp, type: 'session_meta', payload: { id: THREAD } },
        user('My first message'),
        { timestamp, type: 'compacted', payload: { message: 'Summary' } },
        user('A later message'),
      ]
        .map((record) => JSON.stringify(record) + '\n')
        .join(''),
    );
    return join(directory, FILE);
  };
  const conversation = ['My first message', 'compaction', 'A later message'];

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'codex-homes-'));
    jest.mocked(homedir).mockReturnValue(root);
    work = join(root, '.codex-work');
    remembered = [];
    delete process.env.CODEX_HOME;
  });
  afterEach(async () => {
    if (configured === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = configured;
    await rm(root, { recursive: true, force: true });
  });

  it('resolves the default and configured home', () => {
    expect(codexHome({})).toBe(join(root, '.codex'));
    expect(codexHome({ CODEX_HOME: '' })).toBe(join(root, '.codex'));
    expect(codexHome({ CODEX_HOME: work })).toBe(work);
  });

  it('shows a compacted conversation from CODEX_HOME, also after switching back', async () => {
    await save(work);
    process.env.CODEX_HOME = work;
    const history = createHistory();
    expect(await messages(history)).toEqual(conversation);
    expect(remembered).toEqual([work]);
    await expect(history.assertInCurrentHome(THREAD)).resolves.toBeUndefined();

    delete process.env.CODEX_HOME;
    const restarted = createHistory();
    expect(await messages(restarted)).toEqual(conversation);
    await expect(restarted.assertInCurrentHome(THREAD)).rejects.toThrow(
      `This conversation is saved in ${work}`,
    );
  });

  it('keeps an archived conversation readable', async () => {
    const path = await save(join(root, '.codex'));
    const history = createHistory();
    expect(await messages(history)).toEqual(conversation);
    const archive = join(root, '.codex', 'archived_sessions');
    await mkdir(archive);
    await rename(path, join(archive, FILE));
    expect(await messages(history)).toEqual(conversation);
    expect(remembered).toEqual([]);
  });

  it('prefers the current home and allows replacing a thread that no home has', async () => {
    await save(work);
    await save(join(root, '.codex'));
    remembered = [work];
    await expect(
      createHistory().assertInCurrentHome(THREAD),
    ).resolves.toBeUndefined();
    await expect(
      createHistory().assertInCurrentHome('missing'),
    ).resolves.toBeUndefined();
  });
});
