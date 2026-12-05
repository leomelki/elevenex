import { WindowsTerminalPath } from './windows-terminal-path.js';
import { applyTerminalProfileEnvironment } from './terminal-launch.js';

describe('Windows terminal environment', () => {
  it('coalesces overlapping reads and observes a later install on the next launch', async () => {
    const read = jest
      .fn()
      .mockResolvedValueOnce(
        'c:/system/bin/;D:\\Machine Tools;d:\\machine tools;D:\\User Tools',
      )
      .mockResolvedValueOnce('D:\\Installed Later');
    const registered = new WindowsTerminalPath(read);
    const first = { Path: 'C:\\Launcher;C:\\System\\bin' };
    const second = { PATH: 'C:\\System\\bin' };
    await Promise.all([
      registered.supplement(first),
      registered.supplement(second),
    ]);
    expect(read).toHaveBeenCalledTimes(1);
    expect(first.Path).toBe(
      'C:\\Launcher;C:\\System\\bin;D:\\Machine Tools;D:\\User Tools',
    );
    expect(second.PATH).toBe(
      'C:\\System\\bin;D:\\Machine Tools;D:\\User Tools',
    );

    await registered.supplement(first);
    expect(first.Path).toMatch(/;D:\\Installed Later$/);
    expect(read).toHaveBeenCalledTimes(2);
  });

  it('keeps the inherited Path if the registry query fails', async () => {
    const registered = new WindowsTerminalPath(
      jest.fn().mockRejectedValue(new Error('unavailable')),
    );
    const env = { Path: 'C:\\Launcher' };
    await registered.supplement(env);
    expect(env.Path).toBe('C:\\Launcher');
  });

  it('applies profile overrides and removals irrespective of Windows variable casing', () => {
    const env = {
      PATH: 'C:\\Inherited',
      UserSetting: 'old',
      Optional: 'remove',
      Elevenex_Code_Access: 'private',
      ELEVENEX_DESKTOP_SOCKET: 'private',
    };
    applyTerminalProfileEnvironment(
      env,
      { Path: 'D:\\Profile', USERSETTING: 'new', OPTIONAL: null },
      true,
    );
    expect(env).toEqual({ Path: 'D:\\Profile', USERSETTING: 'new' });
  });

  it('keeps distinct POSIX variable names case-sensitive', () => {
    const env = { PATH: '/usr/bin', Path: 'other' };
    applyTerminalProfileEnvironment(env, { PATH: null }, false);
    expect(env).toEqual({ Path: 'other' });
  });
});
