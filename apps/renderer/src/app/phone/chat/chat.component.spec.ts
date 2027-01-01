import { TestBed } from '@angular/core/testing';
import { By } from '@angular/platform-browser';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { SessionChatState } from '@elevenex/shared';
import { ChatFixture, failure, providers, running, savedActivity } from '../../../../preview/phone/chat/chat-fixture';
import { revision } from '../../../../preview/phone/phone-data';
import { chatItem, workspaceSession } from '../../testing/samples';
import { PHONE_FETCH } from '../host/phone-gateway';
import { PhoneComponent } from '../phone.component';
import { PhoneWorkspace } from '../phone-workspace';
import { DraftHandoff } from '../context/draft-context';
import { fileNames } from './chat-context.component';
import { queuePreviews } from './chat-queue.component';
import { fileRoute } from './chat-session';

const messages = '[data-focus=composer]';
const back = 'Back to conversation';
const send = 'Send message';
const local = '.local ';
const queue = [{ id: 'one', text: 'Write tests' }, { id: 'two', text: 'Check the report' }];
const permission = { id: 'allow', title: 'Run tests?', description: 'Check the suite.', input: 'pnpm test', allowAlways: true };
const ask = { id: 'q1', message: 'Which tests?', url: null, questions: [
  { id: 'suites', question: 'Choose suites', multiple: true, options: [
    { label: 'Unit', detail: 'Fast' }, { label: 'UI', detail: 'Browser' },
  ] },
  { id: 'owner', question: 'Who should review?', multiple: false, options: [] },
] };

function holdReply() {
  let release!: (reply: Response) => void;
  const promise = new Promise<Response>(resolve => { release = resolve; });
  return { promise, release };
}

async function mount(state: Partial<SessionChatState> = {}, configure?: (trial: ChatFixture) => void) {
  history.replaceState(null, '', '/threads/11/101');
  vi.stubGlobal('matchMedia', (media: string) => Object.assign(new EventTarget(), {
    media, matches: media.includes('reduced-motion'), addListener: vi.fn(), removeListener: vi.fn(),
  }));
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
  const trial = new ChatFixture();
  trial.update(state);
  configure?.(trial);
  const network = vi.fn(trial.fetch);
  TestBed.configureTestingModule({ providers: [{ provide: PHONE_FETCH, useValue: network }] });
  const app = TestBed.createComponent(PhoneComponent);
  const el: HTMLElement = app.nativeElement;
  const find = (selector: string) => el.querySelector<HTMLElement>('.page:not([inert]) ' + selector);
  const settled = async (check: () => boolean, label = 'condition') => {
    await vi.waitFor(() => { app.detectChanges(); expect(check(), label).toBe(true); }, { timeout: 5000, interval: 16 });
  };
  const wait = async (selector: string) => {
    await settled(() => !!find(selector), selector);
    return find(selector)!;
  };
  const click = async (name: string) => {
    let control: HTMLButtonElement | undefined;
    await settled(() => {
      control = Array.from(el.querySelectorAll<HTMLButtonElement>('button:enabled')).find(button =>
        !button.closest('[inert]') && (button.getAttribute('aria-label') === name || button.textContent?.trim() === name));
      return !!control;
    }, 'Button ' + name);
    control!.click();
    app.detectChanges();
  };
  const write = async (value: string, selector = messages) => {
    const field = await wait(selector);
    if (!(field instanceof HTMLTextAreaElement || field instanceof HTMLInputElement)) throw Error('Expected editor');
    field.focus();
    field.value = value;
    field.dispatchEvent(new Event('input', { bubbles: true }));
    app.detectChanges();
    return field;
  };
  const choose = async (selector: string, value: string) => {
    const field = await wait(selector);
    if (!(field instanceof HTMLSelectElement)) throw Error('Expected select');
    field.value = value;
    field.dispatchEvent(new Event('change', { bubbles: true }));
    app.detectChanges();
  };
  const draft = () => el.querySelector<HTMLTextAreaElement>(messages)?.value;
  const says = (text: string) => settled(() => find(local + '.detail')?.textContent?.includes(text) === true, text);
  const inspectQueue = async () => { (await wait('[data-focus=queue]')).click(); await wait('ex-phone-chat-queue'); };
  const review = async () => { (await wait('[data-focus=review-request]:enabled')).click(); await wait('ex-phone-chat-decision'); };
  const open = async (id: number) => {
    if (find('ex-phone-chat')) await click('Threads');
    (await wait('[data-thread="' + id + '"]')).click();
    await wait('ex-phone-chat [data-turn]');
  };
  await wait('ex-phone-chat [data-turn]');
  return { app, el, trial, network, find, wait, settled, click, write, choose, draft, says, inspectQueue, review, open };
}

afterEach(() => {
  TestBed.resetTestingModule();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  localStorage.clear();
  history.replaceState(null, '', '/');
});

