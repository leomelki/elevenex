import { TestBed } from '@angular/core/testing';
import { vi } from 'vitest';
import { WorkFixture } from './work-fixture';
import { PHONE_FETCH } from '../../../src/app/phone/host/phone-gateway';
import { PHONE_DOCUMENT, type PhoneDocument } from '../../../src/app/phone/host/connect-document';
import { PhoneComponent } from '../../../src/app/phone/phone.component';

export function deferredReply() {
  let resolve!: (value: Response) => void;
  const promise = new Promise<Response>(accept => { resolve = accept; });
  return { promise, resolve };
}

export function launch(path: string, host = new WorkFixture(), connect?: { launch: PhoneDocument; request: typeof fetch }) {
  history.replaceState(null, '', path);
  vi.stubGlobal('matchMedia', (media: string) => Object.assign(new EventTarget(), {
    media, matches: media.includes('reduced-motion'), addListener: vi.fn(), removeListener: vi.fn(),
  }));
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
  TestBed.configureTestingModule({ providers: [
    { provide: PHONE_FETCH, useValue: connect?.request ?? host.fetch },
    { provide: PHONE_DOCUMENT, useValue: connect?.launch ?? { kind: 'browser' } },
  ] });
  const app = TestBed.createComponent(PhoneComponent);
  app.detectChanges();
  const element: HTMLElement = app.nativeElement;
  const selector = (target: string) => /^[\w-]+$/.test(target) ? '[data-focus="' + target + '"]' : target;
  const find = (target: string) => element.querySelector<HTMLElement>(selector(target));
  const until = async (condition: () => unknown) => {
    await vi.waitFor(() => {
      app.detectChanges();
      if (!condition()) throw new Error('Expected state missing on ' + location.pathname + ' ' + element.innerText +
        '\n' + element.textContent?.replace(/\s+/g, ' ').slice(0, 1000));
    }, { timeout: 3500, interval: 16 });
  };
  const wait = async (target: string) => { await until(() => find(target)); return find(target)!; };
  const click = async (target: string) => {
    const button = await wait(selector(target) + ':not(:disabled)');
    button.click();
    app.detectChanges();
  };
  const field = (target: string) => {
    const input = find(target);
    if (input instanceof HTMLInputElement || input instanceof HTMLTextAreaElement || input instanceof HTMLSelectElement) return input;
    throw new Error('No field for ' + target);
  };
  const set = async (target: string, value: string) => {
    await wait(selector(target) + ':enabled');
    const control = field(target);
    control.value = value;
    if (control.value !== value) throw new Error('No such choice: ' + value);
    control.dispatchEvent(new Event(control instanceof HTMLSelectElement ? 'change' : 'input', { bubbles: true }));
    app.detectChanges();
  };
  const tab = (tab: string) => click('[data-tab="' + tab + '"]');
  const live = () => until(() => host.calls.some(call => call.path === '/events' && !call.signal?.aborted));
  return { app, host, element, find, wait, until, click, field, set, tab, live };
}

export function resetPhone(): void {
  TestBed.resetTestingModule();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  localStorage.clear();
  history.replaceState(null, '', '/');
}
