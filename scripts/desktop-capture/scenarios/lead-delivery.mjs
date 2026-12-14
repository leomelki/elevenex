import assert from 'node:assert/strict';
import { demo, feed, editor, post, phase, lead, leadCapture } from './support/lead-workspace.mjs';

const milestone = post(3) + ' [data-delivery-milestone]';
const check = post(4) + ' [data-check-delivery]';
const activity = post(4) + ' [data-open-activity]';
const task = id => 'ex-lead-status button[data-live-task="' + id + '"]';
const first = 'Drop the connection just after approval. Does a retry create a second charge?';
const second = 'What if I reopen that order on my phone while the laptop is still retrying?';
const draft = 'Include the receipt number in the release notes.';
const progress = 'I reproduced the timeout after approval. I’m checking whether checkout reuses the original receipt.';
const final = 'The phone and laptop both showed receipt 1842. The order has one charge and one confirmation email.';

/** Use desktop:preview with --url http://127.0.0.1:4310. Two trusted sends, no provider or live data. */
export default async function* (capture) {
  const { show, settle, click, text, count, typed, shot, watchEditor, checkEditor, open, send } = leadCapture(capture, draft);
  const receipt = async (id, state, label) => {
    await show(phase(id, state));
    assert.ok((await text(phase(id, state))).includes(label), 'Missing delivery label ' + label);
    assert.equal(await count(post(id) + ' [data-delivery-phase]'), 1);
  };
  const verifyWrites = async () => {
    const sent = await capture.component(demo, owner => owner.fixture.feed.sent);
    assert.deepEqual(sent.map(input => [input.leadId, input.text]), [[7, first], [7, second]]);
    assert.equal(new Set(sent.map(input => input.requestId)).size, 2);
    assert.equal(await capture.component(demo, owner => owner.fixture.sentConversations.length), 0);
  };

  await capture.theme('dark');
  await capture.viewport(1430, 960);
  await open();
  await send(first, 3);
  await capture.component(demo, owner => owner.fixture.startWork());
  await receipt(3, 'active', 'Working on this message');
  await send(second, 4);
  await receipt(4, 'queued', 'Message saved');
  await capture.fill(editor, draft);
  await capture.press('ArrowLeft');
  await capture.press('ArrowLeft', 8);
  const selection = await watchEditor();
  await capture.component(demo, owner => owner.fixture.publishProgress('I’m tracing the bank response.'));
  await show(milestone);
  await capture.component(demo, (owner, line) => owner.fixture.publishProgress(line), progress);
  await capture.waitFor((css, line) => document.querySelector(css)?.textContent.includes(line), milestone, progress);
  await checkEditor(selection);
  assert.equal(await count(feed + ' [data-delivery-milestone]'), 1);
  assert.doesNotMatch(await text(feed), /I’m tracing the bank response|I started the gateway trace/);
  assert.equal(await count(feed + ' article[data-message]'), 4, 'A progress update must not become a post');
  await show(task(21));
  await show(task(23));
  yield await shot('dark-working', milestone, phase(4, 'queued'), task(21), task(23));
  await capture.theme('light');
  yield await shot('light-working', milestone, phase(4, 'queued'), task(21), task(23));
  await capture.theme('dark');
  await click(task(21));
  await capture.waitFor(() => document.querySelector('ex-session-chat')?.textContent.includes('the same payment key'));
  assert.equal(await capture.component('ex-machine-workspace', owner => owner.store.selected()?.sessionId), 211);
  yield await shot('dark-worker', 'ex-session-chat');
  await click('ex-workspace-navigation button[aria-label="Go back"]');
  await show(editor);
  await receipt(3, 'active', 'Working on this message');
  assert.equal(await typed(), draft);

  await capture.reducedMotion(true);
  await capture.viewport(880, 810);
  await settle();
  yield await shot('narrow-working', milestone, phase(4, 'queued'));
  await capture.component(demo, owner => owner.fixture.syncReply());
  await receipt(3, 'syncing', 'Syncing reply');
  await receipt(4, 'queued', 'Message saved');
  assert.equal(await count(milestone), 0);
  assert.doesNotMatch(await text(feed), /unconfirmed|Send again|All 200 retries/i);
  yield await shot('narrow-syncing', phase(3, 'syncing'));
  await click(post(3) + ' [data-check-delivery]');
  await capture.waitFor(css => document.querySelector(css).textContent.includes('Status unchanged'), post(3));
  await receipt(3, 'syncing', 'Syncing reply');
  await verifyWrites();
  await capture.component(demo, owner => owner.fixture.finishFirst());
  await receipt(4, 'unconfirmed', 'Delivery unconfirmed');
  await show(post(5));
  assert.match(await text(post(5)), /All 200 retries/);
  assert.equal(await count(post(3) + ' [data-delivery-phase]'), 0);
  assert.doesNotMatch(await text(post(4)), /Send again|Retry\b|start a new conversation|starting a new one/i);
  await show(activity);
  await show(check);
  yield await shot('narrow-uncertain', check, activity);
  await click(activity);
  await capture.waitFor(() => document.querySelector('ex-lead-view ex-session-chat')?.textContent.includes('All 200 retries'));
  assert.equal(await count('ex-lead-view ex-session-chat ex-composer'), 0, 'Activity offers no second writing surface');
  yield await shot('narrow-activity', 'ex-session-chat', '[data-back-to-messages]');
  await click('[data-back-to-messages]');
  await receipt(4, 'unconfirmed', 'Delivery unconfirmed');
  assert.equal(await typed(), draft);
  await verifyWrites();

  await capture.component(demo, owner => owner.fixture.feed.holdCheck());
  await click(check);
  await show(check + '[aria-disabled="true"]');
  assert.match(await text(check), /Checking/);
  await capture.press('Enter');
  await verifyWrites();
  await capture.component(demo, owner => owner.fixture.feed.releaseCheck());
  await receipt(4, 'accepted', 'Received by lead');
  const checks = await capture.component(demo, owner => owner.fixture.feed.requests.filter(input => input.limit === 1));
  assert.deepEqual(checks.map(input => [input.leadId, input.before, input.rootId ?? null]), [[7, 4, null], [7, 5, null]],
    'One scoped read per status check, including repeated activation while busy');
  assert.doesNotMatch(await text(post(4)), /unconfirmed|Send again/i);
  assert.match(await text(post(4)), /Waiting for a reply to this message/);
  yield await shot('narrow-received', phase(4, 'accepted'));
  await capture.theme('light');
  yield await shot('light-received', phase(4, 'accepted'));
  await capture.theme('dark');
  await capture.fill(editor, draft);
  await capture.press('ArrowLeft');
  const beforeReply = await watchEditor();
  await capture.component(demo, owner => owner.fixture.finishFollowUp());
  await show(post(6));
  await checkEditor(beforeReply);
  await verifyWrites();
  assert.equal(await count(feed + ' [data-delivery-phase], ' + feed + ' [data-delivery-milestone]'), 0);
  assert.doesNotMatch(await text(feed), /pending|unconfirmed|Send again/i);
  yield await shot('narrow-complete', post(6));

  // Reopen from the sidebar and verify the durable page instead of only the first render.
  await capture.theme('light');
  await capture.viewport(1360, 900);
  await click('ex-project-rail [data-project-id="2"]');
  await capture.waitFor(() => !document.querySelector('ex-lead-feed'));
  await click('ex-project-rail [data-project-id="1"]');
  await click(lead);
  await show(post(6));
  assert.equal(await typed(), draft);
  assert.equal(await count(feed + ' article[data-message]'), 6);
  assert.equal((await text(feed)).split(final).length, 2);
  assert.equal((await text(feed)).split('All 200 retries').length, 2);
  await verifyWrites();
  yield await shot('light-reopened', post(5), post(6));
}
