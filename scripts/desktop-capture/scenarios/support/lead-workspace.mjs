import assert from 'node:assert/strict';

export const demo = 'ex-leads-workspace-demo';
export const feed = 'ex-lead-feed .main-pane';
export const editor = feed + ' textarea';
export const thread = 'ex-lead-feed .thread-pane';
export const post = (id, pane = feed) => pane + ' article[data-message="' + id + '"]';
export const phase = (id, value, pane = feed) => post(id, pane) + ' [data-delivery-phase="' + value + '"]';
export const lead = 'ex-lead-outline [data-focus-key="lead:7"]';

/** Check both visible copy and the names of controls available to assistive technology. */
export async function checkLeadControls(capture) {
  const ui = await capture.evaluate(() => {
    const view = document.querySelector('ex-lead-view');
    if (!view) return null;
    const names = [...view.querySelectorAll('[title], [aria-label], [aria-keyshortcuts]')]
      .filter(node => node.getClientRects().length)
      .map(node => [node.title, node.getAttribute('aria-label'), node.getAttribute('aria-keyshortcuts')].join(' '));
    const actions = [...view.querySelectorAll('ex-lead-feed-pane')].filter(pane => pane.getClientRects().length)
      .map(pane => ({ thread: pane.classList.contains('thread-pane'),
        labels: [...pane.querySelectorAll('ex-composer button.send')].map(button => button.getAttribute('aria-label')) }));
    return { copy: [view.innerText, ...names].join(' '), actions,
      obsolete: view.querySelectorAll('[data-run-parallel], [data-parallel-reason], [data-lead-requests]').length };
  });
  if (!ui) return; // A navigation checkpoint can be inside an ordinary worker session.
  assert.equal(ui.obsolete, 0);
  assert.doesNotMatch(ui.copy, /\b(?:parallel(?:ism)?|concurren(?:cy|t)|queues?|queued|queuing|coordinators?|slots?|scheduler|requests)\b/i);
  for (const action of ui.actions) {
    assert.deepEqual(action.labels, [action.thread ? 'Reply (Enter)' : 'Send (Enter)']);
  }
}

export function leadCapture(capture, draft) {
  const show = selector => capture.waitFor(css => document.querySelector(css)?.getClientRects().length, selector);
  const settle = async () => {
    await capture.settle();
    await capture.waitFor(() => document.getAnimations().every(animation =>
      !Number.isFinite(animation.effect?.getComputedTiming().endTime) || animation.playState !== 'running'));
    await capture.settle();
  };
  const click = async selector => {
    await show(selector);
    await capture.evaluate(css => document.querySelector(css).scrollIntoView({ block: 'nearest' }), selector);
    await settle();
    await capture.click(selector);
  };
  const text = selector => capture.evaluate(css => document.querySelector(css)?.textContent.trim(), selector);
  const count = selector => capture.evaluate(css => document.querySelectorAll(css).length, selector);
  const typed = () => capture.evaluate(css => document.querySelector(css)?.value, editor);
  const shot = async (name, ...inspect) => {
    await capture.cdp('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 2, y: 2 });
    await settle();
    await checkLeadControls(capture);
    assert.deepEqual(await capture.evaluate(() => [...document.querySelectorAll(
      'ex-lead-status, ex-lead-feed, ex-lead-feed-pane, ex-lead-feed .viewport, [data-delivery-phase]',
    )].filter(element => element.clientWidth && element.scrollWidth > element.clientWidth + 2).map(element => element.tagName)),
    [], 'Delivery fits horizontally');
    return { name, selector: demo + ' > .window', inspect: [feed, editor, ...inspect] };
  };
  const watchEditor = () => capture.evaluate(css => {
    const field = document.querySelector(css);
    if (document.activeElement !== field) throw new Error('Editor lost focus before the live update');
    field.dataset.writing = 'yes';
    field.addEventListener('blur', () => { delete field.dataset.writing; }, { once: true });
    return [field.selectionStart, field.selectionEnd];
  }, editor);
  const checkEditor = async selection => {
    await settle();
    const actual = await capture.evaluate(css => {
      const field = document.querySelector(css);
      return [document.activeElement === field, field.dataset.writing, field.value, field.selectionStart, field.selectionEnd];
    }, editor);
    assert.deepEqual(actual, [true, 'yes', draft, ...selection], 'An incoming update interrupted writing');
  };

  const open = async () => {
    await capture.evaluate(() => { location.href = '/leads-workspace?leads=on&delivery=1'; });
    await click(lead);
    await show(editor);
    await settle();
    const hide = 'ex-lead-header [aria-label="Hide side panel"]';
    if (await count(hide)) await click(hide);
    await checkLeadControls(capture);
  };
  const send = async (message, id, pane = feed, byClick = false) => {
    const field = pane + ' textarea';
    await capture.fill(field, message);
    if (byClick) await click(pane + ' ex-composer button.send:enabled');
    else await capture.press('Enter');
    await show(post(id, pane));
    await capture.waitFor(css => document.querySelector(css)?.value === '', field);
    await checkLeadControls(capture);
  };
  return { show, settle, click, text, count, typed, shot, watchEditor, checkEditor, open, send };
}