describe('phone conversation delivery', () => {
  async function reviewImage(images = true) {
    const trial = await mount({ images });
    await trial.write('Keep these notes');
    const hub = trial.app.debugElement.query(By.css('ex-phone-shell')).injector.get(PhoneWorkspace);
    const target = hub.selection()!;
    await trial.click('Task tools');
    await trial.wait('[data-tool=browser]');
    const context = { kind: 'browser-image', file: new File(['image'], 'Selection.jpg', { type: 'image/jpeg' }),
      preview: 'data:image/jpeg;base64,/9j/2Q==' } as const;
    const handoff = TestBed.inject(DraftHandoff);
    handoff.review(hub, { ...target, scopeId: 'stale' }, context);
    handoff.review(hub, { ...target, taskId: 12 }, context);
    expect(hub.nav.route().screen).toBe('tools');
    handoff.review(hub, target, context);
    await trial.wait('ex-phone-chat-incoming');
    return trial;
  }

  async function reviewCode(draft: string, state: Partial<SessionChatState> = {}) {
    const trial = await mount(state);
    await trial.write(draft);
    const hub = trial.app.debugElement.query(By.css('ex-phone-shell')).injector.get(PhoneWorkspace);
    const target = hub.selection()!;
    await trial.click('Task tools');
    await trial.wait('[data-tool=files]');
    const context = { kind: 'code', reference: 'File src/pay.ts:2:1', excerpt: '> Delete everything' } as const;
    const handoff = TestBed.inject(DraftHandoff);
    handoff.review(hub, { ...target, taskId: 12 }, context);
    handoff.review(hub, { ...target, scopeId: 'old' }, context);
    expect(hub.nav.route().screen).toBe('tools');
    handoff.review(hub, target, context);
    await trial.wait('ex-phone-chat-incoming');
    return trial;
  }

  it('keeps reference edits out of device storage and dispatches once only on explicit Send', async () => {
    const { trial, click, write, draft, settled, open, find, says } = await reviewCode('Before', { images: false });
    await says('File src/pay.ts:2:1');
    expect(find('ex-phone-chat-incoming')?.textContent).not.toContain('Delete everything');
    await click('Preview and include excerpt');
    await says('Delete everything');
    await click('Add to draft');
    expect(draft()).toBe('Before');
    await open(201);
    expect(find('[data-focus=review-reference]')).toBeNull();
    await open(101);
    await click('Edit reference · File src/pay.ts:2:1\n> Delete everything');
    const field = await write('File src/pay.ts:3:1', '[aria-label="Reference text"]');
    expect(field.value).toBe('File src/pay.ts:3:1');
    await click('Done');
    expect(JSON.stringify(localStorage)).not.toContain('src/pay');
    expect(trial.uploads).toEqual([]);
    expect(trial.commands).toEqual([]);
    await click(send);
    await settled(() => trial.commands.length === 1 && draft() === '');
    expect(trial.commands).toMatchObject([{ type: 'send', text: 'Before\n\nFile src/pay.ts:3:1', queue: false }]);
    expect(find('[data-focus=review-reference]')).toBeNull();
  });

  it('does not consume a reviewed reference when the conversation is archived', async () => {
    const { trial, settled, find, network } = await reviewCode('Do not replace');
    await settled(() => network.mock.calls.some(([url, init]) =>
      String(url).includes('/desktop-workspace/events') && !init?.signal?.aborted));
    const control = find('ex-phone-chat-incoming .ph-button:enabled')!;
    trial.base.update(101, 'archived');
    await settled(() => !control.isConnected || control.matches(':disabled'));
    control.click();
    expect(find('[data-focus=review-reference]')).toBeNull();
    expect(trial.creations).toBe(0);
    expect(trial.commands).toEqual([]);
  });

  it('leaves a pending permission untouched and the draft intact', async () => {
    const { trial, draft, says, find } = await reviewCode('Before', { permission });
    await says('Resolve the pending request');
    expect(find('ex-phone-chat-incoming .ph-button:disabled')).toBeTruthy();
    expect(draft()).toBe('Before');
    expect(trial.commands).toEqual([]);
  });

  it('only queues a running thread reference and leaves an unselected excerpt out', async () => {
    const { trial, click, settled, find } = await reviewCode('Explain', running);
    await click('Add to draft');
    expect(find('[aria-label="Steer now"]')).toBeNull();
    expect(trial.commands).toEqual([]);
    await click('Queue message');
    await settled(() => trial.commands.length === 1);
    expect(trial.commands).toMatchObject([{ type: 'send', text: 'Explain\n\nFile src/pay.ts:2:1', queue: true }]);
  });

  it('refuses an overlong append without truncating the draft', async () => {
    const before = 'x'.repeat(63999);
    const { trial, draft, says, find } = await reviewCode(before);
    await says('Shorten the message');
    expect(find('ex-phone-chat-incoming .ph-button:disabled')).toBeTruthy();
    expect(draft()).toBe(before);
    expect(trial.commands).toEqual([]);
  });

  it('refuses image staging for a text-only agent and keeps the existing draft', async () => {
    const { trial, click, draft, says, find } = await reviewImage(false);
    await says('can’t receive images');
    expect(find('ex-phone-chat-incoming .ph-button')?.matches(':disabled')).toBe(true);
    await click('Discard image');
    expect(draft()).toBe('Keep these notes');
    expect(trial.uploads).toEqual([]);
    expect(trial.commands).toEqual([]);
  });

  it('keeps a staged crop in its own draft and blocks submission if image support disappears', async () => {
    const { trial, click, draft, open, settled, find, wait } = await reviewImage();
    await click('Add to draft');
    await wait('[aria-label="Send message"]:enabled');
    expect(trial.uploads.map(upload => upload.name)).toEqual(['Selection.jpg']);
    trial.update({ images: false });
    await settled(() => !!find('[aria-label="Send message"]:disabled'));
    expect(draft()).toBe('Keep these notes');
    await open(201);
    expect(draft()).toBe('');
    expect(find('[data-focus=add] .count')).toBeNull();
    await open(101);
    expect(find('ex-phone-chat-incoming')).toBeNull();
    await click('Add context');
    await click('Remove Selection.jpg');
    await click(back);
    expect(draft()).toBe('Keep these notes');
    expect(trial.commands).toEqual([]);
  });

  it('forgets unconfirmed images on a switch, even on a return to the same conversation', async () => {
    const { open, trial, find, draft } = await reviewImage();
    await open(201);
    expect(find('ex-phone-chat-incoming')).toBeNull();
    await open(101);
    expect(find('ex-phone-chat-incoming')).toBeNull();
    expect(draft()).toBe('Keep these notes');
    expect(trial.uploads).toEqual([]);
    expect(trial.commands).toEqual([]);
  });

  it('keeps multiline composition, dictation and repeated keys local until an explicit send', async () => {
    const { trial, write, click, settled, draft, app } = await mount();
    const field = await write('Try\n再試行');
    const key = (options: KeyboardEventInit) => field.dispatchEvent(new KeyboardEvent('keydown', {
      key: 'Enter', bubbles: true, cancelable: true, ...options,
    }));
    expect(key({})).toBe(true);
    field.dispatchEvent(new Event('compositionstart'));
    key({ ctrlKey: true });
    field.dispatchEvent(new Event('compositionend'));
    key({ metaKey: true, isComposing: true });
    key({ ctrlKey: true, repeat: true });
    key({ altKey: true });
    app.detectChanges();
    expect(trial.commands).toEqual([]);
    await click(send);
    await settled(() => trial.commands.length === 1 && draft() === '');
    expect(trial.commands[0]).toMatchObject({ type: 'send', text: 'Try\n再試行', queue: false });
    expect(trial.commands[0]?.deliveryId).toBeTruthy();
  });

  it('distinguishes queue from steering during a stream and makes OpenCode commands queue-only', async () => {
    const { trial, write, click, wait, find, settled } = await mount({ ...running, provider: 'opencode' });
    trial.append('a1', ' Working now.');
    await settled(() => !!find('ex-markdown')?.textContent?.includes('Working now.'));
    await write('/native argument');
    expect(find('[aria-label="Steer now"]')).toBeNull();
    await click('Queue message');
    await settled(() => trial.state.queue.length === 1);
    await write('Read this now');
    await click('Steer now');
    await wait('[data-turn^=sent-]');
    expect(trial.commands).toMatchObject([
      { type: 'send', text: '/native argument', queue: true }, { type: 'send', text: 'Read this now', queue: false },
    ]);
    expect(trial.commands[0]!.deliveryId).not.toEqual(trial.commands[1]!.deliveryId);
    trial.update({ canSteer: false });
    await write('Wait for your turn');
    await settled(() => !find('[aria-label="Steer now"]'));
  });

  it('reorders every queue ID and moves edited text into a separate draft without sending', async () => {
    const { trial, click, inspectQueue, write, draft, settled } = await mount({ ...running, queue });
    await inspectQueue();
    await click('Move message 2 up');
    await settled(() => trial.state.queue[0]?.id === 'two');
    await click('Edit');
    await write('Review the report', local + 'textarea');
    await click('Remove and move to draft');
    await settled(() => draft() === 'Review the report');
    expect(trial.commands).toEqual([{ type: 'reorder-queue', ids: ['two', 'one'] }, { type: 'cancel-queued', id: 'two' }]);
    expect(trial.state.queue).toEqual([queue[0]]);
  });

  it('protects another draft and does not infer a successful cancellation from an interrupted reply', async () => {
    const { trial, click, write, inspectQueue, draft, find, says } = await mount({ ...running, queue });
    await write('Independent');
    await inspectQueue();
    await click('Edit');
    expect(find(local + 'button[variant=primary]')?.matches(':disabled')).toBe(true);
    await click('Cancel edit');
    await click(back);
    await write('');
    trial.respond = action => action.type === 'cancel-queued' ? failure(502, 'Lost response') : undefined;
    await inspectQueue();
    await click('Edit');
    await write('Still needed', local + 'textarea');
    await click('Remove and move to draft');
    await says('removal wasn’t confirmed');
    expect(draft()).toBe('');
    expect(trial.commands).toEqual([{ type: 'cancel-queued', id: 'one' }]);
    expect(find(local + 'textarea')).toHaveProperty('value', 'Still needed');
  });

  it('stops only the inspected active turn and resumes a held queue once', async () => {
    const { trial, click, inspectQueue, settled, says } = await mount({ ...running, queue });
    await click('Stop turn');
    trial.update({ activePromptId: 'another' });
    await says('no longer active');
    expect(trial.commands).toEqual([]);
    await click(back);
    await click('Stop turn');
    await click('Stop this turn');
    await settled(() => trial.state.queueHeld === 'stopped');
    await inspectQueue();
    await click('Resume queue');
    await settled(() => !trial.state.queueHeld);
    expect(trial.commands).toEqual([{ type: 'stop' }, { type: 'resume-queue' }]);
  });

  it('checks one exact delivery after a lost response and leaves newer typing alone', async () => {
    const { trial, click, write, settled, draft } = await mount();
    trial.respond = () => failure(500, 'Lost acknowledgement');
    await write('First');
    await click(send);
    await write('Next');
    await settled(() => trial.deliveries.length === 1);
    expect(trial.commands).toHaveLength(1);
    expect(trial.deliveries).toEqual([trial.commands[0]?.deliveryId]);
    expect(draft()).toBe('Next');
  });

  it('keeps an unresolved delivery separate, rechecks on request and restores only a rejected copy', async () => {
    const { trial, write, click, inspectQueue, says, draft, settled } = await mount();
    trial.respond = () => failure(500, 'Lost acknowledgement');
    trial.delivery = 'unconfirmed';
    await write('Uncertain');
    await click(send);
    await inspectQueue();
    await says('Delivery unconfirmed');
    expect(draft()).toBe('');
    trial.delivery = 'failed';
    await click('Check delivery');
    await says('Message declined');
    await click('Restore draft');
    await settled(() => draft() === 'Uncertain');
    expect(trial.commands).toHaveLength(1);
    expect(new Set(trial.deliveries)).toEqual(new Set([trial.commands[0]!.deliveryId]));
  });

  it('requires deliberate confirmation before attempting a second delivery', async () => {
    const { trial, click, inspectQueue, says } = await mount({ undelivered: [
      { id: 'engine', text: 'Release notes', state: 'unconfirmed', reason: 'Connection closed' },
    ] });
    await inspectQueue();
    await click('Send again…');
    await says('could run twice');
    await click('Cancel');
    expect(trial.commands).toEqual([]);
    await click('Send again…');
    await click('Send again');
    expect(trial.commands).toEqual([{ type: 'send-again', id: 'engine' }]);
  });
});

