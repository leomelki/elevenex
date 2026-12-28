import type { PhoneProgress } from './webauthn-phone';
import type { BrowserWebAuthnOptions, BrowserWebAuthnRequest } from '@elevenex/shared';

/** What the authentication sheet shows. Pure data: the fixed in-page controller
 * writes these strings with `textContent`, never as markup. */
export type PromptPhase = 'confirm' | 'waiting' | 'accounts' | 'failed' | 'phone';
export type PromptChoice = 'continue' | 'retry' | 'phone' | 'cancel' | `account:${number}`;
export interface PromptAccount { readonly name: string; readonly detail: string; readonly initial: string }
export interface PromptView {
  readonly phase: PromptPhase;
  readonly title: string;
  /** The exact engine-validated origin, shown in mono beside the title. */
  readonly origin: string;
  readonly detail: string;
  /** Quiet line under the detail; empty hides it. */
  readonly note: string;
  /** Live progress line in the footer; empty hides it. */
  readonly status: string;
  readonly qr?: string;
  readonly alternative?: string;
  readonly primary: { readonly label: string; readonly choice: 'continue' | 'retry' | 'phone' } | null;
  readonly secondary: string;
  readonly accounts: readonly PromptAccount[];
  /** Read to assistive technology when the sheet changes phase. */
  readonly announce: string;
}
export interface AuthenticatorAccount { readonly displayName?: string; readonly name?: string }
export type PromptPlatform = 'win32' | 'touchID' | 'mac' | 'other';

const MAX_LABEL = 120;
const bounded = (value: string) => value.length > MAX_LABEL ? value.slice(0, MAX_LABEL - 1) + '…' : value;

/** The host as URL parsing normalizes it: IDNs stay in punycode, so a lookalike
 * name cannot borrow another site's letters, and a non-default port stays visible. */
export function promptHost(origin: string): string {
  try { return new URL(origin).host || origin; } catch { return origin; }
}

export function promptPlatform(platform: NodeJS.Platform): PromptPlatform {
  return platform === 'win32' ? 'win32' : platform === 'darwin' ? 'mac' : 'other';
}

/** Attachment is a requirement on creation. Transports on existing credentials
 * are only hints, so never use them to rule out an authenticator. */
export function attachmentFor(request: BrowserWebAuthnOptions): 'platform' | 'cross-platform' | undefined {
  if (request.operation !== 'create') return;
  const options: unknown = JSON.parse(request.optionsJson);
  if (!options || typeof options !== 'object' || !('authenticatorSelection' in options)) return;
  const selection = options.authenticatorSelection;
  if (!selection || typeof selection !== 'object' || !('authenticatorAttachment' in selection)) return;
  const attachment = selection.authenticatorAttachment;
  return attachment === 'platform' || attachment === 'cross-platform' ? attachment : undefined;
}

type Attachment = ReturnType<typeof attachmentFor>;

function methodDetail(platform: PromptPlatform, attachment: Attachment): string {
  if (platform === 'win32') {
    if (attachment === 'platform') return 'Continue with Windows Hello on this PC.';
    if (attachment === 'cross-platform') return 'Choose a security key or a nearby phone if Windows offers it.';
    return 'Choose Windows Hello, a security key or a nearby phone in Windows Security. Options depend on this PC and the site.';
  }
  if (platform === 'touchID' && attachment !== 'cross-platform') {
    return attachment === 'platform' ? 'Use Touch ID on this Mac.' : 'Use Touch ID on this Mac or a connected security key.';
  }
  if (attachment === 'platform') return 'This site requires a passkey on this computer. Choose another sign-in method on the site.';
  if (platform === 'mac') return 'This Mac build supports security keys only. Touch ID and phone sign-in are unavailable.';
  return 'Use a connected security key. Phone sign-in is unavailable here.';
}

export function confirmView(request: BrowserWebAuthnRequest, platform: PromptPlatform, attachment?: Attachment, phoneAvailable = false): PromptView {
  const host = promptHost(request.origin);
  const title = request.operation === 'create' ? 'Create a passkey for ' + host : 'Sign in to ' + host;
  const touch = platform === 'touchID' && attachment !== 'cross-platform';
  const unavailable = attachment === 'platform' && platform !== 'win32' && !touch;
  const phone = phoneAvailable && attachment !== 'platform' && platform !== 'win32';
  const detail = phone
    ? 'Scan a QR code with a nearby phone, or use ' + (touch ? 'Touch ID or a security key on this Mac.' : 'a security key on this computer.')
    : methodDetail(platform, attachment);
  const label = platform === 'win32' ? 'Open Windows Security' : touch ? 'Continue' : 'Use security key';
  return {
    phase: 'confirm', title, origin: request.origin, detail,
    note: unavailable ? 'The remote computer’s sign-in methods are never used.' : 'Your passkey stays on the device you choose. Agents can’t use it.',
    ...(phone ? { alternative: touch ? 'Touch ID or key' : 'Security key' } : {}),
    status: '', primary: unavailable ? null : phone ? { label: 'Use phone', choice: 'phone' } : { label, choice: 'continue' },
    secondary: unavailable ? 'Close' : 'Cancel', accounts: [],
    announce: title,
  };
}

