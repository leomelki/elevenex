import assert from 'node:assert/strict';
import { demo, feed, editor, thread, post, phase, lead, leadCapture } from './support/lead-workspace.mjs';

const retry = 'Simulate 200 retries after a lost bank response. Does the customer get charged twice?';
const email = 'Check the receipt email. Does it say the payment succeeded too early?';
const support = 'What should support tell customers who see a pending charge?';
const keyboard = 'Check the keyboard path back from the bank confirmation screen.';
const followUp = 'Make that explanation short enough for a support chat.';
const draft = 'Include the support guidance in the launch checklist.';
const answers = {
  3: 'All 200 retries returned the same receipt. The bank recorded one charge.',
  4: 'Yes. The email currently says “Payment complete” before the bank confirms it. I changed the subject to “Payment pending”.',
  5: 'A pending charge is a temporary hold. Ask for the order number so support can check the payment before the customer tries again.',
  6: 'Keyboard focus now returns to the order summary after bank confirmation. The next Tab reaches the receipt link.',
  8: 'Please share your order number. We’ll check the pending payment before you try again.',
};
const openReply = (source, id, pane = feed) => post(source, pane) + ' [data-open-result="' + id + '"]';
const openSource = (id, pane = feed) => post(id, pane) + ' [data-open-source]';

