const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readLeadAttentionNotices } = require('@elevenex/shared');
const { LeadNoticeCoalescer, LEAD_NOTICE_COALESCE_MS, LEAD_HEALTH_REPEAT_MS } = require('../dist/lead-notifications/lead-notice-coalescer');

function harness() {
  let now = 1_000_000;
  const shown = [], activations = [];
  const coalescer = new LeadNoticeCoalescer({
    now: () => now,
    show: (content, activated) => {
      const entry = { ...content, open: true, click: activated };
      shown.push(entry);
      return { close: () => { entry.open = false; } };
    },
    activate: (windowId, scopeId, target) => activations.push({ windowId, scopeId, target }),
  });
  return { coalescer, shown, activations, advance: ms => { now += ms; }, open: () => shown.filter(entry => entry.open) };
}
const decision = (decisionId, leadId = 3, question = `Question ${decisionId}?`) => ({ kind: 'decision', decisionId, leadId, leadTitle: 'Checkout revamp', question });

test('a decision is shown once per backend, even when several windows report it', () => {
  const { coalescer, shown } = harness();
  coalescer.report(1, 'scope-a', 'machine', [decision(8)]);
  coalescer.report(2, 'scope-b', 'machine', [decision(8)]);
  coalescer.report(1, 'scope-a', 'machine', [decision(8)]);
  assert.equal(shown.length, 1);
  assert.deepEqual({ title: shown[0].title, body: shown[0].body, silent: shown[0].silent },
    { title: 'Checkout revamp needs your decision', body: 'Question 8?', silent: false });
  // Another machine's decision 8 is a different decision.
  coalescer.report(3, 'scope-c', 'other-machine', [decision(8)]);
  assert.equal(shown.length, 2);
});

test('notices for one lead within 30 s update one quiet notification; later ones are new', () => {
  const { coalescer, shown, open, advance, activations } = harness();
  coalescer.report(1, 'scope', 'machine', [decision(8)]);
  advance(10_000);
  coalescer.report(1, 'scope', 'machine', [decision(9, 3, 'Merge #1931?')]);
  assert.equal(open().length, 1);
  assert.deepEqual({ title: open()[0].title, body: open()[0].body, silent: open()[0].silent },
    { title: 'Checkout revamp: 2 decisions', body: 'Merge #1931?', silent: true });
  // A click opens the newest decision in the window that raised it.
  open()[0].click();
  assert.deepEqual(activations, [{ windowId: 1, scopeId: 'scope', target: { kind: 'decision', decisionId: 9, leadId: 3 } }]);
  // The window is measured from the first notification, not extended by updates.
  advance(LEAD_NOTICE_COALESCE_MS);
  coalescer.report(1, 'scope', 'machine', [decision(10)]);
  assert.equal(shown.at(-1).title, 'Checkout revamp needs your decision');
  assert.equal(shown.at(-1).silent, false);
  // Another lead never merges.
  coalescer.report(1, 'scope', 'machine', [decision(11, 4)]);
  assert.equal(open().length, 2);
});

test('a lead that stops responding is news once per episode and points at the lead', () => {
  const { coalescer, shown, open, advance, activations } = harness();
  const stuck = { kind: 'lead', leadId: 5, leadTitle: 'Search', health: 'stuck', pendingUpdates: 3 };
  coalescer.report(1, 'scope', 'machine', [stuck]);
  assert.deepEqual({ title: shown[0].title, body: shown[0].body }, { title: 'Search stopped responding', body: '3 updates wait for it. Retry from Needs you.' });
  coalescer.report(1, 'scope', 'machine', [stuck]);
  assert.equal(shown.length, 1);
  coalescer.report(1, 'scope', 'machine', [{ kind: 'decision', decisionId: 2, leadId: 5, leadTitle: 'Search', question: 'Reindex?' }]);
  assert.deepEqual({ title: open()[0].title, body: open()[0].body }, { title: 'Search needs you', body: '1 decision · it stopped responding' });
  open()[0].click();
  assert.deepEqual(activations.at(-1).target, { kind: 'lead', leadId: 5 });
  advance(LEAD_HEALTH_REPEAT_MS);
  coalescer.report(1, 'scope', 'machine', [{ ...stuck, health: 'failed', pendingUpdates: 0 }]);
  assert.deepEqual({ title: shown.at(-1).title, body: shown.at(-1).body }, { title: 'Search failed', body: 'Retry from Needs you.' });
});

test('closing a window or disposing closes its notifications', () => {
  const { coalescer, open } = harness();
  coalescer.report(1, 'scope', 'machine', [decision(1)]);
  coalescer.report(2, 'scope-2', 'machine', [decision(2, 9)]);
  coalescer.windowClosed(1);
  assert.equal(open().length, 1);
  coalescer.dispose();
  assert.equal(open().length, 0);
});

test('the notice contract accepts only bounded, typed notices', () => {
  const valid = [decision(1), { kind: 'lead', leadId: 2, leadTitle: 'Docs', health: 'failed' }];
  assert.deepEqual(readLeadAttentionNotices([...valid, ]), valid);
  assert.deepEqual(readLeadAttentionNotices([{ ...decision(1), extra: 'dropped' }]), [decision(1)]);
  for (const bad of [
    null, 'x', [{ kind: 'toast', title: 'anything' }], [{ ...decision(1), decisionId: 0 }], [{ ...decision(1), question: 'x'.repeat(301) }],
    [{ kind: 'lead', leadId: 2, leadTitle: 'Docs', health: 'ok' }], Array.from({ length: 21 }, (_, index) => decision(index + 1)),
  ]) assert.throws(() => readLeadAttentionNotices(bad));
});
