import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtemp, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { chromium, type BrowserContext } from 'patchright-core';
import { browserLaunchOptions } from '../src/chrome/launch.js';
import { userAgentArgs } from '../src/chrome/user-agent.js';
import { browserLaunchOptions as oldOptions, launchRuntimeBrowser } from './zz-old/desktop-browser/runtime-launch.js';
import { RuntimeUserAgents } from './zz-old/desktop-browser/runtime-user-agent.js';
import { Engine } from './engine.js';

const html = `<title>x</title><script>
const caught = []; const bait = () => { const e = new Error(); Object.defineProperty(e, 'stack', { get() { caught.push(1); return ''; } }); return e; };
addEventListener('load', async () => {
  const e = bait(); console.debug(e); await new Promise(r => setTimeout(r, 400));
  const worker = await new Promise(r => { const w = new Worker(URL.createObjectURL(new Blob(['postMessage([navigator.userAgent, navigator.webdriver])']))); w.onmessage = m => r(m.data); });
  await navigator.serviceWorker.register('/sw.js'); await navigator.serviceWorker.ready;
  const gl = document.createElement('canvas').getContext('webgl'), info = gl && gl.getExtension('WEBGL_debug_renderer_info');
  window.report = { webdriver: navigator.webdriver, ua: navigator.userAgent, workerUa: worker[0] === navigator.userAgent, workerWebdriver: worker[1], serviceWorkerUa: await (await fetch('/via-sw')).text() === navigator.userAgent,
    brands: navigator.userAgentData.brands.map(b => b.brand + ' ' + b.version).join(', '), platform: navigator.userAgentData.platform, languages: navigator.languages.join(), plugins: navigator.plugins.length, chrome: typeof window.chrome,
    consoleObserved: caught.length > 0, driverGlobals: Object.getOwnPropertyNames(window).filter(n => /playwright|puppeteer|cdc_|__pw|patchright/i.test(n)).join(), h264: document.createElement('video').canPlayType('video/mp4; codecs="avc1.42E01E"'), gl: info ? gl.getParameter(info.UNMASKED_RENDERER_WEBGL).slice(0, 60) : 'none', scrollbar: innerWidth - document.documentElement.clientWidth };
});
</script><body style="height:4000px">`;
const headers: Record<string, unknown> = {};
const server = createServer((request, response) => {
  if (request.url === '/') { headers['ua'] = request.headers['user-agent']; headers['ch'] = request.headers['sec-ch-ua']; }
  response.setHeader('content-type', request.url === '/sw.js' ? 'text/javascript' : 'text/html');
  response.end(request.url === '/sw.js' ? "addEventListener('activate', e => e.waitUntil(clients.claim())); addEventListener('fetch', e => { if (e.request.url.endsWith('/via-sw')) e.respondWith(new Response(navigator.userAgent)); });" : html);
}).listen(0, '127.0.0.1');
after(() => server.close());
const url = () => `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
const show = (name: string, report: unknown) => console.log('RESULT ' + JSON.stringify({ name, report, header: { ...headers } }));
const read = async (context: BrowserContext) => { const page = await context.newPage(); await page.goto(url()); for (let i = 0; i < 80; i++) { const report = await page.evaluate('window.report ?? null'); if (report) return report; await page.waitForTimeout(100); } return 'no report'; };
const folder = () => mkdtemp(join(tmpdir(), 'elevenex-host-'));

test('new host', async () => {
  const engine = await Engine.start();
  const result = await engine.run(`const page = await context.newPage(); await page.goto('${url()}'); for (let i = 0; i < 80; i++) { const report = await page.evaluate('window.report ?? null'); if (report) return report; await page.waitForTimeout(100); } return 'no report';`);
  show('new host', result.value ?? result.error); await engine.stop();
});
test('old launch', async () => {
  const extension = await folder(); await mkdir(extension, { recursive: true }); await writeFile(join(extension, 'manifest.json'), '{"manifest_version":3,"name":"x","version":"1"}');
  const context = await launchRuntimeBrowser(await folder(), await folder(), oldOptions(extension), async () => { throw Error('no download'); }, AbortSignal.timeout(60000), new RuntimeUserAgents());
  show('old launch ' + context.browser()?.version(), await read(context)); await context.close();
});
test('edge', async () => {
  const options = browserLaunchOptions(), profile = await folder();
  let context = await chromium.launchPersistentContext(profile, { ...options, channel: 'msedge' }); const major = Number(context.browser()!.version().split('.')[0]); await context.close();
  context = await chromium.launchPersistentContext(await folder(), { ...options, channel: 'msedge', args: [...options.args!, ...userAgentArgs(major)] });
  show('edge ' + major, await read(context)); await context.close();
});
