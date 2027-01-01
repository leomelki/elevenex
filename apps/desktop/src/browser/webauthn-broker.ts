import { app, BrowserWindow, nativeTheme, session, type Session } from 'electron';
import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { BrowserWebAuthnOptions, BrowserWebAuthnRequest, BrowserWebAuthnResult } from '@elevenex/shared';
import { PROMPT_WIDTH, promptBackground, promptDocument, type PromptAssets } from './webauthn-prompt-document';
import { PlatformAvailability } from './webauthn-platform';
import { phoneProvider, type PhoneProvider } from './webauthn-phone';
import { WebAuthnPrompt } from './webauthn-prompt';
import { accountsView, attachmentFor, confirmView, failedView, phoneFailureView, phoneView, promptPlatform, waitingView, type PromptPlatform, type PromptView } from './webauthn-prompt-view';

const brokerPath = '/.elevenex-webauthn';
const CEREMONY_TIMEOUT_MS = 120000;

function localPhone(): PhoneProvider | undefined {
  if (process.platform !== 'darwin' && process.platform !== 'linux') return;
  const resources = app.isPackaged ? process.resourcesPath : join(__dirname, '../../.stage');
  return phoneProvider(join(resources, 'phone-auth', 'elevenex-phone-auth'));
}

/** Staged by the desktop build (`dist/browser/tokens.css`) and the renderer's
 * bundled font. Either may be missing in a partial development build. */
export async function loadPromptAssets(): Promise<PromptAssets> {
  const [tokens, font] = await Promise.all([
    readFile(join(__dirname, 'tokens.css'), 'utf8').catch(() => ''),
    readFile(join(__dirname, '../../renderer/fonts/instrument-sans.woff2')).then(bytes => bytes.toString('base64'), () => undefined),
  ]);
  return font === undefined ? { tokens } : { tokens, font };
}

type Outcome = { readonly ok: true; readonly json: string } | { readonly ok: false; readonly name: string };
interface Ceremony { readonly url: string; readonly request: BrowserWebAuthnRequest; readonly abort: () => void; window?: BrowserWindow; prompt?: WebAuthnPrompt; waiting?: PromptView; document?: { html: string; policy: string } }

/** Application-owned authenticator profile, independent of website/renderer
 * profiles. It executes only fixed trusted code, never downloads an RP page.
 * As the remote-desktop client, main vouches for the engine-validated origin
 * after explicit human consent in its own authentication sheet. Protocol
 * interception is confined to this session and to the single active ceremony
 * document; it grants no network access. */
