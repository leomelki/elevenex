import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createRequire } from 'node:module';
import { promisify } from 'node:util';
const ffmpeg = createRequire(new URL('../../../apps/browser-host/package.json', import.meta.url))('ffmpeg-static');

// Every state of the Apps panel in both themes, with one real picture that goes
// through the decoder. `real-app.mjs` has the engine and a real app.
export default async function* (capture) {
  const { stdout: picture } = await promisify(execFile)(ffmpeg, ['-nostdin', '-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=640x400:rate=1', '-frames:v', '1',
    '-threads', '1', '-c:v', 'libx264', '-profile:v', 'baseline', '-level:v', '4.2', '-preset', 'ultrafast', '-tune', 'zerolatency', '-f', 'h264', 'pipe:1'],
  { encoding: 'buffer', timeout: 10_000, maxBuffer: 500_000 });
  await capture.evaluate(() => { location.href = '/task-apps'; });
  const app = (work, ...args) => capture.component('ex-task-apps-demo', work, ...args);
  await capture.waitFor(() => { const demo = document.querySelector('ex-task-apps-demo'); return demo && globalThis.ng?.getComponent(demo)?.fixture.views; });
  await capture.viewport(440, 680);
  await capture.reducedMotion(true);
  const says = text => capture.waitFor(text => document.querySelector('ex-task-apps').textContent.includes(text), text);
  const live = async number => {
    await app((component, { bytes, number }) => { component.fixture.show('live'); component.fixture.deliver(Uint8Array.from(bytes), number); }, { bytes: [...picture], number });
    await capture.waitFor(() => document.querySelector('ex-app-stream canvas:not([hidden])'));
  };
  const said = () => app(component => component.fixture.said);
  const shot = (name, inspect) => ({ name, selector: 'ex-task-apps', ...(inspect ? { inspect } : {}) });

  for (const theme of ['light', 'dark']) {
    await capture.theme(theme);
    await app(component => component.fixture.setRun({}));
    await live(1);
    await capture.click('ex-app-stream canvas');
    await capture.press('a');
    await capture.press('ArrowLeft');
    const inputs = (await said()).flatMap(message => message.input ?? []);
    assert.ok(inputs.some(input => input.kind === 'text' && input.text === 'a'));
    assert.ok(inputs.some(input => input.kind === 'key' && input.code === 'ArrowLeft' && !input.down));
    const down = inputs.findLast(input => input.kind === 'down');
    assert.ok(Math.abs(down.x - 320) < 3 && Math.abs(down.y - 200) < 3, 'the middle of the picture is the middle of the app');
    yield shot(theme + '-controlling', ['ex-app-stream .hint']);
    await capture.press('Escape', 8);
    await capture.waitFor(() => document.activeElement?.matches('ex-app-stream .viewport'));
    assert.deepEqual((await said()).at(-1), { release: true });
    yield shot(theme + '-live', ['ex-app-stream canvas', 'ex-task-apps ex-view-tabs', 'ex-app-stream .hint']);
    await capture.click('ex-app-stream canvas');
    await app(component => component.fixture.refuse('permission'));
    await says('Allow Accessibility');
    yield shot(theme + '-refused', ['ex-app-stream .hint.error']);

    for (const [sight, text] of [['waiting', 'No window yet'], ['locked', 'Paused'], ['failed', 'show the window']]) {
      await app((component, sight) => component.fixture.show(sight, sight === 'failed' ? 'Windows could not encode the picture.' : null), sight);
      await says(text);
      yield shot(`${theme}-${sight}`, ['ex-app-stream .message']);
    }
    const views = await app(component => component.fixture.views);
    await capture.click('ex-app-stream .message button');
    assert.equal(await app(component => component.fixture.views), views + 1);
    await live(1);
    await capture.click('ex-task-apps button[aria-label=Logs]');
    await says('Listening for changes.');
    yield shot(theme + '-logs');
    await app(component => component.fixture.setRun({ problem: 'macos-accessibility' }));
    await says('Allow Accessibility');
    yield shot(theme + '-watching-only', ['ex-task-app-setup']);
    await capture.click('ex-task-apps button[aria-label=Logs]');

    await app(component => component.fixture.setRun({ state: 'exited', exitCode: 1 }));
    await says('Exit code 1');
    yield shot(theme + '-broke', ['ex-task-apps .ended button']);
    await app(component => component.fixture.setRun({ state: 'failed', detail: 'pnpm is not installed or not on the PATH.' }));
    await says('not on the PATH');
    yield shot(theme + '-never-ran');
    await app(component => component.fixture.ask());
    await capture.waitFor(() => document.querySelector('.request .command')?.textContent === 'pnpm run desktop:dev');
    yield shot(theme + '-asks', ['.request .command', '.request button[data-variant=primary]']);
    await app(component => component.fixture.ask('macos-session'));
    await says('Unlock the Mac');
    yield shot(theme + '-asks-with-setup', ['ex-task-app-setup']);
    await capture.click('.request button[data-variant=primary]');
    await says('Starting…');
    yield shot(theme + '-starting');
  }
  await app(component => { component.fixture.runs = []; component.fixture.changes.next(41); });
  await says('No apps yet');
  yield shot('dark-none');
}
