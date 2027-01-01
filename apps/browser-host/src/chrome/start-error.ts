const startupMessages = {
  dependencies: 'Chromium needs libraries that this Linux does not have. Install Google Chrome or Chromium with its package manager, then Reload.',
  sandbox:
    'This machine does not let Elevenex keep web pages apart from everything else on it, so the browser was not started. Linux 5.13 or newer can do that.',
  incompatible:
    'Chromium is incompatible with this host OS or CPU. Use a supported OS and architecture, then Reload.',
  permissions:
    'Chromium cannot access its executable or application data. Check host permissions and noexec mounts, then Reload.',
  profile:
    'The task browser profile is already in use. Close the other Elevenex that uses this data directory, then Reload.',
  download:
    'Chromium could not be downloaded. Check the browser host connection, proxy, certificates and disk space, then Reload.',
  forwarding: 'Chromium could not forward passkeys to your device. Install the supported Chromium distribution on this machine, then Reload.',
  unavailable:
    'Chromium could not be started on this machine. The log of the engine says more.',
} as const;

/** Only fixed, actionable diagnostics cross the viewer boundary. Playwright errors
 * include argv, profile paths and potentially private proxy/browser output. */
export class BrowserStartError extends Error {
  constructor(readonly reason: keyof typeof startupMessages) {
    super(startupMessages[reason]);
    this.name = 'BrowserStartError';
  }
}

export function browserStartError(error: unknown): BrowserStartError {
  if (error instanceof BrowserStartError) return error;
  const message =
    typeof error === 'object' &&
    error !== null &&
    'message' in error &&
    typeof error.message === 'string'
      ? error.message
      : '';
  if (
    /error while loading shared libraries|host system is missing dependencies|missing libraries:|Library not loaded:/i.test(
      message,
    )
  )
    return new BrowserStartError('dependencies');
  if (
    /GLIBC(?:XX)?_[\d.]+.*not found|Exec format error|bad CPU type|wrong ELF class|not supported on this host/i.test(
      message,
    )
  )
    return new BrowserStartError('incompatible');
  if (
    /No usable sandbox|Chromium sandboxing failed|Running as root without --no-sandbox|Failed to move to new namespace|Failed to unshare|SUID sandbox|sandbox.*(?:permission|not permitted)|apparmor/i.test(
      message,
    )
  )
    return new BrowserStartError('sandbox');
  if (
    /ProcessSingleton|SingletonLock|profile.*(?:in use|already used)/i.test(
      message,
    )
  )
    return new BrowserStartError('profile');
  if (/EACCES|EPERM|permission denied|read-only file system/i.test(message))
    return new BrowserStartError('permissions');
  return new BrowserStartError('unavailable');
}
