import { TestBed } from '@angular/core/testing';
import { MachineConnectionService } from './machine-connection.service';
import { DesktopAccountComponent } from './desktop-account.component';

describe('Desktop account', () => {
  const access = vi.fn<MachineConnectionService['access']>();
  const openAccountMachine = vi.fn<MachineConnectionService['openAccountMachine']>();
  const directory = vi.fn<MachineConnectionService['directory']>();

  beforeEach(() => {
    openAccountMachine.mockReset().mockResolvedValue({request: vi.fn(), observer: vi.fn(), close: vi.fn()});
    access.mockReset().mockResolvedValue('off');
    directory.mockReset().mockResolvedValue([]);
    vi.stubGlobal('matchMedia', () => ({ matches: true, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} }));
    TestBed.configureTestingModule({ providers: [{ provide: MachineConnectionService, useValue: { access, directory, openAccountMachine } }] });
  });

  afterEach(() => { TestBed.resetTestingModule(); vi.unstubAllGlobals(); });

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
