import { access, mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import type { BrowserContext } from 'patchright-core';
import { browserFontsAvailable } from './host-check.js';
import { runHostStep } from './host-command.js';
import { managedBrowserExecutable, playwrightInstaller } from './install.js';
import { browserLaunchOptions } from './launch.js';
import { provisionLinuxBrowserHost } from './linux-setup.js';
import { setUpFor, setupCommand } from './setup-command.js';
import { BrowserStartError, diagnoseBrowserStartFailure } from './start-error.js';

const USAGE = `Usage: node main.cjs setup --data <folder> [--check | --system]
Download the browser as the user who runs Elevenex, and check that it draws a page.
--check   Only check.
--system  As an administrator of a Linux machine: install missing libraries, fonts
          and an AppArmor policy for this one browser. Never starts it.`;

interface Orders { readonly data: string; readonly check: boolean; readonly system: boolean }

export function readOrders(args: readonly string[]): Orders | undefined {
  let data: string | undefined;
  const flags = new Set<string>();
  for (let index = 0; index < args.length; index++) {
    const arg = args[index]!;
    if (arg === '--help') return undefined;
    if (arg === '--data') {
      data = args[++index];
      if (!data || !isAbsolute(data) || /\p{Cc}/u.test(data)) throw new Error('--data needs an absolute folder.');
    } else if (arg === '--check' || arg === '--system') flags.add(arg);
    else throw new Error(`Unknown option: ${arg}`);
  }
  if (!data) throw new Error('--data is missing. It names the folder the message you followed mentioned.');
  if (flags.size > 1) throw new Error('Use --check or --system, not both.');
  return { data, check: flags.has('--check'), system: flags.has('--system') };
}

async function draws(executable: string, signal: AbortSignal): Promise<string> {
  const { chromium } = await import('patchright-core');
  const directory = await mkdtemp(join(tmpdir(), 'elevenex-browser-check-'));
  let context: BrowserContext | undefined;
  const abort = () => void context?.close().catch(() => undefined);
  signal.addEventListener('abort', abort, { once: true });
  try {
    context = await chromium.launchPersistentContext(join(directory, 'profile'), { ...browserLaunchOptions(), executablePath: executable })
      .catch(async (error: unknown) => { throw await diagnoseBrowserStartFailure(error, executable, signal); });
    signal.throwIfAborted();
    const page = context.pages()[0] ?? (await context.newPage());
    await page.setContent('<!doctype html><p>Elevenex</p>', { timeout: 5000 });
    await page.screenshot({ timeout: 5000 });
    return context.browser()?.version() ?? 'of an unknown version';
  } finally {
    signal.removeEventListener('abort', abort);
    await context?.close().catch(() => undefined);
    await rm(directory, { recursive: true, force: true });
  }
}

/** What the message of a browser that cannot start tells people to run. */
export async function setUp(args: readonly string[], signal: AbortSignal): Promise<void> {
  const orders = readOrders(args);
  if (!orders) { console.log(USAGE); return; }
  setUpFor(orders.data);
  const { chromium } = await import('patchright-core');
  const folder = join(orders.data, 'chromium');
  const executable = managedBrowserExecutable(folder, chromium.executablePath());
  if (orders.system) {
    await provisionLinuxBrowserHost(executable, signal);
    console.log('Done. Now check it as the user who runs Elevenex:\n' + setupCommand(false, orders.data) + ' --check');
    return;
  }
  if (process.platform === 'linux' && process.getuid?.() === 0) throw new BrowserStartError('root');
  if (!await access(executable).then(() => true, () => false)) {
    if (orders.check) throw new Error('The browser is not installed. Run this again without --check.');
    await mkdir(folder, { recursive: true, mode: 0o700 });
    await runHostStep(process.execPath, [playwrightInstaller(), 'install', '--no-shell', 'chromium'], signal,
      { ...process.env, PLAYWRIGHT_BROWSERS_PATH: folder });
  }
  try {
    const version = await draws(executable, signal);
    if (process.platform === 'linux' && !(await browserFontsAvailable(signal))) throw new BrowserStartError('fonts');
    console.log(`Chromium ${version} works on this machine.`);
  } catch (error) {
    if (error instanceof BrowserStartError && ['dependencies', 'fonts', 'apparmor'].includes(error.reason))
      throw new Error(error.message + '\nAn administrator can repair this with:\n' + setupCommand(true, orders.data), { cause: error });
    throw error;
  }
}
