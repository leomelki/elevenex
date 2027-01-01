import { randomUUID } from 'node:crypto';
import type {
  BrowserContext,
  Worker,
  Frame,
  Request,
} from 'patchright-core';
import { z } from 'zod';
import type {
  BrowserWebAuthnOptions,
  BrowserWebAuthnRequest,
  BrowserWebAuthnResult,
} from '@elevenex/shared';

const requests = z
  .array(
    z
      .object({
        requestId: z.number().int(),
        viewer: z.number().int().nonnegative(),
        operation: z.enum(['create', 'get']),
        optionsJson: z.string().max(65536),
      })
      .strict(),
  )
  .max(1);
const answer = z.object({ revision: z.number().int(), requests });
const denied: BrowserWebAuthnResult = {
  error: {
    name: 'NotAllowedError',
    message: 'Authentication was canceled or is unavailable.',
  },
};

/** Task-owned Chromium proxy. Only opaque handles enter state; no ceremony is
 * replayed after viewer loss, navigation, timeout or service-worker replacement. */
export class WebAuthnRelay {
  private worker?: Worker;
  private pending?: BrowserWebAuthnOptions & { requestId: number };
  private disposed = false;
  private enabled = false;
  private platform = false;
  private viewer = 0;
  private readonly consumed = new Set<number>();
  private following?: Promise<void>;
  private context?: BrowserContext;
  private stopWatching?: () => void;
  constructor(
    private readonly changed: () => void,
    private readonly presented: (origin: string) => boolean,
  ) {}
  get available(): boolean {
    return !!this.worker;
  }
  snapshot(): BrowserWebAuthnRequest | undefined {
    const item = this.pending;
    return item
      ? { id: item.id, origin: item.origin, operation: item.operation }
      : undefined;
  }
  async start(context: BrowserContext, extension: string): Promise<void> {
    if (this.disposed) throw new Error('Browser task closed');
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('WebAuthn attachment timed out')), 5000);
    });
    try {
      const worker = await Promise.race([this.attach(context, extension), timeout]);
      if (this.disposed) throw new Error('Browser task closed');
      this.context = context;
      this.worker = worker;
      this.consumed.clear();
      worker.once('close', () => this.lost(worker));
      await Promise.race([this.configure(this.enabled, this.platform), timeout]);
      if (this.worker !== worker || this.disposed) throw new Error('WebAuthn relay closed');
      this.changed();
      this.following = this.follow(worker).finally(() => { this.following = undefined; });
    } catch (error) {
      if (this.context === context && this.worker) this.lost(this.worker);
      throw error;
    } finally { clearTimeout(timer); }
  }
  private async attach(context: BrowserContext, extension: string): Promise<Worker> {
    await this.following;
    const cdp = await context.browser()!.newBrowserCDPSession();
    const { id } = await cdp.send('Extensions.loadUnpacked', { path: extension }).finally(() => cdp.detach().catch(() => undefined));
    const ours = (item: Worker) => item.url() === `chrome-extension://${id}/relay.js`;
    const worker = context.serviceWorkers().find(ours) ??
      await context.waitForEvent('serviceworker', { predicate: ours, timeout: 5000 });
    // The extension owns the attach promise. Await it once, without polling.
    if (await worker.evaluate('globalThis.elevenexWebAuthn?.ready') !== true)
      throw new Error('WebAuthn proxy unavailable');
    return worker;
  }
  private lost(worker: Worker): void {
    if (this.worker !== worker || this.disposed) return;
    this.worker = undefined;
    this.clear();
    const context = this.context;
    this.context = undefined;
    // Never let a task page silently switch to the server's authenticators.
    void context?.close().catch(() => undefined);
    this.changed();
  }
  // A ceremony can only belong to a frame already at its origin. Keep the
  // request and navigation listeners off the hot path of ordinary browsing.
  private watchOrigin(origin: string): () => void {
    const stops: Array<() => void> = [];
    for (const page of this.context?.pages() ?? []) {
      // Cross-origin ancestors are rejected before reaching the viewer.
      try { if (new URL(page.url()).origin !== origin) continue; } catch { continue; }
      const frames = new Set(page.frames().filter(frame => {
        try { return new URL(frame.url()).origin === origin; } catch { return false; }
      }));
      if (!frames.size) continue;
      const cancel = () => this.clear();
      const changed = (frame: Frame) => { if (frames.has(frame)) cancel(); };
      const navigation = (request: Request) => {
        if (request.isNavigationRequest() && request.frame() === page.mainFrame()) cancel();
      };
      page.on('request', navigation);
      page.on('framenavigated', changed);
      page.on('framedetached', changed);
      page.on('close', cancel);
      page.on('crash', cancel);
      stops.push(() => {
        page.off('request', navigation);
        page.off('framenavigated', changed);
        page.off('framedetached', changed);
        page.off('close', cancel);
        page.off('crash', cancel);
      });
    }
    return () => { for (const stop of stops) stop(); };
  }
  private takePending() {
    const pending = this.pending;
    this.pending = undefined;
    this.stopWatching?.();
    this.stopWatching = undefined;
    return pending;
  }
  async configure(enabled: boolean, platform: boolean): Promise<void> {
    this.enabled = enabled;
    this.platform = platform;
    if (!enabled) {
      // A worker notification may already be in flight when the next
      // desktop takes the viewer lease. Never offer it the previous request.
      this.viewer++;
      this.clear();
    }
    const worker = this.worker;
    if (worker) await worker.evaluate(
      `globalThis.elevenexWebAuthn.configure(${JSON.stringify({ enabled, platform, viewer: this.viewer })})`,
    ).catch(() => this.lost(worker));
  }
  clear(): void {
    const pending = this.takePending();
    if (pending) {
      void this.finish(pending.requestId, denied);
      this.changed();
    }
  }
  /** The page that asked may have been hidden since. */
  revalidate(): void {
    if (this.pending && !this.presented(this.pending.origin)) this.clear();
  }
  /** A worker and its pending calls belong to exactly one context. */
  private async follow(worker: Worker): Promise<void> {
    let revision = 0;
    while (!this.disposed && this.worker === worker) {
      try {
        const news = answer.parse(await worker.evaluate(`globalThis.elevenexWebAuthn.next(${revision})`));
        if (news.revision === revision) continue;
        revision = news.revision;
        if (!this.disposed && this.worker === worker) await this.receive(news.requests);
      } catch {
        this.lost(worker);
      }
    }
  }
  private async receive(items: z.infer<typeof requests>): Promise<void> {
    if (
      this.pending &&
      (!items.some((item) => item.requestId === this.pending?.requestId) ||
        !this.presented(this.pending.origin))
    )
      this.clear();
    for (const item of items) {
      if (item.viewer !== this.viewer || item.requestId === this.pending?.requestId) continue;
      if (this.consumed.has(item.requestId)) continue;
      this.consumed.add(item.requestId);
      if (this.consumed.size > 64) {
        const oldest = this.consumed.values().next();
        if (!oldest.done) this.consumed.delete(oldest.value);
      }
      try {
        const options = z
          .object({
            extensions: z.object({
              remoteDesktopClientOverride: z.object({
                origin: z.string().url().max(2048),
                sameOriginWithAncestors: z.literal(true),
              }),
            }),
          })
          .parse(JSON.parse(item.optionsJson));
        const origin = new URL(
          options.extensions.remoteDesktopClientOverride.origin,
        );
        const local =
          origin.hostname === 'localhost' ||
          origin.hostname.endsWith('.localhost') ||
          origin.hostname === '127.0.0.1' ||
          origin.hostname === '[::1]';
        if (
          (origin.protocol !== 'https:' &&
            !(origin.protocol === 'http:' && local)) ||
          origin.origin !==
            options.extensions.remoteDesktopClientOverride.origin ||
          !this.enabled ||
          !this.presented(origin.origin)
        )
          throw new Error('Unavailable origin');
        this.stopWatching = this.watchOrigin(origin.origin);
        this.pending = { ...item, id: randomUUID(), origin: origin.origin };
        this.changed();
      } catch {
        await this.finish(item.requestId, denied);
      }
    }
  }
  read(id: string): BrowserWebAuthnOptions {
    const item = this.pending;
    if (
      !item ||
      item.id !== id ||
      !this.enabled ||
      !this.presented(item.origin)
    )
      throw new Error('Authentication expired');
    return {
      id: item.id,
      origin: item.origin,
      operation: item.operation,
      optionsJson: item.optionsJson,
    };
  }
  async complete(id: string, result: BrowserWebAuthnResult): Promise<void> {
    this.read(id);
    // Consume before awaiting: uncertain completion is never retried.
    const item = this.takePending()!;
    this.changed();
    await this.finish(item.requestId, result);
  }
  private async finish(
    requestId: number,
    result: BrowserWebAuthnResult,
  ): Promise<void> {
    await this.worker
      ?.evaluate(
        `globalThis.elevenexWebAuthn.complete(${requestId}, ${JSON.stringify(result)})`,
      )
      .catch(() => undefined);
  }
  async destroy(): Promise<void> {
    this.disposed = true;
    this.context = undefined;
    this.enabled = false;
    this.clear();
    await this.worker
      ?.evaluate(
        'globalThis.elevenexWebAuthn.configure({enabled:false,platform:false})',
      )
      .catch(() => undefined);
    this.worker = undefined;
    await this.following;
  }
}
