// Checkout reads can wait for a cold filesystem scan before the first byte.
// The engine stops at 165 seconds, and the desktop lease lasts 190 seconds.
export const checkoutReadMs = 180_000;

// Bound retries across the entire scope. During an outage, a page of
// independent reads must not turn into a second wave of identical traffic.
export class ReadRetryBudget {
  private readonly attempts: number[] = [];

  take(): boolean {
    const now = performance.now();
    while (this.attempts.length && now - this.attempts[0]! >= 5000) this.attempts.shift();
    if (this.attempts.length >= 4) return false;
    this.attempts.push(now);
    return true;
  }
}

export function waitToRetry(signal: AbortSignal): Promise<void> {
  return new Promise(resolve => {
    const finish = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', finish);
      resolve();
    };
    const timer = setTimeout(finish, 300 + Math.floor(Math.random() * 450));
    signal.addEventListener('abort', finish, { once: true });
    if (signal.aborted) finish();
  });
}

// Keep a single timer per operation. Incoming chunks only update the idle
// deadline. The hard limit stays below the desktop's 190-second lease.
export function requestDeadline(controller: AbortController, timeoutMs: number | null, remoteRead: boolean) {
  const start = performance.now();
  const limit = start + 180_000;
  let expires = start + (timeoutMs ?? 0);
  const check = () => {
    const remaining = expires - performance.now();
    if (remaining > 0) timer = setTimeout(check, Math.ceil(remaining));
    else controller.abort();
  };
  let timer = timeoutMs === null ? undefined : setTimeout(check, timeoutMs);
  return {
    progress: remoteRead && timeoutMs === 30_000
      ? () => { expires = Math.min(limit, performance.now() + 30_000); }
      : undefined,
    dispose: () => clearTimeout(timer),
  };
}
