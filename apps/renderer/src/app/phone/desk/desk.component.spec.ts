import { afterEach, describe, expect, it } from 'vitest';
import { DeskFixture } from '../../../../preview/phone/desk/desk-fixture';
import { cleanup, launch, pause, question } from '../../../../preview/phone/desk/desk-test';

describe('phone Desk across projects', () => {
  afterEach(cleanup);

  it('keeps waiting choices ahead of reviews, deduplicates working children and opens provider requests only in their chat', async () => {
    const { host, control, until, click } = launch();
    await until(() => !!control('goal-14') || !!control('reply-14'));
    expect(control('lead-12')?.textContent).toContain('Two agents');
    expect(control('lead-19')?.textContent).toContain('alternate routes');
    expect(control('thread-103')).toBeNull();
    expect(control('request-105')).toBeTruthy();
    expect(control('held-21')).toBeTruthy();
    expect(control('review-11')?.textContent).toContain('3 checks');
    expect(control('reply-14')?.textContent).toContain('2 new replies');
    await click('request-105');
    await until(() => location.pathname === '/desk/threads/15/105');
    expect(host.requests).toEqual([]);
    expect(host.phone.sent).toEqual([]);
  });

  it('expands many waiting leads and replies independently, without loading every plan', async () => {
    const host = new DeskFixture();
    host.manyLeads();
    const { click, element, control, until, tab } = launch('/desk', host);
    const count = (prefix: string) => element.querySelectorAll('.page:not([inert]) [data-focus^="' + prefix + '-"]').length;
    await until(() => !!control('more-waiting') && !!control('more-replies'));
    expect(count('lead')).toBe(5);
    expect(count('reply')).toBe(5);
    await click('more-waiting');
    expect(count('lead')).toBe(10);
    expect(count('reply')).toBe(5);
    await click('more-replies');
    expect(count('reply')).toBe(9);
    tab('projects');
    tab('desk');
    await until(() => count('lead') === 10 && count('reply') === 9);
    expect(new Set(host.calls.filter(path => path.startsWith('/leads/'))).size).toBeLessThan(3);
    expect(host.requests).toEqual([]);
  });

  it('compares by measure, keeps the selected approach through interruptions and only undoes that answer', async () => {
    const { host, click, control, write, tab, until } = launch();
    await click('lead-12');
    await click('compare');
    expect(control('metric-0-0')?.textContent).toContain('Best');
    expect(control('metric-0-1')?.textContent).not.toContain('Best');
    await click('metric-2-1');
    expect(control('impact-13')?.textContent).toContain('zoom smooth');
    await write('note-Note', 'Keep the fallback.');
    tab('threads');
    tab('desk');
    await until(() => control('option-1')?.getAttribute('aria-pressed') === 'true');
    expect(control('note-Note')).toHaveProperty('value', 'Keep the fallback.');
    await click('answer');
    await until(() => location.pathname === '/desk' && !!control('lead-19'));
    expect(host.requests[0]).toMatchObject({ task: 12, revision: 6, command: {
      action: 'decide', question: question.split('=')[1],
      answer: { kind: 'option', index: 1, note: 'Keep the fallback.' },
    } });
    const undo = [...document.querySelectorAll('button')].find(row => row.textContent.trim() === 'Undo');
    expect(undo).toBeTruthy();
    undo!.click();
    await until(() => !!control('answer'));
    expect(host.requests[1]).toMatchObject({ task: 12, revision: 7, command: { action: 'undo' } });
    expect(location.search).toContain(question.split('=')[1]);
  });

  it('keeps free text separate from a clarification and never grants delegation on a restricted choice', async () => {
    const { host, click, write, control, until } = launch(question);
    await click('mode-1');
    expect(control('delegate')).toBeNull();
    expect(control('answer')).toHaveProperty('disabled', true);
    await write('note-My answer', 'Use city blocks.');
    await click('mode-2');
    const field = await write('note-Ask lead', 'What about\nlow storage?');
    field.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    expect(host.requests).toHaveLength(0);
    await click('answer');
    await until(() => !!control('lead-replies'));
    expect(host.requests[0]?.command).toEqual({ action: 'tell', mode: 'auto', question: question.split('=')[1], text: 'What about\nlow storage?' });
    await click('mode-1');
    expect(control('note-My answer')).toHaveProperty('value', 'Use city blocks.');
    await click('answer');
    await until(() => host.requests.length === 2);
    expect(host.requests[1]?.command).toMatchObject({ action: 'decide', answer: { kind: 'custom', text: 'Use city blocks.' } });
    expect(new Set(host.requests.map(row => row.requestId)).size).toBe(2);
  });

  it('saves a deferred choice and permits an explicit delegation only when offered', async () => {
    const { click, host, until, control } = launch();
    await click('lead-19');
    await click('later');
    await until(() => !!control('later-19'));
    expect(control('lead-19')).toBeNull();
    expect(host.requests[0]?.command.action).toBe('defer');
    await click('later-19');
    await click('delegate');
    expect(host.requests).toHaveLength(1);
    await click('answer');
    await until(() => host.requests.length === 2);
    expect(host.requests[1]?.command).toMatchObject({ action: 'decide', answer: { kind: 'delegate' } });
  });

  it('does not send a stale choice or a valid question paired with another task or session', async () => {
    const { host, route, until, control, click, element } = launch(question.replace('/102', '/101'));
    await until(() => !!element.querySelector('[role=alert]'));
    expect(control('answer')).toBeNull();
    route(question);
    await click('option-1');
    host.revise(12, { revision: 7, question: null });
    await click('answer');
    await until(() => !!element.textContent?.includes('work changed'));
    expect(host.requests).toEqual([]);
    expect(control('answer')).toHaveProperty('disabled', true);
  });

  it('keeps a condition with its original option and ignores a submit during composition', async () => {
    const { click, write, control, app, host } = launch(question);
    await click('option-1');
    await write('note-Note', 'Only over Wi-Fi');
    await click('option-0');
    expect(control('note-Note')).toHaveProperty('value', '');
    await write('note-Note', 'Include short detours');
    await click('option-1');
    expect(control('note-Note')).toHaveProperty('value', 'Only over Wi-Fi');
    control('note-Note')!.dispatchEvent(new CompositionEvent('compositionstart'));
    app.detectChanges();
    expect(control('answer')).toHaveProperty('disabled', true);
    control('answer')!.click();
    expect(host.requests).toEqual([]);
    control('note-Note')!.dispatchEvent(new CompositionEvent('compositionend'));
    app.detectChanges();
    expect(control('answer')).toHaveProperty('disabled', false);
  });

  it('clears only a confirmed clarification even when the draft was reopened before the receipt', async () => {
    const { click, host, write, tab, control, until } = launch(question);
    const gate = pause();
    host.change = async request => { await gate.wait; return host.apply(request); };
    await click('mode-2');
    await write('note-Ask lead', 'Will this use mobile data?');
    await click('answer');
    await until(() => host.requests.length === 1);
    tab('projects');
    tab('desk');
    await until(() => !!control('note-Ask lead'));
    expect(control('note-Ask lead')).toHaveProperty('value', 'Will this use mobile data?');
    expect(control('note-Ask lead')).toHaveProperty('readOnly', true);
    gate.resume();
    await until(() => control('note-Ask lead') instanceof HTMLTextAreaElement &&
      control('note-Ask lead')?.matches(':read-write') === true);
    expect(control('note-Ask lead')).toHaveProperty('value', '');
    expect(control('answer')).toHaveProperty('disabled', true);
    expect(host.requests).toHaveLength(1);
  });

  it('rejects a slow preflight after navigation and keeps each draft with its original lead', async () => {
    const { host, route, write, click, until, control } = launch(question);
    const gate = pause();
    await write('note-Note', 'Only maps');
    let waiting = false;
    host.onRead = async task => {
      if (task === 12) { waiting = true; await gate.wait; }
      return undefined;
    };
    await click('answer');
    await until(() => waiting);
    route('/desk/19/109?question=' + host.goal(19).question!.id);
    await write('note-Note', 'Only routes');
    gate.resume();
    await click('option-0');
    host.onRead = undefined;
    route(question);
    await until(() => !!control('answer') && !control('answer')?.matches(':disabled'));
    expect(control('note-Note')).toHaveProperty('value', 'Only maps');
    expect(host.requests).toEqual([]);
  });

  it('keeps one operation per lead, allows the other project to proceed and never navigates on a late receipt', async () => {
    const { click, host, control, route, until, write } = launch(question);
    const gate = pause();
    host.change = async request => {
      if (request.task === 12) await gate.wait;
      return host.apply(request);
    };
    await click('answer');
    await until(() => host.requests.length === 1);
    expect(control('answer')).toHaveProperty('disabled', true);
    route('/desk/19/109?question=' + host.goal(19).question!.id);
    await click('mode-2');
    await write('note-Ask lead', 'Any test?');
    await click('answer');
    await until(() => host.requests.length === 2);
    gate.resume();
    await until(() => !!control('lead-replies'));
    expect(location.pathname).toBe('/desk/19/109');
    expect(host.requests.map(request => request.task)).toEqual([12, 19]);
  });

  it('never retries an uncertain delivery, even after switching tabs or replacing the lease', async () => {
    const { host, write, click, control, tab, until, element } = launch(question);
    host.change = async () => Response.json({ code: 'interrupted', message: 'Disconnected.' }, { status: 500 });
    await write('note-Note', 'Do not lose this');
    await click('answer');
    await until(() => !!control('check-delivery'));
    expect(element.textContent).toContain('Delivery unclear');
    expect(control('answer')).toHaveProperty('disabled', true);
    tab('threads');
    tab('desk');
    window.dispatchEvent(new Event('pagehide'));
    window.dispatchEvent(new Event('pageshow'));
    await until(() => host.phone.opens > 1 && !!control('check-delivery') && !control('check-delivery')?.matches(':disabled'));
    expect(control('note-Note')).toHaveProperty('value', 'Do not lose this');
    expect(control('answer')).toHaveProperty('disabled', true);
    expect(host.requests).toHaveLength(1);
  });

  it('shows a real refusal and keeps writing when a command is refused', async () => {
    const fixture = new DeskFixture();
    fixture.change = async () => Response.json({ code: 'forbidden', message: 'This action requires the owner.' }, { status: 403 });
    const { host, write, click, control, until, element } = launch(question, fixture);
    await write('note-Note', 'Leave files in place');
    await click('answer');
    await until(() => !!element.textContent?.includes('requires the owner'));
    expect(control('note-Note')).toHaveProperty('value', 'Leave files in place');
    expect(host.requests).toHaveLength(1);
  });
});
