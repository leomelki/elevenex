import assert from 'node:assert/strict';
import { BrowserWindow } from 'electron';

/** Exercise native visibility, xterm focus and stream ownership in the isolated capture window. */
export default async function* (capture) {
  await capture.evaluate(() => { location.href = '/terminal-stream'; });
  await capture.waitFor(() => document.querySelector('.xterm-helper-textarea') &&
    window.ng.getComponent(document.querySelector('ex-task-terminal')).attached?.stream?.ready);
  const nativeWindow = BrowserWindow.getAllWindows().find(candidate => candidate.webContents.getURL().includes('/terminal-stream'));
  assert.ok(nativeWindow);
  await capture.click('.surface .xterm');
  await capture.waitFor(() => document.activeElement.matches('.xterm-helper-textarea'));
  const counts = () => capture.component('ex-terminal-stream-demo', owner => ({ ...owner.platform.counts }));
  const before = await counts();
  nativeWindow.minimize();
  try {
    await capture.waitFor(() => document.documentElement.classList.contains('ex-window-hidden') &&
      !window.ng.getComponent(document.querySelector('ex-task-terminal')).attached);
  } finally {
    nativeWindow.restore();
    nativeWindow.focus();
  }
  await capture.waitFor(() => document.activeElement.matches('.xterm-helper-textarea') &&
    window.ng.getComponent(document.querySelector('ex-task-terminal')).attached?.stream?.ready);
  await capture.press('z');
  await capture.waitFor(expected => window.ng.getComponent(document.querySelector('ex-terminal-stream-demo')).platform.counts.writes === expected, before.writes + 1);
  const restored = await counts();
  assert.equal(restored.create, before.create);
  assert.equal(restored.detach, before.detach + 1);
  assert.equal(restored.attach, before.attach + 1);
  yield { name: 'resumed-terminal', metadata: { before, restored }, inspect: ['.surface', '.xterm-helper-textarea'] };
}
