import assert from 'node:assert/strict';

export default async function* (capture) {
  const url = await capture.evaluate(() => new URL('/terminal-stream', location.href).href);
  await capture.cdp('Page.navigate', { url: url + '?agent=running' });
  const controls = 'ex-agent-terminal-controls';
  await capture.waitFor(() => document.querySelector('ex-agent-terminal-controls [role=status]')?.textContent.includes('Agent controls'));
  await capture.waitFor(() => window.ng.getComponent(document.querySelector('ex-task-terminal')).attached?.surface.terminal.buffer.active.getLine(0)?.translateToString(true).includes('pnpm dev'));
  for (const theme of ['light', 'dark']) {
    await capture.theme(theme);
    await capture.reducedMotion(theme === 'dark');
    await capture.viewport(theme === 'dark' ? 420 : 760, 580);
    await capture.waitFor(() => !!document.querySelector('ex-agent-terminal-controls button:enabled'));
    await capture.settle();
    yield { name: theme + '-agent-running', selector: controls };
  }
  await capture.evaluate(() => document.querySelector('ex-agent-terminal-controls button').focus());
  await capture.press('Enter');
  await capture.waitFor(() => document.querySelector('ex-agent-terminal-controls [role=status]')?.textContent.includes('Private input'));
  await capture.settle();
  await capture.waitFor(() => document.activeElement?.classList.contains('xterm-helper-textarea'));
  yield { name: 'private-input', selector: 'ex-task-terminal' };
  await capture.click('ex-agent-terminal-controls button');
  await capture.waitFor(() => document.querySelector('ex-agent-terminal-controls [role=status]')?.textContent.includes('Agent controls'));
  assert.equal(await capture.component('ex-terminal-stream-demo', component => component.platform.counts.create), 0);
  await capture.cdp('Page.navigate', { url: url + '?agent=legacy' });
  await capture.waitFor(() => document.querySelector('ex-agent-terminal-controls [role=status]')?.textContent.includes('Launch pending on an older engine'));
  assert.equal(await capture.evaluate(() => document.querySelectorAll('ex-agent-terminal-controls button').length), 0);
  yield { name: 'older-engine-pending', selector: controls };
}

