import { afterEach, describe, expect, it } from 'vitest';
import { DeskFixture } from '../../../../preview/phone/desk/desk-fixture';
import { cleanup, launch, pause } from '../../../../preview/phone/desk/desk-test';

describe('phone progress and exact results', () => {
  afterEach(cleanup);

  it('presents count and measurement evidence, then opens the exact check image and lead result in two different tasks', async () => {
    const { click, host, until, element, find, control } = launch();
    await click('review-11');
    await click('check-0');
    expect(element.textContent).toContain('34 tests');
    await click('check-1');
    expect(element.textContent).toContain('3.8 seconds');
    expect(element.textContent).toContain('2.1 seconds');
    expect(host.calls.filter(path => path.includes('artefacts'))).toEqual([]);
    await click('check-2');
    await until(() => !!find('ex-phone-evidence-image img'));
    expect(host.calls.filter(path => path.includes('artefacts'))).toEqual(['/tasks/18/artefacts/retry-summary?revision=7']);
    await click('shot-18-retry-summary-7');
    await until(() => location.pathname === '/tools/18/artefacts');
    expect(location.search).toBe('?id=retry-summary&revision=7');
    history.back();
    await until(() => !!control('result'));
    expect(control('check-2')?.getAttribute('aria-expanded')).toBe('true');
    await click('result');
    await until(() => location.pathname === '/tools/11/artefacts');
    expect(location.search).toBe('?id=retry-strategy&revision=2');
    expect(host.requests).toEqual([]);
  });

  it('refuses another image revision, aborts on collapse and never displays an out-of-date response', async () => {
    const host = new DeskFixture(), gate = pause();
    let pending: AbortSignal | undefined;
    host.onImage = async signal => { pending = signal ?? undefined; await gate.wait; };
    const { click, find, until } = launch('/desk/11/101', host);
    await click('check-2');
    await until(() => !!pending);
    await click('check-2');
    await until(() => !!pending?.aborted);
    host.shotVersion = 8;
    gate.resume();
    await click('check-2');
    await until(() => !!find('ex-phone-evidence-image [role=alert]'));
    expect(find('ex-phone-evidence-image img')).toBeNull();
    expect(host.requests).toEqual([]);
  });

  it('navigates to the matching verifier and reviews the actual goal branch, never interpreting a candidate as a diff token', async () => {
    const { click, until, host } = launch('/desk/11/101');
    await click('verifier');
    await until(() => location.pathname === '/desk/threads/18/108');
    history.back();
    await click('review-changes');
    await until(() => location.pathname === '/tools/11/changes');
    expect(location.search).toBe('?comparison=branch');
    expect(host.requests).toEqual([]);
  });

  it('uses the exact candidate when sending feedback, without treating a risk as permission to act', async () => {
    const { click, until, host, find } = launch('/desk/11/101');
    await click('point-0');
    expect(host.requests).toEqual([]);
    expect(find('textarea')?.getAttribute('aria-label')).toBe('Follow up with the lead');
    find('button[aria-label="Send follow-up"]')!.click();
    await until(() => host.requests.length === 1);
    expect(host.requests[0]?.command).toEqual({ action: 'tell', mode: 'auto', candidate: host.goal(11).candidate,
      text: 'Check “Spotty cellular connections” and report what you find.' });
  });

  it('separates stale proof, suppresses old trial links and requires another check', async () => {
    const host = new DeskFixture(), old = host.goal(11).proof!;
    host.revise(11, { candidate: 'd'.repeat(40), proof: { ...old, stale: true, accepted: true } });
    const { control, until, element } = launch('/desk/11/101', host);
    await until(() => !!control('recheck'));
    expect(control('accept')).toBeNull();
    expect(control('finish-local')).toBeNull();
    expect(control('result')).toBeNull();
    expect(control('shot-18-retry-summary-7')).toBeNull();
    expect(element.textContent).toContain('0 of 3 passed');
    expect(element.textContent).toContain('Previous checks');
    expect(element.textContent).toContain(old.candidate);
    expect(host.requests).toEqual([]);
  });

  it('will not accept proof when the worktree changed without advancing the plan revision', async () => {
    const { click, host, until, control, element } = launch('/desk/11/101');
    await click('accept');
    expect(host.requests).toHaveLength(0);
    host.revise(11, { proof: { ...host.goal(11).proof!, stale: true } });
    await click('confirm-finish');
    await until(() => !!element.textContent?.includes('work changed'));
    expect(control('accept')).toHaveProperty('disabled', true);
    expect(host.requests).toHaveLength(0);
  });

  it('removes the previous result and disarms acceptance when a live update supersedes the proof', async () => {
    const { click, host, until, control, element } = launch('/desk/11/101');
    await click('accept');
    await until(() => host.calls.includes('/events?task=11'));
    const original = host.goal(11);
    host.revise(11, { revision: original.revision + 1, candidate: 'd'.repeat(40),
      proof: { ...original.proof!, stale: true }, summary: 'Updated after verification' });
    host.phone.update(108, 'done');
    await until(() => !!control('recheck'));
    expect(element.textContent).toContain('Updated after verification');
    expect(element.textContent).toContain('0 of 3 passed');
    expect(control('result')).toBeNull();
    expect(control('confirm-finish')).toBeNull();
    expect(host.requests).toEqual([]);
  });

  it('rejects mismatched proof even when the response claims that the checks are current', async () => {
    const host = new DeskFixture();
    host.revise(11, { candidate: 'e'.repeat(40) });
    const { control, until, find } = launch('/desk/11/101', host);
    await until(() => !!find('[role=alert]'));
    expect(control('accept')).toBeNull();
    expect(control('result')).toBeNull();
    expect(host.requests).toEqual([]);
  });

  it('sends a local human acceptance and a separate, explicitly local finish with exactly the reviewed children', async () => {
    const { click, host, until, control } = launch('/desk/11/101');
    const candidate = host.goal(11).candidate;
    await click('accept');
    await click('confirm-finish');
    await until(() => !!control('finish-local'));
    expect(host.requests.map(row => row.command)).toEqual([{ action: 'accept', candidate }]);
    expect(control('finish-remote')).toBeTruthy();
    await click('finish-local');
    expect(host.requests).toHaveLength(1);
    expect(control('publish-consent')).toBeNull();
    await click('confirm-finish');
    await until(() => host.requests.length === 2);
    expect(host.requests[1]).toMatchObject({ task: 11, revision: 7,
      command: { action: 'close', remote: null, candidate, children: [20, 18] } });
  });

  it('never sends a remote by default, after cancel or when the advertised remote changes', async () => {
    const host = new DeskFixture();
    host.revise(11, { proof: { ...host.goal(11).proof!, accepted: true } });
    host.plans.set(11, { ...host.plans.get(11)!, remote: 'origin' });
    const { click, control, until, element } = launch('/desk/11/101', host);
    await click('finish-remote');
    expect(element.textContent).toContain('origin/fix/retries');
    expect(control('confirm-finish')).toHaveProperty('disabled', true);
    await click('publish-consent');
    await click('cancel-finish');
    expect(host.requests).toHaveLength(0);
    await click('finish-remote');
    expect(control('confirm-finish')).toHaveProperty('disabled', true);
    await click('publish-consent');
    host.plans.set(11, { ...host.plans.get(11)!, remote: 'different' });
    await click('confirm-finish');
    await until(() => !!element.textContent?.includes('work changed'));
    expect(host.requests).toHaveLength(0);
  });

  it('cannot finish after an unreviewed change of team, even when the candidate and revision match', async () => {
    const { click, host, until, element } = launch('/desk/11/101');
    await click('accept');
    await click('confirm-finish');
    await click('finish-local');
    host.revise(11, { workers: [host.goal(11).workers[1]!] });
    await click('confirm-finish');
    await until(() => !!element.textContent?.includes('work changed'));
    expect(host.requests.map(row => row.command.action)).toEqual(['accept']);
  });

  it('does not claim that a close succeeded on an unrelated task receipt', async () => {
    const host = new DeskFixture();
    host.revise(11, { proof: { ...host.goal(11).proof!, accepted: true } });
    host.change = async request => Response.json({
      task: 11, session: 101, revision: request.revision + 1, child: null, delivery: null, prompt: null, closedTasks: [11, 99],
    });
    const { click, until, control } = launch('/desk/11/101', host);
    await click('finish-local');
    await click('confirm-finish');
    await until(() => !!control('check-delivery'));
    expect(location.pathname).toBe('/desk/11/101');
    expect(control('finish-local')).toHaveProperty('disabled', true);
    expect(host.requests).toHaveLength(1);
    expect(host.requests[0]?.command).toMatchObject({ action: 'close', remote: null });
  });

  it('keeps finishing disabled while a child is waiting on the provider', async () => {
    const host = new DeskFixture();
    host.revise(11, { proof: { ...host.goal(11).proof!, accepted: true } });
    host.plans.set(11, { ...host.plans.get(11)!, remote: 'origin',
      live: [{ session: 108, agent: 'Codex', status: 'waiting' }] });
    const { until, control } = launch('/desk/11/101', host);
    await until(() => !!control('finish-local'));
    expect(control('finish-local')).toHaveProperty('disabled', true);
    expect(control('finish-remote')).toHaveProperty('disabled', true);
    expect(host.requests).toEqual([]);
  });

  it('requires explicit consent and warns about possible remote effects after an interrupted finish', async () => {
    const host = new DeskFixture();
    host.revise(11, { proof: { ...host.goal(11).proof!, accepted: true } });
    host.plans.set(11, { ...host.plans.get(11)!, remote: 'origin' });
    // The test transport only records the request and simulates a partial close.
    host.change = async () => Response.json({ code: 'stale-plan', message: 'Check the linked task.' }, { status: 409 });
    const { click, until, control, element, tab } = launch('/desk/11/101', host);
    await click('finish-remote');
    expect(control('confirm-finish')).toHaveProperty('disabled', true);
    await click('publish-consent');
    expect(host.requests).toEqual([]);
    await click('confirm-finish');
    await until(() => !!control('check-delivery'));
    expect(element.textContent).toContain('Check the remote branch');
    expect(host.requests[0]?.command).toEqual({ action: 'close', remote: 'origin', candidate: host.goal(11).candidate, children: [20, 18] });
    tab('projects');
    tab('desk');
    await until(() => !!control('finish-remote'));
    expect(control('finish-remote')).toHaveProperty('disabled', true);
    expect(control('confirm-finish')).toBeNull();
    expect(host.requests).toHaveLength(1);
  });

  it('continues an interrupted remote close only locally and reopens without another push', async () => {
    const host = new DeskFixture();
    host.revise(11, { proof: { ...host.goal(11).proof!, accepted: true }, closed: { remote: 'origin', at: Date.now() } });
    host.plans.set(11, { ...host.plans.get(11)!, remote: 'origin' });
    const { click, control, until } = launch('/desk/11/101', host);
    await click('continue-close');
    expect(control('finish-remote')).toBeNull();
    await click('confirm-finish');
    await until(() => !!control('finished-28'));
    expect(host.requests[0]?.command).toMatchObject({ action: 'close', remote: null });
    await click('finished-28');
    await click('reopen');
    expect(host.requests).toHaveLength(1);
    await click('confirm-finish');
    await until(() => host.requests.length === 2);
    expect(host.requests[1]).toMatchObject({ task: 28, revision: 6, command: { action: 'reopen' } });
  });
});