export class WebAuthnBroker {
  private readonly availability = new PlatformAvailability();
  private active?: Ceremony;
  private assets?: Promise<PromptAssets>;
  constructor(
    private readonly platform: PromptPlatform = promptPlatform(process.platform),
    private readonly profile: Session = session.fromPartition('persist:elevenex-device-authenticator', { cache: false }),
    private readonly loadAssets: () => Promise<PromptAssets> = loadPromptAssets,
    private readonly phone: PhoneProvider | undefined = localPhone(),
  ) {
    this.profile.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
    this.profile.setPermissionCheckHandler(() => false);
    this.profile.setDevicePermissionHandler(() => false);
    const serve = (request: Request) => {
      const document = this.active?.document;
      if (request.method !== 'GET' || request.url !== this.active?.url || !document) return new Response(null, { status: 403 });
      return new Response(document.html, { headers: {
        'Content-Type': 'text/html; charset=utf-8', 'Content-Security-Policy': document.policy,
        'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff',
      } });
    };
    this.profile.protocol.handle('https', serve);
    this.profile.protocol.handle('http', serve);
    this.profile.webRequest.onBeforeRequest((details, callback) => callback({ cancel: details.url !== this.active?.url || details.resourceType !== 'mainFrame' }));
    this.profile.on('select-webauthn-account', this.selectRemoteAccount);
  }
  private readonly selectRemoteAccount = (_event: Electron.Event, details: Electron.SelectWebauthnAccountDetails, callback: (id?: string) => void) => {
    const active = this.active;
    if (!active?.prompt || !active.window || active.window.isDestroyed() || details.frame !== active.window.webContents.mainFrame ||
        !details.accounts.length || details.accounts.length > 32) { callback(); return; }
    void this.chooseAccount(active, details.accounts, active.prompt).then(callback, () => callback());
  };
  platformAvailable(parent: BrowserWindow): Promise<boolean> {
    return this.availability.check(parent);
  }
  async run(parent: BrowserWindow, request: BrowserWebAuthnOptions, signal: AbortSignal): Promise<BrowserWebAuthnResult> {
    const denied: BrowserWebAuthnResult = { error: { name: 'NotAllowedError', message: 'Authentication was canceled or is unavailable.' } };
    return await this.withSheet<BrowserWebAuthnResult>(parent, request, signal, async (active, window, prompt, lifetime) => {
      // Consent comes first and nothing touches the authenticator before it.
      prompt.onCancel(active.abort);
      const attachment = attachmentFor(request);
      const consent = confirmView(request, this.platform, attachment, !!this.phone);
      for (;;) {
        await prompt.render(consent);
        const choice = await prompt.choice();
        if (!consent.primary || lifetime.aborted) return denied;
        if (choice === 'continue' && (consent.primary.choice === 'continue' || consent.alternative)) break;
        if (choice !== 'phone' || consent.primary.choice !== 'phone' || !this.phone) return denied;
        await prompt.render(phoneView(request));
        if (lifetime.aborted) return denied;
        const result = await this.phone(request, lifetime, update => prompt.render(phoneView(request, update)));
        if (lifetime.aborted) return denied;
        if ('json' in result) return result.json.length > 65536 ? denied : { responseJson: result.json };
        await prompt.render(phoneFailureView(request, result.name));
        if (await prompt.choice() !== 'retry' || lifetime.aborted) return denied;
      }
      active.prompt = prompt;
      active.waiting = waitingView(request, this.platform, attachment);
      for (;;) {
        await prompt.render(active.waiting);
        if (lifetime.aborted) return denied;
        const result = await window.webContents.executeJavaScript(authenticationScript(request), true);
        const outcome = parseOutcome(result);
        if (lifetime.aborted || (!outcome.ok && outcome.name === 'AbortError')) return denied;
        if (outcome.ok) return outcome.json.length > 65536 ? denied : { responseJson: outcome.json };
        // The site keeps waiting while the person reads why and may retry the
        // same consented request; the ceremony timeout still bounds it.
        await prompt.render(failedView(request, outcome.name, this.platform));
        if (await prompt.choice() !== 'retry' || lifetime.aborted) return denied;
      }
    }) ?? denied;
  }

  /** For local tabs, Chromium owns the request. The sheet only selects one
   * credential from the event and never initiates a second assertion. */
  selectAccount(parent: BrowserWindow, request: BrowserWebAuthnRequest, accounts: readonly Electron.WebAuthnAccount[], signal: AbortSignal): Promise<string | undefined> {
    return this.withSheet(parent, request, signal, async (active, _window, prompt) =>
      this.chooseAccount(active, accounts, prompt));
  }

