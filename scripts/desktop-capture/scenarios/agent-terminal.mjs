import assert from 'node:assert/strict';

/** A command an agent wants to run, its terminal, and one of the person that an agent may use. */
export default async function* (capture) {
  const page = await capture.evaluate(() => new URL('/terminal-stream', location.href).href);
  const open = query => capture.cdp('Page.navigate', { url: page + query });
  const says = text => capture.waitFor(text => document.querySelector('ex-agent-terminal-controls [role=status]')?.textContent.includes(text), text);
  const engine = work => capture.component('ex-terminal-stream-demo', work);
  const actions = () => engine(component => component.platform.actions.map(action => action.type === 'decide' ? 'decide ' + action.allow : action.type));
  const press = async label => {
    await capture.evaluate(label => [...document.querySelectorAll('ex-agent-terminal-controls button')].find(button => button.textContent.trim() === label).focus(), label);
    await capture.press('Enter');
  };
  for (const theme of ['light', 'dark']) {
    const narrow = theme === 'dark';
    await capture.theme(theme);
    await capture.reducedMotion(narrow);
    await capture.viewport(narrow ? 420 : 760, 580);

    await open('?agent=asking');
    await capture.waitFor(() => document.querySelector('.proposal button:enabled'));
    assert.equal(await capture.evaluate(() => document.querySelector('.proposal pre').textContent), 'pnpm dev --host');
    await capture.settle();
    yield { name: theme + '-asking', selector: 'ex-task-terminal' };
    await press(narrow ? 'Decline' : 'Run command');
    await says(narrow ? 'You declined' : 'The agent types here');
    assert.deepEqual(await actions(), ['decide ' + !narrow]);
    await capture.settle();
    yield { name: `${theme}-${narrow ? 'declined' : 'allowed'}`, selector: 'ex-task-terminal' };

    await open('?agent=running');
    await capture.waitFor(() => document.querySelector('ex-agent-terminal-controls button:enabled'));
    await capture.waitFor(() => window.ng.getComponent(document.querySelector('ex-task-terminal')).attached?.surface.terminal.buffer.active.getLine(0)?.translateToString(true).includes('pnpm dev'));
    await capture.settle();
    yield { name: theme + '-agent-types', selector: 'ex-task-terminal' };
    // Whoever takes over can type at once.
    await press('Take over');
    await capture.waitFor(() => document.activeElement?.classList.contains('xterm-helper-textarea'));
    await capture.press('x');
    await capture.waitFor(() => window.ng.getComponent(document.querySelector('ex-terminal-stream-demo')).platform.typed() === 'x');
    await capture.settle();
    yield { name: theme + '-person-types', selector: 'ex-task-terminal' };
    await press('Show the agent and hand back');
    await capture.waitFor(() => [...document.querySelectorAll('ex-agent-terminal-controls button')].some(button => button.textContent.trim() === 'Take over'));
    assert.deepEqual(await actions(), ['take-keyboard', 'hand-back']);
    assert.equal(await engine(component => component.platform.created.length), 0, 'the terminal of an agent is enough, no shell is opened next to it');
  }
}
