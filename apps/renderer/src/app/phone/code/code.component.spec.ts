import { TestBed } from '@angular/core/testing';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { codeFixture } from '../../../../preview/phone/code/code-fixture';
import { PhoneFixture } from '../../../../preview/phone/phone-fixture';
import { PHONE_FETCH } from '../host/phone-gateway';
import { PhoneComponent } from '../phone.component';

const filePath = '/tools/11/files?path=src%2Fretry.ts';
const editor = 'textarea[data-focus=editor]';

function launch(path: string) {
  history.replaceState(null, '', path);
  vi.stubGlobal('matchMedia', (media: string) => Object.assign(new EventTarget(), {
    media, matches: media.includes('reduced-motion'), addListener: vi.fn(), removeListener: vi.fn(),
  }));
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
  const host = new PhoneFixture(), { request, trial } = codeFixture(host.fetch);
  TestBed.configureTestingModule({ providers: [{ provide: PHONE_FETCH, useValue: request }] });
  const app = TestBed.createComponent(PhoneComponent);
  app.detectChanges();
  const element: HTMLElement = app.nativeElement;
  const get = (selector: string) => element.querySelector<HTMLElement>('.page:not([inert]) ' + selector);
  const wait = async (test: () => void) => vi.waitFor(() => {
    app.detectChanges();
    test();
  }, { timeout: 5000, interval: 20 });
  const find = async (selector: string) => {
    await wait(() => expect(get(selector)).toBeTruthy());
    return get(selector)!;
  };
  const click = async (selector: string) => {
    const button = await find(selector + ':enabled');
    button.click();
    app.detectChanges();
  };
  const field = async (selector = editor) => {
    const input = await find(selector);
    if (!(input instanceof HTMLTextAreaElement || input instanceof HTMLInputElement)) throw new Error('Expected a text control');
    return input;
  };
  const tab = (tab: string) => {
    element.querySelector<HTMLButtonElement>('[data-tab=' + tab + ']')!.click();
    app.detectChanges();
  };
  const type = (input: HTMLInputElement | HTMLTextAreaElement, value: string) => {
    input.value = value;
    input.dispatchEvent(new Event('input', { bubbles: true }));
    app.detectChanges();
  };
  return { app, host, get, wait, find, click, field, tab, type, trial };
}

