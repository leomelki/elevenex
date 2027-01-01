import { afterEach, describe, expect, it, vi } from 'vitest';
import { WorkFixture, accepted, response } from '../../../preview/phone/work/work-fixture';
import { deferredReply, launch, resetPhone } from '../../../preview/phone/work/work-test';
import { PhoneConnection } from './host/phone-connection';

function trial() {
  const host = new WorkFixture();
  const checkout = { taskId: 11, identity: 'fixture', branch: 'fix/retries' };
  const launchInfo = { kind: 'connect', origin: 'http://127.0.0.1:53129', secret: 'b'.repeat(64) } as const;
  let snapshot = { revision: 0, values: {} };
  const request: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    if (url.pathname.endsWith('/api/code-workspaces/11')) return response(checkout);
    if (url.pathname === '/phone/device') {
      if (!init?.body) return response(snapshot);
      const { revision, values } = JSON.parse(String(init.body));
      snapshot = { revision: revision + 1, values };
      return response({ revision: snapshot.revision });
    }
    const result = await host.fetch(input, { ...init, credentials: 'same-origin' });
    if (url.pathname !== '/phone/open') return result;
    const lease = await result.json();
    return response({ ...lease, scope: { id: lease.scope.id, environment: { kind: 'remote', hostId: 'desk' } } });
  };
  const start = () => launch('/phone/', host, { launch: launchInfo, request });
  const flush = async (phone: ReturnType<typeof launch>) => {
    phone.app.detectChanges();
    expect(await phone.app.debugElement.injector.get(PhoneConnection).device?.flush()).toBe(true);
    expect(localStorage.length + sessionStorage.length).toBe(0);
    expect(location.pathname + location.search + location.hash).toBe('/phone/');
    return JSON.stringify(snapshot);
  };
  return { host, start, flush, checkout };
}

