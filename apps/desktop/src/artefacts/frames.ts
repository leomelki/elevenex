import { randomBytes } from 'node:crypto';
import type { OnBeforeRequestListenerDetails, WebContentsWillFrameNavigateEventParams, WebFrameMain } from 'electron';
import { taskArtefactFileType, type TaskArtefactBundle } from '@elevenex/shared';
import { isAppUrl } from '../security';
import { isPublicArtefactUrl } from './public-resource';
import { artefactFrameDocument } from './frame-document';

export function isArtefactFrameOrigin(url: URL): boolean {
  return url.protocol === 'https:' && /^elevenex-artefact-[a-f0-9]{32}\.invalid$/.test(url.hostname) &&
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
    const url = new URL(`https://elevenex-artefact-${randomBytes(16).toString('hex')}.invalid/${entry}`);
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
        url, entry: frame.url.pathname,
      });
    }
    const asset = frame.assets.get(url.pathname);
    return asset ? new Response(asset.bytes, { headers: {
      'Content-Type': asset.type, 'X-Content-Type-Options': 'nosniff',
      'Cache-Control': 'no-store', 'Content-Security-Policy': "default-src 'none'",
    } }) : new Response(null, { status: 403 });
  }

  allowsRequest(details: OnBeforeRequestListenerDetails, destination: URL, devUrl?: string): boolean {
    const frame = this.frame(destination);
    if (!frame || frame.windowId !== details.webContentsId || details.method !== 'GET') return false;
    const source = details.initiatorOrigin ?? details.referrer;
    const owned = source === destination.origin || this.owningFrame(details.frame ?? undefined) === frame;
    if (details.resourceType === 'subFrame') {
      const parent = details.frame?.parent;
      if (owned) return this.canEmbed(frame, destination.pathname);
      return frame.pages.has(destination.pathname) &&
        (isAppUrl(source, devUrl) ||
          (!source && parent === details.webContents?.mainFrame && isAppUrl(parent?.url ?? '', devUrl)));
    }
    return owned && (frame.assets.has(destination.pathname) || frame.pages.has(destination.pathname)) &&
      details.resourceType !== 'mainFrame';
  }

  allowsNavigation(event: WebContentsWillFrameNavigateEventParams, destination: URL, windowId: number, devUrl?: string): boolean {
    const frame = this.frame(destination);
    const parent = event.frame?.parent;
    if (!frame || frame.windowId !== windowId || event.isMainFrame || !parent) return false;
    if (this.owningFrame(parent) === frame) return this.canEmbed(frame, destination.pathname);
    return !parent.parent && isAppUrl(parent.url, devUrl) && frame.pages.has(destination.pathname);
  }

  private canEmbed(frame: ArtefactFrame, path: string): boolean {
    const type = frame.assets.get(path)?.type;
    return frame.pages.has(path) || type === 'text/plain' || type === 'text/csv' || type === 'application/pdf';
  }

  allowsEmbeddedFrame(event: WebContentsWillFrameNavigateEventParams, destination: URL, windowId: number): boolean {
    const frame = this.owningFrame(event.frame?.parent ?? undefined);
    if (!frame || frame.windowId !== windowId) return false;
    return destination.href === 'about:srcdoc' || destination.href === 'about:blank' ||
      destination.protocol === 'data:' || (destination.protocol === 'blob:' && destination.origin === frame.url.origin);
  }

  allowsPublicRequest(details: OnBeforeRequestListenerDetails, destination: URL): boolean {
    const owner = this.owningFrame(details.frame ?? undefined);
    return isPublicArtefactUrl(destination) && !!owner && owner.windowId === details.webContentsId &&
      ['GET', 'HEAD', 'OPTIONS'].includes(details.method) && details.resourceType !== 'mainFrame';
  }

  allowsPublicNavigation(event: WebContentsWillFrameNavigateEventParams, destination: URL, windowId: number): boolean {
    const owner = this.owningFrame(event.frame?.parent ?? undefined);
    return isPublicArtefactUrl(destination) && !!owner && owner.windowId === windowId;
  }

  /** Browser-created srcdoc, data and blob frames can lack a useful initiator. */
  containsFrame(frame: WebFrameMain | undefined): boolean {
    return this.artefactAncestor(frame) !== undefined;
  }

  private owningFrame(frame: WebFrameMain | undefined): ArtefactFrame | undefined {
    const ancestor = this.artefactAncestor(frame);
    return ancestor ? this.frame(ancestor) : undefined;
  }

  private artefactAncestor(frame: WebFrameMain | undefined): URL | undefined {
    for (let current = frame; current; current = current.parent ?? undefined) {
      const url = URL.parse(current.url);
      if (url && isArtefactFrameOrigin(url)) return url;
    }
    return undefined;
  }

  private frame(url: URL): ArtefactFrame | undefined {
    const frame = this.origins.get(url.origin);
    return frame && isArtefactFrameOrigin(url) && frame.current() ? frame : undefined;
  }
}
