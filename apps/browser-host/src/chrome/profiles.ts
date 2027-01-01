import type { BrowserContext, BrowserContextOptions, Page } from 'patchright-core';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import type { Settings } from '../settings.js';
import { installDownloadPolicy } from './download-policy.js';
import { installBrowser } from './install.js';
import { browserLaunchOptions, launchBrowser } from './launch.js';
import { Linux, prepareLinux } from './linux.js';
import { browserStartError } from './start-error.js';
import { UserAgents } from './user-agent.js';
import type { WebAuthnRelay } from './webauthn.js';
import { prepareWebAuthnExtension } from './webauthn-extension.js';

/** Playwright can be told to write everything it sends to stderr, which we keep. */
export function logsPages(environment: NodeJS.ProcessEnv): boolean {
  if (environment['PWDEBUG'] && environment['PWDEBUG'] !== '0') return true;
  return (environment['DEBUG'] ?? '').split(/[,\s]+/).some(pattern => pattern === '*' || pattern.startsWith('pw:'));
}

/** Starts Chromium with the profile of a task and cleans up after it. */
export class BrowserProfiles {
  private readonly windowAnchors = new WeakSet<Page>();
  private readonly pending = new Set<Promise<BrowserContext>>();
  private readonly contexts = new Set<BrowserContext>();
  private readonly cleanup = new Set<Promise<void>>();
  private readonly lifetime = new AbortController();
  private installation?: Promise<void>;
  private extension?: Promise<string>;
  private readonly userAgents: UserAgents;
  private readonly program: string;
  private readonly downloads: string;
  private readonly linux?: Linux;
  private readonly environment: Promise<NodeJS.ProcessEnv>;

  constructor(private readonly settings: Settings) {
    this.program = join(settings.data, 'chromium');
    this.downloads = join(settings.data, 'downloads');
    this.userAgents = new UserAgents(this.program);
    if (process.platform === 'linux') this.linux = new Linux(settings);
    this.environment = prepareLinux(settings.runtime);
    this.environment.catch(() => undefined);
  }

  /** What an earlier host that was killed left behind. */
  async tidy(): Promise<void> {
    await rm(this.downloads, { recursive: true, force: true }).catch(() => undefined);
  }
  folder(task: number): string {
    return join(this.settings.data, 'tasks', String(task));
  }
  /** A closed task may be opened again, with its cookies. What Chromium can make
   * or load again does not wait for that. */
  async forgetCaches(task: number): Promise<void> {
    const profile = join(this.folder(task), 'profile');
    const caches = ['ShaderCache', 'GrShaderCache', 'GraphiteDawnCache', 'component_crx_cache', 'extensions_crx_cache',
      ...['Cache', 'Code Cache', 'GPUCache', 'DawnGraphiteCache', 'DawnWebGPUCache'].map(name => 'Default/' + name)];
    await Promise.all(caches.map(name => rm(join(profile, name), { recursive: true, force: true, maxRetries: 3 }).catch(() => undefined)));
  }
  isWindowAnchor(page: Page): boolean { return this.windowAnchors.has(page) && !page.isClosed(); }
  isApplicationPort(port: number): boolean { return this.settings.ownPorts.includes(port); }

  async acquire(task: number, options: BrowserContextOptions, relay?: WebAuthnRelay, taskSignal?: AbortSignal): Promise<BrowserContext> {
    this.lifetime.signal.throwIfAborted();
    if (logsPages(process.env))
      throw new Error('The browser is unavailable while DEBUG or PWDEBUG makes Playwright log pages.');
    const signal = taskSignal ? AbortSignal.any([this.lifetime.signal, taskSignal]) : this.lifetime.signal;
    const opening = this.launch(task, options, signal, relay).catch((error: unknown) => {
      signal.throwIfAborted();
      const failure = browserStartError(error);
      console.error(`Chromium did not start: ${failure.reason}. ${failure.message}`);
      throw failure;
    });
    this.pending.add(opening);
    try { return await opening; } finally { this.pending.delete(opening); }
  }

  private async launch(task: number, contextOptions: BrowserContextOptions, signal: AbortSignal, relay?: WebAuthnRelay): Promise<BrowserContext> {
    await this.environment;
    const profile = join(this.folder(task), 'profile');
    for (const folder of [this.program, profile, this.downloads]) await mkdir(folder, { recursive: true, mode: 0o700 });
    const downloadsPath = await mkdtemp(join(this.downloads, 'task-'));
    const forget = () => rm(downloadsPath, { recursive: true, force: true, maxRetries: 3 }).catch(() => undefined);
    let context: BrowserContext;
    try {
      const extension = relay && await this.relay();
      context = await launchBrowser(this.program, profile, { downloadsPath, ...contextOptions, ...browserLaunchOptions() },
        () => this.install(), signal, this.userAgents, this.linux,
        relay && extension ? candidate => relay.start(candidate, extension) : undefined);
    } catch (error) {
      await forget();
      throw error;
    }
    this.contexts.add(context);
    context.once('close', () => {
      this.contexts.delete(context);
      const operation: Promise<void> = forget().finally(() => this.cleanup.delete(operation));
      this.cleanup.add(operation);
    });
    try {
      signal.throwIfAborted();
      if (contextOptions.acceptDownloads) await installDownloadPolicy(context, downloadsPath);
      const initial = context.pages();
      // macOS closes the application's only window with its last page, and a new
      // page would open in one without focus. Keep one empty tab there.
      const anchor = process.platform === 'darwin'
        ? (initial.find(page => page.url() === 'about:blank') ?? (await context.newPage()))
        : undefined;
      if (anchor) this.windowAnchors.add(anchor);
      await Promise.all(initial.filter(page => page !== anchor).map(page => page.close()));
      return context;
    } catch (error) {
      await context.close().catch(() => undefined);
      throw error;
    }
  }

  /** The folder of the extension that hands passkey requests to people. */
  private relay(): Promise<string> {
    return this.extension ??= prepareWebAuthnExtension(this.settings.data).catch((error: unknown) => {
      this.extension = undefined;
      throw error;
    });
  }

  private install(): Promise<void> {
    return this.installation ??= this.environment
      .then(environment => installBrowser(this.program, this.lifetime.signal, environment))
      .finally(() => { this.installation = undefined; });
  }

  async close(): Promise<void> {
    this.lifetime.abort(new Error('The browser host is closing'));
    await Promise.allSettled(this.pending);
    await Promise.allSettled([...this.contexts].map(context => context.close()));
    await Promise.all(this.cleanup);
  }
}
