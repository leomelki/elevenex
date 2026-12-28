import { jest, describe, it, expect, beforeEach, afterEach, beforeAll, afterAll } from './jest.js';
import { chromium, type BrowserContext } from 'patchright-core';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import {
  browserLaunchOptions,
  launchBrowser,
} from '../src/chrome/launch.js';
import { browserStartError } from '../src/chrome/start-error.js';
import {
  chromeUserAgent,
  UserAgents,
  userAgentArgs,
} from '../src/chrome/user-agent.js';

// Edge is tried as well where it always is.
const installed = process.platform === 'win32' ? 2 : 1;

describe('Browser host startup and recovery', () => {
  let root: string, configured: string, managed: string;
  const launch = jest.spyOn(chromium, 'launchPersistentContext');
  const executable = jest.spyOn(chromium, 'executablePath');
  const userId = process.getuid ? jest.spyOn(process, 'getuid') : undefined;
  const install = jest.fn<Promise<void>, []>();
  let version: string | undefined;
  let userAgents: UserAgents;
  const close = jest.fn<Promise<void>, []>();
  // The launcher reads only the started version; page setup belongs to the pool.
  const context = {
    browser: () => (version ? { version: () => version } : null),
    close,
  } as unknown as BrowserContext;
  const options = {
    headless: true,
    chromiumSandbox: true,
    proxy: { server: 'http://private-proxy:1234' },
  };
  const identified = (major = 149) => ({
    ...options,
    args: userAgentArgs(major),
  });
  const run = (signal = new AbortController().signal, attach?: (context: BrowserContext) => Promise<void>) =>
    launchBrowser(
      join(root, 'app'),
      join(root, 'profile'),
      options,
      install,
      signal,
      userAgents, undefined, attach,
    );
  const provision = async (path: string) => {
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, 'fixture');
  };
  beforeEach(async () => {
    userId?.mockReturnValue(1000);
    root = await mkdtemp(join(tmpdir(), 'browser-launch-'));
    configured = join(
      root,
      'configured',
      'chromium-1228',
      'chrome-linux',
      'chrome',
    );
    managed = join(root, 'app', 'chromium-1228', 'chrome-linux', 'chrome');
    executable.mockReturnValue(configured);
    launch
      .mockReset()
      .mockRejectedValue(new Error('Chrome distribution is not found'));
    install.mockReset().mockResolvedValue();
    close.mockReset().mockResolvedValue();
    version = '149.0.7827.55';
    userAgents = new UserAgents(join(root, 'versions'), () => Promise.resolve(149));
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true, maxRetries: 10 });
  });
  afterAll(() => {
    launch.mockRestore();
    executable.mockRestore();
    userId?.mockRestore();
  });

  it('uses provisioned app Chromium without downloading or changing the sandbox/proxy', async () => {
    await provision(managed);
    launch.mockResolvedValue(context);
    expect(await run()).toBe(context);
    expect(install).not.toHaveBeenCalled();
    expect(launch).toHaveBeenCalledTimes(1);
    expect(launch).toHaveBeenCalledWith(join(root, 'profile'), {
      ...identified(),
      executablePath: managed,
    });
    expect(close).not.toHaveBeenCalled();
  });
  it('uses the configured Playwright cache on an offline host without installing', async () => {
    await provision(configured);
    launch.mockResolvedValue(context);
    expect(await run()).toBe(context);
    expect(install).not.toHaveBeenCalled();
    expect(launch).toHaveBeenCalledWith(join(root, 'profile'), {
      ...identified(),
      executablePath: configured,
    });
  });
  it('closes browsers that cannot forward WebAuthn before trying the next candidate', async () => {
    await provision(configured);
    launch.mockResolvedValue(context);
    const attach = jest.fn<Promise<void>, [BrowserContext]>()
      .mockRejectedValueOnce(new Error('Extensions disabled'))
      .mockImplementationOnce(async () => { expect(close).toHaveBeenCalledTimes(1); });
    expect(await run(undefined, attach)).toBe(context);
    expect(attach).toHaveBeenCalledTimes(2);
    expect(install).not.toHaveBeenCalled();
  });
  it('never serves pages from a host browser without the required viewer relay', async () => {
    await provision(managed);
    launch.mockResolvedValue(context);
    await expect(run(undefined, async () => { throw new Error('Rejected'); })).rejects.toMatchObject({ reason: 'forwarding' });
    expect(close).toHaveBeenCalledTimes(1 + installed);
    expect(install).not.toHaveBeenCalled();
  });
  it('stops trying other browsers when the task closes during relay attachment', async () => {
    const controller = new AbortController();
    launch.mockResolvedValue(context);
    await expect(run(controller.signal, async () => {
      controller.abort(new Error('Task closed'));
      throw new Error('Rejected');
    })).rejects.toThrow('Task closed');
    expect(close).toHaveBeenCalledTimes(1);
    expect(launch).toHaveBeenCalledTimes(1);
    expect(install).not.toHaveBeenCalled();
  });
  it('retains the installed Chrome fallback without downloading', async () => {
    launch.mockResolvedValue(context);
    expect(await run()).toBe(context);
    expect(launch).toHaveBeenCalledWith(join(root, 'profile'), {
      ...identified(),
      channel: 'chrome',
    });
    expect(install).not.toHaveBeenCalled();
  });
  if (process.platform === 'win32') it('starts Edge under its own name when there is no Chrome', async () => {
    launch.mockRejectedValueOnce(new Error('no Chrome')).mockResolvedValue(context);
    expect(await run()).toBe(context);
    const [agent] = userAgentArgs(149);
    expect(launch).toHaveBeenLastCalledWith(join(root, 'profile'), { ...options, args: [agent + ' Edg/149.0.0.0'], channel: 'msedge' });
  });
  it('relaunches an installed Chrome once with its own version and remembers it', async () => {
    version = '151.0.7900.12';
    launch.mockResolvedValue(context);
    expect(await run()).toBe(context);
    expect(launch.mock.calls.map((call) => call[1])).toEqual([
      { ...identified(149), channel: 'chrome' },
      { ...identified(151), channel: 'chrome' },
    ]);
    expect(close).toHaveBeenCalledTimes(1);
    launch.mockClear();
    expect(await run()).toBe(context);
    expect(launch.mock.calls.map((call) => call[1])).toEqual([
      { ...identified(151), channel: 'chrome' },
    ]);
  });
  it('identifies the browser from the started version when no pinned build is known', async () => {
    userAgents = new UserAgents(join(root, 'versions'), () => Promise.resolve(undefined));
    await provision(managed);
    launch.mockResolvedValue(context);
    expect(await run()).toBe(context);
    expect(launch.mock.calls.map((call) => call[1])).toEqual([
      { ...options, args: [], executablePath: managed },
      { ...identified(149), executablePath: managed },
    ]);
  });
  it.each([
    [
      'error while loading shared libraries: libatk-1.0.so.0: cannot open shared object file',
      'dependencies',
    ],
    ['Host system is missing dependencies to run browsers', 'dependencies'],
    ['Library not loaded: @rpath/libExample.dylib', 'dependencies'],
    ['No usable sandbox!', 'sandbox'],
    ['Running as root without --no-sandbox is not supported', 'sandbox'],
    ['Failed to move to new namespace: Operation not permitted', 'sandbox'],
    ["libc.so.6: version `GLIBC_2.38' not found", 'incompatible'],
    ['spawn chrome ENOEXEC: Exec format error', 'incompatible'],
    ['spawn chrome EACCES', 'permissions'],
    [
      'Failed to create a ProcessSingleton for your profile directory',
      'profile',
    ],
  ])(
    'does not reinstall an existing browser for host failure: %s',
    async (message, reason) => {
      await provision(managed);
      launch.mockRejectedValueOnce(
        new Error(message + '\nsecret-proxy-credentials'),
      );
      await expect(run()).rejects.toMatchObject({ reason });
      expect(install).not.toHaveBeenCalled();
      expect(launch).toHaveBeenCalledTimes(1 + installed);
      const error = browserStartError(
        new Error(message + '\nsecret-proxy-credentials'),
      );
      expect(error.message).not.toContain('secret-proxy-credentials');
    },
  );
  it('installs a missing distribution once and classifies the subsequent native launch failure', async () => {
    for (let index = 0; index < installed; index++)
      launch.mockRejectedValueOnce(new Error('Chrome distribution is not found'));
    launch.mockRejectedValueOnce(
        new Error('error while loading shared libraries: libgbm.so.1'),
      );
    await expect(run()).rejects.toMatchObject({ reason: 'dependencies' });
    expect(install).toHaveBeenCalledTimes(1);
    expect(launch).toHaveBeenLastCalledWith(join(root, 'profile'), {
      ...identified(),
      executablePath: managed,
    });
  });
  it('does not retain failed startup state after the host is repaired', async () => {
    await provision(managed);
    launch.mockRejectedValueOnce(
      new Error('error while loading shared libraries: libatk-1.0.so.0'),
    );
    await expect(run()).rejects.toMatchObject({ reason: 'dependencies' });
    launch.mockResolvedValue(context);
    expect(await run()).toBe(context);
    expect(install).not.toHaveBeenCalled();
  });
  it('reports a failed download without leaking installer output', async () => {
    install.mockRejectedValue(new Error('proxy-url-with-password'));
    await expect(run()).rejects.toMatchObject({ reason: 'download' });
    await expect(run()).rejects.not.toThrow('proxy-url-with-password');
  });
  it('does not launch after shutdown interrupts installation', async () => {
    const controller = new AbortController();
    install.mockImplementation(() => {
      controller.abort();
      return Promise.resolve();
    });
    await expect(run(controller.signal)).rejects.toThrow();
    expect(launch).toHaveBeenCalledTimes(installed);
  });
  it('presents an ordinary Chrome identity without changing the sandbox', () => {
    const launchOptions = browserLaunchOptions();
    expect(launchOptions).toMatchObject({
      headless: true,
      chromiumSandbox: true,
    });
    expect(launchOptions.args).toContain(
      '--disable-blink-features=AutomationControlled',
    );
    expect(launchOptions.ignoreDefaultArgs).toContain('--hide-scrollbars');
    expect(launchOptions.args).not.toContain('--no-sandbox');
    const features = launchOptions.args?.filter((arg) =>
      arg.startsWith('--disable-features='),
    );
    expect(features).toHaveLength(1);
    expect(features?.[0]).not.toMatch(
      /ThirdPartyStoragePartitioning|HttpsUpgrades|MediaRouter\b/,
    );
    // Navigation waits never see a load event after a back-forward cache restore.
    expect(launchOptions.args).toContain('--disable-back-forward-cache');
  });
  it.each([
    ['darwin', 'Macintosh; Intel Mac OS X 10_15_7'],
    ['linux', 'X11; Linux x86_64'],
    ['win32', 'Windows NT 10.0; Win64; x64'],
  ] as const)(
    'uses Chrome reduced User-Agent tokens on %s',
    (platform, token) => {
      expect(chromeUserAgent(149, platform)).toBe(
        `Mozilla/5.0 (${token}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/149.0.0.0 Safari/537.36`,
      );
      expect(chromeUserAgent(149, 'freebsd')).toBeUndefined();
    },
  );
  it('withholds unclassified private native output', () => {
    expect(
      browserStartError(new Error('secret-page-output')).message,
    ).not.toContain('secret-page-output');
  });
});