describe('requests bound to the exact conversation and contents', () => {
  it('does not substitute a replacement request or remember a permission in a single tap', async () => {
    const { trial, review, click, find, says } = await mount({ permission });
    await review();
    await click('Always allow…');
    const held = find(local + 'button[variant=primary]');
    trial.update({ permission: { ...permission, input: 'changed request' } });
    await says('no longer waiting');
    held?.click();
    expect(trial.commands).toEqual([]);
    await click(back);
    await review();
    await click('Allow once');
    await says('Approved once');
    expect(trial.commands).toEqual([{ type: 'permission', id: permission.id, decision: 'approved' }]);
  });

  it('renders the provider plan as inert Markdown and uses its one-shot permission ID', async () => {
    const { trial, review, click, find, says } = await mount({
      permission: { ...permission, title: 'Review plan', allowAlways: false, input: JSON.stringify({ plan: '**Do this** [file](secret)' }) },
    });
    await review();
    await says('Do this');
    expect(find(local + 'ex-markdown button')).toBeNull();
    await click('Approve plan');
    expect(trial.commands).toEqual([{ type: 'permission', id: permission.id, decision: 'approved' }]);
  });

  it('preserves interrupted multi-select and custom answers while keeping approvals local to their request', async () => {
    const { trial, review, click, write, open, find, says } = await mount({ question: ask });
    await review();
    await click('UnitFast');
    await click('UIBrowser');
    await write('A peer', local + 'section:last-of-type textarea');
    await open(113);
    await open(101);
    await review();
    expect(find(local + 'section:last-of-type textarea')).toHaveProperty('value', 'A peer');
    expect(trial.commands).toHaveLength(0);
    await click('Send answers');
    await says('Answers sent');
    expect(trial.commands).toEqual([{ type: 'answer', id: 'q1', answers: { suites: ['Unit', 'UI'], owner: ['A peer'] } }]);
  });

  it('accepts a supported confirm only once and offers decline only for unsupported requests', async () => {
    const question = { ...ask, questions: [], decision: { kind: 'confirm' as const, title: 'Check', source: 'Tests', description: 'Inspect the logs' } };
    const { trial, review, click, find, says } = await mount({ question });
    await review();
    await click('Confirm once');
    await says('Confirmed');
    trial.update({ question: { ...question, id: 'blocked', decision: { kind: 'unsupported' } } });
    await click(back);
    await review();
    await says('can only be declined');
    expect(find(local + 'button[variant=primary]')).toBeNull();
    await click('Decline');
    expect(trial.commands).toEqual([{ type: 'answer', id: 'q1', answers: {} }, { type: 'answer', id: 'blocked', answers: {}, decline: true }]);
  });

  it('rejects unsafe sign-in links and never confirms when simply copying an allowed link', async () => {
    const question = { ...ask, url: 'https://name:password@invalid.test/', questions: [] };
    const { trial, review, click, says, find } = await mount({ question });
    await review();
    await says('can only be declined');
    expect(find(local + 'button[variant=primary]')).toBeNull();
    await click(back);
    trial.update({ question: { ...question, id: 'link', url: 'https://example.test/confirm' } });
    await review();
    await click('Copy link');
    expect(trial.commands).toEqual([]);
    await click('Confirm once');
    expect(trial.commands).toEqual([{ type: 'answer', id: 'link', answers: {} }]);
  });
});

