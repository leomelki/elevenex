import { execFile } from 'node:child_process';
import { appendFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import * as os from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import {
  buildAugmentedEnvAsync,
  clearBinaryPathCache,
  findBinary,
  findBinaryAsync,
  refreshLoginShellEnv,
} from './system-paths.js';

const describePosix = process.platform === 'win32' ? describe.skip : describe;

describePosix('real login-shell environment', () => {
  it('discovers a CLI from HOME with a stripped PATH and retains multiline and worktree exports', async () => {
    const directory = await mkdtemp(join(os.tmpdir(), 'elevenex shell env '));
    const home = join(directory, 'home');
    const workspace = join(directory, 'workspace');
    const mac = process.platform === 'darwin';
    const profile = join(home, mac ? '.zprofile' : '.bash_profile');
    const originalEnv = { ...process.env };
    const homeLookup = jest
      .spyOn(jest.requireActual<typeof os>('os'), 'homedir')
      .mockReturnValue(home);
    try {
      await mkdir(join(home, 'bin'), { recursive: true });
      await mkdir(workspace);
      await writeFile(
        profile,
        [
          "printf 'startup banner\\n'",
          'export PATH="$HOME/bin:$PATH"',
          'export ELEVENEX_CAPTURE_CWD="$PWD"',
          "export ELEVENEX_MULTILINE='first\nPATH=/wrong/bin\nlast=世界'",
          'export ELEVENEX_CAPTURE_VALUE=global ELEVENEX_REMOVED=global',
          'if [ -f .elevenex-env ]; then . ./.elevenex-env; fi',
        ].join('\n'),
      );
      await writeFile(
        join(home, mac ? '.zlogout' : '.bash_logout'),
        "printf 'logout banner\\n'\n",
      );
      await writeFile(
        join(workspace, '.elevenex-env'),
        'export ELEVENEX_CAPTURE_VALUE=project\nunset ELEVENEX_REMOVED\n',
      );
      const binary = join(home, 'bin', 'elevenex-fixture-cli');
      await writeFile(binary, '#!/bin/sh\nprintf fixture-ok\n', {
        mode: 0o755,
      });
      process.env.HOME = home;
      process.env.SHELL = mac ? '/bin/zsh' : '/bin/bash';
      if (mac) process.env.ZDOTDIR = home;
      process.env.PATH = '/usr/bin:/bin';
      clearBinaryPathCache();

      const global = await buildAugmentedEnvAsync();
      expect(global.ELEVENEX_CAPTURE_CWD).toBe(home);
      expect(global.ELEVENEX_MULTILINE).toBe(
        'first\nPATH=/wrong/bin\nlast=世界',
      );
      expect(global.PATH).not.toContain('/wrong/bin');
      expect(findBinary('elevenex-fixture-cli')).toBe(binary);
      const result = await promisify(execFile)(binary, [], {
        env: global,
        timeout: 5000,
      });
      expect(result.stdout).toBe('fixture-ok');

      const project = await buildAugmentedEnvAsync(process.env, workspace);
      expect(project.ELEVENEX_CAPTURE_CWD).toBe(workspace);
      expect(project.ELEVENEX_CAPTURE_VALUE).toBe('project');
      expect(project.ELEVENEX_REMOVED).toBeUndefined();
      expect(process.env.ELEVENEX_CAPTURE_VALUE).toBe('global');

      // Simulate an installer updating the login profile while the engine
      // already has a warm environment for this worktree.
      const newBin = join(home, 'new tools');
      await mkdir(newBin);
      await writeFile(
        join(newBin, 'elevenex-installed-cli'),
        '#!/bin/sh\nprintf installed\n',
        {
          mode: 0o755,
        },
      );
      await appendFile(profile, '\nexport PATH="$HOME/new tools:$PATH"\n');
      // An installer can move a CLI without deleting the old executable.
      // The next host capture must switch discovery to the preferred path.
      const replacement = join(newBin, 'elevenex-fixture-cli');
      await writeFile(replacement, '#!/bin/sh\nprintf updated\n', {
        mode: 0o755,
      });
      expect(await findBinaryAsync('elevenex-fixture-cli')).toBe(binary);
      await refreshLoginShellEnv(true);
      expect(await findBinaryAsync('elevenex-fixture-cli')).toBe(replacement);
      expect(
        (
          await promisify(execFile)('elevenex-fixture-cli', [], {
            env: await buildAugmentedEnvAsync(),
            timeout: 5000,
          })
        ).stdout,
      ).toBe('updated');
      const terminal = await buildAugmentedEnvAsync(process.env, workspace, {
        refreshWorktree: true,
      });
      expect(
        (
          await promisify(execFile)('elevenex-installed-cli', [], {
            cwd: workspace,
            env: terminal,
            timeout: 5000,
          })
        ).stdout,
      ).toBe('installed');
    } finally {
      homeLookup.mockRestore();
      for (const key of Object.keys(process.env)) {
        if (!(key in originalEnv)) delete process.env[key];
      }
      Object.assign(process.env, originalEnv);
      clearBinaryPathCache();
      await rm(directory, { recursive: true, force: true });
    }
  });
});
