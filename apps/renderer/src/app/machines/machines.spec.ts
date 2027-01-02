import { TestBed } from '@angular/core/testing';
import { HostKeyCheckComponent } from './host-key-check.component';
import { HostFieldComponent } from './host-field.component';
import { MachineCardComponent } from './machine-card.component';
import { MachineHomeComponent } from './machine-home.component';
import { MachinePanelComponent } from './machine-panel.component';
import { IslandNameComponent } from './island-name.component';
import { AddMachineComponent } from './add-machine.component';
import { stagedSteps } from './machine.models';

describe('Machine presentation boundaries', () => {
  beforeEach(() => vi.stubGlobal('matchMedia', () => ({ matches: true, addEventListener: () => undefined, removeEventListener: () => undefined })));
  afterEach(() => { TestBed.resetTestingModule(); vi.unstubAllGlobals(); });
  it('keeps the island panel actions distinct and disables them together while pending', () => {
    const fixture = TestBed.createComponent(MachinePanelComponent);
    const guest = { id: 'peer', name: 'Studio Mac', since: '10:42' };
    fixture.componentRef.setInput('machine', { id: 'remote', name: 'Dev box', kind: 'ssh', conn: 'live' });
    fixture.componentRef.setInput('guests', [guest]);
    fixture.componentRef.setInput('disabled', true);
    fixture.detectChanges();
    const changed = vi.fn(), disconnected = vi.fn(), guestDisconnected = vi.fn(), newWindow = vi.fn();
    fixture.componentInstance.changeRequested.subscribe(changed);
    fixture.componentInstance.disconnectRequested.subscribe(disconnected);
    fixture.componentInstance.guestDisconnected.subscribe(guestDisconnected);
    fixture.componentInstance.newWindow.subscribe(newWindow);
    const buttons = Array.from(fixture.nativeElement.querySelectorAll('button')) as HTMLButtonElement[];
    expect(buttons).toHaveLength(4);
    for (const button of buttons) { expect(button.disabled).toBe(true); button.click(); }
    for (const action of [changed, disconnected, guestDisconnected, newWindow]) expect(action).not.toHaveBeenCalled();
    fixture.componentRef.setInput('disabled', false);
    fixture.detectChanges();
    for (const button of buttons) button.click();
    expect(changed).toHaveBeenCalledOnce();
    expect(disconnected).toHaveBeenCalledOnce();
    expect(guestDisconnected).toHaveBeenCalledExactlyOnceWith(guest);
    expect(newWindow).toHaveBeenCalledOnce();
  });

  it('navigates available machines without reordering and keeps focus safe when a machine goes offline', () => {
    const fixture = TestBed.createComponent(MachinePanelComponent);
    const machine = { id: 'local', name: 'This PC', kind: 'local', conn: 'live' };
    const laptop = { id: 'book', name: 'Laptop', kind: 'computer', available: true };
    const server = { id: 'dev', name: 'Build server', kind: 'server', available: true };
    const offline = { ...server, id: 'cold', name: 'Sleeping', available: false };
    fixture.componentRef.setInput('machine', machine);
    fixture.componentRef.setInput('destinations', [laptop, offline, server]);
    const opened = vi.fn();
    fixture.componentInstance.destinationRequested.subscribe(opened);
    fixture.detectChanges();
    const host: HTMLElement = fixture.nativeElement;
    const change = host.querySelector('header button') as HTMLButtonElement;
    const choices = host.querySelectorAll<HTMLButtonElement>('.choice');
    expect(choices[1]!.disabled).toBe(true);
    choices[1]!.click();
    expect(opened).not.toHaveBeenCalled();
    const press = (key: string, ctrlKey = false) => document.activeElement?.dispatchEvent(
      new KeyboardEvent('keydown', { key, ctrlKey, bubbles: true, cancelable: true }));
    change.focus();
    press('ArrowDown'); expect(document.activeElement).toBe(choices[0]);
    press('ArrowDown'); expect(document.activeElement).toBe(choices[2]);
    press('Enter', true);
    expect(opened).toHaveBeenCalledExactlyOnceWith({ id: 'dev', newWindow: true });
    choices[2]!.click();
    expect(opened).toHaveBeenLastCalledWith({ id: 'dev', newWindow: false });
    fixture.componentRef.setInput('destinations', [laptop, offline, { ...server, available: false }]);
    fixture.detectChanges();
    expect(host.querySelectorAll('.choice')[2]).toBe(choices[2]);
    expect(document.activeElement).toBe(change);
    choices[0]!.focus();
    fixture.componentRef.setInput('destinations', []);
    fixture.detectChanges();
    expect(document.activeElement).toBe(change);
    expect(host.querySelector('.switcher')).toBeNull();
  });

  it('filters large menus and never substitutes another target for an exact offline match', () => {
    const fixture = TestBed.createComponent(MachinePanelComponent);
    fixture.componentRef.setInput('machine', { id: 'local', name: 'Local', kind: 'local', conn: 'live' });
    const rows = Array.from({ length: 7 }, (_, index) => ({
      id: String(index), name: index ? 'Server ' + index : 'Server', kind: 'server', available: !!index,
    }));
    fixture.componentRef.setInput('destinations', rows);
    const opened = vi.fn();
    fixture.componentInstance.destinationRequested.subscribe(opened);
    fixture.detectChanges();
    const host: HTMLElement = fixture.nativeElement;
    const search = host.querySelector('input')!;
    const filter = (value: string) => {
      search.value = value;
      search.dispatchEvent(new Event('input'));
      fixture.detectChanges();
    };
    filter('server');
    search.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }));
    expect(opened).not.toHaveBeenCalled();
    filter('server 4');
    expect(host.querySelectorAll('.choice')).toHaveLength(1);
    search.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', metaKey: true }));
    expect(opened).toHaveBeenCalledExactlyOnceWith({ id: '4', newWindow: true });
    filter('missing');
    expect(host.querySelector('[role=status]')?.textContent).toContain('No matching machines');
    search.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    fixture.detectChanges();
    expect(host.querySelectorAll('.choice')).toHaveLength(7);
  });

  it('offers the desktop-session switch only for a connected background Windows engine', () => {
    const fixture = TestBed.createComponent(MachinePanelComponent);
    const requested = vi.fn();
    fixture.componentInstance.desktopSessionRequested.subscribe(requested);
    const switchButton = () => fixture.nativeElement.querySelector('.desktop-session button') as HTMLButtonElement | null;
    fixture.componentRef.setInput('machine', { id: 'remote', name: 'Gaming PC', kind: 'ssh', conn: 'live' });
    fixture.detectChanges();
    expect(switchButton()).toBeNull();
    fixture.componentRef.setInput('machine', { id: 'remote', name: 'Gaming PC', kind: 'ssh', conn: 'idle', backgroundSession: true });
    fixture.detectChanges();
    expect(switchButton()).toBeNull();
    fixture.componentRef.setInput('machine', { id: 'remote', name: 'Gaming PC', kind: 'ssh', conn: 'live', backgroundSession: true });
    fixture.detectChanges();
    const row = fixture.nativeElement.querySelector('.desktop-session') as HTMLElement;
    expect(row.textContent).toContain('Running without Windows sign-in');
    expect(row.textContent).toContain('SSH agents');
    // SSH transport stays reported separately from the Windows session.
    expect(fixture.nativeElement.textContent).toContain('Connected over SSH');
    // Self-contained label: no ellipsis and no separate accessible name.
    expect(switchButton()!.textContent?.trim()).toBe('Switch to desktop session');
    expect(switchButton()!.hasAttribute('aria-label')).toBe(false);
    fixture.componentRef.setInput('disabled', true);
    fixture.detectChanges();
    switchButton()!.click();
    expect(requested).not.toHaveBeenCalled();
    fixture.componentRef.setInput('disabled', false);
    fixture.detectChanges();
    switchButton()!.click();
    expect(requested).toHaveBeenCalledOnce();
  });

  it('keeps a persistent, announced Windows sign-in warning in the island name only while connected', () => {
    const fixture = TestBed.createComponent(IslandNameComponent);
    const warning = () => fixture.nativeElement.querySelector('[data-windows-sign-in="missing"]') as HTMLElement | null;
    fixture.componentRef.setInput('machine', { id: 'remote', name: 'Gaming PC', kind: 'ssh', conn: 'live', backgroundSession: true });
    fixture.detectChanges();
    expect(warning()?.querySelector('ex-icon')?.getAttribute('aria-hidden')).toBe('true');
    expect(warning()?.textContent).toContain('Running without Windows sign-in');
    fixture.componentRef.setInput('back', true);
    fixture.detectChanges();
    expect(warning()).not.toBeNull();
    fixture.componentRef.setInput('machine', { id: 'remote', name: 'Gaming PC', kind: 'ssh', conn: 'idle', backgroundSession: true });
    fixture.detectChanges();
    expect(warning()).toBeNull();
    fixture.componentRef.setInput('machine', { id: 'remote', name: 'Gaming PC', kind: 'ssh', conn: 'live' });
    fixture.detectChanges();
    expect(warning()).toBeNull();
  });

  it('requires a confirmation click for a changed key and invalidates it when the fingerprint changes', () => {
    const fixture = TestBed.createComponent(HostKeyCheckComponent);
    fixture.componentRef.setInput('host', 'dev-box');
    fixture.componentRef.setInput('fingerprint', 'SHA256:first');
    fixture.componentRef.setInput('changed', true);
    fixture.detectChanges();
    const button = fixture.nativeElement.querySelector('button') as HTMLButtonElement;
    expect(fixture.nativeElement.querySelector('input')).toBeNull();
    expect(fixture.componentInstance.canTrust()).toBe(false);
    fixture.componentRef.setInput('disabled', true);
    fixture.detectChanges();
    button.click();
    expect(fixture.componentInstance.canTrust()).toBe(false);
    fixture.componentRef.setInput('disabled', false);
    fixture.detectChanges();
    button.click();
    fixture.detectChanges();
    expect(fixture.componentInstance.canTrust()).toBe(true);
    fixture.componentRef.setInput('disabled', true);
    fixture.detectChanges();
    expect(fixture.componentInstance.confirmed()).toBe(true);
    expect(fixture.componentInstance.canTrust()).toBe(false);
    fixture.componentRef.setInput('disabled', false);
    fixture.detectChanges();
    fixture.componentRef.setInput('fingerprint', 'SHA256:replacement');
    fixture.detectChanges();
    expect(fixture.componentInstance.canTrust()).toBe(false);
    button.click();
    fixture.detectChanges();
    expect(fixture.componentInstance.canTrust()).toBe(true);
    fixture.componentRef.setInput('host', 'other-server');
    fixture.detectChanges();
    expect(fixture.componentInstance.canTrust()).toBe(false);
  });

  it('keeps a keyboard destination when the machine panel actions become disabled', async () => {
    const fixture = TestBed.createComponent(MachinePanelComponent);
    fixture.componentRef.setInput('machine', { id: 'local', name: 'This Mac', kind: 'local', conn: 'live' });
    fixture.detectChanges();
    await fixture.whenStable();
    const host: HTMLElement = fixture.nativeElement;
    host.querySelector<HTMLButtonElement>('button')!.focus();
    fixture.componentRef.setInput('disabled', true);
    fixture.detectChanges();
    await fixture.whenStable();
    const panel = host.querySelector<HTMLElement>('.panel')!;
    expect(panel.tabIndex).toBe(0);
    expect(document.activeElement).toBe(panel);
    fixture.componentRef.setInput('disabled', false);
    fixture.detectChanges();
    expect(panel.hasAttribute('tabindex')).toBe(false);
  });

  it('shows dated history instead of live status for a disconnected machine and supports a new-window intent', () => {
    const fixture = TestBed.createComponent(MachineCardComponent);
    fixture.componentRef.setInput('machine', { id: 'remote', name: 'Dev box', kind: 'ssh', conn: 'idle', status: '9 running', last: 'Opened 2 h ago' });
    fixture.detectChanges();
    const opened = vi.fn();
    fixture.componentInstance.opened.subscribe(opened);
    expect(fixture.nativeElement.textContent).toContain('Opened 2 h ago');
    expect(fixture.nativeElement.textContent).not.toContain('9 running');
    (fixture.nativeElement.querySelector('button') as HTMLButtonElement).dispatchEvent(new MouseEvent('click', { metaKey: true }));
    expect(opened.mock.calls[0]?.[0].newWindow).toBe(true);
  });

  it('cannot pair while discovery is pending or reports an error', () => {
    const fixture = TestBed.createComponent(AddMachineComponent);
    fixture.componentRef.setInput('kind', 'peer');
    fixture.componentRef.setInput('text', 'pairing-text');
    fixture.componentRef.setInput('found', { id: 'peer', name: 'Studio Mac', detail: 'On your network' });
    fixture.componentRef.setInput('loading', true);
    fixture.detectChanges();
    const paired = vi.fn();
    fixture.componentInstance.confirmed.subscribe(paired);
    const button = fixture.nativeElement.querySelector('footer button:last-child') as HTMLButtonElement;
    button.click();
    expect(paired).not.toHaveBeenCalled();
    fixture.componentRef.setInput('loading', false);
    fixture.componentRef.setInput('error', 'Pairing text expired');
    fixture.detectChanges();
    expect(button.disabled).toBe(true);
    fixture.componentRef.setInput('error', '');
    fixture.detectChanges();
    button.click();
    expect(paired).toHaveBeenCalledWith({ kind: 'peer', text: 'pairing-text', computer: { id: 'peer', name: 'Studio Mac', detail: 'On your network' } });
  });

  it('begins on the suggested machine, unless somebody is at work already', async () => {
    const machine = (id: string) => ({ id, name: id, kind: 'ssh', conn: 'idle' });
    const begin = async (first: readonly unknown[]) => {
      const fixture = TestBed.createComponent(MachineHomeComponent), root: HTMLElement = fixture.nativeElement; document.body.append(root);
      fixture.componentRef.setInput('suggested', 'dev'); fixture.componentRef.setInput('machines', first); await fixture.whenStable();
      return { fixture, root, focused: () => (document.activeElement as HTMLElement | null)?.dataset['machine'] };
    };
    const ready = await begin([machine('local'), machine('dev')]);
    expect(ready.focused()).toBe('dev');
    ready.fixture.destroy();
    // A computer of the account shows up a moment later.
    const late = await begin([machine('local')]);
    expect(late.focused()).toBeUndefined();
    late.root.querySelector<HTMLElement>('[data-machine="local"]')!.focus();
    late.fixture.componentRef.setInput('machines', [machine('local'), machine('dev')]); await late.fixture.whenStable();
    expect(late.focused()).toBe('local');
    late.fixture.destroy();
  });

  it('opens a machine in a new window with Command or Control Enter', () => {
    const fixture = TestBed.createComponent(MachineCardComponent);
    const machine = { id: 'remote', name: 'Dev box', kind: 'ssh', conn: 'idle' };
    fixture.componentRef.setInput('machine', machine);
    fixture.detectChanges();
    const opened = vi.fn();
    fixture.componentInstance.opened.subscribe(opened);
    const button = fixture.nativeElement.querySelector('button') as HTMLButtonElement;
    for (const modifiers of [{ metaKey: true }, { ctrlKey: true }]) {
      const event = new KeyboardEvent('keydown', { key: 'Enter', cancelable: true, ...modifiers });
      button.dispatchEvent(event);
      expect(event.defaultPrevented).toBe(true);
    }
    expect(opened).toHaveBeenCalledTimes(2);
    expect(opened).toHaveBeenLastCalledWith({ machine, newWindow: true });
    fixture.componentRef.setInput('disabled', true);
    fixture.detectChanges();
    button.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', metaKey: true }));
    expect(opened).toHaveBeenCalledTimes(2);
  });

  it('does not select an SSH suggestion from a resolved field or an unfinished composition', () => {
    const fixture = TestBed.createComponent(HostFieldComponent);
    const host = { id: 'dev', name: 'dev-box', detail: 'leo@dev.internal' };
    fixture.componentRef.setInput('hosts', [host]);
    fixture.componentRef.setInput('picked', { name: host.name, user: 'leo' });
    fixture.detectChanges();
    const selected = vi.fn();
    fixture.componentInstance.selected.subscribe(selected);
    const input = fixture.nativeElement.querySelector('input') as HTMLInputElement;
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }));
    expect(selected).not.toHaveBeenCalled();
    fixture.componentRef.setInput('picked', null);
    fixture.detectChanges();
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', isComposing: true }));
    expect(selected).not.toHaveBeenCalled();
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }));
    expect(selected).toHaveBeenCalledExactlyOnceWith(host);
  });

  it('clamps overall progress and advances only the current readiness step', () => {
    expect(stagedSteps(.5, [.25, .75, 1])).toEqual(['done', 'active', 'todo']);
    expect(stagedSteps(2, [.25, 1])).toEqual(['done', 'done']);
    expect(stagedSteps(Number.NaN, [.25, 1])).toEqual(['active', 'todo']);
  });
});
