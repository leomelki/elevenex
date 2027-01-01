import type { TaskBrowser } from './chrome/task-browser.js';
import { z } from 'zod';
import { chooserRequest } from './chrome/chooser.js';
import { downloadRequest } from './chrome/download.js';
import { BrowserVideo } from './chrome/video.js';
import type { VideoHost } from './chrome/video-host.js';
import { viewerCommand, viewerInput, viewerLayout, viewerTransfer, type ViewerLayout } from './chrome/validation.js';

const request = z.object({ id: z.number().int().positive().safe(), method: z.string(), body: z.unknown().optional() }).strict();
const wantedFrame = z.object({ tabId: z.string().uuid(), after: z.number().int().min(0).safe() }).strict();
const videoOrder = z.object({
  tabId: z.string().uuid(),
  subscription: z.string().uuid(),
  action: z.enum(['start', 'ack', 'stop']),
  sequence: z.number().int().min(0).safe(),
  maxInFlight: z.number().int().min(3).max(8).optional(),
  oneWay: z.literal(true).optional(),
}).strict();
const viewerOnTab = z.object({ tabId: z.string().uuid(), generation: z.number().int().positive().safe(), input: viewerInput }).strict();
const authentication = z.object({
  requestId: z.string().uuid(),
  result: z.union([
    z.object({ responseJson: z.string().min(2).max(65536) }).strict(),
    z.object({ error: z.object({ name: z.enum(['NotAllowedError', 'AbortError', 'NotSupportedError']), message: z.string().max(200) }).strict() }).strict(),
  ]).optional(),
}).strict();

/** The way to one viewer. */
export interface Link {
  text(text: string): void;
  binary(parts: readonly Buffer[]): void;
  /** Bytes on their way: neither with the viewer nor lost. */
  readonly buffered: number;
  /** Ends the viewer. `closed` comes back from the engine. */
  end(): void;
}

const MOST_BUFFERED = 4 * 1024 * 1024, LARGEST_PICTURE = 3_000_000, AT_ONCE = 32;

/** What a person sees and does. They have the browser for as long as their connection lasts. */
export class Viewer {
  private readonly fileOwner = Symbol();
  private readonly pending = new Map<number, AbortController>();
  private readonly frames = new Map<string, AbortController>();
  private readonly videos = new Map<string, { subscription: string; stream: BrowserVideo }>();
  private readonly layouts = new Map<string, number>();
  private readonly unsubscribe: () => void;
  private last = 0;
  private shown = -1;
  private closed = false;

  constructor(
    private readonly browser: TaskBrowser,
    private readonly link: Link,
    private readonly videoHost: VideoHost,
    private readonly conversation: (session: number) => Promise<boolean>,
  ) {
    this.unsubscribe = browser.subscribe(() => this.publish());
    this.publish();
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.unsubscribe();
    for (const { stream } of this.videos.values()) stream.stop();
    this.videos.clear();
    for (const controller of this.pending.values()) controller.abort();
    this.pending.clear();
    if (this.browser.alive) this.browser.viewerLeft();
  }

  receive(text: string): void {
    if (this.closed) return;
    let message: z.infer<typeof request>;
    try {
      message = request.parse(JSON.parse(text));
      if (message.id <= this.last || this.pending.size >= AT_ONCE) throw new Error();
    } catch {
      this.dismiss();
      return;
    }
    this.last = message.id;
    const controller = new AbortController();
    this.pending.set(message.id, controller);
    // Side by side: waiting for a picture or a page must not hold up input.
    void this.answer(message.id, message.method, message.body, controller)
      .then(result => {
        if (result === undefined || this.closed || controller.signal.aborted) return;
        this.send({ id: message.id, result });
        this.publish();
      }, () => { if (!controller.signal.aborted) this.send({ id: message.id, failed: true }); })
      .finally(() => this.pending.delete(message.id));
  }

  /** Ends it from this side. */
  dismiss(): void {
    this.close();
    this.link.end();
  }
  private send(value: object): void {
    if (this.closed) return;
    if (this.link.buffered > MOST_BUFFERED) this.dismiss();
    else this.link.text(JSON.stringify(value));
  }
  private publish(): void {
    // A viewer that cannot keep up gets the latest state once it has caught up.
    if (this.closed || !this.browser.alive || this.link.buffered > MOST_BUFFERED - 1024 * 1024) return;
    const state = this.browser.state();
    if (state.revision === this.shown) return;
    this.shown = state.revision;
    this.send({ event: 'state', state });
  }
  /** Some of what was on its way has arrived. */
  drained(): void { this.publish(); }

  /** `undefined` if there is nothing (more) to say. */
  private async answer(id: number, method: string, body: unknown, controller: AbortController): Promise<unknown> {
    const { browser } = this;
    switch (method) {
      case 'state': return browser.state();
      case 'command': {
        const command = viewerCommand.parse(body);
        if (command.kind === 'handoff') await this.checkHandoff(command.tabId, command.sessionId);
        return browser.command(command);
      }
      case 'layout': return this.layout(viewerLayout.parse(body));
      case 'input': {
        const { tabId, generation, input } = viewerOnTab.parse(body);
        return browser.input(tabId, generation, input);
      }
      case 'chooser': {
        const request = chooserRequest.parse(body);
        const { workflows, current } = this.fileTarget(request);
        return workflows.share(request, this.fileOwner, current);
      }
      case 'download': {
        const request = downloadRequest.parse(body);
        const { workflows, current } = this.fileTarget(request);
        return workflows.reviewDownload(request, this.fileOwner, current);
      }
      case 'transfer': {
        const { tabId, requestId, transfer } = viewerTransfer.parse(body);
        return browser.page(tabId).workflows.transfer(requestId, transfer);
      }
      case 'authenticators': {
        const { platform } = z.object({ platform: z.boolean() }).strict().parse(body);
        await browser.webAuthn.configure(true, platform);
        return null;
      }
      case 'webauthn': {
        const { requestId, result } = authentication.parse(body);
        if (!result) return browser.webAuthn.read(requestId);
        await browser.webAuthn.complete(requestId, result);
        return null;
      }
      case 'video': return this.video(videoOrder.parse(body));
      case 'cancel': {
        const read = this.pending.get(z.number().int().positive().safe().parse(body));
        if (read && [...this.frames.values()].includes(read)) read.abort();
        return null;
      }
      case 'frame': return this.frame(id, wantedFrame.parse(body), controller);
      default: throw new Error('Unknown request');
    }
  }

