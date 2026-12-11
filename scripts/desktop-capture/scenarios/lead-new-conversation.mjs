import assert from 'node:assert/strict';

/**
 * Run against the component preview through --url. A lead continues in a new
 * conversation from its ordinary composer, then opens the earlier one read only.
 */
export default async function* (capture) {
  const row = 'ex-lead-outline .lead-row .select[data-focus-key="lead:7"]';
  const composer = 'ex-lead-view ex-composer textarea';
  const agentChip = 'ex-lead-view ex-composer ex-agent-picker .trigger';
  const notice = 'ex-lead-view .continuation-note';
  const divider = 'ex-lead-view ex-lead-continuation';
  const earlier = 'ex-lead-view .lead-notice.earlier';
  const openLead = async () => {
    await capture.evaluate(() => { location.href = '/leads-workspace?leads=on'; });
    await capture.waitFor(selector => document.querySelector(selector), row);
    await capture.click(row);
    await capture.waitFor(selector => document.querySelector(selector + ':not(:read-only)'), composer);
  };
  /** Tags one button by its visible text so trusted input can click it. */
  const clickButton = async (container, text) => {
    await capture.waitFor((scope, label) => [...document.querySelectorAll(scope + ' button')]
      .some(button => button.textContent.trim() === label), container, text);
    await capture.evaluate((scope, label) => {
      document.querySelectorAll('[data-capture-target]').forEach(element => element.removeAttribute('data-capture-target'));
      [...document.querySelectorAll(scope + ' button')].find(button => button.textContent.trim() === label)
        .setAttribute('data-capture-target', '');
    }, container, text);
    await capture.click('[data-capture-target]');
  };
  const settled = async () => {
    // Wait for entry and panel motion; spinners repeat indefinitely.
    await capture.waitFor(() => !document.getAnimations().some(animation =>
      animation.playState === 'running' && animation.effect?.getTiming().iterations !== Infinity));
    await capture.settle();
  };
  const openContinuation = async () => {
    await capture.click(agentChip);
    await clickButton('.cdk-overlay-pane ex-agent-menu', 'Fork to…');
    await capture.waitFor(selector => document.querySelector(selector), notice);
    await capture.waitFor(selector => document.activeElement?.matches(selector), composer);
  };

  await capture.viewport(1440, 900);
  await capture.theme('dark');
  await openLead();

  // The agent menu's Fork to… turns the ordinary composer into the next conversation's first message.
  await openContinuation();
  assert.match(await capture.evaluate(selector => document.querySelector(selector).getAttribute('aria-label'), agentChip), /new conversation/i);
  await settled();
  yield { name: 'dark-composer-continuation', inspect: [notice, 'ex-lead-view ex-composer'] };

  await capture.click(agentChip);
  await capture.waitFor(() => document.querySelector('.cdk-overlay-pane ex-agent-menu input:focus'));
  await capture.settle();
  yield { name: 'dark-composer-harness', inspect: ['.cdk-overlay-pane ex-agent-menu'] };
  await capture.press('Escape');
  await capture.waitFor(selector => document.querySelector(selector)?.getAttribute('aria-expanded') === 'false', agentChip);

  await capture.fill(composer, 'Focus on the coupon shim next.');
  await capture.press('Enter');
  await capture.waitFor(() => document.querySelector('ex-lead-view .startup-status')?.textContent.includes('Starting a new conversation'));
  yield { name: 'dark-starting', inspect: ['ex-lead-view .lead-preparing'] };

  await capture.waitFor(selector => document.querySelector(selector), divider);
  await capture.waitFor(selector => document.querySelector(selector + ':not(:read-only)'), composer);
  assert.equal(await capture.evaluate(selector => document.querySelector(selector).textContent.includes('Focus on the coupon shim next.'), divider), true);
  assert.equal(await capture.evaluate(() => document.querySelector('ex-lead-view ex-chat').textContent.includes('Continue leading this goal')), false);
  assert.equal(await capture.evaluate(selector => document.querySelector(selector), notice), null);
  await settled();
  yield { name: 'dark-new-conversation', inspect: [divider, composer] };

  // The divider opens the conversation; the chat keeps the newest message in view.
  await capture.evaluate(selector => document.querySelector(selector).scrollIntoView({ block: 'center' }), divider);
  await capture.settle();
  yield { name: 'dark-new-conversation-top', inspect: [divider] };
  await clickButton(divider, 'View earlier conversation');
  await capture.waitFor(selector => document.querySelector(selector), earlier);
  await capture.waitFor(selector => document.querySelector(selector + ':read-only'), composer);
  await settled();
  yield { name: 'dark-earlier-read-only', inspect: [earlier, composer] };

  await clickButton(earlier, 'Back to current conversation');
  await capture.waitFor(selector => document.querySelector(selector), divider);

  // Light and narrow: the notice wraps above the same composer, and Cancel restores it.
  await capture.theme('light');
  await capture.reducedMotion(true);
  await capture.waitFor(selector => document.querySelector(selector + ':not(:read-only)'), composer);
  await openContinuation();
  await capture.viewport(780, 760);
  await settled();
  yield { name: 'light-narrow-continuation', inspect: [notice, 'ex-lead-view ex-composer'] };

  await clickButton(notice, 'Cancel');
  await capture.waitFor(selector => !document.querySelector(selector), notice);
  assert.equal(await capture.evaluate(selector => document.activeElement?.matches(selector), composer), true);
}
