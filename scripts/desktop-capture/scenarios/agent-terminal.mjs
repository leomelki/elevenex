import assert from 'node:assert/strict';

export default async function* (capture) {
  await capture.evaluate(() => { location.href = '/terminal-stream?agent'; });
  const controls = 'ex-agent-terminal-controls';
  await capture.waitFor(() => document.querySelector('ex-agent-terminal-controls pre')?.textContent === 'pnpm dev');
  for (const theme of ['light', 'dark']) {
    await capture.theme(theme);
    await capture.reducedMotion(theme === 'dark');
    await capture.viewport(theme === 'dark' ? 420 : 760, 580);
    await capture.settle();
    yield { name: theme + '-launch-request', selector: controls };
  }
  await capture.click('ex-agent-terminal-controls .buttons button:nth-child(2)');
  await capture.waitFor(() => document.querySelector('ex-agent-terminal-controls [role=status]')?.textContent.includes('Agent controls'));
  await capture.waitFor(() => window.ng.getComponent(document.querySelector('ex-task-terminal')).attached?.surface.terminal.buffer.active.getLine(0)?.translateToString(true).includes('pnpm dev'));
  await capture.click('ex-agent-terminal-controls button');
  await capture.waitFor(() => document.querySelector('ex-agent-terminal-controls [role=status]')?.textContent.includes('Private input'));
  await capture.settle();
  await capture.waitFor(() => document.activeElement?.classList.contains('xterm-helper-textarea'));
  yield { name: 'private-input', selector: 'ex-task-terminal' };
  await capture.click('ex-agent-terminal-controls button');
  await capture.waitFor(() => document.querySelector('ex-agent-terminal-controls [role=status]')?.textContent.includes('Agent controls'));
  assert.equal(await capture.component('ex-terminal-stream-demo', component => component.platform.counts.create), 0);
}

