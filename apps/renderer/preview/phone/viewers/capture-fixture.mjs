// Called only by the disposable Electron capture. Install on the preview's own phone instance.
export async function installViewers(phone, media) {
  if (!document.querySelector('ex-phone-demo')) throw new Error('Use the isolated phone preview.');
  const engine = phone.connection.engine;
  const taskId = 11;
  const first = '00000000-0000-4000-8000-000000000001';
  const second = '00000000-0000-4000-8000-000000000002';
  const request = '00000000-0000-4000-8000-000000000003';
  const run = '00000000-0000-4000-8000-000000000004';
  const ended = '00000000-0000-4000-8000-000000000005';
  const blank = '00000000-0000-4000-8000-000000000006';
  const encoder = new TextEncoder();
  const bytes = text => encoder.encode(text).length;
  const createdAt = '2026-12-30T09:30:00.000Z';
  const app = (id, name, state) => ({
    taskId, id, name, command: ['pnpm', 'demo', '--label', 'Retry payment'], sessionId: 101, folder: 'samples/checkout',
    createdAt, endedAt: state === 'exited' ? createdAt : null, exitCode: state === 'exited' ? 0 : null,
    problem: null, detail: null, window: state === 'running', state,
  });
  const apps = [app(request, 'Payment inspector', 'asking'), app(run, 'Checkout simulator', 'running'), app(ended, 'Checkout tests', 'exited')];
  const tab = (id, title, url, driver) => ({
    id, title, url, driver, agentSessionId: 101, by: driver, generation: 1, displayEpoch: 1, workflows: [],
    loading: false, ready: true, canGoBack: true, canGoForward: false, waiting: false, error: null, errors: 0,
    width: 'full', theme: 'system', slowNetwork: false,
  });
  const browser = {
    scopeId: phone.connection.state().scope.id, taskId, active: first, revision: 1, privacy: 'content-withheld',
    ports: [3000, 4200], controlsFocus: 0, picking: false, feedback: false, picked: null, pickerMessage: null, surfaceEpoch: 0,
    tabs: [tab(first, 'Checkout preview', 'http://localhost:3000/checkout', 'you'),
      tab(second, 'Payment dashboard', 'http://localhost:3000/payments', 'agent'),
      { ...tab(blank, '', '', 'you'), agentSessionId: null, canGoBack: false, ready: false }],
  };
  const page = (id, format, title, revision, content, options = {}) => {
    const bundle = options.bundle;
    const size = format === 'image' ? atob(content.split(',')[1]).length :
      bytes(content) + (bundle?.files.reduce((sum, item) => sum + atob(item.base64).length, 0) ?? 0);
    return { artefact: { taskId, id, format, title, revision, bytes: size, sessionId: 101, entry: !!options.entry,
      versionLabel: options.versionLabel, folder: options.folder ?? ['Review'], publishedAt: createdAt, parts: options.parts ?? [] },
      content, bundle };
  };
  const chart = JSON.stringify({ type: 'bar', unit: 'ms', labels: ['Initial', 'Retry 1', 'Retry 2', 'Retry 3', 'Complete'],
    series: [{ label: 'Before', values: [27, 38, 65, 92, 111] }, { label: 'After', values: [20, 25, 30, 45, 54] }] });
  const image = 'data:image/png;base64,' + media.png;
  const md = '# Retry strategy\n\nUse one payment key across retries. A timeout can hide a successful payment.\n\n' +
    '## Rules\n\n- Keep the **original key**.\n- Ask the service for the last result.\n- Show a receipt before retrying.\n\n' +
    '## Example\n\n~~~ts\nconst key = payment.id;\nawait reconcile(key);\n~~~\n\n' +
    '![external](https://invalid.invalid/never-load.png)\n\n<script>throw Error("never run")</script>';
  const docs = [
    page('retry', 'markdown', 'Retry strategy', 2, md, { folder: [], entry: true, versionLabel: 'Ready to review',
      parts: [{ id: 'retry-strategy', label: 'Retry strategy' }, { id: 'rules', label: 'Rules' }, { id: 'example', label: 'Example' }] }),
    page('latency', 'chart', 'Payment latency', 3, chart, { parts: [{ id: 'series-0', label: 'Before' }, { id: 'series-1', label: 'After' }] }),
    page('receipt', 'image', 'Receipt preview', 1, image),
    page('report', 'html', 'Checkout report', 4, '<!doctype html><h1>Checkout report</h1><p>All 18 checks passed.</p>' +
      '<img src="https://invalid.invalid/image.png"><script>throw Error("must stay inert")</script>' +
      '<h2 id="retry">Retry flow</h2><p>Use one request key per payment.</p>', { folder: ['Review', 'Evidence'],
      parts: [{ id: 'retry', label: 'Retry flow' }], bundle: { entryPage: 'index.html', files: [
        { path: 'proof/summary.html', base64: btoa('<h1>Summary</h1><p id="proof">The payment settled once.</p>') },
        { path: 'proof/receipt.png', base64: media.png },
      ] } }),
    page('broken', 'image', 'Incomplete picture', 1, 'data:image/png;base64,' + media.png.slice(0, 48), { folder: ['Review', 'Evidence'] }),
    page('notes', 'text', 'Previous run', 1, 'Posted once. No duplicate charges.', { folder: [] }),
    page('retry', 'text', 'Retry strategy', 1, 'Keep a stable key.', { folder: [] }),
  ];
  const stats = phone.trial = {
    first, second, blank, request, run, ended, docs, apps, browser, requests: [], sockets: [], mode: 'normal',
    output: Array.from({ length: 68 }, (_, i) => (i + 1) + '  Payment ' + (8391 + i) + '  ✓  settled once').join('\n'),
    copied: [], cancelled: 0,
  };
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: {
    writeText: async text => { if (stats.denyCopy) throw new Error('No clipboard'); stats.copied.push(text); },
  } });
  const original = engine.request.bind(engine);
  engine.request = async (target, resource, decode, options) => {
    if (!['browser', 'apps', 'artefacts'].includes(resource.kind)) return original(target, resource, decode, options);
    if (target.taskId !== taskId || target.scopeId !== phone.connection.state().scope?.id) throw new Error('Wrong viewer scope.');
    stats.requests.push(resource);
    const error = message => ({ ok: false, error: { code: 'http', status: 404, message } });
    if (stats.hold) await new Promise(resolve => { stats.resume = resolve; options?.signal?.addEventListener('abort', resolve, { once: true }); });
    if (options?.signal?.aborted) { stats.cancelled++; return error('Cancelled'); }
    if (stats.fail) return error('The requested resource is unavailable.');
    let value;
    if (resource.kind === 'browser') {
      browser.scopeId = target.scopeId;
      value = browser;
    } else if (resource.kind === 'apps') {
      if (resource.output) {
        const start = resource.after ?? 0;
        value = { text: new TextDecoder().decode(encoder.encode(stats.output).slice(start)), next: bytes(stats.output), gap: false, more: false };
      } else if (resource.body) {
        const action = resource.body.type, active = apps.find(app => app.id === resource.runId);
        if (!active) return error('No such app');
        if (action === 'again') {
          value = { ...active, id: crypto.randomUUID(), state: 'starting' };
          apps.unshift(value);
        } else {
          active.state = { stop: 'stopped', decline: 'declined', allow: 'running' }[action] ?? active.state;
          value = { accepted: true };
        }
      } else value = { apps: stats.empty ? [] : apps };
    } else if (!resource.id) {
      value = { taskId, items: stats.empty ? [] : docs.slice(resource.after ? 5 : 0, resource.after ? 6 : 5).map(doc => doc.artefact),
        next: resource.after || stats.empty ? null : 17 };
    } else if (resource.versions) {
      value = { taskId, items: docs.filter(doc => doc.artefact.id === resource.id).map(doc => doc.artefact), next: null };
    } else {
      value = docs.find(doc => doc.artefact.id === resource.id && (!resource.revision || doc.artefact.revision === resource.revision));
      if (!value) return error('This revision is unavailable.');
    }
    try { return { ok: true, value: decode(structuredClone(value)) }; }
    catch { return error('Invalid fixture reply.'); }
  };

  // Match each requested viewport, including the short area left above a software keyboard.
  const source = new Image();
  source.src = image;
  await source.decode();
  const viewportJpeg = (width, height) => {
    const surface = document.createElement('canvas');
    surface.width = width * 2;
    surface.height = height * 2;
    const ctx = surface.getContext('2d');
    ctx.fillStyle = 'white';
    ctx.fillRect(0, 0, surface.width, surface.height);
    const column = Math.min(surface.width, media.width);
    ctx.drawImage(source, (surface.width - column) / 2, 0, column, column * media.height / media.width);
    const encoded = surface.toDataURL('image/jpeg', .95).split(',')[1];
    surface.width = surface.height = 0;
    return Uint8Array.from(atob(encoded), c => c.charCodeAt(0));
  };
  const h264 = Uint8Array.from(atob(media.h264), c => c.charCodeAt(0));
  const packet = (header, bytes) => {
    const meta = encoder.encode(JSON.stringify(header)), result = new Uint8Array(4 + meta.length + bytes.length);
    new DataView(result.buffer).setUint32(0, meta.length);
    result.set(meta, 4);
    result.set(bytes, meta.length + 4);
    return result.buffer;
  };
  const active = () => browser.tabs.find(item => item.id === browser.active);
  class Wire extends EventTarget {
    readyState = WebSocket.OPEN;
    bufferedAmount = 0;
    messages = [];
    traffic = [];
    width = 300;
    height = 400;
    sequence = 0;
    constructor(view, signal) {
      super();
      this.view = view;
      this.mode = stats.mode;
      signal.addEventListener('abort', () => { this.readyState = WebSocket.CLOSED; }, { once: true });
      queueMicrotask(() => {
        if (this.mode === 'hold') return;
        if (view.kind === 'browser') this.reply({ event: 'state', state: browser });
        else if (this.mode === 'waiting') this.reply({ sight: 'waiting' });
        else { this.picture(17); this.reply({ sight: 'live' }); }
      });
    }
    picture(scene) {
      const packet = new Uint8Array(13 + h264.length), header = new DataView(packet.buffer);
      header.setUint32(0, ++this.sequence);
      header.setUint32(4, scene);
      header.setUint16(8, media.width);
      header.setUint16(10, media.height);
      header.setUint8(12, 1);
      if (this.mode !== 'bad-video') packet.set(h264, 13);
      this.reply(packet.buffer);
    }
    reply(value) {
      const data = value instanceof ArrayBuffer ? value : JSON.stringify(value);
      this.traffic.push(typeof data === 'string' ? { json: data } : { binary: Array.from(new Uint8Array(data)) });
      this.dispatchEvent(new MessageEvent('message', { data }));
    }
    end(code) { this.dispatchEvent(new CloseEvent('close', { code })); }
    send(text) {
      const message = JSON.parse(text);
      this.traffic.push({ sent: message });
      this.messages.push(message);
      if (this.view.kind !== 'browser') return;
      const { id, method, body } = message;
      if (!(id > (this.last ?? 0))) throw new Error('Reused browser request.');
      this.last = id;
      queueMicrotask(() => {
        const result = result => this.reply({ id, result });
        const page = active();
        if (method === 'video') {
          if (body.action !== 'start') return;
          if (this.mode === 'bad-jpeg') { this.reply({ id, failed: true }); return; }
          result(null);
          this.reply(packet({ event: 'video', tabId: page.id, subscription: body.subscription,
            width: this.width, height: this.height, sequence: 1, displayEpoch: page.displayEpoch,
            video: { key: true, codec: 'avc1.42E02A', timestamp: 0, epoch: crypto.randomUUID() } },
            this.mode === 'bad-video' ? new Uint8Array([0]) : h264));
        } else if (method === 'frame') {
          if (body.after && this.mode !== 'bad-jpeg') return;
          this.reply(packet({ id, sequence: body.after + 1, displayEpoch: page.displayEpoch, width: this.width, height: this.height },
            this.mode === 'bad-jpeg' ? new Uint8Array([0]) : viewportJpeg(this.width, this.height)));
        } else if (method === 'layout') {
          this.width = body.width;
          this.height = body.height;
          page.displayEpoch++;
          page.generation++;
          page.ready = body.visible && body.interactive;
          browser.revision++;
          result(browser);
        } else if (method === 'command') {
          const tab = browser.tabs.find(t => t.id === body.tabId);
          if (body.kind === 'new-tab') {
            const id = crypto.randomUUID();
            browser.tabs.push({ ...page, id, title: 'New tab', url: '', driver: 'you' });
            browser.active = id;
          } else if (body.kind === 'select') browser.active = tab.id;
          else if (body.kind === 'close') {
            browser.tabs.splice(browser.tabs.indexOf(tab), 1);
            browser.active = browser.tabs[0]?.id ?? null;
          } else if (body.kind === 'takeover' || body.kind === 'handoff') {
            tab.driver = body.kind === 'takeover' ? 'you' : 'agent';
            tab.waiting = body.kind === 'takeover';
            tab.generation++;
          } else if (body.kind === 'navigate' || body.kind === 'reload' || body.kind === 'back' || body.kind === 'forward') {
            if (body.url) tab.url = body.url;
            tab.error = tab.url.endsWith('/missing') ? 'The task server did not respond.' : null;
            tab.canGoForward = body.kind === 'back';
            tab.generation++;
            tab.displayEpoch++;
          }
          browser.revision++;
          result(browser);
        } else if (method === 'input') result({ generation: body.generation, revision: browser.revision });
        else if (method === 'cancel') result(null);
        else if (method === 'state') result(browser);
      });
    }
  }
  engine.viewer = (target, view, signal) => {
    if (target.taskId !== taskId || target.scopeId !== browser.scopeId || signal.aborted) throw new Error('Wrong viewer target.');
    const wire = new Wire(view, signal);
    stats.sockets.push(wire);
    return wire;
  };
}
