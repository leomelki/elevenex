# Browser agent engine

Task-owned JavaScript execution and real Playwright for desktop Electron and
runtime Chromium. Read the [architecture and API](../../docs/browser-playwright.md)
and [design research](../../docs/browser-agent.md).

- `engine.ts` owns per-conversation code workers, deadlines and idle expiry.
- `worker-source.ts`, `realm-data.ts` and `playwright-facade.ts` define the code
  realm and its JSON-only, opaque-handle facade. Closures stay in that realm.
- `playwright-worker-client.ts` owns the separate Playwright worker and live
  browser-session leases in main. `playwright-worker-host.ts` proxies those fixed
  capabilities. Main can revoke/clean up a lease while Playwright is unresponsive.
- `playwright-broker.ts` delegates public methods to pinned Playwright objects;
  `playwright-policy.ts` defines membership, `playwright-routes.ts` bridges route
  predicates and callbacks, `playwright-http.ts` confines Node-side HTTP to the
  task proxy, and `artifacts.ts` owns private paths and file budgets.
- `playwright-transport.ts` virtualizes an in-memory browser containing only
  authorized task pages. `protocol-lease.ts` aborts paused requests before detach;
  `nested-session.ts` scopes runtime frame/worker sessions without private APIs.
- `interactions.ts` and `interaction-controller.ts` own durable human requests.
  `element-picker-direct.ts` captures main-document/open-shadow elements through
  the explicit human/document lease. Framed picks use the inspection worker.
  Both paths share `element-snapshot.ts` identity, crop and pixel validation.
  `picker-hover.ts` bounds live hit testing independently of ordered page input;
  `picker-source.ts` budgets optional development source hints.
- `broker.ts`, `target.ts` and `cdp-policy.ts` retain first-version code helpers.
- `host.ts` defines privileged adapters; `transport.ts` validates wire payloads.
  Optional `acquire` is called only by explicit `browser.page`/`tabs.get` code,
  before read-only `get`. Adapters reject explicit user blocks and foreign
  conversation owners. Ordinary human input allows fresh acquisition, which
  cancels pending help tickets without completing them. Native site requests and
  authentication retain their normal resolution. Transport attachment/reconnect
  never acquires authority.
- `presentation.ts` validates bounded progress/cursor metadata and owns each
  page's latest feedback and one coalescing timer. `playwright-presentation.ts`
  resolves visible locator geometry without causing page input. Only explicit
  live page capabilities can publish it; renderer chrome owns all animation.

Build with `pnpm --filter @elevenex/browser-agent build`. esbuild embeds the
trusted worker so the desktop and browser host can load it without an adjacent
worker file. Playwright and its assertions remain external runtime packages and
are part of the browser host, in the app and on servers. No browser is launched by this package:
Elevenex owns the task profile and supplies only private page connections.

Run `pnpm --dir apps/browser-host test` from the repository root for Chromium
integration tests. The desktop suite, native Electron fixtures and the
engine's `mcp` crate exercise their respective boundaries.

Human element inspection captures bounded JPEG pixels through the existing scoped target in the inspection worker. `element-snapshot` owns visible CSS crop geometry, DPR/zoom/scroll mapping, image dimensions and stale-capture checks. Snapshot metadata never grants authority; only the live confirmed-locator path validates page/frame/DOM identity. See [visual element mentions](../../docs/browser-element-mentions.md) for sharing, image associations and retention.