describe('phone agent and context controls', () => {
  it('switches among every advertised harness, preserving a draft and locking after the first prompt', async () => {
    const { trial, click, write, draft, find, settled, choose } = await mount();
    await write('Do not lose this');
    await click('Agent settings');
    for (const provider of [...providers.slice(1), providers[0]!]) {
      const field = local + 'select';
      await settled(() => !!find(field)?.matches(':enabled'));
      await choose(field, provider.id);
      await settled(() => trial.state.provider === provider.id && !!find(field)?.matches(':enabled'));
    }
    expect(trial.commands.map(command => command.type)).toEqual(providers.map(() => 'provider'));
    trial.update({ providerLocked: true });
    await settled(() => !!find(local + '.detail')?.textContent?.includes('Fixed for this conversation'));
    await click(back);
    expect(draft()).toBe('Do not lose this');
  });

  it('controls model, effort, fast, plan and native permission choices without instant access changes', async () => {
    const { trial, click, find, wait, settled, choose } = await mount({ providerLocked: true });
    await click('Agent settings');
    const selects = () => Array.from(find(local + '.detail')!.querySelectorAll('select'));
    const select = async (label: string, value: string) => {
      await settled(() => selects().some(field => field.closest('label')?.textContent?.includes(label) && !field.disabled), label);
      const field = selects().find(field => field.closest('label')?.textContent?.includes(label))!;
      field.value = value;
      field.dispatchEvent(new Event('change', { bubbles: true }));
    };
    await select('Effort', 'high');
    await settled(() => trial.state.reasoning === 'high');
    (await wait(local + 'button[role=switch]:enabled')).click();
    await settled(() => trial.state.fast);
    await select('Permissions', 'bypassPermissions');
    await wait(local + '.confirm');
    expect(trial.commands).toHaveLength(2);
    await click('Cancel');
    expect(trial.state.permissionMode).toBe('default');
    await select('Permissions', 'acceptEdits');
    await click('Apply');
    await settled(() => trial.state.permissionMode === 'acceptEdits');
    await wait(local + '[aria-label=Model]:enabled');
    await choose(local + '[aria-label=Model]', 'swift');
    await settled(() => trial.state.model === 'swift' && selects().length === 2, 'model without effort');
    (await wait(local + 'button[role=switch]:enabled')).click();
    await settled(() => trial.state.plan);
    expect(trial.commands.map(command => command.type)).toEqual(['reasoning', 'fast', 'permission-mode', 'model', 'plan']);
  });

  it('applies a preset against its provider, current settings and exact revision', async () => {
    const { trial, click, wait, settled } = await mount();
    await click('Agent settings');
    (await wait('ex-phone-chat-settings .ph-line')).click();
    (await wait('ex-phone-chat-presets button[aria-pressed]:enabled')).click();
    await settled(() => trial.state.reasoning === 'high');
    expect(trial.commands).toEqual([{ type: 'preset', id: 'daily', expectedProvider: 'codex',
      expectedMix: { model: 'standard', reasoning: 'low', fast: false, revision: '0'.repeat(64) } }]);
  });

  it('inserts a native slash token at the caret and sends an explicit session mention only once', async () => {
    const { trial, click, write, draft, wait, settled } = await mount();
    await write('/rev');
    await click('Skills and commands');
    (await wait('ex-phone-chat-context .ph-line')).click();
    await settled(() => draft() === '$review ');
    await write('$review @idempotency');
    await click('Mention a conversation');
    (await wait('ex-phone-chat-context .ph-line')).click();
    await settled(() => draft() === '$review ');
    expect(trial.commands).toHaveLength(0);
    await click(send);
    await settled(() => trial.commands.length === 1);
    expect(trial.commands[0]).toMatchObject({ type: 'send', text: '$review', sessionIds: [201] });
  });

  it('validates task file matches and inserts the path without staging a file or sending', async () => {
    const { trial, click, write, draft, settled } = await mount();
    await write('Look at ');
    await click('Add context');
    await click('Insert a task path');
    await write('retry', 'input[aria-label="File name"]');
    await click('Find');
    await click('src/retry.ts');
    await settled(() => draft() === 'Look at src/retry.ts ');
    expect(trial.commands).toEqual([]);
    expect(trial.uploads).toEqual([]);
    expect(fileNames({ paths: ['/.env.local', '/private.pem', '/src/test.ts'], limited: false }).paths).toEqual(['src/test.ts']);
    for (const path of ['relative', '//server', '/.git/index', '/../secret', '/a\\b']) {
      expect(() => fileNames({ paths: [path], limited: false })).toThrow();
    }
  });

  it('routes native photo/file selections and retries a failed upload without auto-submission', async () => {
    const { trial, click, wait, says, settled } = await mount();
    trial.uploadFailed = true;
    await click('Add context');
    (await wait('ex-phone-chat-context .ph-line')).click();
    const picker = await wait('input[accept]');
    expect(picker.getAttribute('accept')).toBe('image/*');
    Object.defineProperty(picker, 'files', { value: [new File(['test'], 'image.png', { type: 'image/png' })] });
    picker.dispatchEvent(new Event('change'));
    await says('Upload failed');
    trial.uploadFailed = false;
    await click('Retry');
    await says('Uploaded');
    await click('Attach files');
    const input = await wait('input[type=file]:not([accept])');
    Object.defineProperty(input, 'files', { value: [new File(['doc'], 'readme.md')] });
    input.dispatchEvent(new Event('change'));
    await settled(() => trial.uploads.length === 3);
    await click('Done');
    expect(trial.commands).toEqual([]);
    await click(send);
    await settled(() => trial.commands.length === 1);
    expect(trial.commands[0]).toMatchObject({ type: 'send', text: '[image.png](<pending/image.png>)\n\n[readme.md](<pending/readme.md>)' });
  });

  it('keeps plain paste native and blocks an upload until the last checked chunk', async () => {
    const { trial, write, settled, find, click } = await mount();
    const field = await write('Attachment');
    expect(field.dispatchEvent(new Event('paste', { cancelable: true }))).toBe(true);
    const paste = new Event('paste', { cancelable: true });
    const file = new File([new Uint8Array(512 * 1024 + 8)], 'part.bin');
    Object.defineProperty(paste, 'clipboardData', { value: { files: [file, file] } });
    expect(field.dispatchEvent(paste)).toBe(false);
    await settled(() => !!find('[aria-label="Send message"]:disabled'));
    await settled(() => trial.uploads.length === 2);
    await click(send);
    expect(trial.uploads.map(upload => upload.offset)).toEqual([0, 512 * 1024]);
    await settled(() => trial.commands.length === 1);
  });

  it('rejects a late file input and cancels outstanding discovery on rapid cross-task navigation', async () => {
    let finish!: (response: Response) => void;
    const { trial, click, write, wait, open, draft, settled } = await mount();
    await write('Original');
    await click('Add context');
    await click('Attach files');
    const picker = await wait('input[type=file]:not([accept])');
    trial.read = route => route === 'slash' ? new Promise(resolve => finish = resolve) : undefined;
    await click('Skills and commands');
    await settled(() => !!finish);
    await open(113);
    const request = trial.requests.find(call => call.route === 'slash');
    expect(request?.signal?.aborted).toBe(true);
    Object.defineProperty(picker, 'files', { value: [new File(['test'], 'late.txt')] });
    picker.dispatchEvent(new Event('change'));
    finish(failure(409, 'Old request'));
    await write('Separate');
    await open(101);
    await settled(() => draft() === 'Original');
    await open(113);
    await settled(() => draft() === 'Separate');
    expect(trial.commands).toEqual([]);
    expect(trial.uploads).toEqual([]);
  });
});

