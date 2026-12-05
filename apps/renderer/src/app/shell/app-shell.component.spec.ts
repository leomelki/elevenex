import { TestBed } from "@angular/core/testing";
import { AppShellComponent } from "./app-shell.component";

describe("Desktop region ownership", () => {
  beforeEach(() => vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() })));
  afterEach(() => { TestBed.resetTestingModule(); vi.unstubAllGlobals(); });
  for (const reopen of [false, true]) it(`retains an inert outgoing panel until width motion settles${reopen ? ', preserving interrupted reopening' : ''}`, async () => {
    const fixture = TestBed.createComponent(AppShellComponent);
    fixture.componentRef.setInput('titleBar', false);
    fixture.componentRef.setInput('panelOpen', true);
    fixture.componentRef.setInput('wideReview', true);
    fixture.detectChanges(); await fixture.whenStable();
    const panel: HTMLElement = fixture.nativeElement.querySelector('.panel');
    const inner: HTMLElement = fixture.nativeElement.querySelector('.panel-inner');
    Object.defineProperty(inner,'clientWidth',{value:1072});
    let finish!: () => void;
    const finished = new Promise<void>(resolve => { finish = resolve; });
    Object.defineProperty(panel,'getAnimations',{value:()=>[{transitionProperty:'width',finished}]});
    fixture.componentRef.setInput('panelOpen', false);
    fixture.componentRef.setInput('wideReview', false);
    fixture.detectChanges(); await fixture.whenStable();
    await new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
    expect(fixture.componentInstance.panelPresent()).toBe(true);
    expect(fixture.componentInstance.panelWide()).toBe(true);
    expect(inner.style.width).toBe('1072px');
    expect(panel.hasAttribute('inert')).toBe(true);
    expect(panel.getAttribute('aria-hidden')).toBe('true');
    if (reopen) {
      fixture.componentRef.setInput('panelOpen', true); fixture.detectChanges(); await fixture.whenStable();
    }
    finish(); await Promise.resolve(); await fixture.whenStable();
    expect(fixture.componentInstance.panelPresent()).toBe(reopen);
    expect(fixture.componentInstance.panelWide()).toBe(false);
    expect(inner.style.width).toBe('');
    expect(panel.hasAttribute('inert')).toBe(!reopen);
  });

  it('releases closing contents without waiting when no width animation exists', async () => {
    const fixture = TestBed.createComponent(AppShellComponent);
    fixture.componentRef.setInput('titleBar',false);
    fixture.componentRef.setInput('panelOpen',true); fixture.detectChanges(); await fixture.whenStable();
    const panel: HTMLElement = fixture.nativeElement.querySelector('.panel');
    Object.defineProperty(panel,'getAnimations',{value:()=>[]});
    fixture.componentRef.setInput('panelOpen',false); fixture.detectChanges(); await fixture.whenStable();
    await new Promise<void>(resolve=>requestAnimationFrame(()=>resolve())); await fixture.whenStable();
    expect(fixture.componentInstance.panelPresent()).toBe(false);
  });
  it('takes over a narrow main region instead of squeezing its content and returns Escape intent', () => {
    const remove = vi.fn();
    vi.stubGlobal('matchMedia', () => ({ matches: true, addEventListener: vi.fn(), removeEventListener: remove }));
    const fixture = TestBed.createComponent(AppShellComponent), closed = vi.fn();
    fixture.componentInstance.panelCloseRequested.subscribe(closed);
    fixture.componentRef.setInput('panelOpen', true); fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('main').hasAttribute('inert')).toBe(true);
    expect(fixture.nativeElement.classList.contains('wide-review')).toBe(true);
    fixture.nativeElement.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(closed).toHaveBeenCalledOnce(); fixture.destroy(); expect(remove).toHaveBeenCalledOnce();
  });
  it('keeps the receded chat as a press target that returns from a takeover', () => {
    const fixture = TestBed.createComponent(AppShellComponent), exited = vi.fn(), closed = vi.fn();
    fixture.componentInstance.reviewExited.subscribe(exited);
    fixture.componentInstance.panelCloseRequested.subscribe(closed);
    fixture.componentRef.setInput('panelOpen', true); fixture.detectChanges();
    const peek: HTMLButtonElement = fixture.nativeElement.querySelector('button.peek');
    expect(peek.getAttribute('aria-label')).toBe('Return to chat');
    // Inert alone hides it: aria-hidden would land on a still-focused peek as it is pressed.
    expect(peek.hasAttribute('inert')).toBe(true);
    fixture.componentRef.setInput('wideReview', true); fixture.detectChanges();
    expect(peek.hasAttribute('inert')).toBe(false);
    peek.click();
    expect(exited).toHaveBeenCalledOnce(); expect(closed).not.toHaveBeenCalled();
  });
  it('closes a compact takeover from the peek and returns focus to the chat', async () => {
    vi.stubGlobal('matchMedia', () => ({ matches: true, addEventListener: vi.fn(), removeEventListener: vi.fn() }));
    const fixture = TestBed.createComponent(AppShellComponent), closed = vi.fn();
    fixture.componentInstance.panelCloseRequested.subscribe(closed);
    const chatControl = document.createElement('button');
    chatControl.setAttribute('shellMain', '');
    fixture.nativeElement.querySelector('main').append(chatControl);
    document.body.append(fixture.nativeElement);
    chatControl.focus();
    fixture.componentRef.setInput('panelOpen', true); fixture.detectChanges(); await fixture.whenStable();
    const peek: HTMLButtonElement = fixture.nativeElement.querySelector('button.peek');
    peek.focus(); peek.click();
    expect(closed).toHaveBeenCalledOnce();
    fixture.componentRef.setInput('panelOpen', false); fixture.detectChanges(); await fixture.whenStable();
    expect(document.activeElement).toBe(chatControl);
    fixture.nativeElement.remove();
  });
  it("uses the enclosing machine's title bar when embedded", () => {
    const fixture = TestBed.createComponent(AppShellComponent);
    fixture.componentRef.setInput("titleBar", false);
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector("ex-title-bar")).toBeNull();
    expect(fixture.nativeElement.classList.contains("embedded")).toBe(true);
    expect(fixture.nativeElement.querySelector('nav[aria-label="Projects"]')).not.toBeNull();
  });

  it('preserves shell motion when projected content commits its layout', () => {
    const fixture = TestBed.createComponent(AppShellComponent); fixture.detectChanges();
    const scope: HTMLElement = fixture.nativeElement.querySelector('.workspace');
    const width = vi.fn(), opacity = vi.fn(), unrelated = vi.fn();
    for (const region of Array.from(scope.children)) Object.defineProperty(region,'getAnimations',{value:()=>[
      {transitionProperty:'width',finish:width},{transitionProperty:'opacity',finish:opacity},{transitionProperty:'color',finish:unrelated},
    ]});
    scope.dispatchEvent(new Event('panel-layout-commit'));
    expect(width).not.toHaveBeenCalled(); expect(opacity).not.toHaveBeenCalled();
    expect(unrelated).not.toHaveBeenCalled();
  });

  it('bounds keyboard resizing and restores the chosen width after takeovers, closing and window constraints', async () => {
    const fixture = TestBed.createComponent(AppShellComponent);
    const root: HTMLElement = fixture.nativeElement;
    const workspace = root.querySelector<HTMLElement>('.workspace')!;
    let available = 1080;
    Object.defineProperty(workspace, 'clientWidth', { get: () => available });
    let measure = () => {};
    vi.stubGlobal('ResizeObserver', class {
      constructor(callback: () => void) { measure = callback; }
      observe() {}
      disconnect() {}
    });
    const settle = async () => { fixture.detectChanges(); await fixture.whenStable(); };
    fixture.componentRef.setInput('panelOpen', true);
    await settle();
    const handle = () => root.querySelector<HTMLElement>('[role="separator"]')!;
    const width = () => Number(handle().getAttribute('aria-valuenow'));
    const key = async (key: string) => {
      handle().dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
      await settle();
    };
    expect(width()).toBe(440);
    expect(handle().getAttribute('aria-controls')).toBe(root.querySelector('.panel')?.id);
    await key('ArrowLeft');
    expect(width()).toBe(456);
    await key('Home');
    expect(width()).toBe(320);
    await key('End');
    expect(width()).toBe(712);
    await key('ArrowLeft');
    expect(width()).toBe(712);
    available = 600;
    measure(); await settle();
    expect(width()).toBe(355);
    fixture.componentRef.setInput('wideReview', true); await settle();
    expect(handle()).toBeNull();
    fixture.componentRef.setInput('panelOpen', false);
    fixture.componentRef.setInput('wideReview', false);
    await settle();
    expect(handle()).toBeNull();
    available = 1080;
    measure();
    fixture.componentRef.setInput('panelOpen', true); await settle();
    expect(width()).toBe(712);
    await key('Enter');
    expect(width()).toBe(440);
  });

  it('reports where the panel width settles before its transition runs, keeping a closing takeover wide', async () => {
    const fixture = TestBed.createComponent(AppShellComponent);
    const root: HTMLElement = fixture.nativeElement;
    Object.defineProperty(root.querySelector('.workspace'), 'clientWidth', { value: 1080 });
    Object.defineProperty(root.querySelector('.peek'), 'offsetWidth', { value: 40 });
    const settle = async () => { fixture.detectChanges(); await fixture.whenStable(); };
    fixture.componentRef.setInput('panelOpen', true);
    await settle();
    expect(fixture.componentInstance.settledPanelWidth()).toBe(440);
    fixture.componentRef.setInput('wideReview', true);
    await settle();
    // Matches the takeover's calc(100% - chat peek - gutter).
    expect(fixture.componentInstance.settledPanelWidth()).toBe(1080 - 40 - 8);
    const closing = new Promise<void>(() => { /* The outgoing width motion is still running. */ });
    Object.defineProperty(root.querySelector('.panel'), 'getAnimations', { value: () => [{ transitionProperty: 'width', finished: closing }] });
    fixture.componentRef.setInput('panelOpen', false);
    fixture.componentRef.setInput('wideReview', false);
    await settle();
    expect(fixture.componentInstance.settledPanelWidth()).toBe(1032);
  });

  it('arms a resisted pointer drag, disarms on reversal, and keeps the original split after expanding', async () => {
    const { fixture, root, workspace, send, settle, splitWidth, releaseCapture } = await openResizableShell();
    const expand = vi.fn(() => fixture.componentRef.setInput('wideReview', true));
    fixture.componentInstance.panelExpandRequested.subscribe(expand);
    fixture.componentInstance.reviewExited.subscribe(() => fixture.componentRef.setInput('wideReview', false));
    const armed = () => root.classList.contains('panel-expand-armed');

    await send('pointerdown', 440);
    await send('pointermove', 800);
    expect(armed()).toBe(false);
    expect(splitWidth()).toBe('712px');
    expect(Number.parseFloat(workspace.style.getPropertyValue('--resize-stretch'))).toBeGreaterThan(0);
    await send('pointermove', 808);
    expect(armed()).toBe(true);
    expect(expand).not.toHaveBeenCalled();
    await send('pointermove', 784);
    expect(armed()).toBe(true);
    await send('pointermove', 775);
    expect(armed()).toBe(false);
    await send('pointermove', 816);
    await send('pointercancel', 816);
    expect(armed()).toBe(false);
    expect(splitWidth()).toBe('440px');
    expect(expand).not.toHaveBeenCalled();
    expect(releaseCapture).toHaveBeenCalledOnce();
    releaseCapture.mockClear();

    await send('pointerdown', 440);
    await send('pointermove', 800);
    // The release point can cross the threshold between delivered moves.
    await send('pointerup', 816);
    expect(expand).toHaveBeenCalledOnce();
    expect(armed()).toBe(false);
    expect(root.classList.contains('wide-review')).toBe(true);
    expect(workspace.style.getPropertyValue('--chat-split-width')).toBe('712px');
    expect(releaseCapture).toHaveBeenCalledOnce();
    root.querySelector<HTMLButtonElement>('.peek')!.click();
    await settle();
    expect(root.classList.contains('wide-review')).toBe(false);
    expect(splitWidth()).toBe('440px');
  });

  it('keeps the release width even when the last move has not rendered', async () => {
    const { dispatch, settle, splitWidth } = await openResizableShell();
    dispatch('pointerdown', 440);
    dispatch('pointermove', 510);
    dispatch('pointerup', 570);
    dispatch('lostpointercapture', 570);
    await settle();
    expect(splitWidth()).toBe('570px');
  });

  it('keeps the last split width if pointer capture is lost before release', async () => {
    const { fixture, root, send, splitWidth } = await openResizableShell();
    const expand = vi.fn();
    fixture.componentInstance.panelExpandRequested.subscribe(expand);
    await send('pointerdown', 440);
    await send('pointermove', 816);
    expect(root.classList.contains('panel-expand-armed')).toBe(true);

    await send('lostpointercapture', 816);
    await send('pointerup', 816);
    expect(root.classList.contains('panel-resizing')).toBe(false);
    expect(root.classList.contains('panel-expand-armed')).toBe(false);
    expect(splitWidth()).toBe('712px');
    expect(expand).not.toHaveBeenCalled();
  });

  it('keeps the split on blur and lets Escape cancel a subsequent drag', async () => {
    const { handle, send, settle, splitWidth } = await openResizableShell();
    await send('pointerdown', 440);
    await send('pointermove', 570);
    handle.dispatchEvent(new FocusEvent('blur'));
    await settle();
    expect(splitWidth()).toBe('570px');

    await send('pointerdown', 570);
    await send('pointermove', 660);
    handle.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await settle();
    expect(splitWidth()).toBe('570px');
  });

  it("excludes the closed panel and the covered chat from keyboard navigation", () => {
    const fixture = TestBed.createComponent(AppShellComponent);
    fixture.detectChanges();
    const panel = fixture.nativeElement.querySelector(".panel") as HTMLElement;
    const main = fixture.nativeElement.querySelector("main") as HTMLElement;
    expect(panel.hasAttribute("inert")).toBe(true);
    expect(main.hasAttribute("inert")).toBe(false);
    fixture.componentRef.setInput("panelOpen", true);
    fixture.componentRef.setInput("wideReview", true);
    fixture.detectChanges();
    expect(panel.hasAttribute("inert")).toBe(false);
    expect(main.hasAttribute("inert")).toBe(true);
    const exited = vi.fn();
    fixture.componentInstance.reviewExited.subscribe(exited);
    panel.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
    );
    expect(exited).toHaveBeenCalledOnce();
  });
});

