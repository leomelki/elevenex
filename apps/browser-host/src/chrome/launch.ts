import type { BrowserContext, BrowserType } from 'patchright-core';
import { access } from 'node:fs/promises';
import { managedBrowserExecutable } from './install.js';
import {
  browserStartError,
  BrowserStartError,
} from './start-error.js';
import type { Linux, Target } from './linux.js';
import {
  chromeMajorVersion,
  type UserAgents,
  userAgentArgs,
} from './user-agent.js';

type LaunchOptions = NonNullable<Parameters<BrowserType['launchPersistentContext']>[1]>;

/** Start one target with the User-Agent of its real version. A mismatch can only
 * come from an installed Chrome; it is corrected before any site is opened. */
async function launchTarget(
  profile: string,
  options: LaunchOptions,
  target: Target,
  userAgents: UserAgents,
  signal: AbortSignal,
  linux: Linux | undefined,
  managed = false,
): Promise<BrowserContext> {
  const key =
    'executablePath' in target
      ? target.executablePath
      : 'channel:' + target.channel;
  const { chromium } = await import('patchright-core');
  const launch = (major: number | undefined) => {
    const all = { ...options, ...target, args: [...(options.args ?? []), ...userAgentArgs(major, 'channel' in target && target.channel === 'msedge')] };
    const start = (ready: LaunchOptions) => chromium.launchPersistentContext(profile, ready);
    return linux ? linux.start(target, managed, all, start) : start(all);
  };
  const expected = await userAgents.expected(key);
  const context = await launch(expected);
  const actual = chromeMajorVersion(context.browser()?.version());
  if (actual === undefined || actual === expected) return context;
  await userAgents.remember(key, actual);
  await context.close().catch(() => undefined);
  signal.throwIfAborted();
  return launch(actual);
}

/** Our own Chromium, else one of Playwright, else the browser of the machine, else
 * we download ours. A download does not help if ours is there and does not start. */
export async function launchBrowser(
  cache: string,
  profile: string,
  options: LaunchOptions,
  install: () => Promise<void>,
  signal: AbortSignal,
  userAgents: UserAgents,
  linux?: Linux,
  attachViewer?: (context: BrowserContext) => Promise<void>,
): Promise<BrowserContext> {
  // Seventy megabytes that nobody needs before there is a page to show.
  const configured = (await import('patchright-core')).chromium.executablePath();
  let managed: string;
  try {
    managed = managedBrowserExecutable(cache, configured);
  } catch {
    throw new BrowserStartError('incompatible');
  }
  const start = async (target: Target) => {
    signal.throwIfAborted();
    const context = await launchTarget(profile, options, target, userAgents, signal, linux, 'executablePath' in target && target.executablePath === managed);
    // Installed channels can start successfully but reject unpacked extensions.
    // Close before trying another candidate with the same persistent profile.
    if (attachViewer) {
      try { await attachViewer(context); }
      catch {
        await context.close().catch(() => undefined);
        throw new BrowserStartError('forwarding');
      }
    }
    return context;
  };
  const targets: Target[] = [];
  for (const executablePath of new Set([managed, configured])) if (await exists(executablePath)) targets.push({ executablePath });
  // Every Windows has Edge, which saves a download of 180 MB.
  targets.push({ channel: 'chrome' }, ...(process.platform === 'win32' ? [{ channel: 'msedge' as const }] : []));
  const failures: unknown[] = [];
  for (const target of targets) try { return await start(target); } catch (error) { signal.throwIfAborted(); failures.push(error); }
  if (await exists(managed)) throw browserStartError(failures[0]);
  signal.throwIfAborted();
  // Installs for several tasks at once are one.
  try {
    await install();
  } catch (error: unknown) {
    signal.throwIfAborted();
    throw error instanceof BrowserStartError ? error : new BrowserStartError('download');
  }
  return start({ executablePath: managed }).catch((error: unknown) => { signal.throwIfAborted(); throw browserStartError(error); });
}

async function exists(path: string): Promise<boolean> {
  try { await access(path); return true; } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return false;
    throw browserStartError(error);
  }
}

/**
 * Patchright keeps most of Playwright's test-oriented disabled features. Chromium
 * honors only the last `--disable-features` switch, so this list replaces the
 * driver's. It keeps what Playwright's request interception and page-close
 * handling rely on, `PaintHolding` for the screencast, and browser UI or
 * background services that have no headless surface. Third-party storage
 * partitioning, HTTPS-Upgrades and the Media Router (Presentation API) stay at
 * Chrome's defaults. Reconcile this list whenever the driver pin changes.
 */
const disabledChromiumFeatures = [
  'AvoidUnnecessaryBeforeUnloadCheckSync',
  'BlockOriginHeaderModificationOnRedirect',
  'AvoidCorsURLLoaderRestartOnRedirect',
  // Keeps the screencast from presenting the previous document after a commit.
  'PaintHolding',
  'DestroyProfileOnBrowserClose',
  'DialMediaRouteProvider',
  'GlobalMediaControls',
  'LensOverlay',
  'Translate',
  'AutoDeElevate',
  'OptimizationHints',
  'NetworkTimeServiceQuerying',
  'AimEnabled',
];

/** Shared by task startup and the disposable host verification. */
export function browserLaunchOptions(): LaunchOptions {
  return {
    headless: true,
    chromiumSandbox: true,
    handleSIGINT: false,
    handleSIGTERM: false,
    handleSIGHUP: false,
    timeout: 30000,
    // Sites can measure hidden scrollbars. People see and drag real scrollbars
    // in the stream, and layout matches the host's ordinary Chrome.
    ignoreDefaultArgs: ['--hide-scrollbars'],
    args: [
      // Installed Chrome no longer takes extensions as a switch. This allows them
      // over the debugging pipe, which only this program holds.
      '--enable-unsafe-extension-debugging',
      '--proxy-bypass-list=<-loopback>',
      '--force-webrtc-ip-handling-policy=disable_non_proxied_udp',
      // Every task has a profile. By default Chrome takes a share of the disk for each.
      '--disk-cache-size=67108864',
      // Patchright also adds this; it is the task browser's own requirement.
      // Headless and the private CDP pipe otherwise set navigator.webdriver.
      '--disable-blink-features=AutomationControlled',
      '--disable-features=' + disabledChromiumFeatures.join(','),
      // Patchright re-enables both. A back-forward cache restore fires no load
      // event, so Back/Forward navigation waits would time out. Headless has no
      // blocked-popup UI through which a person could allow a legitimate window.
      '--disable-back-forward-cache',
      '--disable-popup-blocking',
    ],
  };
}