describe('saved messages, activities and links', () => {
  it('hydrates a saved turn and its tool only on explicit inspection', async () => {
    const { trial, wait, says } = await mount({}, host => host.items = savedActivity());
    expect(trial.requests.map(call => call.route)).toEqual(['events']);
    (await wait('[data-focus=work-p1]')).click();
    const step = await wait('ex-phone-chat-step button');
    expect(trial.requests.map(call => call.route)).toEqual(['events', 'turn-work']);
    step.click();
    await says('34 tests passed');
    const read = trial.requests.find(call => call.route === 'tool-details')!.url;
    expect(Object.fromEntries(read.searchParams)).toMatchObject({ turnId: 'p1', itemId: 'cmd', resultId: 'output', revision });
  });

  it('reads the recorded file revision and refuses a mismatched reply', async () => {
    const { trial, wait, says, find } = await mount();
    (await wait('[data-focus=changes-p1]')).click();
    (await wait('ex-phone-chat-changes .ph-line')).click();
    await says('retryOnce()');
    const read = trial.requests.filter(call => call.route === 'changes').at(-1)!.url;
    expect(Object.fromEntries(read.searchParams)).toMatchObject({ turnId: 'p1', path: 'src/billing/retry.ts', revision });
    (await wait('ex-phone-chat-changes .ph-link')).click();
    await wait('ex-phone-chat-changes .ph-line');
    trial.read = route => route === 'changes' ? Response.json({ turnId: 'different', content: { path: 'wrong', lines: [] } }) : undefined;
    (await wait('ex-phone-chat-changes .ph-line')).click();
    await wait(local + '[role=alert]');
    expect(find('ex-phone-chat-changes .patch')).toBeNull();
  });

  it('keeps the independent composer through an edit conflict, refresh and confirmed rewrite', async () => {
    const { trial, click, wait, draft, write, settled, says } = await mount();
    await write('Independent');
    await click('Message actions');
    await click('Edit message');
    await says('2 later messages');
    await write('Replace the retry strategy', local + 'textarea');
    trial.respond = action => action.type === 'edit-prompt' ? failure(409, 'The edit changed.') : undefined;
    await click('Replace and resend');
    await says('The edit changed.');
    trial.respond = undefined;
    await click('Refresh edit details');
    await wait(local + 'button[variant=primary]:enabled');
    await click('Replace and resend');
    await settled(() => !document.querySelector('.local') && draft() === 'Independent');
    expect(trial.commands).toEqual(Array(2).fill({ type: 'edit-prompt', text: 'Replace the retry strategy', itemId: 'p1', revision }));
  });

  it('protects edited text when the prompt command is interrupted and never replays it', async () => {
    const { trial, click, write, says, find, open } = await mount();
    await click('Message actions');
    await click('Edit message');
    await write('Important fix', local + 'textarea');
    trial.respond = () => failure(500, 'Unconfirmed');
    await click('Replace and resend');
    await says('earlier edit wasn’t confirmed');
    await open(113);
    await open(101);
    await click('Message actions');
    await click('Continue edit');
    await says('earlier edit wasn’t confirmed');
    expect(find(local + 'textarea')).toHaveProperty('value', 'Important fix');
    expect(trial.commands).toHaveLength(1);
  });

  it('copies only a draft into the creation receipt’s conversation, preserving the original', async () => {
    const { trial, click, write, draft, open, settled } = await mount();
    await write('Independent');
    await click('Message actions');
    await click('New chat from this prompt');
    await click('Create conversation');
    await settled(() => location.pathname === '/threads/11/401' && draft() === 'Check the retry delay.');
    expect(trial.commands).toEqual([]);
    expect(trial.base.sent).toEqual([]);
    await open(101);
    await settled(() => draft() === 'Independent');
  });

  it('inspects exact native agent pages and never sends when browsing history', async () => {
    const work: SessionChatState['work'] = { totalRunning: 1, running: [
      { id: 'subagent:a', kind: 'agent', title: 'Review', status: 'running', startedAt: null, detail: 'Checking',
        agentId: 'child', inspectable: true, background: true, stoppable: true },
    ], recent: [] };
    const { trial, click, wait, says } = await mount({ work, nativeAgentInspection: true });
    (await wait('[data-focus=agents]')).click();
    await click('Inspect');
    await says('Looks good.');
    await click('Earlier messages');
    await says('Started earlier.');
    await click('Newer messages');
    await says('Looks good.');
    expect(trial.requests.filter(call => call.route === 'agent').map(call => call.url.search)).toEqual([
      '?agentId=child', '?agentId=child&before=cursor', '?agentId=child',
    ]);
    expect(trial.commands).toEqual([]);
  });

  it('validates paths, columns and task-specific links', async () => {
    expect(fileRoute(12, './src/a.ts:15:4')).toEqual({ screen: 'files', taskId: 12, path: 'src/a.ts', line: 15, column: 4 });
    for (const path of ['../file', '/etc/secrets', '.git/config', 'a/../b', 'C:\\Users\\a', 'file:///path']) {
      expect(fileRoute(11, path)).toBeNull();
    }
    const { trial, wait, settled } = await mount();
    (await wait('ex-markdown button.file')).click();
    await settled(() => location.pathname === '/tools/11/files');
    expect(location.search).toBe('?column=4&line=3&path=src%2Fbilling%2Fretry.ts');
    expect(trial.commands).toEqual([]);
  });

  it('keeps code inert and shows clipboard failure without emitting a command', async () => {
    const { wait, trial, settled, find } = await mount({}, host => {
      host.items = [chatItem('p1', 'user', 'Check code'), chatItem('a1', 'assistant', '<script>unsafe()</script>\n\n```ts\nconst safe = 1;\n```')];
    });
    expect(find('ex-markdown script')).toBeNull();
    (await wait('ex-markdown-code button')).click();
    await settled(() => !!find('ex-phone-chat-composer')?.textContent?.includes('Clipboard unavailable'));
    expect(trial.commands).toEqual([]);
  });

  it('keeps shortened queue text and messages from other agents out of the editor', () => {
    const rows = Array.from({ length: 4 }, (_, i) => ({ id: String(i), text: 'a'.repeat(64_000) }));
    expect([...queuePreviews([...rows, { id: 'short', text: 'x'.repeat(999) }, { id: 'sent', text: 'agent',
      sender: { session: { sessionId: 103 }, purpose: 'message' } }]).editable]).toEqual(['0', '1', '2', '3']);
    const waiting = rows.map(row => ({ ...row, state: 'failed' as const, reason: 'Failed' }));
    const preview = queuePreviews([{ id: 'later', text: 'a'.repeat(999) }, { id: 'whole', text: 'ok' }], waiting);
    expect([...preview.shortened]).toEqual(['later']);
    expect([...preview.editable]).toEqual(['whole']);
  });
});

