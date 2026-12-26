import type { HttpTransport } from './transport';

// Chromium routes this exact origin to the shell session. It never uses DNS.
export function desktopTransport(): HttpTransport {
  return {
    baseUrl: (scope, request) => 'https://backend.elevenex.invalid/' + scope + '/' + request,
    fetch: (url, init) => fetch(url, init),
    observe(sample) {
      // PerformanceObserver receives entries even when the timeline is cleared.
      // Keep long-running windows bounded and avoid storing any resource URLs.
      const name = 'elevenex.backend.http';
      performance.measure(name, { end: performance.now(), duration: sample.elapsedMs, detail: sample });
      performance.clearMeasures(name);
    },
  };
}
