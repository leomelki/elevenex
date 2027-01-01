import type { PromptAssets } from '../browser/webauthn-prompt-document';

// The desktop uses the same globe and lock paths as the renderer's Icon set.
const globe = 'M8 2.5a5.5 5.5 0 1 0 0 11 5.5 5.5 0 0 0 0-11zM2.5 8h11M8 2.5c1.6 1.5 2.4 3.4 2.4 5.5S9.6 12 8 13.5C6.4 12 5.6 10.1 5.6 8S6.4 4 8 2.5z';
const lock = 'M4.5 7h7a1 1 0 0 1 1 1v4.5a1 1 0 0 1-1 1h-7a1 1 0 0 1-1-1V8a1 1 0 0 1 1-1zM5.5 7V5a2.5 2.5 0 0 1 5 0v2';
const icon = (path: string, size: number) =>
  `<svg aria-hidden="true" width="${size}" height="${size}" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="${path}"/></svg>`;

const style = `
* { box-sizing: border-box }
[hidden] { display: none !important }
body { margin: 0; color: var(--ink); background: var(--surface-raised); font: var(--text-ui-weight) var(--text-ui-size)/var(--text-ui-line) var(--font-sans); overflow-wrap: anywhere }
main { display: flex; flex-direction: column; height: 100dvh }
section { flex: 1; overflow: auto; padding: var(--space-6) var(--space-6) var(--space-4); scroll-padding: var(--space-4) }
header, .file, footer, .row, .preview { display: flex; align-items: center; gap: var(--space-3) }
header { align-items: flex-start }
.mark { flex: none; display: grid; place-items: center; width: 44px; height: 44px; background: var(--accent-soft); color: var(--accent); border-radius: var(--radius-md) }
h1, p { margin: 0 }
h1 { margin-bottom: var(--space-1); font: var(--text-title-weight) var(--text-title-size)/var(--text-title-line) var(--font-sans); letter-spacing: var(--text-title-tracking) }
p, small { color: var(--ink-muted); font-weight: var(--text-body-weight) }
small { display: block; font-size: var(--text-caption-size); line-height: var(--text-caption-line) }
details { margin: var(--space-3) 0 var(--space-4) }
summary, #refresh { color: var(--accent); cursor: pointer; width: fit-content }
summary:hover, #refresh:hover { text-decoration: underline }
details p { margin: var(--space-2) 0 }
fieldset { margin: 0; padding: 0; min-width: 0; border: 0 }
.files { border-radius: var(--radius-md); padding: 0 var(--space-3); background: var(--surface) }
.file { justify-content: space-between; padding: var(--space-3) 0 }
.file + .file { border-top: 1px solid var(--line) }
.file small { margin-top: var(--space-1) }
.file button { min-width: 112px }
.ready { color: var(--accent) }
button, select, input { color: inherit; background: var(--surface-raised); min-height: var(--control-height); border: 1px solid var(--line-strong); border-radius: var(--radius-sm); padding: var(--space-1) var(--space-2); font: inherit }
button, select { cursor: pointer }
button { flex: none; padding-inline: var(--space-3) }
button:hover:enabled, select:hover:enabled, .route span:hover { background: var(--surface-sunken) }
button:disabled, select:disabled { color: var(--ink-muted); border-color: var(--line); background: var(--surface-sunken); cursor: default }
button:focus-visible, select:focus-visible, input:focus-visible, summary:focus-visible, .route input:focus-visible + span { outline: 2px solid var(--accent); outline-offset: 2px }
.route { display: flex; align-items: center; gap: var(--space-1); padding: var(--space-1); margin: var(--space-4) 0; border-radius: var(--radius-md); background: var(--surface-sunken) }
.route label { flex: 1; position: relative; cursor: pointer }
.route input { position: absolute; width: 1px; height: 1px; min-height: 0; padding: 0; clip-path: inset(50%) }
.route span { display: block; padding: var(--space-1); border-radius: var(--radius-sm); text-align: center; color: var(--ink-muted) }
.route input:checked + span { color: var(--ink); background: var(--surface-raised); box-shadow: var(--shadow-raised) }
.row { align-items: end; margin-top: var(--space-3) }
.grow { flex: 1; min-width: 0 }
.port { width: 108px }
.row select, .port input { display: block; width: 100%; margin-top: var(--space-1) }
.port input { font-variant-numeric: tabular-nums }
[aria-invalid="true"] { border-color: var(--danger) }
#refresh { background: transparent; padding: 0; border: none; min-height: 0; float: right }
#hint { margin-top: var(--space-2); font-size: var(--text-caption-size); line-height: var(--text-caption-line) }
.preview { padding: var(--space-3); margin-top: var(--space-4); background: var(--surface); border-radius: var(--radius-md) }
.preview svg { flex: none; color: var(--ink-muted) }
.preview.complete { background: var(--accent-soft) }
.preview.complete svg, .complete small { color: var(--accent) }
output { display: block; margin-top: var(--space-1); user-select: text }
.complete output { font: var(--text-code-weight) var(--text-code-size)/var(--text-code-line) var(--font-mono) }
#issue { padding: var(--space-2) var(--space-3); margin-top: var(--space-2); color: var(--danger); background: var(--danger-soft); border-radius: var(--radius-sm) }
footer { flex: none; padding: var(--space-4) var(--space-6); border-top: 1px solid var(--line); gap: var(--space-2); flex-wrap: wrap; justify-content: end }
footer small { margin-right: auto; flex: 1 1 192px }
#save:enabled { color: var(--on-accent); border-color: transparent; background: var(--accent) }
#save:hover:enabled { background: color-mix(in oklab, var(--accent) 88%, var(--ink)) }
@media (max-width: 450px) {
  section, footer { padding: var(--space-4) }
  footer small { flex-basis: 100% }
  .port { width: 84px }
  .file button { min-width: 0 }
}
@media (prefers-reduced-motion: no-preference) {
  button, .preview { transition: background-color var(--dur-fast) var(--ease-out) }
}
@media (forced-colors: active) {
  .route input:checked + span { border: 1px solid Highlight }
}
`;