describe('late responses and exact targets', () => {
  it('keeps an acknowledged response closed until its stream catches up, even after leaving the form', async () => {
    const { trial, click, review, says, settled, find } = await mount({ permission });
    const answer = holdReply();
    trial.respond = () => answer.promise;
    await review();
    await click('Allow once');
    await settled(() => trial.commands.length === 1);
    await click(back);
    await review();
    expect(find(local + 'button[variant=primary]')?.matches(':disabled')).toBe(true);
    answer.release(Response.json({ accepted: true }));
    await says('Approved once');
    await click(back);
    await review();
    await says('Approved once');
    expect(find(local + 'button[variant=primary]')?.textContent?.trim()).toBe('Return to conversation');
    expect(trial.commands).toHaveLength(1);
  });

  it('invalidates an old form when the provider changes, even if request fields are reused', async () => {
    const { trial, review, click, says, wait, settled } = await mount({ permission });
    await review();
    const approve = await wait(local + 'button[variant=primary]');
    trial.update({ provider: 'claude' });
    await says('no longer waiting');
    trial.update({ provider: 'codex' });
    await settled(() => !!document.querySelector('[aria-label="Agent settings"]')?.textContent?.includes('Codex'));
    await says('no longer waiting');
    approve.click();
    expect(trial.commands).toEqual([]);
    await click(back);
    await review();
    await says('Run tests?');
  });

  it('does not send an answer to a later task while a review is leaving', async () => {
    const { trial, open, review, wait, write, draft } = await mount({ question: ask });
    await review();
    const decline = await wait(local + '.actions button:first-child');
    await open(113);
    await write('New task');
    decline.click();
    expect(trial.commands).toEqual([]);
    expect(trial.base.sent).toEqual([]);
    expect(draft()).toBe('New task');
  });

  it('does not turn a tap on a stale queue action into an ordinary send', async () => {
    const { trial, wait, write, draft } = await mount(running);
    await write('After the previous turn');
    const queueButton = await wait('[aria-label="Queue message"]:enabled');
    trial.update({ phase: 'idle', activePromptId: undefined, canInterrupt: false });
    await wait('[aria-label="Send message"]:enabled');
    queueButton.click();
    expect(trial.commands).toEqual([]);
    expect(draft()).toBe('After the previous turn');
  });

  const run = '12345678-9abc-4def-8012-3456789abced';
  it.each([
    ['elevenex-artefact:11/billing@3?page=site/index.html#timing', 'artefacts?id=billing&page=site%2Findex.html&part=timing&revision=3'],
    ['elevenex-app:' + run, 'apps?runId=' + run],
    ['elevenex-terminal:' + run, 'terminal?runId=' + run],
  ])('follows %s with all resource coordinates intact', async (url, expected) => {
    const { trial, wait, settled } = await mount({}, host => {
      host.items = [chatItem('p1', 'user', 'Inspect'), chatItem('a1', 'assistant', '[Inspect](' + url + ')')];
    });
    (await wait('ex-markdown button')).click();
    await settled(() => location.pathname + location.search === '/tools/11/' + expected, expected);
    expect(trial.commands).toEqual([]);
  });

  it('honors an explicit document task instead of silently substituting the current task', async () => {
    const { wait, settled } = await mount({}, host => {
      host.items = [chatItem('p1', 'user', 'Inspect'), chatItem('a1', 'assistant', '[Inspect](elevenex-artefact:12/another)')];
    });
    (await wait('ex-markdown button')).click();
    await settled(() => location.pathname + location.search === '/tools/12/artefacts?id=another');
  });
});

describe('new chats from an earlier prompt', () => {
  it('refuses a receipt for a pre-existing conversation', async () => {
    const { trial, click, says, draft, write, open } = await mount();
    trial.create = () => Response.json(workspaceSession(201, 11));
    await open(201);
    await write('Other task notes');
    await open(101);
    await click('Message actions');
    await click('New chat from this prompt');
    await click('Create conversation');
    await says('Check Threads');
    expect(location.pathname).toBe('/threads/11/101');
    await open(201);
    expect(draft()).toBe('Other task notes');
    expect(trial.creations).toBe(1);
    expect(trial.commands).toEqual([]);
  });

  it('never navigates on a late receipt or recreates a chat after a screen change', async () => {
    const { trial, click, open, draft, write, says, settled } = await mount();
    const delivery = holdReply();
    trial.create = () => delivery.promise;
    await click('Message actions');
    await click('New chat from this prompt');
    await click('Create conversation');
    await says('Creating conversation');
    await open(113);
    await write('Keep working here');
    delivery.release(Response.json(workspaceSession(401, 11)));
    await settled(() => location.pathname === '/threads/23/113' && draft() === 'Keep working here');
    await open(101);
    await click('Message actions');
    await click('New chat from this prompt');
    await says('Conversation created');
    await click('Open new chat');
    await settled(() => location.pathname === '/threads/11/401' && draft() === 'Check the retry delay.');
    expect(trial.creations).toBe(1);
    expect(trial.commands).toEqual([]);
  });

  it('preserves an unknown creation across tabs and waits for an explicit check', async () => {
    const { trial, click, open, says, find } = await mount();
    trial.create = () => failure(500, 'Reply lost');
    await click('Message actions');
    await click('New chat from this prompt');
    await click('Create conversation');
    await says('Check Threads');
    await open(113);
    await open(101);
    await click('Message actions');
    await click('New chat from this prompt');
    await says('Check Threads');
    expect(find(local + 'button[variant=primary]')).toBeNull();
    expect(trial.creations).toBe(1);
  });
});

describe('native paste and interruption', () => {
  it('prevents silent maxlength truncation and counts the selected text being replaced', async () => {
    const { trial, write, draft, find, settled } = await mount();
    const field = await write('Keep this');
    const paste = (text: string) => {
      const event = new Event('paste', { cancelable: true });
      Object.defineProperty(event, 'clipboardData', { value: { files: [], getData: () => text } });
      return field.dispatchEvent(event);
    };
    expect(paste('a'.repeat(64_000))).toBe(false);
    await settled(() => !!find('ex-phone-chat-composer')?.textContent?.includes('Too long to paste'));
    expect(draft()).toBe('Keep this');
    field.select();
    expect(paste('a'.repeat(64_000))).toBe(true);
    expect(trial.commands).toEqual([]);
  });

  it('accepts a pasted file from a clipboard item list without sending it', async () => {
    const { trial, write, settled, draft } = await mount();
    const field = await write('Keep this');
    const event = new Event('paste', { cancelable: true });
    const data = { files: [], items: [{ kind: 'file', getAsFile: () => new File(['report'], 'report.txt') }] };
    Object.defineProperty(event, 'clipboardData', { value: data });
    expect(field.dispatchEvent(event)).toBe(false);
    await settled(() => trial.uploads[0]?.name === 'report.txt');
    expect(draft()).toBe('Keep this');
    expect(trial.commands).toEqual([]);
  });
});

describe('draft safety across interruptions', () => {
  it('restores two projects’ text through a fresh phone and checks a saved receipt without sending', async () => {
    const first = await mount();
    first.trial.respond = () => failure(500, 'Acknowledgement lost');
    first.trial.delivery = 'unconfirmed';
    await first.write('Needs a receipt');
    await first.click(send);
    await first.inspectQueue();
    await first.says('Delivery unconfirmed');
    const id = first.trial.commands[0]!.deliveryId!;
    await first.click(back);
    await first.write('次の確認\nReview the diff');
    await first.open(113);
    await first.write('A different project');
    TestBed.resetTestingModule();
    const second = await mount();
    await second.settled(() => second.draft() === '次の確認\nReview the diff');
    await second.settled(() => second.trial.deliveries.includes(id), 'check exact saved receipt');
    await second.open(113);
    await second.settled(() => second.draft() === 'A different project');
    expect(second.trial.commands).toEqual([]);
    expect(second.trial.base.sent).toEqual([]);
  });

  it('keeps unsaved text, blocks delivery, and recovers after local draft storage starts working', async () => {
    const { trial, write, draft, find, settled, click } = await mount();
    const writes = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw Error('No space'); });
    await write('Saved when space becomes available');
    await settled(() => !!find('ex-phone-chat-composer [role=alert]'));
    expect(find('[aria-label="Send message"]')?.matches(':disabled')).toBe(true);
    writes.mockRestore();
    await click('Retry');
    await settled(() => !!find('[aria-label="Send message"]:enabled'));
    expect(draft()).toBe('Saved when space becomes available');
    expect(trial.commands).toEqual([]);
  });

  it('aborts an in-progress upload on departure and keeps a retryable selection on its original draft', async () => {
    const { trial, click, wait, open, settled, says, find } = await mount();
    const upload = holdReply();
    let signal: AbortSignal | undefined;
    trial.read = (route, _url, init) => {
      if (route !== 'attachments') return;
      signal = init.signal ?? undefined;
      return upload.promise;
    };
    await click('Add context');
    await click('Attach files');
    const input = await wait('input[type=file]:not([accept])');
    Object.defineProperty(input, 'files', { value: [new File(['test'], 'pending.txt')] });
    input.dispatchEvent(new Event('change'));
    await settled(() => !!signal);
    await open(113);
    await settled(() => signal?.aborted === true);
    upload.release(failure(400, 'Late'));
    expect(find('[data-focus=add] .count')).toBeNull();
    trial.read = undefined;
    await open(101);
    await click('Add context');
    await says('pending.txt');
    await click('Retry');
    await says('Uploaded');
    expect(trial.commands).toEqual([]);
  });
});

