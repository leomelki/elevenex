import { execFile } from 'node:child_process';
import { access, readFile, writeFile } from 'node:fs/promises';
import { arch, platform } from 'node:os';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import type { BrowserContext, BrowserType } from 'patchright-core';
import type { Settings } from '../settings.js';
import { BrowserStartError, browserStartError } from './start-error.js';

const run = promisify(execFile);
type Options = NonNullable<Parameters<BrowserType['launchPersistentContext']>[1]>;
export type Target = { executablePath: string } | { channel: 'chrome' | 'msedge' };

/**
 * Starts Chromium on any Linux, without an administrator.
 *
 * It uses the libraries of the machine if it can, which get their security updates
 * there, else all of ours, down to the C library, and never some of each.
 *
 * It uses its own sandbox if it may. If not, the engine confines the process that
 * all pages come from before it starts, see `helper.rs`. Pages are never left without
 * either: we look at them, and rather have no browser.
 */
export class Linux {
  private readonly libraries = new Map<string, Promise<boolean>>();
  private confined = false;

  constructor(private readonly settings: Settings) {}

  /** `managed` is a Chromium of ours, which we may change. */
  async start(target: Target, managed: boolean, options: Options, launch: (options: Options) => Promise<BrowserContext>): Promise<BrowserContext> {
    const { helper, runtime } = this.settings;
    const libraries = managed && 'executablePath' in target && runtime && await this.needsLibraries(target.executablePath) ? join(runtime, 'lib') : undefined;
    const env = { ...process.env, ...(runtime ? { FONTCONFIG_FILE: join(runtime, 'fonts.conf') } : {}) } as Record<string, string>;
    const all = { ...options, ...target, env: libraries ? { ...env, LD_LIBRARY_PATH: libraries } : env };
    if (!this.confined) {
      try {
        if (process.getuid?.() !== 0) return await launch(all);
        // Chromium does not run its sandbox for root.
        if (helper && 'executablePath' in target) return await launch({ ...all, env, executablePath: await this.asPerson(helper, target.executablePath, libraries) });
      } catch (error) {
        if (!helper || browserStartError(error).reason !== 'sandbox') throw error;
      }
      if (!helper) throw new BrowserStartError('sandbox');
    }
    // Chromium splits this at spaces.
    if (/[\s"']/.test(helper!)) throw new BrowserStartError('sandbox');
    const context = await launch({ ...all, chromiumSandbox: false, args: [...(options.args ?? []), `--zygote-cmd-prefix=${helper} browser-helper page`] });
    if (await this.isConfined(context).catch(() => false)) { this.confined = true; return context; }
    await context.close().catch(() => undefined);
    throw new BrowserStartError('sandbox');
  }

  private needsLibraries(executable: string): Promise<boolean> {
    let needs = this.libraries.get(executable);
    if (!needs) {
      needs = this.prepare(executable);
      this.libraries.set(executable, needs);
      needs.catch(() => this.libraries.delete(executable));
    }
    return needs;
  }

  private async prepare(executable: string): Promise<boolean> {
    const libraries = join(this.settings.runtime!, 'lib');
    const works = (env = process.env) => run(executable, ['--version'], { env, timeout: 20_000 }).then(() => true, () => false);
    if (await works()) return false;
    const own = { ...process.env, LD_LIBRARY_PATH: libraries };
    // It may be from the last time.
    if (await works(own)) return true;
    const loader = join(libraries, arch() === 'arm64' ? 'ld-linux-aarch64.so.1' : 'ld-linux-x86-64.so.2');
    for (const program of [executable, join(dirname(executable), 'chrome_crashpad_handler')])
      if (this.settings.helper) await run(this.settings.helper, ['browser-helper', 'loader', program, loader]).catch(() => undefined);
    if (await works(own)) return true;
    throw new BrowserStartError('incompatible');
  }

  /** Playwright starts one program, and cannot be told what comes before it. The shell
   * is one of this machine and would not run with our libraries. */
  private async asPerson(helper: string, executable: string, libraries?: string): Promise<string> {
    const script = join(this.settings.data, 'chromium', 'as-person'), quote = (text: string) => `'${text.replaceAll("'", "'\\''")}'`;
    await writeFile(script, `#!/bin/sh\n${libraries ? `LD_LIBRARY_PATH=${quote(libraries)} ` : ''}exec ${quote(helper)} browser-helper person ${quote(executable)} "$@"\n`, { mode: 0o755 });
    return script;
  }

  private async isConfined(context: BrowserContext): Promise<boolean> {
    const session = await context.browser()!.newBrowserCDPSession();
    const { processInfo } = await session.send('SystemInfo.getProcessInfo');
    await session.detach();
    const pages = processInfo.filter(({ type }) => type === 'renderer');
    const status = await Promise.all(pages.map(({ id }) => readFile(`/proc/${id}/status`, 'utf8')));
    return status.length > 0 && status.every(text => /^NoNewPrivs:\s*1$/m.test(text) && /^Seccomp:\s*2$/m.test(text));
  }
}

/** Before Playwright is loaded: it has builds for few distributions, and with our
 * libraries one of them runs on all. */
export async function prepareLinux(runtime: string | undefined): Promise<NodeJS.ProcessEnv> {
  if (platform() !== 'linux' || !runtime) return {};
  process.env['PLAYWRIGHT_HOST_PLATFORM_OVERRIDE'] = `ubuntu24.04-${arch()}`;
  // Ours, if we run on them ourselves. Programs of this machine must not get them.
  const libraries = join(runtime, 'lib'), own = process.env['LD_LIBRARY_PATH'] === libraries;
  if (own) delete process.env['LD_LIBRARY_PATH'];
  await access(libraries);
  return own ? { LD_LIBRARY_PATH: libraries } : {};
}
