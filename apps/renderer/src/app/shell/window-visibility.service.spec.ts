import { TestBed } from '@angular/core/testing';
import { ELEVENEX_BRIDGE } from '../backend/backend-client.service';
import { WindowVisibilityService } from './window-visibility.service';

describe('window visibility', () => {
  afterEach(() => { TestBed.resetTestingModule(); vi.restoreAllMocks(); });

  it('resumes only after both visibility sources agree and ignores a late bootstrap reply', async () => {
    let update!: (hidden: boolean) => void;
    let finish!: (hidden: boolean) => void;
    const stop = vi.fn();
    const documentHidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
    TestBed.configureTestingModule({ providers: [{ provide: ELEVENEX_BRIDGE, useValue: {
      onWindowHiddenChanged: (listener: typeof update) => { update = listener; return stop; },
      windowHidden: () => new Promise<boolean>(resolve => { finish = resolve; }),
    } }] });
    const visibility = TestBed.inject(WindowVisibilityService);
    update(true);
    finish(false);
    await Promise.resolve();
    expect(visibility.hidden()).toBe(true);
    expect(document.documentElement.classList.contains('ex-window-hidden')).toBe(true);

    documentHidden.mockReturnValue(true);
    document.dispatchEvent(new Event('visibilitychange'));
    update(false);
    expect(visibility.hidden()).toBe(true);
    documentHidden.mockReturnValue(false);
    document.dispatchEvent(new Event('visibilitychange'));
    expect(visibility.hidden()).toBe(false);
    update(true);
    TestBed.resetTestingModule();
    expect(stop).toHaveBeenCalledOnce();
    expect(document.documentElement.classList.contains('ex-window-hidden')).toBe(false);
  });
});
