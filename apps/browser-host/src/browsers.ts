import type { BrowserHumanRequest } from '@elevenex/shared';
import { TabsFile } from './chrome/persistence.js';
import { BrowserProfiles } from './chrome/profiles.js';
import { TaskBrowser } from './chrome/task-browser.js';
import { VideoHost } from './chrome/video-host.js';
import { videoSettings } from './chrome/video-resources.js';
import { Failure } from './failure.js';
import type { Settings } from './settings.js';
import { Viewer, type Link } from './viewer.js';

/** What the engine knows and wants to know. */
export interface Engine {
  /** Whether this conversation is open and part of the task. */
  conversation(task: number, session: number): Promise<boolean>;
  /** A task got a browser or lost it. */
  open(task: number, open: boolean): void;
  /** An agent asked a person for something, or got its answer. */
  requests(task: number, requests: readonly BrowserHumanRequest[]): void;
}

/** Chromium takes a few hundred megabytes for each. */
const MOST = 4;
/** Nobody looks, no agent works. Then an empty browser closes soon, and one with
 * pages closes too: its tabs, cookies and storage are there again next time. */
const USUAL = { empty: 60_000, unattended: 30 * 60_000 };
const SAVE = 1000;

interface Slot {
  readonly task: number;
  readonly tabs: TabsFile;
  readonly ready: Promise<TaskBrowser>;
  /** Once it is ready. */
  browser?: TaskBrowser;
  viewer?: Viewer;
  working: number;
  used: number;
  saving?: ReturnType<typeof setTimeout>;
  readonly told: Map<string, string>;
}

/** The browsers of all tasks. */
export class Browsers {
  private readonly slots = new Map<number, Slot>();
  private readonly closing = new Map<number, Promise<void>>();
  private readonly profiles: BrowserProfiles;
  private readonly video: VideoHost;
  private readonly tidied: Promise<void>;
  private timer?: ReturnType<typeof setTimeout>;
  private over = false;

  constructor(settings: Settings, private readonly engine: Engine, private readonly limits = USUAL) {
    this.profiles = new BrowserProfiles(settings);
    this.video = new VideoHost(videoSettings({ executable: settings.ffmpeg }));
    this.tidied = this.profiles.tidy();
  }

  /** Runs `work` with the browser of a task, which stays open for as long. */
  async with<T>(task: number, work: (browser: TaskBrowser) => Promise<T> | T): Promise<T> {
    const slot = this.slot(task);
    slot.working++;
    try {
      return await work(await this.ready(slot));
    } finally {
      slot.working--;
      slot.used = performance.now();
      this.schedule();
    }
  }

  /** For whoever looked last: an earlier viewer is replaced. */
  view(task: number, ports: readonly number[], link: Link): Promise<Viewer> {
    return this.with(task, browser => {
      browser.setPorts(ports);
      const slot = this.slots.get(task)!;
      slot.viewer?.dismiss();
      return slot.viewer = new Viewer(browser, link, this.video, session => this.engine.conversation(task, session));
    });
  }
  leave(task: number, viewer: Viewer): void {
    viewer.close();
    const slot = this.slots.get(task);
    if (slot?.viewer !== viewer) return;
    slot.viewer = undefined;
    slot.used = performance.now();
    this.schedule();
  }

  setPorts(task: number, ports: readonly number[]): void {
    this.slots.get(task)?.browser?.setPorts(ports);
  }

  /** Resolves when no process of it is left and its tabs are saved. */
  async close(task: number): Promise<void> {
    const slot = this.slots.get(task);
    await (slot ? this.retire(slot) : this.closing.get(task));
    if (!this.slots.has(task)) await this.profiles.forgetCaches(task);
  }
  async closeAll(): Promise<void> {
    this.over = true;
    clearTimeout(this.timer);
    await Promise.all([...[...this.slots.values()].map(slot => this.retire(slot)), ...this.closing.values()]);
    await Promise.all([this.profiles.close(), this.video.destroy()]);
  }

  private async ready(slot: Slot): Promise<TaskBrowser> {
    const browser = await slot.ready;
    if (this.slots.get(slot.task) !== slot) throw new Failure('browser-closed', 'The browser of this task was closed.');
    return browser;
  }

  private slot(task: number): Slot {
    const known = this.slots.get(task);
    if (known) return known;
    if (this.over) throw new Failure('browser-closed', 'The browser is closing.');
    const before = [this.tidied, this.closing.get(task)];
    if (this.slots.size >= MOST) {
      const longest = [...this.slots.values()].filter(slot => !this.attended(slot)).sort((a, b) => a.used - b.used)[0];
      if (!longest) throw new Failure('too-many-browsers', `${MOST} other tasks are using a browser on this machine. Close the browser tabs of one of them first.`);
      before.push(this.retire(longest));
    }
    const tabs = new TabsFile(this.profiles.folder(task));
    const prepare = async () => {
      const browser = new TaskBrowser(task, this.profiles, async session => {
        if (!await this.engine.conversation(task, session)) throw new Error('The conversation that asked is closed');
      });
      const saved = await tabs.read();
      if (saved) browser.restore(saved);
      slot.browser = browser;
      browser.subscribe(() => this.changed(slot, browser));
      return browser;
    };
    const slot: Slot = {
      task, tabs, working: 0, used: performance.now(), told: new Map(), ready: Promise.all(before).then(prepare),
    };
    this.slots.set(task, slot);
    this.engine.open(task, true);
    return slot;
  }

  private changed(slot: Slot, browser: TaskBrowser): void {
    slot.saving ??= setTimeout(() => {
      slot.saving = undefined;
      void slot.tabs.save(browser.saved());
    }, SAVE);
    const news = browser.requests.filter(request => slot.told.get(request.id) !== request.status);
    if (news.length) {
      slot.told.clear();
      for (const { id, status } of browser.requests) slot.told.set(id, status);
      this.engine.requests(slot.task, news);
    }
    // Its last page may just have been closed.
    if (news.length || !this.attended(slot)) this.schedule();
  }

  private retire(slot: Slot): Promise<void> {
    this.slots.delete(slot.task);
    this.engine.open(slot.task, false);
    slot.viewer?.dismiss();
    const gone: Promise<void> = (async () => {
      const browser = await slot.ready.catch(() => undefined);
      clearTimeout(slot.saving);
      if (!browser) return;
      const saved = slot.tabs.save(browser.saved());
      await browser.destroy();
      await saved;
    })().finally(() => { if (this.closing.get(slot.task) === gone) this.closing.delete(slot.task); });
    this.closing.set(slot.task, gone);
    return gone;
  }

  private attended(slot: Slot): boolean {
    return slot.working > 0 || !!slot.viewer || !slot.browser || pending(slot.browser).length > 0;
  }
  /** Closes what nobody attends to any more, and looks again when that may change by itself. */
  private schedule(): void {
    clearTimeout(this.timer);
    if (this.over) return;
    let next = Infinity;
    for (const slot of [...this.slots.values()]) {
      if (this.attended(slot)) {
        // Reading them after that time also tells everybody that they expired.
        if (slot.browser) for (const { expiresAt } of pending(slot.browser)) next = Math.min(next, expiresAt - Date.now());
        continue;
      }
      const left = slot.used + (slot.browser?.holdsPages ? this.limits.unattended : this.limits.empty) - performance.now();
      if (left <= 0) void this.retire(slot);
      else next = Math.min(next, left);
    }
    if (Number.isFinite(next)) this.timer = setTimeout(() => this.schedule(), Math.max(0, next) + 10);
  }
}

const pending = (browser: TaskBrowser) => browser.requests.filter(request => request.status === 'pending');
