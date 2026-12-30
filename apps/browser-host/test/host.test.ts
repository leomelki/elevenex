import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { after, test } from 'node:test';
import { Engine, site, type TestViewer } from './engine.js';

const shop = site('<title>Shop</title><body style="margin:0"><button style="width:200px;height:100px" onclick="document.title=\'Bought\'">Buy</button>');
after(async () => (await shop).server.close());

const open = (url: string) => `state.page = await context.newPage(); await state.page.goto('${url}'); return await state.page.title();`;
const frame = (viewer: TestViewer, after = 0) => viewer.ask('frame', { tabId: viewer.tab.id, after });

test('an agent opens a page, a person looks at it and clicks', async () => {
  const { url } = await shop, engine = await Engine.start();
  const result = await engine.run(`console.log('hi'); state.page = await context.newPage(); await state.page.goto('${url}');
    await emitImage(await state.page.screenshot()); return await state.page.title();`);
  assert.deepEqual([result.value, result.logs, result.images.length, result.error], ['Shop', ['hi'], 1, undefined]);
  assert.deepEqual([...engine.open], [7]);
  assert.equal((await engine.run('return state.page.url()')).sandboxId, result.sandboxId);

  const viewer = await engine.view();
  await viewer.show();
  await engine.until(() => viewer.tab.ready);
  const picture = await frame(viewer);
  assert.deepEqual([picture.about.width, picture.about.height, picture.data.readUInt16BE()], [800, 600, 0xffd8]);
  await viewer.click(50, 50);
  await engine.until(() => viewer.tab.title === 'Bought');
  assert.equal(viewer.tab.driver, 'you');
  assert.equal(await engine.stop(), 0);
});

test('whoever looked last has the browser', async () => {
  const { url } = await shop, engine = await Engine.start();
  await engine.run(open(url));
  const [first, second] = [await engine.view(), await engine.view()];
  await engine.until(() => first.ended);
  await second.show();
  assert.equal(second.tab.title, 'Shop');
  await engine.stop();
});

test('a cancelled script ends, and so does one that never would', async () => {
  const { url } = await shop, engine = await Engine.start();
  await engine.run(open(url));
  const { id, result } = engine.begin({ do: 'run', task: 7, ports: [], session: 1, code: 'await new Promise(() => setInterval(() => {}, 50))', timeoutMs: 20_000 });
  await delay(100);
  engine.control({ do: 'cancel', id });
  assert.match((await result).error.message, /cancelled/);
  assert.match((await engine.run('while (true) await browser.wait(50)', { timeoutMs: 500 })).error!.message, /timed out/);
  // The pages are still there. What the code remembered is not.
  assert.deepEqual((await engine.run('return [typeof state.page, (await browser.tabs.list()).length]')).value, ['undefined', 1]);
  await engine.stop();
});

test('conversations share the browser, but not their pages', async () => {
  const { url } = await shop, engine = await Engine.start();
  const both = await Promise.all([engine.run(open(url)), engine.run(open(url), { session: 2 })]);
  assert.deepEqual(both.map(result => result.value), ['Shop', 'Shop']);
  const list = await engine.run('return (await browser.tabs.list()).map(tab => tab.owned)');
  assert.deepEqual((list.value as boolean[]).sort(), [false, true]);
  await engine.stop();
});

test('a person is asked, answers, and the conversation goes on', async () => {
  const { url } = await shop, engine = await Engine.start();
  await engine.run(open(url));
  const { requests } = await engine.run(`return (await human.requestAction(state.page, { message: 'Buy it' })).id`);
  assert.equal(requests?.[0]?.status, 'pending');
  const viewer = await engine.view();
  await viewer.show();
  assert.equal(viewer.state!.agentRequests?.length, 1);
  await viewer.command({ kind: 'agent-request-complete', requestId: requests[0].id });
  await engine.until(() => engine.requests.get(requests[0]!.id)?.status === 'completed');

  const again = await engine.run(`state.page = await browser.page('${requests[0].tabId}'); return (await human.requestAction(state.page, { message: 'More' })).id`);
  engine.conversations.delete('7:1');
  await assert.rejects(viewer.command({ kind: 'agent-request-complete', requestId: again.value }));
  await engine.stop();
});

test('tabs come back with the next browser, their address complete', async () => {
  const { url } = await shop, engine = await Engine.start();
  await engine.run(open(url + 'list?page=2#row-9'));
  await engine.call({ do: 'close', task: 7 });
  assert.equal(engine.open.size, 0);
  assert.equal(await engine.stop(true), 0);

  const next = await Engine.start(engine.data);
  const state = await next.call({ do: 'state', task: 7, ports: [3000] });
  assert.deepEqual(state.tabs.map((tab: { url: string }) => tab.url), [url + 'list?page=2#row-9']);
  assert.deepEqual(state.ports, [3000]);
  const viewer = await next.view();
  await viewer.show();
  await next.until(() => viewer.tab.title === 'Shop');
  await next.stop();
});

test('a fifth task takes the place of one nobody uses', async () => {
  const engine = await Engine.start();
  for (const task of [11, 12, 13, 14]) await engine.call({ do: 'state', task, ports: [] });
  for (const task of [11, 13, 14]) await engine.view(task);
  await engine.call({ do: 'state', task: 15, ports: [] });
  assert.deepEqual([...engine.open].sort(), [11, 13, 14, 15]);
  await engine.view(15);
  await assert.rejects(engine.call({ do: 'state', task: 16, ports: [] }), { code: 'too-many-browsers' });
  await engine.stop();
});

test('a viewer that does not keep up loses its place, not the browser', async () => {
  // Every picture is new and hard to compress.
  const { url, server } = await site(`<title>Noise</title><body style="margin:0"><canvas width=1600 height=1200></canvas><script>
    const context = document.querySelector('canvas').getContext('2d'), image = context.createImageData(1600, 1200);
    (function draw() { for (let i = 0; i < image.data.length; i += 65536) crypto.getRandomValues(image.data.subarray(i, i + 65536));
      for (let i = 3; i < image.data.length; i += 4) image.data[i] = 255; context.putImageData(image, 0, 0); requestAnimationFrame(draw); })()</script>`);
  const engine = await Engine.start();
  await engine.run(open(url));
  const viewer = await engine.view();
  viewer.slow = true;
  await viewer.show({ width: 1600, height: 1200 });
  await engine.until(() => viewer.tab.ready);
  let after = 0, refused = false;
  for (let index = 0; index < 60 && !refused && !viewer.ended; index++)
    await frame(viewer, after).then(picture => { after = picture?.about.sequence ?? after; }, () => { refused = true; });
  assert.ok(refused || viewer.ended);
  assert.equal((await engine.run('return 1 + 1')).value, 2);
  await engine.stop();
  server.closeAllConnections(); server.close();
});

test('pages cannot reach the engine', async () => {
  const { url, port } = await shop, engine = await Engine.start(undefined, [port]);
  assert.match((await engine.run(open(url))).error!.message, /control ports/);
  await engine.stop();
});

test('nonsense ends the host, not the machine', async () => {
  const engine = await Engine.start();
  await engine.call({ do: 'state', task: 7, ports: [] });
  const viewer = await engine.view();
  viewer.send('not JSON');
  await engine.until(() => viewer.ended);
  engine.frame(0, Buffer.from('{"do":"unheard of"}'));
  assert.notEqual(await engine.exited, 0);
  await engine.stop();
});
