import assert from 'node:assert/strict';

/** Production workspace, chat and viewer with the isolated preview backend. */
export default async function* (capture) {
  const panel = 'ex-workspace-panels section[aria-label="Artefacts"]';
  const chart = panel + ' ex-artefact-chart';
  const outline = panel + ' .outline-pane';
  const card = 'ex-chat .artefact-card';
  const draft = 'ex-composer textarea';
  const owner = (fn, data) => capture.component('ex-machine-workspace', fn, data);
  const mode = value => capture.component('ex-connected-workspace-demo', (demo, state) => demo.fixture.artefacts.setMode(state), value);
  const select = (taskId, sessionId) => owner((component, selection) => component.store.selectSession(selection), { taskId, sessionId });
  await capture.evaluate(() => { if (location.pathname !== '/artefacts') location.href = '/artefacts'; });
  await capture.viewport(1440, 960);
  await capture.theme('light');
  await capture.waitFor(() => document.querySelector('ex-workspace-navigation ex-task-list'));
  await select('11', '101');
  await capture.waitFor(selector => document.querySelector(selector)?.textContent.includes('Retry latency by concurrency'), card);
  yield { name: 'light-chat-link', inspect: [card, draft] };

  await capture.click(card);
  await capture.waitFor(selector => document.querySelector(selector + ' .readout')?.textContent.includes('80'), chart);
  await capture.waitFor(() => document.querySelector('ex-app-shell .panel').getBoundingClientRect().width >= 439);
  assert.deepEqual(await owner(component => component.artefacts.selected()), { taskId: 11, id: 'retry-latency', revision: 14, part: 'point-1-6' });
  yield { name: 'light-chart-linked-point', inspect: [panel, chart + ' .plot', chart + ' .readout'] };

  const versionMenu = 'ex-dropdown-menu.version-menu';
  const firstVersion = versionMenu + ' [role="menuitemradio"]:last-of-type';
  await capture.click(panel + ' button.version');
  await capture.waitFor(selector => document.querySelector(selector)?.textContent.includes('Initial benchmark'), firstVersion);
  yield { name: 'light-version-picker', inspect: [panel + ' button.version', versionMenu] };
  await capture.click(firstVersion);
  await capture.waitFor(selector => document.querySelector(selector + ' .readout')?.textContent.includes('226'), chart);
  assert.equal(await owner(component => component.artefacts.document().artefact.version), 1);
  await capture.click(panel + ' button.version');
  await capture.click(versionMenu + ' [role="menuitemradio"]:first-of-type');
  await capture.waitFor(selector => document.querySelector(selector + ' .readout')?.textContent.includes('222'), chart);
  assert.equal(await owner(component => component.artefacts.document().artefact.version), 2);

  await capture.click(chart + ' summary');
  assert.equal(await capture.evaluate(selector => document.querySelector(selector + ' details').open, chart), true);
  await capture.click(panel + ' [aria-label="Zoom in"]');
  await capture.waitFor(selector => document.querySelector(selector + ' [aria-label="Zoom 110%. Reset to fit"]'), panel);
  await capture.click('ex-workspace-panels [aria-label="Expand side panel"]');
  await capture.waitFor(selector => document.querySelector(selector).getBoundingClientRect().width === 228, outline);
  await capture.click(panel + ' [aria-label="Zoom 110%. Reset to fit"]');
  await capture.theme('dark');
  yield { name: 'dark-expanded-catalogue', inspect: [panel, panel + ' ex-artefact-outline', chart + ' details'] };

  const toggle = panel + ' .outline-toggle button';
  const viewport = panel + ' .viewport';
  const viewportWidth = () => capture.evaluate(selector => document.querySelector(selector).getBoundingClientRect().width, viewport);
  const expandedWidth = await viewportWidth();
  const togglePosition = () => capture.evaluate(selector => {
    const { x, y } = document.querySelector(selector).getBoundingClientRect();
    return { x, y };
  }, toggle);
  const expandedTogglePosition = await togglePosition();
  const outlineHeader = await capture.rect(outline + ' header');
  assert.ok(expandedTogglePosition.x >= outlineHeader.x && expandedTogglePosition.x < outlineHeader.x + outlineHeader.width);
  assert.ok(expandedTogglePosition.y >= outlineHeader.y && expandedTogglePosition.y < outlineHeader.y + outlineHeader.height);
  await capture.click(toggle);
  await capture.waitFor(selector => document.querySelector(selector).getBoundingClientRect().width === 0, outline);
  assert.deepEqual(await togglePosition(), expandedTogglePosition);
  assert.ok(await viewportWidth() >= expandedWidth + 227);
  assert.equal(await capture.evaluate(selector => document.activeElement === document.querySelector(selector), toggle), true);
  assert.equal(await capture.evaluate(selector => document.querySelector(selector).inert, outline), true);
  assert.equal(await capture.evaluate(selector => document.querySelector(selector + ' details').open, chart), true);
  assert.ok(await capture.evaluate(selector => document.querySelector(selector + ' .part-picker').getBoundingClientRect().width, panel));
  await capture.click(panel + ' .switcher');
  await capture.waitFor(() => document.querySelector('.switcher-menu')?.textContent.includes('Retry latency'));
  await capture.press('Escape');
  yield { name: 'dark-collapsed-catalogue', inspect: [toggle, panel + ' .switcher', viewport] };

  await capture.theme('light');
  await capture.reducedMotion(true);
  await capture.click(toggle);
  await capture.press('Enter');
  assert.equal(await capture.evaluate(selector => document.querySelector(selector).getBoundingClientRect().width, outline), 0);
  yield { name: 'light-collapsed-reduced-motion', inspect: [toggle, panel + ' .switcher', viewport] };
  await capture.press('Enter');
  await capture.waitFor(selector => document.querySelector(selector).getBoundingClientRect().width === 228, outline);
  await capture.press('Tab');
  assert.equal(await capture.evaluate(selector => document.querySelector(selector).contains(document.activeElement), outline), true);
  await capture.reducedMotion(false);
  await capture.theme('dark');

  const notesRow = panel + ' [data-outline-key="11/retry-notes"]';
  await capture.click(notesRow);
  const verification = panel + ' [data-part="verification"]';
  await capture.waitFor(selector => document.querySelector(selector), verification);
  await capture.evaluate(selector => {
    const text = document.querySelector(selector + ' p');
    const range = document.createRange();
    range.selectNodeContents(text);
    const selection = window.getSelection();
    selection.removeAllRanges();
    selection.addRange(range);
  }, verification);
  await capture.waitFor(selector => document.querySelector(selector + ' [aria-label="Mention selection in chat"]'), panel);
  await capture.click(panel + ' [aria-label="Mention selection in chat"]');
  await capture.waitFor(selector => document.querySelector(selector)?.value.includes('elevenex-artefact:11/retry-notes@13#verification') &&
    document.activeElement === document.querySelector(selector), draft);
  assert.match(await capture.evaluate(selector => document.querySelector(selector).value, draft), /Twelve local regressions/);
  assert.equal(await capture.component('ex-connected-workspace-demo', component => component.fixture.sentChatActions.some(item => item.action.type === 'send')), false);
  await capture.waitFor(() => document.querySelector('ex-app-shell .panel').getBoundingClientRect().width <= 441);
  yield { name: 'dark-reference-in-draft', inspect: [panel, draft] };

  await capture.viewport(620, 760);
  await capture.reducedMotion(true);
  await capture.waitFor(selector => document.querySelector(selector + ' .switcher')?.getBoundingClientRect().width > 0, panel);
  assert.equal(await capture.evaluate(selector => document.querySelector(selector).getBoundingClientRect().width, toggle), 0);
  await capture.click(panel + ' .switcher');
  await capture.press('Escape');
  assert.equal(await capture.evaluate(selector => document.querySelector(selector + ' .switcher') === document.activeElement, panel), true);
  yield { name: 'dark-compact-reduced-motion', inspect: [panel, panel + ' .switcher', panel + ' .viewport'] };

  await capture.click('ex-workspace-panels [aria-label="Close side panel"]');
  await mode('loading');
  await capture.click(card);
  await capture.waitFor(selector => document.querySelector(selector + ' .loading'), panel);
  yield { name: 'compact-loading', inspect: [panel, panel + ' .loading'] };
  await mode('error');
  await capture.waitFor(selector => document.querySelector(selector + ' [role="alert"]')?.textContent.includes('temporarily unavailable'), panel);
  yield { name: 'compact-retry', inspect: [panel, panel + ' [role="alert"]'] };
  await mode('ready');
  await capture.click(panel + ' [role="alert"] button');
  await capture.waitFor(selector => document.querySelector(selector + ' .readout')?.textContent.includes('80'), chart);
  await capture.click('ex-workspace-panels [aria-label="Close side panel"]');
  await select('12', '103');
  await capture.waitFor(() => document.querySelector('ex-workspace-task-header')?.textContent.includes('Review settlement window'));
  await capture.click('ex-workspace-task-header [aria-label="Toggle side panel"]');
  await capture.waitFor(selector => document.querySelector(selector)?.textContent.includes('No artefacts yet'), panel);
  yield { name: 'compact-empty-task', inspect: [panel] };
}
