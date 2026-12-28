import assert from 'node:assert/strict';
import { BrowserWindow } from 'electron';

/** A minimised window lets go of the terminal and has it back, with its focus, when it is shown. */
export default async function* (capture) {
  await capture.evaluate(() => { location.href = '/terminal-stream'; });
  const writable = () => capture.waitFor(() => document.querySelector('ex-task-terminal') &&
    window.ng.getComponent(document.querySelector('ex-task-terminal')).attached?.connection?.writable);
  await writable();
  const native = BrowserWindow.getAllWindows().find(window => window.webContents.getURL().includes('/terminal-stream'));
  await capture.click('.surface .xterm');
  await capture.waitFor(() => document.activeElement.matches('.xterm-helper-textarea'));
  // Without waiting for a frame, because a minimised window paints none.
  const counts = () => capture.evaluate(() => {
    const { platform } = window.ng.getComponent(document.querySelector('ex-terminal-stream-demo'));
    return { created: platform.created.length, views: platform.views.length, open: platform.views.filter(view => !view.over).length };
  });
  const before = await counts();
  assert.deepEqual(before, { created: 1, views: 1, open: 1 });
  native.minimize();
  try {
    await capture.waitFor(() => document.documentElement.classList.contains('ex-window-hidden') &&
      !window.ng.getComponent(document.querySelector('ex-task-terminal')).attached);
    assert.equal((await counts()).open, 0);
    await capture.evaluate(() => window.ng.getComponent(document.querySelector('ex-terminal-stream-demo')).platform.print('while minimised'));
  } finally {
    native.restore();
    native.focus();
  }
  await writable();
  await capture.waitFor(() => document.activeElement.matches('.xterm-helper-textarea'));
  await capture.press('z');
  await capture.waitFor(() => window.ng.getComponent(document.querySelector('ex-terminal-stream-demo')).platform.typed() === 'z');
  const after = await counts();
  assert.deepEqual(after, { created: 1, views: 2, open: 1 });
  yield { name: 'shown-again', metadata: { before, after }, inspect: ['.surface', '.xterm-helper-textarea'] };
}