describe('writing in the phone shell', () => {
  afterEach(resetPhone);

  it('keeps restored code available for copying when disk is on another branch', async () => {
    const { start, flush, checkout } = trial();
    const phone = start();
    await phone.wait('lead-12');
    await phone.tab('tools');
    await phone.click('choose-11');
    await phone.click('[data-tool=files]');
    await phone.click('[data-focus="entry-retry.ts"]');
    await phone.click('edit');
    await phone.set('editor', 'my half-finished edit');
    expect(await flush(phone)).toContain('my half-finished edit');
    resetPhone();
    checkout.branch = 'other';
    const back = start();
    await back.wait('editor');
    expect(back.field('editor').value).toBe('my half-finished edit');
    expect(back.find('save')?.matches(':disabled')).toBe(true);
    expect(back.element.textContent).toContain('branch changed');
    expect(back.element.textContent).toContain('Copy text');
  });

  it('restores plain lead writing and explicit project settings without restoring a choice or sending', async () => {
    const { host, start, flush } = trial();
    const phone = start();
    await phone.click('lead-12');
    await phone.set('note-Note', 'condition only');
    await phone.click('mode-1');
    const answer = '[data-focus="note-My answer"]';
    await phone.set(answer, 'Offer regional downloads');
    await phone.tab('projects');
    await phone.click('new-work');
    await phone.until(() => phone.find('project')?.textContent?.includes('Slate'));
    await phone.set('project', '3');
    await phone.set('brief', 'Revisit defaults');
    await phone.click('task-options');
    await phone.set('task-name', 'Default settings');
    await phone.set('branch-name', 'settings/review');
    expect(await flush(phone)).not.toContain('condition only');
    resetPhone();
    const reopened = start();
    await reopened.wait('review-brief');
    await reopened.wait('task-options');
    expect(reopened.field('project').value).toBe('3');
    expect(reopened.field('brief').value).toBe('Revisit defaults');
    expect(reopened.find('start')?.matches(':disabled')).toBe(true);
    await reopened.click('task-options');
    expect(reopened.field('task-name').value).toBe('Default settings');
    expect(reopened.field('branch-name').value).toBe('settings/review');
    await reopened.click('remove-brief');
    await reopened.click('discard-brief');
    expect(await flush(reopened)).not.toContain('Revisit defaults');
    await reopened.tab('desk');
    await reopened.wait('note-Note');
    expect(reopened.field('note-Note').value).toBe('');
    await reopened.click('mode-1');
    expect(reopened.field(answer).value).toBe('Offer regional downloads');
    expect(host.writes('/leads')).toHaveLength(0);
    expect(host.writes('/tasks')).toHaveLength(0);
    await reopened.set(answer, '');
    expect(await flush(reopened)).not.toContain('Offer regional downloads');
  });

  it('stops after changing a preset, even across a restart', async () => {
    const { host, start, flush } = trial();
    for (const path of ['/tasks/11/sessions/101/chat', '/tasks/29/sessions/119/chat']) {
      host.on('GET', path, async call => {
        const page = await (await call.original()).json();
        return response({ ...page, state: { ...page.state, providerLocked: false, presets: [{
          id: 'testing', name: 'Thorough', provider: 'codex', providerLabel: 'Codex', model: 'test-model',
          modelLabel: 'Testing', reasoning: 'high', fast: false,
        }] } });
      });
    }
    const chat = '/tasks/29/sessions/119/chat';
    host.on('POST', chat, () => accepted());
    const phone = start();
    await phone.wait('lead-12');
    await phone.tab('projects');
    await phone.click('new-work');
    await phone.wait('task-options');
    await phone.set('brief', 'Keep my changes');
    await phone.click('agent-options');
    await phone.set('agent', 'preset-testing');
    await phone.click('start');
    await phone.until(() => phone.element.textContent?.includes('Agent changed'));
    expect(await flush(phone)).not.toMatch(/test-model|preset-testing|Thorough/);
    resetPhone();
    const back = start();
    await back.wait('review-brief');
    expect(back.field('brief').value).toBe('Keep my changes');
    expect(host.writes(chat).map(item => item.body['type'])).toEqual(['preset']);
    expect(host.writes('/tasks')).toHaveLength(1);
    expect(host.phone.sent).toEqual([]);
  });

  it('does not continue a start into a send after the app goes into the background', async () => {
    const { host, start, flush } = trial(), pending = deferredReply();
    host.on('POST', '/tasks', () => pending.promise);
    const phone = start();
    await phone.wait('lead-12');
    await phone.tab('projects');
    await phone.click('new-work');
    await phone.wait('task-options');
    await phone.set('brief', 'Interrupted creation');
    await phone.click('start');
    await phone.until(() => host.writes('/tasks').length === 1);
    const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
    document.dispatchEvent(new Event('visibilitychange'));
    pending.resolve(await host.writes('/tasks')[0]!.original());
    await phone.wait('saved-task');
    hidden.mockReturnValue(false);
    document.dispatchEvent(new Event('visibilitychange'));
    expect(await flush(phone)).toContain('Interrupted creation');
    expect(host.phone.sent).toEqual([]);
    expect(host.writes('/tasks')).toHaveLength(1);
    expect(host.writes('/tasks/29/sessions/119/chat')).toHaveLength(0);
  });

  it('keeps new writing out of Web Storage in the ordinary browser', async () => {
    const phone = launch('/new');
    await phone.set('brief', 'unpublished brief');
    await phone.tab('desk');
    await phone.click('lead-12');
    await phone.click('mode-2');
    await phone.set('[data-focus="note-Ask lead"]', 'private question');
    await phone.tab('tools');
    await phone.click('choose-11');
    await phone.click('[data-tool=files]');
    await phone.click('[data-focus="entry-retry.ts"]');
    await phone.click('edit');
    await phone.set('editor', 'confidential edit');
    document.dispatchEvent(new Event('visibilitychange'));
    expect(JSON.stringify([localStorage, sessionStorage, history.state])).not.toMatch(/unpublished brief|private question|confidential edit/);
    expect(phone.host.phone.sent).toEqual([]);
  });
});
