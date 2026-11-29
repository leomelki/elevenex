import { randomBytes } from 'node:crypto';

interface BundleNavigation {
  readonly origin: string;
  readonly page: string;
  readonly entry: string;
  readonly pages: readonly string[];
}

/** Runs in an opaque-origin frame. Only this runtime can execute there. */
function presentArtefact(shellOrigin: string, bundle?: BundleNavigation): void {
  const nonce = (document.currentScript as HTMLScriptElement).nonce;
  const source = document.getElementById('artefact-source')!;
  const markup: string = JSON.parse(source.textContent ?? '""');
  source.remove();
  const parsed = new DOMParser().parseFromString(markup, 'text/html');
  parsed.querySelectorAll('base, meta, script, iframe, frame, frameset, object, embed, portal, fencedframe').forEach(element => element.remove());
  for (const link of parsed.querySelectorAll('link')) {
    if (!bundle || link.getAttribute('rel')?.toLowerCase() !== 'stylesheet') link.remove();
  }
  parsed.querySelectorAll('[autofocus]').forEach(element => element.removeAttribute('autofocus'));
  const styleProperties = Array.from(parsed.querySelectorAll<HTMLElement | SVGElement>('[style]'))
    .map(element => [element, element.getAttribute('style') ?? ''] as const);
  for (const [element] of styleProperties) element.removeAttribute('style');
  for (const style of parsed.querySelectorAll('style')) style.setAttribute('nonce', nonce);
  // Use the document scaffolding we own and preserve the entry's presentation attributes.
  for (const [target, original] of [[document.documentElement, parsed.documentElement], [document.body, parsed.body]] as const) {
    for (const name of ['id', 'class', 'lang', 'dir']) {
      const value = original.getAttribute(name);
      if (value !== null) target.setAttribute(name, value);
    }
    const inline = styleProperties.find(([element]) => element === original)?.[1];
    if (inline) target.style.cssText = inline;
  }
  document.title = parsed.title;
  for (const style of parsed.head.querySelectorAll('style, link')) document.head.append(style);
  const body = document.createDocumentFragment();
  while (parsed.body.firstChild) body.append(parsed.body.firstChild);
  document.body.replaceChildren(body);
  for (const [element, css] of styleProperties) if (element.isConnected && element.style) element.style.cssText = css;

  function partId(value: unknown): value is string {
    return typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,79}$/.exec(value)?.[0] === value;
  }
  function reveal(part: string): void {
    const target = document.getElementById(part);
    if (!target) return;
    // Open a collapsed disclosure before revealing its contents.
    for (let ancestor: Element | null = target; ancestor; ancestor = ancestor.parentElement) {
      if (ancestor instanceof HTMLDetailsElement) ancestor.open = true;
    }
    target.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'instant' });
    if (!matchMedia('(prefers-reduced-motion: reduce)').matches) {
      target.animate([{ outline: '2px solid Highlight', outlineOffset: '3px' }, { outlineColor: 'transparent' }], { duration: 500 });
    }
  }
  let shownPart: string | null = null;
  window.addEventListener('message', event => {
    if (event.source !== parent || event.origin !== shellOrigin || event.data?.type !== 'elevenex-artefact:display') return;
    const { zoom, part, theme } = event.data;
    if (typeof zoom === 'number' && Number.isFinite(zoom) && zoom >= 0.5 && zoom <= 2) document.body.style.zoom = String(zoom);
    if (theme === 'light' || theme === 'dark') {
      document.documentElement.dataset['theme'] = theme;
      document.documentElement.style.colorScheme = theme;
    }
    if (part && partId(part) && bundle && bundle.entry !== bundle.page) {
      location.assign(`${bundle.origin}${bundle.entry}#${part}`);
    } else if (part === null || partId(part)) {
      if (part && part !== shownPart) reveal(part);
      shownPart = part;
    }
  });
  document.addEventListener('click', event => {
    const target = event.target instanceof Element ? event.target.closest('a, area') : null;
    if (!target) return;
    event.preventDefault();
    const href = target.getAttribute('href');
    if (href?.startsWith('#') && partId(href.slice(1))) { reveal(href.slice(1)); return; }
    const url = bundle && href ? URL.parse(href, location.href) : null;
    if (!url || url.origin !== bundle?.origin || url.username || url.password || url.search || !bundle.pages.includes(url.pathname)) return;
    if (url.pathname === bundle.page) {
      if (partId(url.hash.slice(1))) reveal(url.hash.slice(1));
      else scrollTo(0, 0);
      return;
    }
    location.assign(url.href);
  }, { capture: true });
  let selectionQueued = false;
  let previousQuote = '', previousPart: string | null = null;
  document.addEventListener('selectionchange', () => {
    if (selectionQueued) return;
    selectionQueued = true;
    requestAnimationFrame(() => {
      selectionQueued = false;
      const selection = document.getSelection();
      const quote = selection?.toString().trim().slice(0, 320) ?? '';
      const node = selection?.rangeCount ? selection.getRangeAt(0).startContainer : null;
      const element = node instanceof Element ? node : node?.parentElement;
      let part: string | null = null;
      for (let ancestor = element; quote && ancestor; ancestor = ancestor.parentElement) {
        if (partId(ancestor.id)) { part = ancestor.id; break; }
      }
      if (quote === previousQuote && part === previousPart) return;
      previousQuote = quote;
      previousPart = part;
      parent.postMessage({ type: 'elevenex-artefact:selection', part, quote, page: bundle?.page.slice(1) }, shellOrigin);
    });
  });
  if (partId(location.hash.slice(1))) reveal(location.hash.slice(1));
  parent.postMessage({ type: 'elevenex-artefact:ready', page: bundle?.page.slice(1) }, shellOrigin);
}

export function artefactFrameDocument(content: string, shellOrigin: string, bundle?: {
  readonly url: URL; readonly entry: string; readonly pages: readonly string[];
}): Response {
  const nonce = randomBytes(18).toString('base64');
  // Encode as inert data. The input cannot close the data block or acquire the script nonce.
  const data = JSON.stringify(content).replaceAll('<', '\\u003c');
  const body = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style nonce="${nonce}">
    :root { color-scheme: light dark; }
    body { margin: 1rem; font: 100% system-ui, sans-serif; overflow-wrap: anywhere; }
    img, video { max-width: 100%; }
    pre { overflow: auto; }
    </style></head><body><script type="application/json" id="artefact-source">${data}</script><script nonce="${nonce}">(${presentArtefact.toString()})(${JSON.stringify(shellOrigin)},${JSON.stringify(bundle && { origin: bundle.url.origin, page: bundle.url.pathname, entry: bundle.entry, pages: bundle.pages }) ?? 'undefined'});</script></body></html>`;
  const assetOrigin = bundle ? ' ' + bundle.url.origin : '';
  const csp = [
    "default-src 'none'", `script-src 'nonce-${nonce}'`, `style-src 'nonce-${nonce}'${assetOrigin}`,
    `img-src data:${assetOrigin}`, 'media-src data:', 'font-src data:',
    "base-uri 'none'", "form-action 'none'", `frame-ancestors ${shellOrigin}`, 'sandbox allow-scripts',
  ].join('; ');
  return new Response(body, { headers: {
    'Content-Type': 'text/html; charset=utf-8', 'Content-Security-Policy': csp,
    'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff',
    'X-DNS-Prefetch-Control': 'off', 'Referrer-Policy': 'no-referrer',
  } });
}
