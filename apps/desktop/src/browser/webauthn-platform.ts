import type { App, BrowserWindow } from 'electron';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { PromptPlatform } from './webauthn-prompt-view';

// Only a provisioned build has this metadata in its signed app archive.
// Windows already dispatches to the OS, including its cross-device picker.
export async function configureWebAuthn(app: App): Promise<PromptPlatform> {
  if (process.platform === 'win32') return 'win32';
  if (process.platform !== 'darwin') return 'other';
  if (!app.isPackaged) return 'mac';
  const metadata: unknown = await readFile(join(app.getAppPath(), 'package.json'), 'utf8')
    .then(text => JSON.parse(text)).catch(() => undefined);
  if (!metadata || typeof metadata !== 'object' || !('webAuthnAccessGroup' in metadata)) return 'mac';
  const group = metadata.webAuthnAccessGroup;
  if (typeof group !== 'string' || !/^[A-Z0-9]{10}\.app\.elevenex\.desktop\.webauthn$/.test(group)) return 'mac';
  app.configureWebAuthn({ touchID: { keychainAccessGroup: group } });
  return 'touchID';
}

/** A slow/unavailable platform probe must never prevent a phone or roaming
 * key from answering a forwarded request. Only coalesce concurrent probes. */
export class PlatformAvailability {
  private readonly pending = new WeakMap<BrowserWindow, Promise<boolean>>();

  check(parent: BrowserWindow): Promise<boolean> {
    const current = this.pending.get(parent);
    if (current) return current;
    if (parent.isDestroyed()) return Promise.resolve(false);
    const check = this.probe(parent).finally(() => this.pending.delete(parent));
    this.pending.set(parent, check);
    return check;
  }

  private async probe(parent: BrowserWindow): Promise<boolean> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        parent.webContents.executeJavaScript('typeof PublicKeyCredential !== "undefined" && PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable()'),
        new Promise<boolean>(resolve => { timer = setTimeout(() => resolve(false), 2000); }),
      ]) === true;
    } catch { return false; }
    finally { clearTimeout(timer); }
  }
}
