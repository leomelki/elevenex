import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  claudeConfigDirectory,
  claudeProjectKey,
  ClaudeTranscriptLocator,
  transcriptConfigDirectory,
} from './claude-transcript-locator.js';

jest.mock('node:os', () => ({
  ...jest.requireActual<typeof import('node:os')>('node:os'),
  homedir: jest.fn(),
}));

const SESSION = '570d7809-f6cb-4f27-a1f8-0bc137443936';
const configured = {
  CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR,
  CLAUDE_CODE_PROJECT_DIR_NAME: process.env.CLAUDE_CODE_PROJECT_DIR_NAME,
};

describe('Claude folder names', () => {
  it('matches the names Claude Code creates', () => {
    expect(claudeProjectKey('/home/dev/my_app.v2', {})).toBe(
      '-home-dev-my-app-v2',
    );
    // Reference value from Agent SDK 0.3.296. The hash covers the original path.
    const long = `C:\\srv\\${'checkouts-for-a-long-team-name\\'.repeat(8)}app`;
    const key = claudeProjectKey(long, {});
    expect(key).toHaveLength(207);
    expect(key.endsWith('-checkou-vg74mv')).toBe(true);
  });

  it('uses a project name override only where Claude does', () => {
    const named = (CLAUDE_CODE_PROJECT_DIR_NAME: string, custom = true) =>
      claudeProjectKey('/app', {
        ...(custom ? { CLAUDE_CONFIG_DIR: '/config' } : {}),
        CLAUDE_CODE_PROJECT_DIR_NAME,
      });
    expect(named('shared')).toBe('shared');
    expect(named('shared', false)).toBe('-app');
    expect(named('../escape')).toBe('-app');
    expect(named('NUL')).toBe('-app');
  });

  it('resolves a relative config folder from the workspace', () => {
    const cwd = join(tmpdir(), 'workspace');
    expect(
      claudeConfigDirectory({ CLAUDE_CONFIG_DIR: '.claude-team' }, cwd),
    ).toBe(join(cwd, '.claude-team').normalize('NFC'));
  });
});

describe('ClaudeTranscriptLocator', () => {
  let root: string;
  let home: string;
  let worktree: string;
  let remembered: string[];
  let launchEnvironment: jest.Mock;
  let locator: ClaudeTranscriptLocator;

  const save = async (config: string, project?: string) => {
    const path = join(
      config,
      'projects',
      project ?? claudeProjectKey(await realpath(worktree), {}),
      `${SESSION}.jsonl`,
    );
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, '{}\n');
    return path;
  };

  beforeEach(async () => {
    delete process.env.CLAUDE_CONFIG_DIR;
    delete process.env.CLAUDE_CODE_PROJECT_DIR_NAME;
    root = await realpath(await mkdtemp(join(tmpdir(), 'claude-locator-')));
    jest.mocked(homedir).mockReturnValue(root);
    home = join(root, '.claude');
    worktree = join(root, 'worktree');
    await mkdir(worktree);
    remembered = [];
    launchEnvironment = jest.fn(() => Promise.resolve({ ...process.env }));
    locator = new ClaudeTranscriptLocator({
      launchEnvironment,
      rememberedDirectories: () => remembered,
      rememberDirectory: (directory) => remembered.push(directory),
    });
  });

  afterEach(async () => {
    for (const [name, value] of Object.entries(configured))
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    await rm(root, { recursive: true, force: true });
  });

  it('reads the default folder without starting a shell', async () => {
    const path = await save(home);
    expect(await locator.find(worktree, SESSION)).toBe(path);
    expect(launchEnvironment).not.toHaveBeenCalled();
    expect(remembered).toEqual([]);
  });

  it('still finds conversations after switching accounts in either direction', async () => {
    const second = join(root, '.claude-account-2');
    const path = await save(second);
    process.env.CLAUDE_CONFIG_DIR = second;
    expect(await locator.find(worktree, SESSION)).toBe(path);
    expect(remembered).toEqual([second]);

    delete process.env.CLAUDE_CONFIG_DIR;
    expect(await locator.find(worktree, SESSION)).toBe(path);

    await rm(path);
    process.env.CLAUDE_CONFIG_DIR = second;
    const original = await save(home);
    expect(await locator.find(worktree, SESSION)).toBe(original);
  });

  it('finds a folder that only this workspace selects, reading its environment once', async () => {
    const team = join(root, 'team-config');
    launchEnvironment.mockResolvedValue({ CLAUDE_CONFIG_DIR: team });
    expect(
      await Promise.all([
        locator.find(worktree, SESSION),
        locator.find(worktree, SESSION),
      ]),
    ).toEqual([null, null]);
    const path = await save(team);
    expect(await locator.find(worktree, SESSION)).toBe(path);
    expect(launchEnvironment).toHaveBeenCalledTimes(1);
    expect(remembered).toEqual([team]);
  });

  it('prefers the copy Claude would resume when several folders have one', async () => {
    const second = join(root, '.claude-account-2');
    const paths = { home: await save(home), second: await save(second) };
    expect(await locator.find(worktree, SESSION)).toBe(paths.home);
    launchEnvironment.mockResolvedValue({ CLAUDE_CONFIG_DIR: second });
    const launch = await locator.launchTarget(worktree);
    expect(launch).toEqual({
      configDirectory: second,
      projectDirectory: dirname(paths.second),
    });
    expect(await locator.find(worktree, SESSION)).toBe(paths.second);
    expect(transcriptConfigDirectory(paths.second)).toBe(second);
  });

  it('finds a transcript under an unexpected project name, among many projects', async () => {
    await Promise.all(
      Array.from({ length: 80 }, (_, index) =>
        mkdir(join(home, 'projects', `project-${index}`), { recursive: true }),
      ),
    );
    const path = await save(home, 'zz-renamed-repository');
    expect(await locator.find(worktree, SESSION)).toBe(path);
    // The checkout can be gone by the time its history is opened.
    await rm(worktree, { recursive: true });
    expect(await locator.find(worktree, SESSION)).toBe(path);
  });

  it('notices a transcript at its expected path right after a miss', async () => {
    expect(await locator.find(worktree, SESSION)).toBeNull();
    const path = await save(home);
    expect(await locator.find(worktree, SESSION)).toBe(path);
  });

  it('rejects session IDs that are not file names', async () => {
    await writeFile(join(root, 'secret.jsonl'), '{}');
    expect(await locator.find(worktree, '../../../secret')).toBeNull();
    expect(launchEnvironment).not.toHaveBeenCalled();
  });
});
