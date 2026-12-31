import { TestBed } from '@angular/core/testing';
import { expect, vi } from 'vitest';
import { PHONE_FETCH } from '../../../src/app/phone/host/phone-gateway';
import { PhoneComponent } from '../../../src/app/phone/phone.component';
import { DeskFixture } from './desk-fixture';

export const question = '/desk/12/102?question=2456a763-e49d-4c48-b339-a855ec3f6222';

export function launch(path = '/desk', host = new DeskFixture()) {
  history.replaceState(null, '', path);
  vi.stubGlobal('matchMedia', (media: string) => Object.assign(new EventTarget(), {
    media, matches: media.includes('reduced-motion'), addListener: vi.fn(), removeListener: vi.fn(),
  }));
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
  TestBed.configureTestingModule({ providers: [{ provide: PHONE_FETCH, useValue: host.fetch }] });
  const app = TestBed.createComponent(PhoneComponent);
  app.detectChanges();
  const element: HTMLElement = app.nativeElement;
  const find = (selector: string) => element.querySelector<HTMLElement>('.page:not([inert]) ' + selector);
  const control = (key: string) => find('[data-focus="' + key + '"]');
  const until = async (test: () => boolean) => {
    await vi.waitFor(() => {
      app.detectChanges();
      expect(test(), element.textContent?.trim().slice(-1100)).toBe(true);
    }, { timeout: 3500, interval: 16 });
  };
  const enabled = (key: string) => until(() => !!control(key)?.matches(':enabled'));
  const click = async (key: string) => {
    await enabled(key);
    control(key)!.click();
    app.detectChanges();
  };
  const write = async (key: string, value: string) => {
    await enabled(key);
    const field = control(key);
    if (!(field instanceof HTMLInputElement || field instanceof HTMLTextAreaElement)) throw new Error('Expected a text field.');
    field.value = value;
    field.dispatchEvent(new Event('input', { bubbles: true }));
    app.detectChanges();
    return field;
  };
  const tab = (tab: string) => {
    element.querySelector<HTMLButtonElement>('[data-tab="' + tab + '"]')!.click();
    app.detectChanges();
  };
  const route = (url: string) => {
    history.pushState(null, '', url);
    window.dispatchEvent(new PopStateEvent('popstate'));
    app.detectChanges();
  };
  return { host, app, element, find, control, until, enabled, click, write, tab, route };
}

export function cleanup(): void {
  TestBed.resetTestingModule();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  localStorage.clear();
  history.replaceState(null, '', '/');
}

export function pause() {
  let resume!: () => void;
  const wait = new Promise<void>(resolve => { resume = resolve; });
  return { wait, resume };
}
