import { Component } from "@angular/core";
import { TestBed } from "@angular/core/testing";
import { AutoHeightDirective } from "./auto-height.directive";

@Component({
  imports: [AutoHeightDirective],
  template: `<section
    exAutoHeight
    style="padding: 12px; border: 1px solid; --dur-base: 200ms; --ease-out: ease-out"
  >
    <div>Content</div>
  </section>`,
})
class HeightTestComponent {}

describe("AutoHeight box sizing", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('lets width-driven reflow settle without competing height animations, then animates new content', async () => {
    let resized: (width: number, height: number) => void = () => undefined;
    vi.stubGlobal('ResizeObserver', class {
      constructor(callback: ResizeObserverCallback) {
        resized = (width, height) => callback([{
          target: content, contentRect: new DOMRect(0, 0, width, height),
          borderBoxSize: [{ inlineSize: width, blockSize: height }],
          contentBoxSize: [], devicePixelContentBoxSize: [],
        }], this);
      }
      observe(): void {}
      unobserve(): void {}
      disconnect(): void {}
    });
    vi.stubGlobal('matchMedia', () => ({ matches: false }));
    let paintedHeight = 126;
    const geometry = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      return new DOMRect(0, 0, 600, this.tagName === 'SECTION' ? paintedHeight : 100);
    });
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(600);
    const fixture = TestBed.createComponent(HeightTestComponent);
    const section = fixture.nativeElement.querySelector('section') as HTMLElement;
    const content = section.firstElementChild!;
    const cancelled = vi.fn(), animate = vi.fn(() => ({ cancel: cancelled, onfinish: null }));
    Object.defineProperty(section, 'animate', { value: animate });
    fixture.detectChanges(); await fixture.whenStable();
    const initialReads = geometry.mock.calls.length;
    resized(600, 160);
    expect(animate).toHaveBeenCalledOnce();
    expect(geometry.mock.calls.length, 'Content growth uses the delivered border box').toBe(initialReads);
    paintedHeight = 150;
    const reads = geometry.mock.calls.length;
    // A panel changes width continuously, including fractional CSS pixels.
    for (const width of [590, 575.5, 560, 540]) resized(width, 220);
    expect(cancelled).toHaveBeenCalledOnce();
    expect(animate).toHaveBeenCalledOnce();
    expect(geometry.mock.calls.length, 'Width reflow uses the delivered observer geometry').toBe(reads);
    paintedHeight = 246;
    resized(540, 280);
    expect(animate).toHaveBeenLastCalledWith(
      [{ height: '246px', overflow: 'clip', boxSizing: 'border-box' }, { height: '306px', overflow: 'clip', boxSizing: 'border-box' }],
      { duration: 200, easing: 'ease-out' },
    );
    fixture.destroy();
  });

  it('seeds each attached portal size and animates only changes within that attachment', async () => {
    let resized: (() => void) | undefined;
    vi.stubGlobal('ResizeObserver', class {
      constructor(callback: ResizeObserverCallback) { resized = () => callback([], this); }
      observe(): void { /* initial observation is driven after attachment */ }
      unobserve(): void {}
      disconnect(): void { /* no external resource in this fake */ }
    });
    vi.stubGlobal('matchMedia', () => ({ matches: false }));
    let height = 100;
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      return new DOMRect(0, 0, 200, this.tagName === 'SECTION' ? height + 26 : height);
    });
    const fixture = TestBed.createComponent(HeightTestComponent);
    const parent = fixture.nativeElement.parentElement as HTMLElement;
    fixture.nativeElement.remove(); fixture.detectChanges(); await fixture.whenStable();
    const section = fixture.nativeElement.querySelector('section') as HTMLElement;
    const animate = vi.fn(() => ({ cancel: vi.fn(), onfinish: null }));
    Object.defineProperty(section, 'animate', { value: animate });
    parent.appendChild(fixture.nativeElement); resized?.();
    expect(animate).not.toHaveBeenCalled();
    height = 160; resized?.();
    expect(animate).toHaveBeenCalledWith(
      [{ height: '126px', overflow: 'clip', boxSizing: 'border-box' }, { height: '186px', overflow: 'clip', boxSizing: 'border-box' }],
      { duration: 200, easing: 'ease-out' },
    );
    fixture.nativeElement.remove(); resized?.();
    height = 240;
    parent.appendChild(fixture.nativeElement); resized?.();
    expect(animate).toHaveBeenCalledTimes(1);
    height = 280; resized?.();
    expect(animate).toHaveBeenLastCalledWith(
      [{ height: '266px', overflow: 'clip', boxSizing: 'border-box' }, { height: '306px', overflow: 'clip', boxSizing: 'border-box' }],
      { duration: 200, easing: 'ease-out' },
    );
    fixture.destroy();
  });

  it("includes padding and borders, continues from interrupted height, and releases the observer", async () => {
    let resized: (() => void) | undefined;
    const disconnected = vi.fn();
    vi.stubGlobal(
      "ResizeObserver",
      class implements ResizeObserver {
        constructor(callback: ResizeObserverCallback) {
          resized = () => callback([], this);
        }
        observe(): void {}
        unobserve(): void {}
        disconnect = disconnected;
      },
    );
    vi.stubGlobal("matchMedia", () => ({ matches: false }));
    let contentHeight = 100;
    let transformScale = 1;
    let displayedHeight = 126;
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(
      function (this: HTMLElement) {
        return new DOMRect(
          0,
          0,
          200,
          (this.tagName === "SECTION" ? displayedHeight : contentHeight) * transformScale,
        );
      },
    );
    const fixture = TestBed.createComponent(HeightTestComponent);
    fixture.detectChanges();
    await fixture.whenStable();
    const section: HTMLElement = fixture.nativeElement.querySelector("section");
    const cancelled = vi.fn();
    const animate = vi.fn(() => ({ cancel: cancelled, onfinish: null }));
    Object.defineProperty(section, "animate", { value: animate });

    contentHeight = 160;
    resized?.();
    expect(animate).toHaveBeenLastCalledWith(
      [
        { height: "126px", overflow: "clip", boxSizing: "border-box" },
        { height: "186px", overflow: "clip", boxSizing: "border-box" },
      ],
      { duration: 200, easing: "ease-out" },
    );

    displayedHeight = 150;
    contentHeight = 180;
    resized?.();
    expect(cancelled).toHaveBeenCalledOnce();
    expect(animate).toHaveBeenLastCalledWith(
      [
        { height: "150px", overflow: "clip", boxSizing: "border-box" },
        { height: "206px", overflow: "clip", boxSizing: "border-box" },
      ],
      { duration: 200, easing: "ease-out" },
    );

    transformScale = .42;
    Object.defineProperty(section, 'offsetHeight', { get: () => displayedHeight });
    contentHeight = 200;
    resized?.();
    expect(animate).toHaveBeenLastCalledWith(
      [{ height: '150px', overflow: 'clip', boxSizing: 'border-box' }, { height: '226px', overflow: 'clip', boxSizing: 'border-box' }],
      { duration: 200, easing: 'ease-out' },
    );

    const parent = section.parentElement!;
    section.remove();
    contentHeight = 300;
    resized?.();
    expect(animate).toHaveBeenCalledTimes(3);
    parent.appendChild(section);

    fixture.destroy();
    expect(disconnected).toHaveBeenCalledOnce();
    expect(cancelled).toHaveBeenCalledTimes(3);
    resized?.();
    expect(animate).toHaveBeenCalledTimes(3);
  });
});
