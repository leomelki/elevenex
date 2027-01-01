import { TestBed } from '@angular/core/testing';
import type { ConnectDevice, ConnectState } from '@elevenex/shared';
import { MachineStartupFixture } from '../../../../preview/machine-startup-fixture';
import { BACKEND_API, ELEVENEX_BRIDGE } from '../../backend/backend-client.service';
import { MachineConnectionService } from './machine-connection.service';
import { ConnectAccountComponent } from './connect-account.component';

const pending: ConnectDevice = { id: 'travel', local: false, pending: true, name: 'Travel PC', online: true, code: '09DA-1F80-1610-445F' };
const local: ConnectDevice = { id: 'my-computer', name: 'Studio', local: true, online: false, pending: false, code: '43BD-1213-733C-A929' };
const state: ConnectState = { phase: 'online', account: 'google:827563', devices: [pending] };

async function open(account: ConnectState) {
  TestBed.configureTestingModule({ providers: [MachineStartupFixture, MachineConnectionService, { provide: BACKEND_API, useExisting: ELEVENEX_BRIDGE }, { provide: ELEVENEX_BRIDGE, useExisting: MachineStartupFixture }] });
  const platform = TestBed.inject(MachineStartupFixture);
  const action = vi.spyOn(platform, 'connectAction');
  const fixture = TestBed.createComponent(ConnectAccountComponent);
  platform.previewConnect(account);
  fixture.detectChanges();
  fixture.componentInstance.show();
  fixture.detectChanges();
  await fixture.whenStable();
  const dialog = document.querySelector<HTMLElement>('[role=dialog]')!;
  const button = (label: string) => Array.from(dialog.querySelectorAll('button')).find(b => b.textContent?.trim() === label);
  return { platform, action, dialog, button, fixture };
}