/** Exercise the real composer and message links on desktop:preview. Only the transport controls timing. */
export default async function* (capture) {
  const { open, send, show, click, settle, shot, count, text, typed, watchEditor, checkEditor } = leadCapture(capture, draft);
  const focus = css => capture.waitFor(selector => document.activeElement?.matches(selector), css);
  const update = async (id, note, pane = feed) => {
    await capture.component(demo, (owner, data) => owner.fixture.publishProgress(data.note, data.id), { id, note });
    await show(phase(id, 'active', pane));
    await capture.waitFor((css, line) => document.querySelector(css)?.textContent.includes(line), post(id, pane), note);
  };
  const publish = async (source, id, pane = feed) => {
    await capture.component(demo, (owner, data) => owner.fixture.feed.complete(data.source, data.answer),
      { source, answer: answers[source] });
    await show(post(id, pane));
    await show(openReply(source, id, pane));
    await show(openSource(id, pane));
    assert.ok((await text(post(id, pane))).includes(answers[source]));
    assert.equal(await count(post(source, pane) + ' [data-delivery-phase]'), 0);
  };
  const checkPosts = async (pane, expected) => {
    const published = await capture.evaluate(css => [...document.querySelectorAll(css + ' article[data-message]')]
      .filter(item => item.querySelector('[data-open-source]'))
      .map(item => [Number(item.dataset.message), Number(item.dataset.sourceMessageId)]), pane);
    assert.deepEqual(published, expected, 'Each result appears once under its original conversation and source');
  };
  const verifyWrites = async () => {
    const sent = await capture.component(demo, owner => owner.fixture.feed.sent);
    assert.deepEqual(sent.map(input => [input.text, input.rootId ?? null]), [
      [retry, null], [email, null], [support, null], [keyboard, null], [followUp, 5],
    ]);
    assert.ok(sent.every(input => input.leadId === 7 && !input.side && input.requestId && !('mode' in input)));
    assert.equal(new Set(sent.map(input => input.requestId)).size, 5);
    assert.equal(await capture.component(demo, owner => owner.fixture.sentLeadCreates.length +
      owner.fixture.sentConversations.length + owner.fixture.sentAnswers.length), 0);
  };

  await capture.theme('dark');
  await capture.viewport(1430, 1170);
  await open();
  await send(retry, 3);
  await capture.component(demo, owner => owner.fixture.startWork());
  await update(3, 'I reproduced the timeout and started replaying the bank response.');
  await send(email, 4, feed, true);
  await update(4, 'I found the email template and am checking when it gets sent.');
  await send(support, 5);
  await update(5, 'I’m checking the guidance for temporary holds.');
  await send(keyboard, 6);
  await update(6, 'I’m following the focus order through bank confirmation.');
  for (const id of [3, 4, 5, 6]) await show(phase(id, 'active'));
  assert.equal(await count(feed + ' [data-delivery-milestone]'), 4);
  await show(post(3) + ' [data-message-task="21"]');
  assert.equal(await count(feed + ' [data-message-task]'), 1, 'Only the prompt that started the trace can link its task');
  assert.equal(await count(thread), 0, 'New messages leave the conversation in place');
  await capture.fill(editor, draft);
  await capture.press('ArrowLeft');
  await capture.press('ArrowLeft', 8);
  const selection = await watchEditor();
  yield await shot('dark-conversation', phase(3, 'active'), phase(6, 'active'));
  await publish(5, 7);
  await checkEditor(selection);
  for (const id of [3, 4, 6]) await show(phase(id, 'active'));
  await checkPosts(feed, [[7, 5]]);
  yield await shot('dark-first-answer', openSource(7), openReply(5, 7));
  await click(openSource(7));
  await focus(post(5));
  await click(feed + ' [data-reply="5"]');
  await focus(thread + ' textarea');
  await capture.reducedMotion(true);
  await capture.viewport(880, 810);
  await focus(thread + ' textarea');
  await send(followUp, 8, thread);
  await update(8, 'I’m shortening the support reply.', thread);
  await focus(thread + ' textarea');
  yield await shot('narrow-writing', thread, post(8, thread));
  await capture.viewport(1430, 1000);
  await show(phase(3, 'active'));
  await publish(4, 9);
  await publish(6, 10);
  await show(phase(3, 'active'));
  await publish(8, 11, thread);
  await checkPosts(thread, [[11, 8]]);
  await checkPosts(feed, [[7, 5], [9, 4], [10, 6]]);
  await click(openSource(11, thread));
  await focus(post(8, thread));
  yield await shot('dark-follow-up', thread, post(8, thread), post(11, thread));
  await click(openReply(8, 11, thread));
  await focus(post(11, thread));
  await verifyWrites();

  await capture.viewport(880, 810);
  await show(post(11, thread));
  yield await shot('narrow-thread', thread, post(11, thread));
  await click(thread + ' [aria-label="Back to messages"]');
  await show(phase(3, 'active'));
  assert.equal(await typed(), draft);
  await capture.component(demo, owner => owner.fixture.syncReply());
  await show(phase(3, 'syncing'));
  await publish(3, 12);
  await checkPosts(feed, [[7, 5], [9, 4], [10, 6], [12, 3]]);
  await show(post(12) + ' [data-message-task="21"]');
  assert.equal(await count(feed + ' [data-message-task]'), 2);
  await click(openSource(12));
  await focus(post(3));
  await click(openReply(3, 12));
  await focus(post(12));
  yield await shot('narrow-late-answer', post(12));
  // The follow-up in the separate thread must not replace the first answer.
  await click(openReply(5, 7));
  await focus(post(7));
  assert.equal(await count(thread), 0);
  assert.equal(await typed(), draft);
  yield await shot('narrow-original-answer', post(7));

  await capture.theme('light');
  await capture.viewport(1360, 940);
  await click('ex-project-rail [data-project-id="2"]');
  await capture.waitFor(() => !document.querySelector('ex-lead-feed'));
  await click('ex-project-rail [data-project-id="1"]');
  await click(lead);
  await show('ex-lead-feed');
  await settle();
  // The workspace can restore the earlier thread with the main pane covered.
  if (await count(thread)) await click(thread + ' [aria-label="Back to messages"]');
  await show(post(12));
  await checkPosts(feed, [[7, 5], [9, 4], [10, 6], [12, 3]]);
  assert.equal(await count(feed + ' article[data-message]'), 10);
  assert.equal(await typed(), draft);
  await click(feed + ' [data-reply="5"]');
  await show(post(11, thread));
  await checkPosts(thread, [[11, 8]]);
  assert.equal(await count(thread + ' article[data-message]'), 2);
  await verifyWrites();
  yield await shot('light-reopened', thread, post(11, thread));
}
