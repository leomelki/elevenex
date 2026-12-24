import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { execFile } from 'node:child_process';
import { piAgentDirectory } from './pi-agent-directory.js';
import { PiAuthService } from './pi-auth.service.js';

jest.mock('node:os', () => ({
  ...jest.requireActual<typeof import('node:os')>('node:os'),
  homedir: jest.fn(
    jest.requireActual<typeof import('node:os')>('node:os').homedir,
  ),
}));
jest.mock('child_process', () => ({
  ...jest.requireActual<typeof import('child_process')>('child_process'),
  execFile: jest.fn(),
}));

const configured = process.env.PI_CODING_AGENT_DIR;

describe('Pi agent directory', () => {
  let home: string;
  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), 'pi-home-'));
    jest.mocked(homedir).mockReturnValue(home);
    jest.mocked(execFile).mockImplementation(((...args: unknown[]) => {
      (args.at(-1) as (error: Error) => void)(new Error('ENOENT'));
    }) as never);
  });
  afterEach(async () => {
    if (configured === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = configured;
    await rm(home, { recursive: true, force: true });
  });

  it('resolves the same folder as Pi', () => {
    const directory = (value?: string) =>
      piAgentDirectory({ PI_CODING_AGENT_DIR: value });
    expect(directory()).toBe(join(home, '.pi', 'agent'));
    expect(directory('')).toBe(join(home, '.pi', 'agent'));
    expect(directory('~/pi-work')).toBe(join(home, 'pi-work'));
    expect(directory('~other/pi')).toBe(resolve('~other/pi'));
  });

  it('saves and reads credentials where Pi looks for them', async () => {
    const work = join(home, 'pi-work');
    const service = new PiAuthService();
    // The login shell can add the variable after the service was created.
    process.env.PI_CODING_AGENT_DIR = work;
    await service.startLogin({
      mode: 'api_key',
      apiKeyProvider: 'anthropic',
      apiKey: 'test-key',
    });
    expect(JSON.parse(await readFile(join(work, 'auth.json'), 'utf8'))).toEqual(
      { anthropic: { type: 'api_key', key: 'test-key' } },
    );
    expect(await service.getStatus()).toMatchObject({
      authMethod: 'api_key',
      authPath: join(work, 'auth.json'),
    });
    await expect(stat(join(home, '.pi'))).rejects.toThrow('ENOENT');
  });
});
