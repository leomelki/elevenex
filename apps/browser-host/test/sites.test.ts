import assert from 'node:assert/strict';
import type { IncomingHttpHeaders } from 'node:http';
import { after, test } from 'node:test';
import { Engine, site } from './engine.js';

const page = `<script>addEventListener('load', async () => {
  let watched = false;
  const bait = new Error();
  Object.defineProperty(bait, 'stack', { get: () => { watched = true; return ''; } });
  console.debug(bait);
  const source = 'postMessage(navigator.userAgent)';
  const worker = new Worker(URL.createObjectURL(new Blob([source])));
  const inWorker = await new Promise(resolve => { worker.onmessage = message => resolve(message.data); });
  window.seen = { agent: navigator.userAgent, webdriver: navigator.webdriver, inWorker, watched,
    brands: navigator.userAgentData.brands.map(({ brand }) => brand),
    globals: Object.getOwnPropertyNames(window).filter(name => /playwright|patchright|puppeteer|__pw|cdc_/i.test(name)) };
});</script>`;
let headers: IncomingHttpHeaders = {};
const web = site((request, response) => {
  if (request.url === '/') headers = request.headers;
  response.setHeader('content-type', 'text/html').end(page);
});
after(async () => (await web).server.close());

test('a site sees an ordinary browser', async () => {
  const { url } = await web, engine = await Engine.start();
  const { value } = await engine.run(`const page = await context.newPage(); await page.goto('${url}');
    await page.waitForFunction('window.seen'); return await page.evaluate('window.seen');`);
  const seen = value as { agent: string; webdriver: boolean; inWorker: string; watched: boolean; brands: string[]; globals: string[] };
  assert.match(seen.agent, /^Mozilla\/5\.0 \(.+\) AppleWebKit\/537\.36 \(KHTML, like Gecko\) Chrome\/\d+\.0\.0\.0 Safari\/537\.36( Edg\/\d+\.0\.0\.0)?$/);
  assert.equal(seen.agent.includes(' Edg/'), seen.brands.includes('Microsoft Edge'));
  assert.deepEqual([seen.webdriver, seen.watched, seen.globals], [false, false, []]);
  assert.deepEqual([seen.inWorker, headers['user-agent']], [seen.agent, seen.agent]);
  assert.equal(await engine.stop(), 0);
});
