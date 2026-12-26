import { TestBed } from '@angular/core/testing';
import { MachineConnectionService } from './machine-connection.service';
import { DesktopAccountComponent } from './desktop-account.component';

describe('Desktop account', () => {
  const access = vi.fn<MachineConnectionService['access']>();
  const copySignInLink = vi.fn<MachineConnectionService['copySignInLink']>();
  const openAccountMachine = vi.fn<MachineConnectionService['openAccountMachine']>();
  const directory = vi.fn<MachineConnectionService['directory']>();

  beforeEach(() => {
    openAccountMachine.mockReset().mockResolvedValue({request: vi.fn(), observer: vi.fn(), close: vi.fn()});
    access.mockReset().mockResolvedValue('off');
    copySignInLink.mockReset().mockResolvedValue(undefined);
    directory.mockReset().mockResolvedValue([]);
    vi.stubGlobal('matchMedia', () => ({ matches: true, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} }));
    TestBed.configureTestingModule({ providers: [{ provide: MachineConnectionService, useValue: { access, copySignInLink, directory, openAccountMachine } }] });
  });

  afterEach(() => { TestBed.resetTestingModule(); vi.useRealTimers(); vi.unstubAllGlobals(); });

  it('offers the current link after three seconds and resets on the next attempt', async () => {
    const fixture = TestBed.createComponent(DesktopAccountComponent);
    const account = fixture.componentInstance;
    account.show(document.createElement('button'));
    await fixture.whenStable();
    vi.useFakeTimers();
    const button = (label: string) => Array.from(document.querySelectorAll('button'))
      .find(element => element.textContent.trim() === label);
    for (const provider of ['google', 'github'] as const) {
      let finish!: () => void;
      access.mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve('cancelled'); }));
      const attempt = account.run(provider);
      vi.advanceTimersByTime(2999);
      fixture.detectChanges();
      expect(button('Copy sign-in link')).toBeUndefined();
      vi.advanceTimersByTime(1);
      fixture.detectChanges();
      copySignInLink.mockRejectedValueOnce(new Error('Clipboard busy'));
      button('Copy sign-in link')!.click();
      await Promise.resolve();
      fixture.detectChanges();
      button('Retry copy')!.click();
      await Promise.resolve();
      fixture.detectChanges();
      expect(button('Copied')).toBeDefined();
      finish();
      await attempt;
      fixture.detectChanges();
      expect(button('Copied')).toBeUndefined();
    }
    expect(copySignInLink).toHaveBeenCalledTimes(4);
  });

  it('cancels the pending provider when dismissed and allows a retry', async () => {
    const fixture = TestBed.createComponent(DesktopAccountComponent);
    const account = fixture.componentInstance;
    await Promise.resolve();
    account.show(document.createElement('button'));
    await Promise.resolve();
    let finish!: () => void;
    access.mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve('cancelled'); }));
    const attempt = account.run('google');
    await account.run('github');
    expect(access).not.toHaveBeenCalledWith('github');
    account.close();
    expect(access).toHaveBeenLastCalledWith('cancel');
    finish();
    await attempt;
    expect(account.label()).toBe('Sign in');
    expect(account.pending()).toBeNull();
    access.mockRejectedValueOnce(new Error('internal error'));
    await account.run('github');
    expect(account.error()).toContain('Try again');
    access.mockResolvedValueOnce('waiting');
    await account.run('github');
    expect(account.label()).toBe('Account');
    expect(account.error()).toBe('');
  });

  it('resolves a saved sign-in before the account dialog is opened', async () => {
    access.mockResolvedValueOnce('online');
    const fixture = TestBed.createComponent(DesktopAccountComponent);
    await Promise.resolve();
    expect(fixture.componentInstance.label()).toBe('Account');
    expect(directory).not.toHaveBeenCalled();
  });
  it('shares the home directory, skips this computer and targets only the selected online ID', async () => {
    access.mockResolvedValue('online');
    const computer = {name:'Studio', kind:'computer', online:true, current:false} as const;
    directory.mockResolvedValue([
      {...computer,id:'here',current:true},
      {...computer,id:'away'},
      {...computer,id:'offline',online:false},
    ]);
    const fixture = TestBed.createComponent(DesktopAccountComponent);
    fixture.componentRef.setInput('homeVisible', true);
    await fixture.whenStable();
    const account=fixture.componentInstance;
    expect(account.directory()?.devices.map(device=>device.id)).toEqual(['away','offline']);
    await account.launch('here');
    await account.launch('offline');
    await account.launch('away');
    expect(openAccountMachine).toHaveBeenCalledExactlyOnceWith('away');
    expect(account.workspace()?.machine.id).toBe('away');
    account.leave();
    account.show(document.createElement('button'));
    await fixture.whenStable();
    expect(directory).toHaveBeenCalledTimes(1);
    expect(account.directory()?.devices).toHaveLength(2);
  });
});