/** Inert markup for a single main-owned sheet. No file paths or user input
 * enter the document source. Fonts and tokens are the bundled desktop assets. */
export function setupDocument(assets: PromptAssets, mono: string, nonce: string) {
  const sans = assets.font ? `@font-face{font-family:"Instrument Sans";src:url(data:font/woff2;base64,${assets.font});font-weight:400 700}` : '';
  const code = mono ? `@font-face{font-family:"Geist Mono";src:url(data:font/woff2;base64,${mono});font-weight:100 900}` : '';
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="color-scheme" content="light dark"><title>Pair Web Browser · Elevenex</title>
<style nonce="${nonce}">${sans}${code}${assets.tokens}${style}</style></head>
<body><main role="dialog" aria-modal="true" aria-labelledby="title" aria-describedby="intro">
<section>
  <header>
    <span class="mark">${icon(globe, 24)}</span>
    <div><h1 id="title">Pair a web browser</h1>
      <p id="intro">For the phone app, use Elevenex Connect in Machines. This setup is for a private HTTPS site.</p></div>
  </header>
  <details>
    <summary>How do I get a trusted address?</summary>
    <p>Ask your administrator for a dedicated DNS name pointing to this computer and an HTTPS certificate your browser trusts. If you own a domain, ask your certificate provider about DNS verification.</p>
    <p>Already on a private VPN? If it offers HTTPS certificates, use one for this computer’s exact VPN name. Choose only the VPN’s private interface below. Keep public sharing off.</p>
    <p>For an existing private site, reserve the entire hostname for Elevenex. Its proxy must run here, forward the whole site and secure sockets, and verify HTTPS to the loopback address below.</p>
    <p>Keep the key in a private folder outside projects. Elevenex checks the name, dates and key. Your browser verifies trust. Never accept a certificate warning.</p>
  </details>
  <fieldset id="fields">
    <div class="files">
      <div class="file">
        <div>Certificate chain<small id="chain-status" role="status">PEM, server certificate first</small></div>
        <button id="chain" aria-describedby="chain-status">Choose chain…</button>
      </div>
      <div class="file">
        <div>Private key<small id="key-status" role="status">Matching unencrypted PEM</small></div>
        <button id="key" aria-describedby="key-status" disabled>Choose key…</button>
      </div>
    </div>
    <p id="issue" role="alert" hidden></p>
    <div class="route" role="radiogroup" aria-label="Connection">
      <label><input id="direct" name="route" type="radio" checked><span>Direct connection</span></label>
      <label><input id="proxy" name="route" type="radio"><span>Private proxy</span></label>
    </div>
    <div class="row">
      <label class="grow">Certified name or IP<select id="host" required disabled></select></label>
      <label class="port">Site port<input id="phone-port" inputmode="numeric" maxlength="6" aria-describedby="hint" autocomplete="off" value="7443" required></label>
    </div>
    <div class="row">
      <div class="grow">
        <button id="refresh" aria-label="Refresh interfaces">Refresh</button>
        <label id="network" for="listen">Private interface</label>
        <select id="listen" aria-describedby="hint" required></select>
      </div>
      <label class="port" id="upstream" hidden>Local port<input id="local-port" inputmode="numeric" maxlength="6" aria-describedby="hint" autocomplete="off" value="7443" required></label>
    </div>
    <p id="hint" role="status"></p>
  </fieldset>
  <div class="preview">${icon(lock, 18)}<div>
    <small id="address-label">Site address</small>
    <output id="address" aria-labelledby="address-label" aria-live="polite"></output>
  </div></div>
</section>
<footer>
  <small id="save-note">Only paths and settings go in your desktop profile. Access stays off until you confirm.</small>
  <button id="cancel">Cancel</button><button id="save" aria-describedby="save-note" disabled>Save settings</button>
</footer>
</main></body></html>`;
  const policy = `default-src 'none'; script-src 'none'; style-src 'nonce-${nonce}'; font-src data:; base-uri 'none'; frame-ancestors 'none'; form-action 'none'`;
  return { html, policy };
}
