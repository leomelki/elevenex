import type { TaskBrowserPreview, TaskBrowserState } from '@elevenex/shared';
import type { WebContents } from 'electron';
import { clearTimeout, setTimeout } from 'node:timers';
import { setTimeout as delay } from 'node:timers/promises';

type PreviewHost = {
  readonly closed: boolean;
  snapshot(): TaskBrowserState;
  previewThumbnail?(tabId: string): Promise<string | undefined>;
};

/** Reading a preview must never acquire a browser, a viewer lease, or a tab's driver. */
export async function readBrowserPreview(scopeId: string, taskId: number, current: () => PreviewHost | undefined): Promise<TaskBrowserPreview> {
  const host = current();
  const empty = { scopeId, taskId, active: null, tabs: [] };
  if (!host || host.closed) return empty;
  const initial = host.snapshot();
  if (initial.scopeId !== scopeId || initial.taskId !== taskId) throw new Error('Browser scope changed');
  const active = initial.tabs.find(tab => tab.id === initial.active);
  const image = active?.url && host.previewThumbnail ? await host.previewThumbnail(active.id).catch(() => undefined) : undefined;
  if (current() !== host || host.closed) return empty;
  const state = host.snapshot();
  const tabs: TaskBrowserPreview['tabs'][number][] = [];
  for (const tab of state.tabs.slice(0, 12)) {
    if (!tab.url) continue;
    let url: URL;
    try { url = new URL(tab.url); } catch { continue; }
    if (url.protocol !== 'http:' && url.protocol !== 'https:' || url.username || url.password) continue;
    url.search = ''; url.hash = '';
    tabs.push({ id: tab.id, title: tab.title && tab.title !== tab.url ? tab.title.slice(0, 200) : url.host, url: url.href.slice(0, 2048) });
  }
  const selected = state.tabs.find(tab => tab.id === state.active);
  const thumbnail = image && active && selected?.id === active.id && selected.generation === active.generation && selected.url === active.url
    && tabs.some(tab => tab.id === active.id) ? image : undefined;
  return { scopeId, taskId, active: tabs.some(tab => tab.id === state.active) ? state.active : null, tabs, ...(thumbnail ? { thumbnail } : {}) };
}

/** At most one small capture per rendered document at a time. Hidden pages stay hidden. */
export class BrowserPreviewImage {
  private last?: { readonly document: string; readonly read: Promise<string | undefined>; expires: number };

  async read(document: string, contents: WebContents, viewport: { width: number; height: number }, current: () => boolean): Promise<string | undefined> {
    if (!this.last || this.last.document !== document || this.last.expires <= Date.now()) {
      const read = this.capture(contents, viewport, current);
      const entry = { document, read, expires: Infinity };
      this.last = entry;
      void read.then(image => { entry.expires = Date.now() + (image ? 1500 : 150); });
    }
    // A suspended guest can have no compositor frame. Navigation remains available.
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([this.last.read, new Promise<undefined>(resolve => { timer = setTimeout(() => resolve(undefined), 600); })]);
    } finally { clearTimeout(timer); }
  }

  private async capture(contents: WebContents, viewport: { width: number; height: number }, current: () => boolean): Promise<string | undefined> {
    try {
      // Chromium returns an empty bitmap when the requested rectangle extends past a small guest.
      const width = Math.floor(Math.min(960, viewport.width, viewport.height * 16 / 9));
      if (width < 2) return;
      const bounds = { x: 0, y: 0, width, height: Math.floor(width * 9 / 16) };
      const frame = () => contents.capturePage(bounds, { stayHidden: true, stayAwake: false }).catch(() => undefined);
      let image = await frame();
      if ((!image || image.isEmpty()) && current()) {
        // A newly attached guest can briefly report UnknownVizError before its first composition.
        await delay(60);
        if (current()) image = await frame();
      }
      if (!image || !current() || image.isEmpty()) return;
      const jpeg = image.resize({ width: 320, height: 180 }).toJPEG(68);
      if (jpeg.length && jpeg.length <= 48 * 1024) return 'data:image/jpeg;base64,' + jpeg.toString('base64');
    } catch { /* The guest can disappear between capture and resize. Metadata still opens the tab. */ }
    return undefined;
  }
}