async function openResizableShell() {
  const fixture = TestBed.createComponent(AppShellComponent);
  const root: HTMLElement = fixture.nativeElement;
  const workspace = root.querySelector<HTMLElement>('.workspace')!;
  const panel = root.querySelector<HTMLElement>('.panel')!;
  const splitWidth = () => workspace.style.getPropertyValue('--side-panel-width');
  Object.defineProperty(workspace, 'clientWidth', { value: 1080 });
  Object.defineProperty(panel, 'offsetWidth', { get: () => Number.parseFloat(splitWidth()) });
  vi.spyOn(panel, 'getBoundingClientRect').mockImplementation(() => new DOMRect(0, 0, panel.offsetWidth, 800));
  const settle = async () => { fixture.detectChanges(); await fixture.whenStable(); };
  fixture.componentRef.setInput('panelOpen', true);
  await settle();
  const handle = root.querySelector<HTMLElement>('[role="separator"]')!;
  let captured = false;
  const releaseCapture = vi.fn(() => { captured = false; });
  Object.assign(handle, {
    setPointerCapture: () => { captured = true; },
    hasPointerCapture: () => captured,
    releasePointerCapture: releaseCapture,
  });
  const dispatch = (type: string, width: number) => {
    if (type === 'lostpointercapture') captured = false;
    handle.dispatchEvent(new PointerEvent(type, { pointerId: 1, isPrimary: true, clientX: 1000 - width, clientY: 400 }));
  };
  const send = async (type: string, width: number) => { dispatch(type, width); await settle(); };
  return { fixture, root, workspace, handle, dispatch, send, settle, splitWidth, releaseCapture };
}