  private async withSheet<T>(
    parent: BrowserWindow, request: BrowserWebAuthnRequest, signal: AbortSignal,
    interact: (active: Ceremony, window: BrowserWindow, prompt: WebAuthnPrompt, signal: AbortSignal) => Promise<T>,
  ): Promise<T | undefined> {
    if (this.active || signal.aborted || parent.isDestroyed()) return;
    const controller = new AbortController();
    const active: Ceremony = { url: request.origin + brokerPath, request, abort: () => controller.abort() };
    this.active = active;
    signal.addEventListener('abort', active.abort, { once: true });
    const timer = setTimeout(active.abort, CEREMONY_TIMEOUT_MS);
    const abortWindow = () => { if (active.window && !active.window.isDestroyed()) active.window.destroy(); };
    // A destroyed renderer may never resolve a pending executeJavaScript.
    // Always release the broker on cancellation, even during setup or consent.
    const canceled = new Promise<undefined>(resolve => {
      controller.signal.addEventListener('abort', () => resolve(undefined), { once: true });
    });
    parent.once('closed', active.abort);
    try {
      this.assets ??= this.loadAssets();
      const assets = await Promise.race([this.assets, canceled]);
      if (!assets || controller.signal.aborted) return;
      active.document = promptDocument(assets, randomBytes(18).toString('base64'));
      const window = new BrowserWindow({
        parent, modal: true, show: false, useContentSize: true, width: PROMPT_WIDTH, height: 240,
        resizable: false, minimizable: false, maximizable: false, fullscreenable: false,
        title: 'Sign in · ' + request.origin, backgroundColor: promptBackground(assets.tokens, nativeTheme.shouldUseDarkColors),
        webPreferences: { session: this.profile, contextIsolation: true, nodeIntegration: false, sandbox: true, webSecurity: true, devTools: false, navigateOnDragDrop: false, spellcheck: false },
      });
      active.window = window;
      window.setMenu(null);
      window.once('closed', active.abort);
      window.on('page-title-updated', event => event.preventDefault());
      window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
      window.webContents.on('will-navigate', event => event.preventDefault());
      window.webContents.on('will-redirect', event => event.preventDefault());
      window.webContents.on('will-attach-webview', event => event.preventDefault());
      window.webContents.once('render-process-gone', active.abort);
      await Promise.race([window.loadURL(active.url), canceled]);
      if (controller.signal.aborted) return;
      const prompt = new WebAuthnPrompt(window);
      await Promise.race([prompt.install(), canceled]);
      if (controller.signal.aborted) return;
      const result = await Promise.race([interact(active, window, prompt, controller.signal), canceled]);
      return controller.signal.aborted ? undefined : result;
    } catch { return; }
    finally {
      clearTimeout(timer);
      signal.removeEventListener('abort', active.abort);
      parent.removeListener('closed', active.abort);
      controller.abort();
      active.window?.removeListener('closed', active.abort);
      abortWindow();
      if (this.active === active) this.active = undefined;
    }
  }
  dispose(): void {
    this.active?.abort();
    this.profile.protocol.unhandle('https');
    this.profile.protocol.unhandle('http');
    this.profile.webRequest.onBeforeRequest(null);
    this.profile.off('select-webauthn-account', this.selectRemoteAccount);
  }

  private async chooseAccount(active: Ceremony, accounts: readonly Electron.WebAuthnAccount[], prompt: WebAuthnPrompt): Promise<string | undefined> {
    await prompt.render(accountsView(active.request, accounts));
    const choice = await prompt.choice();
    if (this.active !== active || !choice.startsWith('account:')) return undefined;
    const credential = accounts[Number(choice.slice('account:'.length))]?.credentialId;
    if (active.waiting) await prompt.render(active.waiting);
    return credential;
  }
}

function parseOutcome(value: unknown): Outcome {
  if (typeof value === 'object' && value !== null) {
    if ('json' in value && typeof value.json === 'string') return { ok: true, json: value.json };
    if ('name' in value && typeof value.name === 'string') return { ok: false, name: value.name.slice(0, 64) };
  }
  return { ok: false, name: 'UnknownError' };
}

/** Fixed program; the request is data, including when it contains JS metacharacters.
 * It reports the DOMException name so the sheet can say what went wrong. */
export function authenticationScript(request: BrowserWebAuthnOptions): string {
  return `(async () => {
    try {
      const options = JSON.parse(${JSON.stringify(request.optionsJson)});
      const publicKey = PublicKeyCredential.${request.operation === 'create' ? 'parseCreationOptionsFromJSON' : 'parseRequestOptionsFromJSON'}(options);
      const credential = await navigator.credentials.${request.operation}({publicKey, signal: window.elevenexPrompt.signal});
      if (!(credential instanceof PublicKeyCredential)) return { name: 'NotSupportedError' };
      return { json: JSON.stringify(credential.toJSON()) };
    } catch (error) {
      return { name: error && typeof error.name === 'string' ? error.name : 'UnknownError' };
    }
  })()`;
}
