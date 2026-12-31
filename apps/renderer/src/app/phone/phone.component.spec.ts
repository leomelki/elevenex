import { TestBed } from '@angular/core/testing';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PhoneFixture } from '../../../preview/phone/phone-fixture';
import { PHONE_FETCH } from './host/phone-gateway';
import { PhoneComponent } from './phone.component';

function launch(path: string, native = false) {
  history.replaceState(null, '', path);
  vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue(native ? 'WebView ElevenexPhone/1' : 'Browser');
  vi.stubGlobal('matchMedia', (media: string) => Object.assign(new EventTarget(), {
    media, matches: media.includes('reduced-motion'), addListener: vi.fn(), removeListener: vi.fn(),
  }));
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
  const host = new PhoneFixture();
  TestBed.configureTestingModule({ providers: [{ provide: PHONE_FETCH, useValue: host.fetch }] });
  const app = TestBed.createComponent(PhoneComponent);
  app.detectChanges();
  const element: HTMLElement = app.nativeElement;
  const wait = async (selector: string) => {
    await vi.waitFor(() => {
      app.detectChanges();
      expect(element.querySelector(selector)).toBeTruthy();
    }, { timeout: 5000 });
    return element.querySelector<HTMLElement>(selector)!;
  };
  return { host, element, wait };
}

describe('phone screens on the portable workspace API', () => {
  afterEach(() => {
    TestBed.resetTestingModule();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    localStorage.clear();
    history.replaceState(null, '', '/');
  });

  for (const native of [true, false]) {
    it('offers top-level machine navigation on pairing and settings only with native discovery (' + native + ')', async () => {
      const { element, wait } = launch('/?pair=1', native);
      function checkPicker() {
        const picker = element.querySelector<HTMLAnchorElement>('a[href="/phone/machines"]');
        if (native) {
          expect(picker?.target).toBe('_top');
          expect(picker?.origin).toBe(location.origin);
          expect(picker?.textContent).toContain('Change machine');
        } else expect(picker).toBeNull();
      }
      await wait('input[inputmode=numeric]');
      checkPicker();
      const digits = element.querySelector<HTMLInputElement>('input[inputmode=numeric]')!;
      digits.value = '0123 4567';
      digits.dispatchEvent(new Event('input'));
      await wait('button[type=submit]:enabled');
      element.querySelector('form')!.requestSubmit();
      expect(digits.value).toBe('');
      (await wait('button[aria-label="Machine settings"]')).click();
      await wait('ex-phone-machine');
      checkPicker();
    });
  }

  it('refuses a session under a different task without opening a composer for the other conversation', async () => {
    const { element, wait, host } = launch('/threads/12/101');
    await wait('ex-phone-chat [role=alert]');
    expect(element.querySelector('textarea')).toBeNull();
    expect(element.textContent).not.toContain('Retry failed payments');
    expect(host.sent).toEqual([]);
  });
});