describe('phone coding with the real shell, navigation, gateway and portable decoders', () => {
  afterEach(() => {
    TestBed.resetTestingModule();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    localStorage.clear();
    history.replaceState(null, '', '/');
  });

  it('keeps unsaved selection across a tab interruption and reconciles a lease replacement without auto-saving', async () => {
    const { click, field, type, tab, wait, host, get, trial } = launch(filePath);
    await click('[data-focus=edit]');
    const input = await field();
    type(input, 'private draft\nline 2');
    input.focus();
    input.setSelectionRange(2, 7);
    input.dispatchEvent(new Event('select', { bubbles: true }));
    tab('desk');
    await wait(() => expect(get('ex-phone-desk')).toBeTruthy());
    tab('tools');
    const resumed = await field();
    expect(resumed.value).toBe('private draft\nline 2');
    expect([resumed.selectionStart, resumed.selectionEnd]).toEqual([2, 7]);
    expect(JSON.stringify(localStorage)).not.toContain('private draft');
    host.expire();
    await wait(() => expect(host.opens).toBeGreaterThan(1));
    await wait(() => expect(get('[data-focus=save]:enabled')).toBeTruthy());
    expect((await field()).value).toBe('private draft\nline 2');
    expect(trial.edits).toHaveLength(0);
    await click('[data-focus=save]');
    await wait(() => expect(get('[data-focus=save]:disabled')).toBeTruthy());
    expect(trial.files.get('/src/retry.ts')).toBe('private draft\nline 2');
    expect(trial.edits).toEqual([{ path: '/src/retry.ts', revision: '2'.repeat(64) }]);
  });

  it('protects composition and keyboard shortcuts, then handles an external edit without overwriting it', async () => {
    const { click, field, type, app, wait, get, trial } = launch(filePath);
    await click('[data-focus=edit]');
    const input = await field();
    input.dispatchEvent(new CompositionEvent('compositionstart'));
    type(input, '新しい変更');
    input.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, isComposing: true, ctrlKey: true, key: 's' }));
    expect(trial.edits).toHaveLength(0);
    input.dispatchEvent(new CompositionEvent('compositionend'));
    app.detectChanges();
    expect(input.value).toBe('新しい変更');
    trial.conflict = true;
    input.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, ctrlKey: true, key: 's' }));
    await wait(() => expect(get('.warning')?.textContent).toContain('Compare'));
    expect(trial.files.get('/src/retry.ts')).toContain('attempts = 5');
    expect((await field()).value).toBe('新しい変更');
    expect(get('[data-focus=save]:disabled')).toBeTruthy();
    await click('.warning button');
    await wait(() => expect(get('ex-phone-source')?.textContent).toContain('attempts = 5'));
    await click('button.ph-main');
    expect(trial.edits).toHaveLength(1);
    await click('[data-focus=save]');
    await wait(() => expect(trial.files.get('/src/retry.ts')).toBe('新しい変更'));
    expect(trial.edits[1]?.revision).toBe('3'.repeat(64));
  });

  it('switches projects with two independent drafts at an identical path', async () => {
    const { click, field, type, tab, get, wait, trial } = launch('/tools/11');
    const open = async () => {
      await click('[data-tool=files]');
      await click('[data-focus=entry-src]');
      await click('[data-focus="entry-src/retry.ts"]');
    };
    const switchTo = async (id: number) => {
      tab('tools');
      await click('[data-focus=switch]');
      await click('[data-task="' + id + '"]');
      await wait(() => expect(location.pathname).toBe('/tools/' + id));
      await open();
    };
    await open();
    await click('[data-focus=edit]');
    type(await field(), 'Atlas draft');
    await switchTo(12);
    await wait(() => expect(get('pre')?.textContent).toContain('offline'));
    await click('[data-focus=edit]');
    type(await field(), 'Orbit draft');
    await switchTo(11);
    expect((await field()).value).toBe('Atlas draft');
    await switchTo(12);
    expect((await field()).value).toBe('Orbit draft');
    expect(trial.edits).toHaveLength(0);
  });

  it('jumps to a line, replaces literal text, and restores the original with undo', async () => {
    const { click, field, type, get, wait } = launch(filePath);
    await click('[data-focus=edit]');
    const input = await field(), original = input.value;
    await click('[data-focus=jump]');
    const line = await field('[data-focus=line]');
    type(line, '4');
    const enter = new KeyboardEvent('keydown', { bubbles: true, cancelable: true, key: 'Enter' });
    line.dispatchEvent(enter);
    expect(enter.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(input);
    expect(input.value.slice(input.selectionStart!, input.selectionEnd!)).toBe('const attempts = 3;');
    await click('[data-focus=find]');
    type(await field('[data-focus=needle]'), 'attempts');
    await click('[data-focus=replace]');
    type(await field('[data-focus=replacement]'), 'tries');
    await click('[aria-label="Replace all"]');
    expect(input.value).toContain('const tries');
    expect(input.value).not.toContain('attempts');
    await click('[aria-label="Undo"]');
    await wait(() => expect(get('[data-focus=save]:disabled')).toBeTruthy());
    expect(input.value).toBe(original);
    await click('[aria-label="Redo"]');
    expect(input.value).toContain('tries');
  });

  it('retains the last native composition on blur and rejects a paste that would truncate the buffer', async () => {
    const { click, field, type, app, tab, wait, get, trial } = launch(filePath);
    await click('[data-focus=edit]');
    const input = await field();
    input.dispatchEvent(new CompositionEvent('compositionstart'));
    type(input, '現地の編集');
    input.dispatchEvent(new Event('blur'));
    app.detectChanges();
    const paste = new Event('paste', { bubbles: true, cancelable: true });
    Object.defineProperty(paste, 'clipboardData', { value: { getData: () => 'a'.repeat(524_288) } });
    input.dispatchEvent(paste);
    expect(paste.defaultPrevented).toBe(true);
    await wait(() => expect(get('main')?.textContent).toContain('Paste canceled'));
    tab('desk');
    await wait(() => expect(get('ex-phone-desk')).toBeTruthy());
    tab('tools');
    expect((await field()).value).toBe('現地の編集');
    expect(trial.edits).toHaveLength(0);
  });

  it('retains the in-progress native input if the task leaves without a final composition event', async () => {
    const { click, field, type, tab, get, wait, trial } = launch(filePath);
    await click('[data-focus=edit]');
    const input = await field();
    input.dispatchEvent(new CompositionEvent('compositionstart'));
    type(input, '編集中');
    tab('desk');
    await wait(() => expect(get('ex-phone-desk')).toBeTruthy());
    tab('tools');
    expect((await field()).value).toBe('編集中');
    expect(trial.edits).toHaveLength(0);
  });

  it('uses the highlighted reader selection and leaves the checkout untouched', async () => {
    const { click, wait, get, trial } = launch(filePath);
    await wait(() => expect(get('[data-number="4"] code')?.textContent).toBe('const attempts = 3;'));
    const selected = document.createRange();
    selected.selectNodeContents(get('[data-number="4"] code')!);
    document.getSelection()!.removeAllRanges();
    document.getSelection()!.addRange(selected);
    await click('[data-focus=file-actions]');
    await click('[data-focus=file-chat]');
    await click('ex-phone-thread-choice [data-thread="101"]');
    await wait(() => expect(get('ex-phone-chat-incoming .reference')?.textContent).toContain('src/retry.ts:4:1–4:20'));
    await click('[data-focus=excerpt]');
    expect(get('ex-phone-chat-incoming .reference')?.textContent).toContain('> const attempts = 3;');
    expect(trial.edits).toHaveLength(0);
  });

  it('creates, saves, renames and deliberately removes only the selected entry and then its empty folder', async () => {
    const { click, field, type, wait, get, trial } = launch('/tools/11/files');
    const choose = (key: string) => click('[data-focus="' + key + '"]');
    await choose('new');
    await choose('new-folder');
    const name = await field('[data-focus=entry-name]');
    type(name, '../secret');
    expect(get('[data-focus=confirm-entry]:disabled')).toBeTruthy();
    type(name, 'notes');
    await choose('confirm-entry');
    await wait(() => expect(trial.folders.has('/notes')).toBe(true));
    await choose('new');
    await choose('new-file');
    type(await field('[data-focus=entry-name]'), 'test.txt');
    await choose('confirm-entry');
    type(await field(), 'New content');
    expect(trial.edits).toEqual([{ path: '/notes/test.txt', revision: null }]);
    await choose('file-actions');
    expect(get('[data-focus=rename-entry]:disabled')).toBeTruthy();
    expect(get('[data-focus=delete-entry]:disabled')).toBeTruthy();
    await click('ex-phone-file-actions .ph-link');
    await choose('save');
    await wait(() => expect(trial.files.get('/notes/test.txt')).toBe('New content'));
    await choose('file-actions');
    await choose('rename-entry');
    type(await field('[data-focus=entry-name]'), 'guide.txt');
    await choose('confirm-entry');
    await wait(() => expect(get('pre')?.textContent).toContain('New content'));
    expect(trial.files.has('/notes/test.txt')).toBe(false);
    await choose('file-actions');
    await choose('delete-entry');
    expect(trial.files.get('/notes/guide.txt')).toBe('New content');
    await choose('confirm-entry');
    await choose('folder-options');
    expect(trial.files.has('/notes/guide.txt')).toBe(false);
    await choose('delete-entry');
    await choose('confirm-entry');
    await wait(() => expect(trial.folders.has('/notes')).toBe(false));
    expect(trial.files.get('/src/retry.ts')).toContain('attempts = 3');
  });

  it('recovers a conflict as a new file without overwriting either original and checks an uncertain creation', async () => {
    const { click, field, type, wait, get, trial } = launch(filePath);
    await click('[data-focus=edit]');
    type(await field(), 'Safe copy');
    trial.conflict = true;
    await click('[data-focus=save]');
    await click('[data-focus=compare]');
    await click('[data-focus=copy-file]');
    type(await field('[data-focus=entry-name]'), 'recovered.ts');
    trial.loseSave = true;
    await click('[data-focus=confirm-entry]');
    await click('[data-focus=check-result]');
    await wait(() => expect(get('main')?.textContent).toContain('recovered.ts exists'));
    expect(trial.files.get('/src/recovered.ts')).toBe('Safe copy');
    expect(trial.files.get('/src/retry.ts')).toContain('attempts = 5');
    expect(trial.edits).toHaveLength(2);
    expect(trial.edits[1]?.revision).toBeNull();
    expect((await field()).value).toBe('Safe copy');
  });

  it('pages a large folder and restores the correct page after reading an entry', async () => {
    const { trial, get, wait, click } = launch('/tools/11/files');
    for (let i = 0; i < 450; i++) trial.files.set('/file-' + i + '.txt', 'Number ' + i);
    await click('[data-focus=next-page]');
    await wait(() => expect(get('[data-focus="entry-file-300.txt"]')).toBeTruthy());
    expect(get('[data-focus=entry-src]')).toBeNull();
    await click('[data-focus=next-page]');
    await click('[data-focus="entry-file-449.txt"]');
    await wait(() => expect(get('pre')?.textContent).toContain('Number 449'));
    await click('[data-focus=enclosing-folder]');
    await wait(() => expect(get('[data-focus="entry-file-449.txt"]')).toBeTruthy());
    await click('[aria-label="Previous entries"]');
    await wait(() => expect(get('[data-focus="entry-file-300.txt"]')).toBeTruthy());
  });

  it('retains a newer draft when a rename finishes after switching away and back', async () => {
    const { click, field, type, tab, wait, get, trial } = launch(filePath);
    await click('[data-focus=file-actions]');
    await click('[data-focus=rename-entry]');
    type(await field('[data-focus=entry-name]'), 'moved.ts');
    trial.hold = 'rename';
    await click('[data-focus=confirm-entry]');
    await wait(() => expect(trial.release).toBeDefined());
    tab('desk');
    await wait(() => expect(get('ex-phone-desk')).toBeTruthy());
    tab('tools');
    await click('[data-focus=edit]');
    type(await field(), 'New local work');
    trial.release!();
    await wait(() => expect(get('[role=alert]')?.textContent).toContain('Saving paused'));
    expect((await field()).value).toBe('New local work');
    expect(get('[data-focus=save]:disabled')).toBeTruthy();
    expect(trial.files.get('/src/moved.ts')).toContain('attempts = 3');
    expect(trial.edits).toHaveLength(0);
    tab('desk');
    await wait(() => expect(get('ex-phone-desk')).toBeTruthy());
    tab('tools');
    expect((await field()).value).toBe('New local work');
  });

  it('keeps read-only, binary and oversized content outside the editor', async () => {
    const { trial, get, wait, click } = launch('/tools/11/files');
    await click('[data-focus="entry-locked.txt"]');
    await wait(() => expect(get('main')?.textContent).toContain('read-only'));
    expect(get('[data-focus=edit]')).toBeNull();
    await click('[data-focus=file-actions]');
    expect(get('[data-focus=toggle-edit]')).toBeNull();
    expect(get('[data-focus=copy-file]')).toBeNull();
    await click('ex-phone-file-actions .ph-link');
    await click('[data-focus=enclosing-folder]');
    await click('[data-focus="entry-logo.png"]');
    await wait(() => expect(get('main')?.textContent).toContain('binary'));
    expect(get('textarea')).toBeNull();
    await click('.ph-empty button');
    await click('[data-focus="entry-large.ts"]');
    await wait(() => expect(get('main')?.textContent).toContain('larger than 512'));
    expect(get('textarea')).toBeNull();
    expect(trial.requests.filter(value => value === 'read')).toHaveLength(2);
  });

  it('follows search and file paths without revealing likely secrets or executing raw markup', async () => {
    const { click, get, field, type, wait, trial } = launch('/tools/11/files');
    await click('[data-focus=text]');
    type(await field('[data-focus=file-search]'), 'PRIVATE_PREVIEW');
    await wait(() => expect(get('.match')?.textContent).toContain('Preview hidden'));
    expect(get('.match')?.textContent).not.toContain('PRIVATE_PREVIEW_VALUE');
    await click('.match');
    await wait(() => expect(get('main')?.textContent).toContain('may contain secrets'));
    expect(trial.requests).not.toContain('read');
    expect(get('textarea')).toBeNull();
    trial.files.set('/.env.local', '<button>Untrusted</button>');
    await click('.ph-empty button:first-of-type');
    await wait(() => expect(get('pre')?.textContent).toContain('<button>Untrusted</button>'));
    expect(get('pre button')).toBeNull();
    await click('[data-focus=file-actions]');
    expect(get('[data-focus=file-chat]')).toBeNull();
  });

  it('shows syntax and context lines, keeps Viewed state and opens the exact working file route', async () => {
    const { click, get, wait, trial } = launch('/tools/11/changes');
    await click('[data-focus="diff-src/retry.ts"]');
    await wait(() => expect(get('[data-kind=add] [data-token=keyword]')?.textContent).toBe('const'));
    await click('[aria-label="Show lines above"]');
    await wait(() => expect(get('ex-phone-diff .context')?.textContent).toContain('import'));
    expect(trial.requests.filter(value => value === 'review/file')).toHaveLength(2);
    const diff = get('ex-phone-diff pre')!;
    const viewed = new KeyboardEvent('keydown', { bubbles: true, cancelable: true, key: 'v' });
    diff.dispatchEvent(viewed);
    expect(viewed.defaultPrevented).toBe(true);
    await wait(() => expect(get('[data-focus=viewed]')?.getAttribute('aria-pressed')).toBe('true'));
    expect(get('[data-focus=viewed]')?.getAttribute('aria-pressed')).toBe('true');
    await click('[data-focus=open-file]');
    await wait(() => expect(location.pathname + location.search).toBe(filePath));
    await wait(() => expect(get('pre')?.textContent).toContain('const attempts'));
    expect(get('[data-focus=enclosing-folder]')?.textContent).toContain('src/retry.ts');
  });

  it('requires a new selection when the preview changed on the confirmation page', async () => {
    const { click, type, field, get, wait, trial } = launch('/tools/11/git');
    await click('[data-focus=prepare-commit]');
    type(await field('[data-focus=commit-message]'), 'Fix retries');
    await click('[data-focus=review-commit]');
    trial.previewChanged = true;
    await click('[data-focus=confirm-git]');
    await wait(() => expect(get('[role=alert]')?.textContent).toContain('checkout changed'));
    expect(trial.git).toHaveLength(0);
    expect((await field('[data-focus=commit-message]')).value).toBe('Fix retries');
  });

  it('marks a binary change as viewed using only metadata', async () => {
    const { click, get, wait, trial } = launch('/tools/11/changes');
    trial.binary = true;
    await click('[data-focus="diff-logo.png"]');
    await wait(() => expect(get('main')?.textContent).toContain('binary file'));
    await click('[data-focus=viewed]');
    expect(get('[data-focus=viewed]')?.getAttribute('aria-pressed')).toBe('true');
    expect(trial.requests).not.toContain('review/file');
    expect(trial.requests).not.toContain('read');
  });
});
