import { afterEach, describe, expect, it } from 'vitest';
import { DeskFixture } from '../../../../preview/phone/desk/desk-fixture';
import { cleanup, launch, pause } from '../../../../preview/phone/desk/desk-test';

describe('phone lead activity and ownership', () => {
  afterEach(cleanup);

  it('groups assignments and opens the exact child without replacing the Threads destination', async () => {
    const { click, until, tab, host, element, control } = launch('/threads/11/101');
    await until(() => !!control('composer'));
    tab('desk');
    await click('reply-14');
    await click('tab-Team');
    expect(element.textContent).toContain('Sorting pinned notes');
    expect(element.textContent).toContain('After Sort shared notebooks');
    expect(element.textContent).toContain('Finished');
    await click('worker-17');
    await until(() => location.pathname === '/desk/threads/17/107');
    tab('threads');
    await until(() => location.pathname === '/threads/11/101');
    expect(host.requests).toEqual([]);
  });

  it('shows a live checkpoint, allows only a builder takeover and keeps its handback with that worker', async () => {
    const { click, host, write, tab, control, until } = launch('/desk/14/104');
    await click('tab-Team');
    await click('details-26');
    expect(control('take-26')).toBeNull();
    await click('details-17');
    await click('take-17');
    expect(host.requests).toEqual([]);
    await click('take-confirm-17');
    await until(() => !!control('handoff-17'));
    expect(host.requests[0]?.command).toEqual({ action: 'take', child: 17 });
    await write('handoff-17', 'Order by the saved rank.');
    tab('projects');
    tab('desk');
    await until(() => !!control('handoff-17'));
    expect(control('handoff-17')).toHaveProperty('value', 'Order by the saved rank.');
    await click('handback-17');
    await until(() => host.requests.length === 2);
    expect(host.requests[1]).toMatchObject({ task: 14, revision: 7, command: {
      action: 'handback', child: 17, note: 'Order by the saved rank.',
    } });
  });

  it('switches to the lead’s groups, then returns from a past assignment to the same group and worker', async () => {
    const { click, until, control, host, find } = launch('/desk/14/104');
    await click('tab-Team');
    await click('group-workers');
    expect(control('worker-17')!.closest('section')?.querySelector('h2')?.textContent).toContain('Implementation');
    expect(control('worker-25')!.closest('section')?.querySelector('h2')?.textContent).toContain('Discovery');
    await click('details-17');
    await click('moment-4');
    await until(() => location.pathname === '/desk/threads/25/115');
    history.back();
    await until(() => !!control('group-workers'));
    expect(control('group-workers')?.textContent).toContain('Show by status');
    expect(control('details-17')?.getAttribute('aria-expanded')).toBe('true');
    expect(find('h2')?.textContent).toContain('Lead');
    expect(host.requests).toHaveLength(0);
  });

  it('blocks a handback at the assignment cap and while the lead is paused', async () => {
    const host = new DeskFixture();
    host.revise(14, { limits: { ...host.goal(14).limits, assignments: 7 } });
    const { click, element, until, control } = launch('/desk/14/104', host);
    await click('tab-Team');
    await click('details-22');
    expect(control('handback-22')).toHaveProperty('disabled', true);
    expect(element.textContent).toContain('assignment limit');
    await click('tab-Manage');
    await click('pause');
    expect(host.requests).toEqual([]);
    await click('confirm-control');
    await until(() => !!control('pause')?.textContent?.includes('Resume'));
    await click('tab-Team');
    expect(element.textContent).toContain('Resume the lead before handing back');
    await click('tab-Manage');
    await click('pause');
    await click('confirm-control');
    await until(() => host.requests.length === 2);
    expect(host.requests.map(row => row.command)).toEqual([{ action: 'pause', paused: true }, { action: 'pause', paused: false }]);
  });

  it('retains a limits draft across navigation, preserves role presets and uses nullable budgets only when supported', async () => {
    const { click, host, write, control, enabled, tab, until } = launch('/desk/14/104');
    await click('tab-Manage');
    await enabled('preset-verifier');
    const select = control('preset-verifier');
    expect(select).toBeInstanceOf(HTMLSelectElement);
    if (select instanceof HTMLSelectElement) {
      select.value = 'careful';
      select.dispatchEvent(new Event('change'));
    }
    await write('parallel', '');
    await write('assignments', '10001');
    expect(control('save-limits')).toHaveProperty('disabled', true);
    await write('assignments', '10000');
    await click('integrate');
    tab('threads');
    tab('desk');
    await enabled('preset-verifier');
    expect(control('preset-verifier')).toHaveProperty('value', 'careful');
    expect(control('parallel')).toHaveProperty('value', '');
    await click('save-limits');
    await until(() => host.requests.length === 1);
    expect(host.requests[0]?.command).toEqual({ action: 'limits', limits: {
      parallel: null, assignments: 10000, integrate: false, builder: null, investigator: null, verifier: 'careful',
    } });
  });

  it('supplies the legacy defaults and refuses blank, fractional, exponential and oversized limits', async () => {
    const host = new DeskFixture();
    host.legacy = true;
    const { click, control, write, until } = launch('/desk/21/111', host);
    await click('tab-Manage');
    expect(control('parallel')).toHaveProperty('value', '3');
    expect(control('assignments')).toHaveProperty('value', '24');
    for (const raw of ['', '0', '-1', '1e1', '2.5', '13']) {
      await write('parallel', raw);
      expect(control('save-limits')).toHaveProperty('disabled', true);
    }
    await write('parallel', '12');
    await write('assignments', '201');
    expect(control('save-limits')).toHaveProperty('disabled', true);
    await write('assignments', '200');
    await click('save-limits');
    await until(() => host.requests.length === 1);
    expect(host.requests[0]?.command).toMatchObject({ action: 'limits', limits: { parallel: 12, assignments: 200 } });
  });

  it('cancels the preset read on departure without acknowledging anything in a hidden chat', async () => {
    const host = new DeskFixture(), gate = pause();
    let pending: AbortSignal | undefined;
    host.onChat = async (_task, signal) => { pending = signal ?? undefined; await gate.wait; };
    const { click, tab, until } = launch('/desk/14/104', host);
    await click('tab-Manage');
    await until(() => !!pending);
    tab('threads');
    await until(() => !!pending?.aborted);
    gate.resume();
    expect(host.requests).toEqual([]);
  });

  it('keeps budget edits local if the machine page failed to establish its version', async () => {
    const host = new DeskFixture();
    host.legacy = host.pageUnavailable = true;
    const { click, write, control, until, element } = launch('/desk/21/111', host);
    await click('tab-Manage');
    await until(() => !!element.textContent?.includes('confirm the machine’s limits'));
    await write('parallel', '14');
    expect(control('save-limits')).toHaveProperty('disabled', true);
    host.pageUnavailable = false;
    const retry = Array.from(element.querySelectorAll('button')).find(button => button.textContent.trim() === 'Retry');
    retry!.click();
    await until(() => !!element.textContent?.includes('1–12 agents'));
    expect(control('parallel')).toHaveProperty('value', '14');
    expect(control('save-limits')).toHaveProperty('disabled', true);
    expect(host.requests).toEqual([]);
  });
});