describe('Connect account', () => {
  beforeEach(() => vi.stubGlobal('matchMedia', () => ({
    matches: true, addEventListener: () => undefined, removeEventListener: () => undefined,
    addListener: () => undefined, removeListener: () => undefined,
  })));
  afterEach(() => { TestBed.resetTestingModule(); vi.unstubAllGlobals(); });

  it('explains phone sign-in without starting it or enabling sharing', async () => {
    const { dialog, platform, fixture, action, button } = await open({ phase: 'signed-out', devices: [] });
    expect(dialog.textContent).toContain('same Google or GitHub account');
    expect(dialog.textContent).toContain('stays private');
    platform.previewConnect({ ...state, devices: [local] });
    fixture.detectChanges();
    expect(dialog.textContent).toContain('same Google account');
    expect(dialog.textContent).toContain('Share only the computer you want to reach');
    expect(dialog.textContent).not.toMatch(/PEM|HTTPS|SSH|Pair Web Browser/);
    expect(button('Add this computer')).toBeDefined();
    expect(action).not.toHaveBeenCalled();
  });

  it('lets a pending computer compare codes without granting access to itself or another device', async () => {
    const { dialog, button, action, fixture } = await open({
      ...state, phase: 'pending', devices: [{ ...local, pending: true }, pending], code: local.code,
    });
    expect(dialog.textContent).toContain('approved computer');
    expect(dialog.querySelector('code')?.textContent).toBe(local.code);
    expect(button('Review')).toBeUndefined();
    expect(button('Add this computer')).toBeUndefined();
    button('Codes match')!.click();
    await fixture.whenStable();
    expect(dialog.textContent).toContain('Waiting for approval');
    expect(action).toHaveBeenCalledExactlyOnceWith({ kind: 'confirm', code: local.code });
  });

  it('starts private even when the directory claims the local device is already a host', async () => {
    const { dialog, button, action, fixture } = await open({ ...state, devices: [{ ...local, host: 'desktop', online: true }] });
    expect(dialog.textContent).toContain('Private');
    expect(action).not.toHaveBeenCalled();
    const add = button('Add this computer')!;
    add.click();
    add.click();
    await fixture.whenStable();
    expect(action).toHaveBeenCalledExactlyOnceWith({ kind: 'set-sharing', id: local.id, enabled: true });
    expect(button('Stop sharing')).toBeDefined();
    button('Stop sharing')!.click();
    await fixture.whenStable();
    expect(action).toHaveBeenLastCalledWith({ kind: 'set-sharing', id: local.id, enabled: false });
    expect(button('Add this computer')).toBeDefined();
    expect(button('Sign out…')).toBeDefined();
  });

  it('allows immediate stop while offline and rejects a stale request after an account switch', async () => {
    const { platform, dialog, button, action, fixture } = await open({ ...state, phase: 'offline', sharing: 'paused', devices: [local] });
    expect(dialog.textContent).toContain('Sharing paused');
    expect(button('Stop sharing')!.disabled).toBe(false);
    button('Stop sharing')!.click();
    await fixture.whenStable();
    expect(button('Add this computer')!.disabled).toBe(true);
    expect(action).toHaveBeenCalledExactlyOnceWith({ kind: 'set-sharing', id: local.id, enabled: false });
    platform.previewConnect({ ...state, devices: [local] });
    fixture.detectChanges();
    const previous = fixture.componentInstance.sharing()!.action;
    platform.previewConnect({ ...state, account: 'github:12', devices: [{ ...local, id: 'new-id' }] });
    fixture.detectChanges();
    await fixture.componentInstance.changeSharing(previous, button('Add this computer')!);
    expect(action).toHaveBeenCalledTimes(1);
  });

  it('keeps the existing permission when enabling is canceled or rejected', async () => {
    const first = { ...state, devices: [local] };
    const { platform, dialog, button, action, fixture } = await open(first);
    action.mockResolvedValueOnce(await platform.machineState());
    button('Add this computer')!.click();
    await fixture.whenStable();
    expect(button('Stop sharing')).toBeUndefined();
    expect(dialog.querySelector('[role=alert]')).toBeNull();
    action.mockRejectedValueOnce(new Error('private data'));
    button('Add this computer')!.click();
    await fixture.whenStable();
    expect(dialog.textContent).not.toContain('private data');
    expect(dialog.querySelector('[role=alert]')?.textContent).toContain('Couldn’t update sharing');
    expect(button('Add this computer')!.disabled).toBe(false);
  });

  it('keeps trusted viewers revocable without publishing them or exposing a sharing action during approval', async () => {
    const viewer = { ...pending, pending: false };
    const { platform, dialog, button, action, fixture } = await open({ ...state, devices: [local, viewer] });
    expect(dialog.textContent).toContain('Access only');
    expect(button('Revoke…')).toBeDefined();
    expect((await platform.machineState()).hosts).toEqual([]);
    platform.previewConnect({ ...state, phase: 'pending', devices: [local], code: local.code });
    fixture.detectChanges();
    expect(button('Add this computer')).toBeUndefined();
    expect(action).not.toHaveBeenCalled();
  });

  it('puts requests first, distinguishes duplicate names and clears stale presence offline', async () => {
    const known = { ...pending, host: 'desktop' as const, pending: false, id: 'existing', code: 'DEAD-BEEF-1234-0000' };
    const devices = [known, pending];
    const { dialog, platform, fixture } = await open({ ...state, devices });
    expect(dialog.querySelector('li')?.textContent).toContain('Access request');
    expect(dialog.textContent).toContain(known.code);
    expect(dialog.textContent).toContain(pending.code);
    platform.previewConnect({ ...state, devices: [known], phase: 'offline' });
    fixture.detectChanges();
    expect(dialog.textContent).not.toContain('Online');
    expect(dialog.textContent).not.toContain(known.code);
    expect(dialog.querySelector('li button')?.hasAttribute('disabled')).toBe(true);
  });

  it('discards an approval if the fingerprint changes while reviewing, even when the name stays the same', async () => {
    const { platform, dialog, action, button, fixture } = await open(state);
    button('Review')!.click(); fixture.detectChanges();
    expect(dialog.textContent).toContain(pending.code);
    const stale = button('Codes match · Approve')!;
    platform.previewConnect({ ...state, devices: [{ ...pending, code: 'AF38-12B9-8DC4-FB53' }] });
    stale.click(); fixture.detectChanges();
    expect(action).not.toHaveBeenCalled();
    expect(button('Codes match · Approve')).toBeUndefined();
  });

  it('reviews a phone without granting access, then revokes only its Connect registration', async () => {
    const phone = { ...pending, name: 'My phone' };
    const { dialog, button, platform, action, fixture } = await open({ ...state, devices: [local, phone] });
    button('Review')!.click();
    fixture.detectChanges();
    expect(dialog.querySelector('code')?.textContent).toBe(phone.code);
    expect(dialog.textContent).toContain('both devices');
    expect(dialog.textContent).toContain('shell access');
    button('Back')!.click();
    fixture.detectChanges();
    expect(action).not.toHaveBeenCalled();

    platform.previewConnect({ ...state, sharing: 'on', devices: [local, { ...phone, pending: false }] });
    fixture.detectChanges();
    button('Revoke…')!.click();
    fixture.detectChanges();
    expect(dialog.textContent).toContain('all shared machines');
    expect(dialog.textContent).toContain('web browser');
    expect(action).not.toHaveBeenCalled();
    button('Revoke access')!.click();
    await fixture.whenStable();
    expect(action).toHaveBeenCalledExactlyOnceWith({ kind: 'revoke', id: phone.id, code: phone.code });
    expect(button('Stop sharing')).toBeDefined();
    expect(dialog.textContent).not.toContain(phone.name);
  });

  it('sends a single approval for the checked device and keeps the review through a presence change', async () => {
    const { platform, action, button, fixture } = await open({ ...state, devices: [local, pending] });
    button('Review')!.click(); fixture.detectChanges();
    platform.previewConnect({ ...state, devices: [local, { ...pending, online: false }] });
    fixture.detectChanges();
    const approve = button('Codes match · Approve')!;
    approve.click(); approve.click();
    expect(action).toHaveBeenCalledExactlyOnceWith({ kind: 'approve', id: pending.id, code: pending.code });
    await fixture.whenStable();
    expect(button('Revoke…')).toBeDefined();
    expect(button('Add this computer')).toBeDefined();
    expect(action).toHaveBeenCalledTimes(1);
  });

  it('keeps an SSH enrollment separate from an unrelated pending device and allows cancellation', async () => {
    const { action, button } = await open({ ...state, enrollment: { id: 'server', code: 'EEEE-EEEE-EEEE-EEEE' } });
    expect(button('Approve server')).toBeUndefined();
    button('Cancel')!.click();
    expect(action).toHaveBeenCalledExactlyOnceWith({ kind: 'cancel-enrollment' });
  });

  it('reports an interrupted sign-in without exposing native errors and supports a second provider', async () => {
    const { dialog, action, fixture } = await open({ phase: 'signed-out', devices: [] });
    action.mockRejectedValueOnce(new Error('private data'));
    dialog.querySelector<HTMLButtonElement>('[aria-label="Sign in with Google"]')!.click();
    await fixture.whenStable();
    expect(dialog.querySelector('[role=alert]')?.textContent).toContain('Check your connection');
    expect(dialog.textContent).not.toContain('private data');
    dialog.querySelector<HTMLButtonElement>('.github')!.click();
    await fixture.whenStable();
    expect(action).toHaveBeenLastCalledWith({ kind: 'sign-in', provider: 'github' });
    expect(dialog.querySelector('[role=alert]')).toBeNull();
  });
});