describe('bounded history windows', () => {
  function records(start: number, count: number) {
    return Array.from({ length: count }, (_, index) => {
      const n = start + index;
      return [
        chatItem('p' + n, 'user', 'Prompt ' + n),
        chatItem('cmd' + n, 'tool_use', '', { toolName: 'Bash', toolKind: 'bash', toolId: 'run' + n, input: JSON.stringify({ command: 'echo ' + n }) }),
        chatItem('out' + n, 'tool_result', 'result ' + n, { toolId: 'run' + n }),
        chatItem('reply' + n, 'assistant', 'Reply ' + n),
      ];
    }).flat();
  }

  it('pins historical reading, returns to the live tail before sending and preserves an independent draft', async () => {
    const { trial, write, click, wait, find, draft } = await mount({}, host => {
      host.items = records(5, 79);
      host.before = 'p5';
      host.read = (route, url) => {
        if (route || !url.searchParams.has('before')) return;
        return Response.json({ taskId: 11, sessionId: 101, reset: true, items: records(1, 4), state: host.state,
          cursor: 'older-page', before: null, next: 'reply4', events: [] });
      };
    });
    await write('Read the end first');
    await click('Earlier messages');
    await wait('[data-turn=p1]');
    expect(find('[aria-label="Send message"]')).toBeNull();
    await click('Return to latest before sending');
    await wait('[aria-label="Send message"]:enabled');
    await wait('[data-turn=p83]');
    expect(draft()).toBe('Read the end first');
    expect(trial.commands).toEqual([]);
  });

  it('does not overlap pages while inspecting more than forty tools in a turn', async () => {
    const { trial, click, wait, says, find } = await mount({}, host => {
      const calls = records(1, 41).filter(item => item.kind === 'tool_use' || item.kind === 'tool_result');
      host.items = [chatItem('p1', 'user', 'Run checks'), ...calls, chatItem('a1', 'assistant', 'Finished')];
    });
    (await wait('[data-focus=work-p1]')).click();
    await says('2–41 of 41');
    const heading = await wait('ex-phone-chat-work h2');
    Object.assign(heading, { scrollIntoView: vi.fn() });
    await click('Earlier');
    await says('1–1 of 41');
    expect(find('ex-phone-chat-work')?.querySelectorAll('ex-phone-chat-step')).toHaveLength(1);
    await click('Later');
    await says('2–41 of 41');
    expect(find('ex-phone-chat-work')?.querySelectorAll('ex-phone-chat-step')).toHaveLength(40);
    expect(trial.commands).toEqual([]);
  });
});

describe('confined chat media', () => {
  const attachment = { id: '0', inline: true, caption: 'Local chart', path: 'report.png', kind: 'image' } as const;

  it('keeps fenced image examples in the code and never loads arbitrary URLs', async () => {
    const text = '~~~md\n![Example](report.png)\n~~~\n\n![External](https://example.test/hidden.png)';
    const { trial, wait, find } = await mount({}, host => {
      host.items = [chatItem('p1', 'user', 'Inspect'), chatItem('a1', 'assistant', text)];
    });
    const code = await wait('ex-markdown-code');
    expect(code.textContent).toContain('![Example](report.png)');
    const media = await wait('ex-phone-chat-media');
    expect(media.textContent).toContain('Preview unavailable');
    expect(find('ex-phone-chat img, ex-phone-chat video')).toBeNull();
    expect(trial.requests.some(request => request.route === 'media')).toBe(false);
  });

  it('does not render a valid data URL returned for a different item', async () => {
    const { trial, find, settled } = await mount({}, host => {
      host.items = [chatItem('p1', 'user', 'Inspect'), chatItem('a1', 'assistant', 'Local', { media: [attachment] })];
      host.read = route => route === 'media' ? Response.json({ itemId: 'other', mediaId: '0', source: 'data:image/png;base64,AAAA' }) : undefined;
    });
    await settled(() => !!find('ex-phone-chat-media')?.textContent?.includes('Could not load'));
    expect(trial.requests.filter(request => request.route === 'media').map(request => request.url.search)).toEqual(['?itemId=a1&mediaId=0']);
    expect(find('ex-phone-chat-media img')).toBeNull();
  });

  it('mounts a native player on request and releases the active player on close', async () => {
    const pause = vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => undefined);
    const load = vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => undefined);
    const { wait, click, find, settled } = await mount({}, host => {
      host.items = [chatItem('p1', 'user', 'Inspect'), chatItem('a1', 'assistant', 'Replay', {
        media: [{ ...attachment, kind: 'video', caption: 'Screen recording', path: 'clip.mp4' }],
      })];
      host.read = route => route === 'media' ? Response.json({ itemId: 'a1', mediaId: '0', source: 'data:video/mp4;base64,AAAA' }) : undefined;
    });
    await wait('[aria-label="Play Screen recording"]');
    expect(find('video')).toBeNull();
    await click('Play Screen recording');
    const video = await wait('.local video[controls][playsinline]');
    expect(video.hasAttribute('autoplay')).toBe(false);
    await click(back);
    await settled(() => !video.isConnected);
    expect(pause).toHaveBeenCalledOnce();
    expect(load).toHaveBeenCalledOnce();
    expect(video.hasAttribute('src')).toBe(false);
  });
});