describe('phone lead replies', () => {
  afterEach(cleanup);

  it('retains the pinned reply when eight newer exchanges fill the conversation window', async () => {
    const host = new DeskFixture(), pinned = host.manyMessages();
    const { click, find, until } = launch('/desk', host);
    await click('reply-14');
    await until(() => find('[data-exchange]')?.dataset['exchange'] === pinned);
    expect(find('ex-markdown')?.textContent).toContain('Pinned notes');
    await click('read-reply');
    await until(() => host.requests.length === 1);
    expect(host.requests[0]?.command).toEqual({ action: 'read', prompt: pinned });
    await until(() => !!find('[data-exchange]') && find('[data-exchange]')?.dataset['exchange'] !== pinned);
    expect(host.plans.get(14)?.talks).toHaveLength(8);
  });

  it('pins the oldest unread answer, follows up on its delivery alone and leaves later replies intact', async () => {
    const { click, host, write, find, control, until, tab } = launch();
    const [active, second, oldest] = host.plans.get(14)!.talks!;
    await click('reply-14');
    await until(() => !!find('[data-exchange]'));
    expect(find('[data-exchange]')?.dataset['exchange']).toBe(oldest!.id);
    expect(control('started-17')?.textContent).toContain('Sort shared notebooks');
    expect(host.requests).toEqual([]);
    await click('follow-up');
    await write('follow-' + oldest!.id, 'Also check Japanese text.');
    tab('projects');
    tab('desk');
    await until(() => !!control('follow-' + oldest!.id));
    expect(control('follow-' + oldest!.id)).toHaveProperty('value', 'Also check Japanese text.');
    expect(control('read-reply')).toHaveProperty('disabled', true);
    find('button[aria-label="Send follow-up"]')!.click();
    await until(() => find('[data-exchange]')?.dataset['exchange'] === second!.id);
    expect(host.requests[0]?.command).toEqual({ action: 'tell', mode: 'auto', replyTo: oldest!.id, text: 'Also check Japanese text.' });
    await click('read-reply');
    await until(() => host.requests.length === 2);
    expect(host.requests[1]?.command).toEqual({ action: 'read', prompt: second!.id });
    expect(host.plans.get(14)?.talks?.some(row => row.id === active!.id)).toBe(true);
  });

  it('does not retarget an unanswered follow-up when another client marks it read', async () => {
    const { click, host, write, find, tab, until } = launch();
    const original = host.plans.get(14)!;
    const id = original.talks![2]!.id;
    await click('reply-14');
    await click('follow-up');
    await write('follow-' + id, 'Keep this text.');
    tab('projects');
    host.plans.set(14, { ...original, talks: original.talks!.slice(0, 2) });
    tab('desk');
    await until(() => !!find('[role=alert]')?.textContent?.includes('draft'));
    expect(find('textarea')).toHaveProperty('value', 'Keep this text.');
    expect(find('button[aria-label="Send follow-up"]')).toHaveProperty('disabled', true);
    expect(host.requests).toEqual([]);
  });

  it('focuses the requested follow-up, and never sends an earlier draft to a different exchange', async () => {
    const { host, click, write, control, find, until } = launch();
    const [, second, oldest] = host.plans.get(14)!.talks!;
    await click('reply-14');
    await click('follow-up');
    expect(document.activeElement).toBe(control('follow-' + oldest!.id));
    await write('follow-' + oldest!.id, 'Stay in the same order.');
    await click('exchange-' + second!.id);
    expect(control('message')).toHaveProperty('value', '');
    await click('follow-up');
    expect(control('follow-' + second!.id)).toHaveProperty('value', '');
    await write('follow-' + second!.id, 'Check blank notes.');
    await click('exchange-' + oldest!.id);
    await click('follow-up');
    expect(control('follow-' + oldest!.id)).toHaveProperty('value', 'Stay in the same order.');
    find('button[aria-label="Send follow-up"]')!.click();
    await until(() => host.requests.length === 1);
    expect(host.requests[0]?.command).toMatchObject({ action: 'tell', replyTo: oldest!.id, text: 'Stay in the same order.' });
  });

  it('reads the held queue and refuses to resume a different set of messages', async () => {
    const { click, host, until, element } = launch();
    await click('held-21');
    await click('inspect-queue');
    await until(() => !!element.textContent?.includes('Resume this queued message in Keyboard shortcuts?'));
    expect(host.queues).toEqual([]);
    host.queueChanged = true;
    await click('resume-queue');
    await until(() => !!element.textContent?.includes('queue changed'));
    expect(host.queues).toEqual([]);
    host.queueChanged = false;
    await click('inspect-queue');
    await click('resume-queue');
    await until(() => host.queues.length === 1);
    expect(host.queues).toEqual(['/tasks/21/sessions/111/chat']);
    expect(host.requests).toEqual([]);
  });

  it('treats a wrong-session receipt as uncertain, and cannot submit the text twice', async () => {
    const { click, host, write, find, until, control } = launch('/desk/14/104');
    host.change = async request => Response.json({
      task: request.task, session: 101, revision: 7, child: null, prompt: 'wrong', delivery: 'queued',
    });
    await click('tab-Replies');
    await write('message', 'Inspect the checkpoint.');
    const send = find('button[aria-label="Send to lead"]')!;
    send.click();
    send.click();
    await until(() => !!control('check-delivery'));
    expect(host.requests).toHaveLength(1);
    expect(control('message')).toHaveProperty('value', 'Inspect the checkpoint.');
    expect(send).toHaveProperty('disabled', true);
  });

  it('keeps an unconfirmed prompt for inspection even when the plan advance was recorded', async () => {
    const { click, host, write, find, until, control } = launch('/desk/14/104');
    host.change = async request => Response.json({
      task: request.task, session: host.goal(14).session, revision: request.revision + 1,
      child: null, prompt: crypto.randomUUID(), delivery: 'unconfirmed',
    });
    await click('tab-Replies');
    await write('message', 'What is missing?');
    find('button[aria-label="Send to lead"]')!.click();
    await until(() => !!control('check-delivery'));
    expect(find('button[aria-label="Send to lead"]')).toHaveProperty('disabled', true);
    expect(control('message')).toHaveProperty('value', 'What is missing?');
    expect(host.requests).toHaveLength(1);
  });
});