  private fileTarget({ tabId, generation }: { tabId: string; generation: number }) {
    const { browser } = this, page = browser.page(tabId);
    const epoch = page.inputEpoch, address = page.documentUrl;
    const current = () => !this.closed && browser.alive && browser.tabs.get(tabId) === page &&
      browser.canShareFiles(tabId) && page.ready && !page.picking &&
      page.driver === 'you' && page.generation === generation && page.inputEpoch === epoch &&
      page.url === address && page.documentUrl === address;
    return { workflows: page.workflows, current };
  }

  private async checkHandoff(tabId: string, session: number): Promise<void> {
    const page = this.browser.page(tabId), generation = page.generation;
    if (!await this.conversation(session)) throw new Error('That conversation is not part of this task');
    if (this.closed || this.browser.tabs.get(tabId) !== page || page.generation !== generation) throw new Error('Browser control changed');
  }

  private async layout(box: ViewerLayout): Promise<unknown> {
    const { browser } = this, { tabId } = box;
    if (!tabId && box.detached !== undefined) throw new Error('A tab is required');
    if (tabId && !browser.tabs.has(tabId)) throw new Error('Browser tab closed');
    // The panel and every window have an order of their own: a late message
    // for one of them says nothing about the others.
    const lane = tabId ?? 'panel';
    for (const known of this.layouts.keys()) if (known !== 'panel' && !browser.tabs.has(known)) this.layouts.delete(known);
    if (box.sequence > (this.layouts.get(lane) ?? -1)) {
      this.layouts.set(lane, box.sequence);
      if (tabId) await browser.layoutTab(tabId, box.width, box.height, box.visible, box.interactive, box.pixelRatio, box.colorScheme, box.detached ?? true);
      else await browser.layout(box.width, box.height, box.visible, box.interactive, box.pixelRatio, box.colorScheme);
    }
    return browser.state();
  }

  private async frame(id: number, { tabId, after }: z.infer<typeof wantedFrame>, controller: AbortController): Promise<unknown> {
    const { browser } = this;
    // Hiding a page and asking for its picture cross each other all the time.
    if (!browser.isPresented(tabId)) return null;
    if (this.videos.has(tabId) || this.frames.get(tabId)?.signal.aborted === false) throw new Error('Already waiting for this page');
    this.frames.set(tabId, controller);
    try {
      const frame = await browser.page(tabId).nextFrame(after, controller.signal, 30000);
      if (controller.signal.aborted || this.closed) return undefined;
      if (!frame || !browser.isPresented(tabId)) return null;
      if (frame.jpeg.length > LARGEST_PICTURE || this.link.buffered > 1024 * 1024) throw new Error('The viewer cannot keep up');
      const { sequence, width, height, displayEpoch } = frame;
      this.picture({ id, sequence, width, height, displayEpoch }, frame.jpeg);
      return undefined;
    } finally {
      if (this.frames.get(tabId) === controller) this.frames.delete(tabId);
    }
  }

  private video(order: z.infer<typeof videoOrder>): unknown {
    const { tabId, subscription } = order, { browser } = this;
    const previous = this.videos.get(tabId);
    if (order.action === 'start') {
      if (!browser.isPresented(tabId) || this.frames.has(tabId)) throw new Error('This page is not shown');
      previous?.stream.stop();
      const stream = new BrowserVideo(
        browser.page(tabId),
        () => !this.closed && browser.isPresented(tabId),
        packet => {
          if (this.link.buffered > MOST_BUFFERED) throw new Error('The viewer cannot keep up');
          const { sequence, width, height, displayEpoch, video: { data, ...video } } = packet;
          this.picture({ event: 'video', tabId, subscription, sequence, width, height, displayEpoch, video }, data);
        },
        { host: this.videoHost, maxInFlight: order.maxInFlight, bufferedBytes: () => this.link.buffered },
      );
      this.videos.set(tabId, { subscription, stream });
      void stream.done.catch(() => undefined).finally(() => {
        if (this.videos.get(tabId)?.stream !== stream) return;
        this.videos.delete(tabId);
        this.send({ event: 'video-ended', subscription });
      });
    } else if (previous?.subscription === subscription) {
      if (order.action === 'ack') previous.stream.acknowledge(order.sequence);
      else {
        previous.stream.stop();
        this.videos.delete(tabId);
      }
    }
    return order.oneWay ? undefined : null;
  }

  /** u32 length of the description | description as JSON | picture */
  private picture(description: object, data: Buffer): void {
    if (this.closed) return;
    const text = Buffer.from(JSON.stringify(description)), length = Buffer.alloc(4);
    length.writeUInt32BE(text.length);
    this.link.binary([length, text, data]);
  }
}