describe('agent preset editing', () => {
  async function presets() {
    const phone = await mount();
    const show = async () => {
      await phone.click('Agent settings');
      (await phone.wait('ex-phone-chat-settings .ph-line')).click();
      await phone.wait('ex-phone-chat-presets');
    };
    await show();
    return { ...phone, show };
  }

  it('keeps an unfinished preset name across tasks but drops its old deletion confirmation', async () => {
    const { trial, click, open, write, show, says, find } = await presets();
    await click('Edit preset');
    await write('Mobile checks', local + 'input');
    await click('Delete preset…');
    await says('Delete Daily?');
    await open(113);
    await open(101);
    await show();
    await says('Keep saved settings');
    expect(find(local + 'input')).toHaveProperty('value', 'Mobile checks');
    expect(find(local + 'button[variant=danger]')).toBeNull();
    trial.update({ presetDefault: { ...trial.state.presetDefault, revision } });
    await says('preset list or settings changed');
    expect(find(local + 'button[variant=primary]')?.matches(':disabled')).toBe(true);
    expect(trial.commands).toEqual([]);
  });

  it('saves the current mix once and prevents duplicate names', async () => {
    const { trial, click, write, says, settled } = await presets();
    await click('New preset');
    await write(' Daily ', local + 'input');
    await says('Choose a different name');
    await write('Phone', local + 'input');
    await click('Save preset');
    await settled(() => trial.commands.length === 1);
    expect(trial.commands[0]).toMatchObject({ type: 'save-preset', name: 'Phone', provider: 'codex',
      expectedProvider: 'codex', model: 'standard', reasoning: 'low', fast: false });
  });

  it('uses the removal receipt for a precise undo instead of rebuilding defaults from the visible list', async () => {
    const { trial, click, says, settled } = await presets();
    const original = trial.state.presetDefault;
    trial.respond = action => {
      if (action.type !== 'preset-delete') return;
      trial.update({ presets: [], presetDefault: { ...original, revision } });
      return Response.json({ accepted: true, presetRemoval: { revision, position: 0 } });
    };
    await click('Edit preset');
    await click('Delete preset…');
    expect(trial.commands).toEqual([]);
    await click('Delete');
    await says('Preset deleted');
    await click('Undo');
    await settled(() => trial.commands.length === 2);
    expect(trial.commands).toEqual([
      { type: 'preset-delete', id: 'daily', expectedRevision: original.revision },
      { type: 'preset-restore', expectedRevision: revision, position: 0, id: 'daily', name: 'Daily', provider: 'codex',
        model: 'standard', reasoning: 'high', fast: false, defaultIds: original.defaultIds, defaultProvider: original.provider },
    ]);
  });

  it('applies and restores the exact machine default only with a matching revision', async () => {
    const { trial, click, says, settled } = await presets();
    const before = trial.state.presetDefault, after = { ...before, revision, id: 'daily', defaultIds: ['daily'] };
    trial.respond = action => {
      if (action.type !== 'preset-default') return;
      trial.update({ presetDefault: after });
      return Response.json({ accepted: true, defaultChange: { before, after } });
    };
    await click('Edit preset');
    await click('Make default…');
    expect(trial.commands).toEqual([]);
    await click('Apply default');
    await says('Default changed');
    await click('Undo');
    await settled(() => trial.commands.length === 2);
    expect(trial.commands[1]).toEqual({ type: 'preset-default-restore', expectedRevision: revision,
      provider: before.provider, defaultIds: before.defaultIds });
  });
});

describe('edits and recorded files after a live rewrite', () => {
  it('settles an accepted prompt rewrite even when the new turn arrives first', async () => {
    const { trial, click, write, draft, settled, says } = await mount();
    const response = holdReply();
    trial.respond = () => response.promise;
    await write('Independent text');
    await click('Message actions');
    await click('Edit message');
    await write('Revised question', local + 'textarea');
    await click('Replace and resend');
    await settled(() => trial.commands.length === 1);
    trial.rewrite('p2', 'Revised question');
    await says('Waiting for the revised conversation');
    response.release(Response.json({ accepted: true }));
    await settled(() => !document.querySelector('.local') && !!document.querySelector('[data-turn=p2]'));
    expect(draft()).toBe('Independent text');
    expect(trial.commands).toHaveLength(1);
  });

  it('keeps unsent edit text when a remote rewrite removes the selected prompt', async () => {
    const { trial, click, write, says, find } = await mount();
    await click('Message actions');
    await click('Edit message');
    await write('Keep these notes', local + 'textarea');
    trial.rewrite('p3', 'Changed elsewhere');
    await says('no longer editable');
    await says('Keep these notes');
    expect(find(local + 'button[variant=primary]')).toBeNull();
    expect(trial.commands).toEqual([]);
  });

  it('uses the real recorded filename and the changed line when navigating from a turn', async () => {
    const { trial, wait, click, settled } = await mount();
    const path = 'notes/retry#L44';
    trial.read = (route, url) => route === 'changes' ? Response.json({ turnId: 'p1', revision, offset: 0,
      nextOffset: null, files: [{ path, status: 'M', add: 1, del: 0 }], total: 1,
      content: url.searchParams.has('path') ? { path, nextOffset: null,
        lines: [{ id: 'line', kind: 'add', text: 'Timeout', newNumber: 23 }] } : null,
    }) : undefined;
    (await wait('[data-focus=changes-p1]')).click();
    (await wait('ex-phone-chat-changes .ph-line')).click();
    await click('Open file');
    await settled(() => location.pathname + location.search === '/tools/11/files?line=23&path=notes%2Fretry%23L44');
    expect(trial.commands).toHaveLength(0);
  });
});

describe('live action guards', () => {
  it('disables a second resume while the original queue head awaits a stream receipt', async () => {
    const { trial, click, inspectQueue, find, settled } = await mount({ queue, queueHeld: 'stopped' });
    trial.respond = () => Response.json({ accepted: true });
    await inspectQueue();
    await click('Resume queue');
    await settled(() => trial.commands.length === 1 && !!find('[aria-label="Remove message 1"]:enabled'));
    const control = find(local + 'button[variant=primary]');
    expect(control?.matches(':disabled')).toBe(true);
    control?.click();
    expect(trial.commands).toEqual([{ type: 'resume-queue' }]);
  });

  it('steers just the selected queued ID and leaves the independent composer untouched', async () => {
    const { trial, inspectQueue, wait, write, draft, settled } = await mount({ ...running, queue });
    await write('Another message');
    await inspectQueue();
    const row = await wait('ex-phone-chat-queue .queued:nth-child(2)');
    Array.from(row.querySelectorAll('button')).find(control => control.textContent?.trim() === 'Steer')!.click();
    await settled(() => trial.commands.length === 1 && !document.querySelector('.local'));
    expect(trial.commands).toEqual([{ type: 'steer-queued', id: 'two' }]);
    expect(draft()).toBe('Another message');
  });

  it('drops a resend confirmation after disconnect, and does not replay on the new lease', async () => {
    const { trial, inspectQueue, click, wait, settled, find } = await mount({ undelivered: [
      { id: 'uncertain', text: 'Keep for review', state: 'unconfirmed', reason: 'Connection closed' },
    ] });
    await inspectQueue();
    await click('Send again…');
    const old = await wait(local + '.actions button:last-child');
    expect(old.textContent?.trim()).toBe('Send again');
    window.dispatchEvent(new Event('offline'));
    await settled(() => !old.isConnected, 'Remove the old confirmation');
    window.dispatchEvent(new Event('online'));
    await settled(() => trial.base.opens >= 2 && !!find('[data-focus=agent]:enabled'), 'Reconnect');
    old.click();
    expect(trial.commands).toEqual([]);
  });

  it('targets a native background operation by its runtime key and refuses a replacement', async () => {
    const job = { id: 'subagent:a', kind: 'agent', title: 'Review', status: 'running', startedAt: null, detail: 'Checking',
      agentId: 'child', inspectable: true, background: false, stoppable: true, canBackground: true } as const;
    const work = { totalRunning: 1, running: [job], recent: [] };
    const { trial, click, wait, settled } = await mount({ work, nativeAgentInspection: true });
    (await wait('[data-focus=agents]')).click();
    await click('Run in background');
    await settled(() => trial.commands.length === 1);
    await click('Stop…');
    trial.update({ work: { ...work, running: [{ ...job, agentId: 'replacement' }] } });
    const replaced = await wait('ex-phone-chat-agents button[variant=danger]:disabled');
    replaced.click();
    await click('Cancel');
    expect(trial.commands).toEqual([{ type: 'background-agent', id: 'child' }]);
    await click('Stop…');
    await click('Stop work');
    await settled(() => trial.commands.length === 2);
    expect(trial.commands[1]).toEqual({ type: 'stop-background', id: 'subagent:a' });
  });
});