export function phoneView(request: BrowserWebAuthnRequest, progress?: PhoneProgress): PromptView {
  const qr = progress && 'qr' in progress ? progress.qr : undefined;
  const verify = progress && 'status' in progress && progress.status === 'verify';
  const title = qr ? 'Scan with your phone' : verify ? 'Check your phone' : progress ? 'Phone detected' : 'Connect your phone';
  const status = qr ? 'Waiting for your phone…' : verify ? 'Waiting for approval…' : progress ? 'Connecting…' : 'Preparing QR code…';
  return {
    phase: 'phone', title, origin: request.origin, ...(qr ? { qr } : {}),
    detail: verify ? 'Confirm the site on your phone, then approve with your fingerprint, face or screen lock.'
      : qr ? 'Open your phone’s camera and scan this code. Keep Bluetooth on and both devices nearby.'
      : progress ? 'Keep your phone nearby while Elevenex sets up a secure connection.'
      : 'Keep your phone nearby with Bluetooth and internet enabled on both devices.',
    note: '', status, primary: null, secondary: 'Cancel', accounts: [], announce: title + '. ' + status,
  };
}

export function phoneFailureView(request: BrowserWebAuthnRequest, name: string): PromptView {
  const detail = name === 'PhoneBluetooth' ? 'Turn on Bluetooth and allow Elevenex to use it in your privacy settings.'
    : name === 'PhoneRelay' ? 'Your phone was detected, but Elevenex couldn’t reach the passkey service. Check the internet connection on both devices and try again.'
    : name === 'PhoneHandshake' ? 'Your phone was detected, but the secure connection didn’t finish. Close the prompt on your phone and scan a new code.'
    : name === 'PhoneNoCredential' ? 'This phone has no matching passkey for this site.'
    : name === 'PhoneExcluded' ? 'This phone already has a passkey for this account.'
    : name === 'PhoneDenied' ? 'The phone declined the request or the code expired.'
    : name === 'PhoneUnsupported' ? 'This request needs a feature that phone sign-in doesn’t support.'
    : name === 'PhoneSecurity' ? 'The site or passkey could not be verified.'
    : 'Check Bluetooth, your internet connection and the phone’s proximity, then try again.';
  return { ...failedView(request, name), title: 'Couldn’t use your phone', detail, announce: detail,
    primary: { label: 'Choose method', choice: 'retry' } };
}

export function waitingView(request: BrowserWebAuthnRequest, platform: PromptPlatform, attachment?: Attachment): PromptView {
  const keyOnly = platform === 'other' || platform === 'mac' || (platform === 'touchID' && attachment === 'cross-platform');
  const title = keyOnly ? 'Touch your security key' : 'Follow your device’s prompt';
  return {
    phase: 'waiting', title, origin: request.origin,
    detail: keyOnly ? 'Insert it if it isn’t plugged in, then touch it when it blinks.' : methodDetail(platform, attachment),
    note: platform === 'win32' && attachment !== 'platform' ? 'For a phone, turn on Bluetooth on both devices and scan the QR code shown by Windows.' : '',
    status: keyOnly ? 'Waiting for your key…' : platform === 'win32' ? 'Waiting for Windows…' : 'Waiting for your Mac…',
    primary: null, secondary: 'Cancel', accounts: [], announce: title,
  };
}

export function accountsView(request: BrowserWebAuthnRequest, accounts: readonly AuthenticatorAccount[]): PromptView {
  const title = 'Choose an account';
  return {
    phase: 'accounts', title, origin: request.origin,
    detail: 'Choose a passkey for ' + promptHost(request.origin) + '.',
    note: '', status: '', primary: null, secondary: 'Cancel',
    accounts: accounts.map(account => {
      const name = bounded(account.displayName || account.name || 'Account');
      const detail = account.displayName && account.name && account.name !== account.displayName ? bounded(account.name) : '';
      return { name, detail, initial: [...name.trim()][0]?.toLocaleUpperCase() ?? '·' };
    }),
    announce: title + ', ' + accounts.length + ' accounts',
  };
}

/** `name` is the DOMException name from the local `navigator.credentials` call. */
export function failedView(request: BrowserWebAuthnRequest, name: string, platform: PromptPlatform = 'other'): PromptView {
  const host = promptHost(request.origin);
  const title = request.operation === 'create' ? 'Couldn’t create a passkey for ' + host : 'Couldn’t sign in to ' + host;
  const detail =
    name === 'InvalidStateError' ? 'This key already holds a passkey for this site. Try another key.'
    : name === 'NotSupportedError' ? 'Your device can’t do what this site asks for.'
    : name === 'SecurityError' ? 'This site isn’t allowed to use that passkey.'
    : name === 'NotAllowedError' ? 'Your device didn’t respond in time, or the request was canceled.'
    : 'Your device couldn’t finish the request.';
  return {
    phase: 'failed', title, origin: request.origin, detail,
    // Electron 45 exposes no security-key PIN entry; such keys fail as NotAllowedError.
    note: platform !== 'win32' && name === 'NotAllowedError' ? 'Keys that ask for a PIN can’t be used here yet.' : '',
    status: '', primary: { label: 'Try again', choice: 'retry' }, secondary: 'Close', accounts: [],
    announce: title + '. ' + detail,
  };
}

/** Choices come back from the document as strings; accept only known ones. */
export function promptChoice(value: unknown, accounts = 0): PromptChoice {
  if (value === 'continue' || value === 'retry' || value === 'phone') return value;
  if (typeof value === 'string' && /^account:\d{1,2}$/.test(value)) {
    const index = Number(value.slice('account:'.length));
    if (index < accounts) return `account:${index}`;
  }
  return 'cancel';
}
