interface BundleNavigation {
  readonly origin: string;
  readonly page: string;
  readonly entry: string;
}

/** The page is untrusted. Its messages can update preview UI only. */
function presentArtefact(shellOrigin: string, bundle?: BundleNavigation): void {
  if (parent !== top) return;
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
    const link = event.target instanceof Element ? event.target.closest('a[href], area[href]') : null;
    if (!link) return;
    const url = URL.parse(link.getAttribute('href') ?? '', document.baseURI);
    // Keep blocked external links from replacing the preview with a browser error page.
    if (url && ['http:', 'https:'].includes(url.protocol) && url.origin !== location.origin) event.preventDefault();
  });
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
  document.addEventListener('DOMContentLoaded', () => {
    if (partId(location.hash.slice(1))) reveal(location.hash.slice(1));
    parent.postMessage({ type: 'elevenex-artefact:ready', page: bundle?.page.slice(1) }, shellOrigin);
  }, { once: true });
}

export function artefactFrameDocument(content: string, shellOrigin: string, network: 'bundle' | 'filtered-https', bundle?: {
  readonly url: URL; readonly entry: string;
}): Response {
  const bridge = `<script>(${presentArtefact.toString()})(${JSON.stringify(shellOrigin)},${JSON.stringify(bundle && { origin: bundle.url.origin, page: bundle.url.pathname, entry: bundle.entry }) ?? 'undefined'});</script>`;
  // Keep the page's doctype and insert metadata before its author scripts.
  const doctypeEnd = /^(?:\uFEFF)?\s*(?:<!--[\s\S]*?-->\s*)*<!doctype[^>]*>/i.exec(content)?.[0].length ??
    (content.startsWith('\uFEFF') ? 1 : 0);
  const body = content.slice(0, doctypeEnd) + bridge + content.slice(doctypeEnd);
  // Only hosts which intercept and filter public HTTPS requests may enable them.
  const sources = network === 'filtered-https' ? "'self' https:" : "'self'";
  const csp = [
    `default-src ${sources} data: blob:`, `script-src ${sources} 'unsafe-inline' data: blob:`,
    `style-src ${sources} 'unsafe-inline' data: blob:`, `connect-src ${sources}`,
    `frame-src ${sources} about: data: blob:`, "worker-src 'none'", "object-src 'none'",
    "base-uri 'self'", "form-action 'none'", `frame-ancestors ${shellOrigin} ${bundle ? bundle.url.origin : "'self'"}`,
    "webrtc 'block'", 'sandbox allow-scripts allow-same-origin',
  ].join('; ');
  return new Response(body, { headers: {
    'Content-Type': 'text/html; charset=utf-8', 'Content-Security-Policy': csp,
    'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff',
    'X-DNS-Prefetch-Control': 'off', 'Referrer-Policy': 'no-referrer',
    'Origin-Agent-Cluster': '?1', 'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), display-capture=(), document-domain=()',
  } });
}
