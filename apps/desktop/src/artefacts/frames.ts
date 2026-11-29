import { randomBytes } from 'node:crypto';
import type { OnBeforeRequestListenerDetails, WebContentsWillFrameNavigateEventParams } from 'electron';
import { taskArtefactFileType, type TaskArtefactBundle } from '@elevenex/shared';
import { isAppUrl } from '../security';
import { artefactFrameDocument } from './frame-document';

export function isArtefactFrameOrigin(url: URL): boolean {
  return url.protocol === 'https:' && /^([a-f0-9]{32})\.artefact\.elevenex\.invalid$/.test(url.hostname) &&
    !url.port && !url.username && !url.password;
}

interface ArtefactFrame {
  readonly windowId: number;
  readonly url: URL;
  readonly pages: ReadonlyMap<string, string>;
  readonly assets: ReadonlyMap<string, { readonly type: string; readonly bytes: Uint8Array<ArrayBuffer> }>;
  readonly current: () => boolean;
  readonly shellOrigin: string;
}

/** One document per window, tied to the current IPC request and backend scope. */
export class ArtefactFrames {
  private readonly windows = new Map<number, ArtefactFrame>();
  private readonly origins = new Map<string, ArtefactFrame>();

  show(windowId: number, markup: string, shellOrigin: string, current: () => boolean, bundle?: TaskArtefactBundle, page?: string): string {
    this.close(windowId);
    const pages = new Map([[bundle ? '/' + bundle.entryPage : '/', markup]]);
    const assets = new Map<string, { type: string; bytes: Uint8Array<ArrayBuffer> }>();
    for (const file of bundle?.files ?? []) {
      const type = taskArtefactFileType(file.path);
      if (!type) continue;
      const path = '/' + file.path;
      const bytes = Buffer.from(file.base64, 'base64');
      if (type === 'text/html') pages.set(path, bytes.toString('utf8'));
      else assets.set(path, { type, bytes });
    }
    const entry = page ?? bundle?.entryPage ?? '';
    const url = new URL(`https://${randomBytes(16).toString('hex')}.artefact.elevenex.invalid/${entry}`);
    const frame = { windowId, url, pages, assets, shellOrigin, current };
    this.windows.set(windowId, frame);
    this.origins.set(url.origin, frame);
    return url.href;
  }

  close(windowId: number): void {
    const frame = this.windows.get(windowId);
    if (!frame) return;
    this.windows.delete(windowId);
    this.origins.delete(frame.url.origin);
  }

  handle(request: Request, url: URL): Response {
    const frame = this.frame(url);
    if (!frame || request.method !== 'GET') return new Response(null, { status: 403 });
    const markup = frame.pages.get(url.pathname);
    if (markup !== undefined) {
      return artefactFrameDocument(markup, frame.shellOrigin, url.pathname === '/' ? undefined : {
        url, entry: frame.url.pathname, pages: [...frame.pages.keys()],
      });
    }
    const asset = frame.assets.get(url.pathname);
    return asset ? new Response(asset.bytes, { headers: {
      'Content-Type': asset.type, 'X-Content-Type-Options': 'nosniff',
      'Cache-Control': 'no-store', 'Content-Security-Policy': "default-src 'none'; sandbox",
    } }) : new Response(null, { status: 403 });
  }

  allowsRequest(details: OnBeforeRequestListenerDetails, destination: URL, devUrl?: string): boolean {
    const frame = this.frame(destination);
    if (!frame || frame.windowId !== details.webContentsId || details.method !== 'GET') return false;
    const source = details.initiatorOrigin ?? details.referrer;
    const parent = details.frame?.parent;
    const from = URL.parse(details.frame?.url ?? '');
    const owned = from?.origin === destination.origin && frame.pages.has(from.pathname);
    if (details.resourceType === 'subFrame') return frame.pages.has(destination.pathname) &&
      (isAppUrl(source, devUrl) || owned ||
        (!source && parent === details.webContents?.mainFrame && isAppUrl(parent?.url ?? '', devUrl)));
    const asset = frame.assets.get(destination.pathname);
    return !!owned && !!asset &&
      (details.resourceType === 'stylesheet' && asset.type === 'text/css' ||
        details.resourceType === 'image' && asset.type.startsWith('image/'));
  }

  allowsNavigation(event: WebContentsWillFrameNavigateEventParams, destination: URL, windowId: number, devUrl?: string): boolean {
    const frame = this.frame(destination);
    const parent = event.frame?.parent;
    return !!frame && frame.windowId === windowId && !event.isMainFrame &&
      frame.pages.has(destination.pathname) && !!parent && !parent.parent && isAppUrl(parent.url, devUrl);
  }

  private frame(url: URL): ArtefactFrame | undefined {
    const frame = this.origins.get(url.origin);
    return frame && !url.search && isArtefactFrameOrigin(url) && frame.current() ? frame : undefined;
  }
}
