import { TestBed } from '@angular/core/testing';
import type { BackendResult, InboxDetail } from '@elevenex/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { InboxFixture } from '../../../preview/inbox-fixture';
import { BACKEND_API, BackendClientService, ELEVENEX_BRIDGE } from '../backend/backend-client.service';
import { WorkspaceStore } from '../workspace';
import { InboxActions } from './inbox-actions';
import { InboxComponent } from './inbox.component';
import { InboxStore } from './inbox.store';

beforeEach(() => {
  vi.stubGlobal('matchMedia', () => ({ matches: true, addEventListener: vi.fn(), removeEventListener: vi.fn(), addListener: vi.fn(), removeListener: vi.fn() }));
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
});
afterEach(() => { TestBed.resetTestingModule(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

async function setup(prepare?: (platform: InboxFixture) => void) {
  TestBed.configureTestingModule({ providers: [WorkspaceStore, InboxStore, InboxActions, InboxFixture, BackendClientService,
    { provide: BACKEND_API, useExisting: InboxFixture }, { provide: ELEVENEX_BRIDGE, useExisting: InboxFixture }] });
  const platform = TestBed.inject(InboxFixture), store = TestBed.inject(InboxStore), actions = TestBed.inject(InboxActions);
  prepare?.(platform);
  store.workspace.connect({ id: 'local', name: 'Local', kind: 'local', conn: 'live' }, true);
  const fixture = TestBed.createComponent(InboxComponent);
  const root = fixture.nativeElement as HTMLElement;
  const settle = async () => {
    for (let i = 0; i < 16; i++) { await Promise.resolve(); fixture.detectChanges(); }
    await fixture.whenStable();
  };
  await settle();
  store.open.set(true);
  await settle();
  const button = (label: string) => {
    const item = [...root.querySelectorAll('button')].find(button => button.textContent?.trim() === label || button.getAttribute('aria-label') === label);
    if (!item) throw new Error('Missing button ' + label);
    return item;
  };
  const editor = () => root.querySelector<HTMLTextAreaElement>('textarea')!;
  const write = async (text: string) => {
    const field = editor();
    field.value = text;
    field.dispatchEvent(new Event('input'));
    await settle();
  };
  const send = async () => {
    editor().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    await settle();
  };
  const recipient = async (label: string) => {
    root.querySelector<HTMLButtonElement>('ex-inbox-composer ex-dropdown button')!.click(); await settle();
    const option = [...document.querySelectorAll<HTMLButtonElement>('[role=menuitemradio]')].find(item => item.textContent?.includes(label));
    if (!option) throw new Error('Missing recipient ' + label);
    option.click(); await settle();
  };
  return { fixture, root, store, actions, platform, settle, button, editor, write, send, recipient };
}

describe('Inbox', () => {
  it('restores writing only at the original address after reopening a window and never resends', async () => {
    const first = await setup();
    await first.write('Keep it optional.');
    const saved = new Map(first.platform.drafts);
    TestBed.resetTestingModule();
    const second = await setup(platform => { for (const [key, draft] of saved) platform.drafts.set(key, draft); });
    expect(second.editor().value).toBe('Keep it optional.');
    second.store.showOutcome(4); await second.settle();
    expect(second.editor().value).toBe('');
    expect(second.platform.commands).toHaveLength(0);
  });

  it('moves from Main to the chosen owner, lead or new goal without forwarding a draft', async () => {
    const { platform, store, settle, write, send, editor, recipient } = await setup();
    store.showMain(); await settle();
    await write('Across projects, what is urgent?');
    await recipient('Leo');
    expect(store.selectedId()).toBe(4);
    expect(editor().value).toBe('');
    await write('What about guest sales?'); await send();
    expect(platform.commands[0]).toMatchObject({ kind: 'message', outcomeId: 4, recipientId: 103, text: 'What about guest sales?' });
    await recipient('Main');
    expect(editor().value).toBe('Across projects, what is urgent?');
    await recipient('Forma · Nora');
    expect(store.place()).toMatchObject({ kind: 'project', id: 5 });
    expect(editor().value).toBe('');
    await recipient('Main'); await recipient('New goal');
    expect(store.place()?.kind).toBe('new');
    expect(editor().value).toBe('');
    expect(platform.commands).toHaveLength(1);
  });

  it('offers a clear start from Main with projects and no ready task', async () => {
    const { platform, root, store, settle, recipient, write, send, editor } = await setup(platform => { platform.details = []; platform.rows.tasks = []; });
    expect(root.querySelector('main')?.textContent).toContain('Main needs a ready task');
    expect(root.querySelector('main')?.textContent).toContain('New project');
    await write('Which projects need me?'); await send();
    expect(root.querySelector<HTMLButtonElement>('.send')?.disabled).toBe(true);
    expect(editor().value).toBe('Which projects need me?');
    await recipient('New goal'); await settle();
    expect(store.place()?.kind).toBe('new');
    expect(store.repositoryId()).toBeDefined();
    expect(editor().value).toBe('');
    expect(platform.commands).toHaveLength(0);
  });

  it('keeps review actions above long checks, gaps visible and auto-generated names concise', async () => {
    const { root, platform, store, button, settle } = await setup(platform => {
      platform.scene('roles');
      const current = platform.details[1]!;
      platform.details[1] = { ...current, outcome: { ...current.outcome, headline: 'Fixed **checkout** in [sales](sales.md)', running: true },
        result: { ...current.result!, evidence: 'A detailed assertion. '.repeat(20) } };
    });
    store.showOutcome(4); await settle();
    expect(root.querySelector('[data-inbox-item="4"] strong')?.textContent).toBe('Fixed checkout in sales');
    expect(root.querySelector('[data-inbox-goal="4"]')?.textContent).not.toContain('Owner ·');
    const proof = root.querySelector<HTMLDetailsElement>('.proof details')!;
    expect(proof.open).toBe(false);
    expect(root.querySelector('.proof > div')?.textContent).toContain('live payment provider');
    expect(button('Accept result').disabled).toBe(true);
    proof.querySelector('summary')!.click();
    expect(proof.open).toBe(true);
    expect(platform.commands).toHaveLength(0);
  });

  it('opens decisions first without prompting anyone, keeps activity separate and answers the bound question once', async () => {
    const { root, platform, button, settle, store, write, send } = await setup();
    expect(store.count()).toBe(2);
    expect(root.querySelector('main h1')?.textContent).toContain('Should the receipt');
    expect(root.querySelector('main')?.textContent).not.toContain('Checked the order reference');
    button('Activity').click(); await settle();
    expect(root.querySelector('main')?.textContent).toContain('Checked the order reference');
    button('Overview').click(); await settle();
    expect(platform.commands).toHaveLength(0);
    await write('Keep it optional.'); await send();
    expect(platform.commands).toHaveLength(1);
    expect(platform.commands[0]).toMatchObject({ kind: 'answer', outcomeId: 5, revision: 4, generation: 1, decisionId: 48, text: 'Keep it optional.' });
    store.refresh(); await settle();
    expect(root.querySelector('main')?.textContent).toContain('Keep it optional.');
    expect(root.querySelector('.choices')).toBeNull();
  });

  it('isolates writing by recipient and result, and keeps questions separate from amendments', async () => {
    const { platform, store, button, editor, write, send, settle } = await setup();
    await write('A custom decision');
    store.showOutcome(4); await settle();
    await write('Why is checkout slow?');
    button('Request change').click(); await settle();
    expect(editor().value).toBe('');
    await write('Also check mobile'); await send();
    expect(platform.commands[0]).toMatchObject({ kind: 'steer', outcomeId: 4, resultId: 37, text: 'Also check mobile' });
    button('Ask').click(); await settle();
    expect(editor().value).toBe('Why is checkout slow?');
    await send();
    expect(platform.commands[1]).toMatchObject({ kind: 'message', outcomeId: 4, resultId: 37, text: 'Why is checkout slow?' });
    store.showOutcome(5); await settle();
    expect(editor().value).toBe('A custom decision');
    button('Message Nora').click(); await settle();
    expect(editor().value).toBe('');
    await write('Tell me what happened.'); await send();
    expect(platform.commands[2]).toMatchObject({ kind: 'message', outcomeId: 5, recipientId: 101 });
    store.showMain(); await settle(); await write('What needs me today?'); await send();
    expect(platform.commands[3]).toMatchObject({ kind: 'main', text: 'What needs me today?' });
  });

  it('discards late reads, pins a reviewed result and prevents writing to a replaced owner', async () => {
    const { platform, store, settle, write, root, editor } = await setup();
    let finish!: (result: BackendResult<InboxDetail>) => void;
    vi.spyOn(platform, 'inboxDetail').mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    store.showOutcome(3);
    store.showOutcome(4); await settle();
    finish({ ok: true, value: platform.details[2]! }); await settle();
    expect(store.active()?.id).toBe(4);
    await write('My question about version 3');
    const old = platform.details[1]!;
    platform.details[1] = {
      ...old, outcome: { ...old.outcome, resultId: 88, generation: 2, ownerId: 72, owner: 'New owner' },
      result: { ...old.result!, id: 88, revision: 6, text: 'Replacement preview' },
    };
    store.refresh(); await settle();
    expect(editor().value).toBe('My question about version 3');
    expect(root.querySelector('main')?.textContent).toContain('This version is out of date');
    expect(root.querySelector('.delivery')?.textContent).not.toContain('Replacement preview');
    expect(root.querySelector<HTMLButtonElement>('.send')?.disabled).toBe(true);
    expect(platform.commands).toHaveLength(0);
  });

  it('reconciles an interrupted send by receipt without replay, even across a refresh', async () => {
    const { platform, store, actions, settle, write, send } = await setup();
    const sendCommand = platform.inboxCommand.bind(platform);
    vi.spyOn(platform, 'inboxCommand').mockImplementationOnce(async (scope, command) => {
      await sendCommand(scope, command);
      return { ok: false, error: { code: 'outcome-unknown', message: 'Lost connection' } };
    });
    store.showOutcome(3); await settle();
    await write('What remains?'); await send();
    expect(actions.unknown()?.requestId).toBe(platform.commands[0]?.requestId);
    expect([...platform.drafts.values()].some(draft => !!draft.retained?.length)).toBe(true);
    store.refresh(); await settle();
    await actions.check(); await settle();
    expect(actions.unknown()).toBeNull();
    expect(platform.commands).toHaveLength(1);
    expect([...platform.drafts.values()].some(draft => !!draft.retained?.length)).toBe(false);
  });

  it('requires an explicit project-wide change and preserves the exact goal on creation', async () => {
    const { platform, store, settle, write, send, button } = await setup();
    store.showProject(1); await settle();
    await write('Which features need me?'); await send();
    expect(platform.commands[0]).toMatchObject({ kind: 'message', outcomeId: 5 });
    expect(platform.commands[0]).not.toHaveProperty('projectWide');
    button('Steer').click(); await settle();
    await write('Keep sign-up optional everywhere.'); await send();
    expect(platform.commands[1]).toMatchObject({ kind: 'steer', projectWide: true, outcomeId: 5 });
    store.newGoal(2); await settle();
    const text = 'Find the duplicate invoices.\nDo not send any.';
    await write(text); await send();
    expect(platform.commands[2]).toMatchObject({ kind: 'new', text, projectId: 2, repoId: 2 });
  });

  it('keeps the losing draft and shows the winning decision with its original question', async () => {
    const { platform, root, write, send, store, settle, editor } = await setup();
    platform.answerElsewhere = true;
    await write('Offer an account'); await send();
    store.refresh(); await settle();
    expect(root.querySelector('[role=alert]')?.textContent).toContain('answered in another window');
    expect(root.querySelector('.message')?.textContent).toContain('Should the receipt offer an account?');
    expect(root.querySelector('.message')?.textContent).toContain('Receipt only');
    expect(editor().value).toBe('Offer an account');
    expect(root.querySelector<HTMLButtonElement>('.send')?.disabled).toBe(true);
    await send();
    expect(platform.commands).toHaveLength(1);
  });
});
