import { Component, signal } from "@angular/core";
import { TestBed } from "@angular/core/testing";
import { afterEach, describe, expect, it, vi } from "vitest";
import { EaseSwapComponent } from "./ease-swap.component";
import { TickerComponent } from '../feedback/ticker.component';

@Component({
  imports: [EaseSwapComponent],
  template: `<button><ex-ease-swap [value]="label()" /></button>`,
})
class ActionHost {
  readonly label = signal("Next");
}

@Component({
  imports: [EaseSwapComponent, TickerComponent],
  template: `<button><ex-ease-swap [value]="count() ? 'older' : 'fewer'" [content]="count()" [contentTemplate]="label" /></button>
    <ng-template #label let-count>@if (count) { <ex-ticker [value]="count" /> older } @else { Show fewer }</ng-template>`,
})
class CountActionHost {
  readonly count = signal(9);
}

function observeLabelWidths() {
  let observed: Element | undefined;
  let deliver: (width: number) => void = () => { throw new Error('No observed label'); };
  const disconnect = vi.fn(() => { observed = undefined; });
  vi.stubGlobal('ResizeObserver', class implements ResizeObserver {
    constructor(callback: ResizeObserverCallback) {
      deliver = width => {
        if (!observed) throw new Error('No observed label');
        callback([{
          target: observed, contentRect: new DOMRect(0, 0, width, 18),
          borderBoxSize: [{ inlineSize: width, blockSize: 18 }],
          contentBoxSize: [], devicePixelContentBoxSize: [],
        }], this);
      };
    }
    observe(target: Element): void { observed = target; }
    unobserve(target: Element): void { if (observed === target) observed = undefined; }
    disconnect = disconnect;
  });
  return { deliver: (width: number) => deliver(width), observed: () => observed, disconnect };
}

describe("inline action swaps", () => {
  const animateDescriptor = Object.getOwnPropertyDescriptor(
    HTMLElement.prototype,
    "animate",
  );
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    if (animateDescriptor)
      Object.defineProperty(
        HTMLElement.prototype,
        "animate",
        animateDescriptor,
      );
    else Reflect.deleteProperty(HTMLElement.prototype, "animate");
  });
  it("renders and updates when media queries are unavailable", async () => {
    vi.stubGlobal("matchMedia", undefined);
    const fixture = TestBed.createComponent(ActionHost);
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.componentInstance.label.set("Create task");
    fixture.detectChanges();
    await fixture.whenStable();
    expect(fixture.nativeElement.textContent).toBe("Create task");
    fixture.destroy();
  });
  it('updates rich content in place within a phase and swaps both ways without replacing the action', async () => {
    vi.stubGlobal('matchMedia', () => ({ matches: true, addEventListener() {}, removeEventListener() {} }));
    const fixture = TestBed.createComponent(CountActionHost);
    fixture.detectChanges(); await fixture.whenStable();
    const button = fixture.nativeElement.querySelector('button');
    const counter = button.querySelector('ex-ticker');
    fixture.componentInstance.count.set(4);
    fixture.detectChanges(); await fixture.whenStable();
    expect(button.querySelector('ex-ticker')).toBe(counter);
    expect(button.textContent.trim()).toBe('4 older');
    fixture.componentInstance.count.set(0);
    fixture.detectChanges(); await fixture.whenStable();
    expect(button.textContent.trim()).toBe('Show fewer');
    fixture.componentInstance.count.set(9);
    fixture.detectChanges(); await fixture.whenStable();
    expect(button.textContent.trim()).toBe('9 older');
    expect(fixture.nativeElement.querySelector('button')).toBe(button);
    fixture.destroy();
  });
  it('keeps the first attached portal label at natural width', async () => {
    const observer = observeLabelWidths();
    vi.stubGlobal('matchMedia', undefined);
    const fixture = TestBed.createComponent(ActionHost);
    const parent = fixture.nativeElement.parentElement as HTMLElement;
    fixture.nativeElement.remove(); fixture.detectChanges(); await fixture.whenStable();
    const host = fixture.nativeElement.querySelector('ex-ease-swap') as HTMLElement;
    const animate = vi.fn(() => ({ cancel: vi.fn(), onfinish: null }));
    Object.defineProperty(host, 'animate', { value: animate });
    observer.deliver(0);
    parent.appendChild(fixture.nativeElement); observer.deliver(40);
    expect(animate).not.toHaveBeenCalled();
    fixture.componentInstance.label.set('Create task'); fixture.detectChanges(); await fixture.whenStable(); observer.deliver(110);
    expect(animate).toHaveBeenCalledWith([{ width: '40px' }, { width: '110px' }], expect.anything());
    fixture.destroy();
  });
  it("keeps the native action mounted, retargets the painted width and settles reduced motion", async () => {
    let reduced: () => void = () => undefined;
    const observer = observeLabelWidths(), removed = vi.fn();
    const media = {
      matches: false,
      addEventListener: (_event: string, callback: () => void) => {
        reduced = callback;
      },
      removeEventListener: removed,
    };
    vi.stubGlobal("matchMedia", () => media);
    let paintedWidth = 40;
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(
      function (this: HTMLElement) {
        return new DOMRect(
          0,
          0,
          this.tagName === "EX-EASE-SWAP"
            ? paintedWidth * .42
            : (this.textContent?.length ?? 0) * 10 * .42,
          18,
        );
      },
    );
    const readStyle = getComputedStyle;
    vi.stubGlobal('getComputedStyle', (element: Element) => {
      const style = readStyle(element);
      if (element instanceof HTMLElement) Object.defineProperty(style, 'width', { value: `${element.tagName === 'EX-EASE-SWAP' ? paintedWidth : (element.textContent?.length ?? 0) * 10}px` });
      return style;
    });
    const animations: {
      cancel: ReturnType<typeof vi.fn>;
      onfinish: (() => void) | null;
      oncancel: (() => void) | null;
    }[] = [];
    const animate = vi.fn((frames: Keyframe[]) => {
      expect(frames.length).toBeGreaterThan(0);
      const animation = { cancel: vi.fn(), onfinish: null, oncancel: null };
      animations.push(animation);
      return animation;
    });
    Object.defineProperty(HTMLElement.prototype, "animate", {
      configurable: true,
      value: animate,
    });
    const fixture = TestBed.createComponent(ActionHost);
    fixture.detectChanges();
    await fixture.whenStable();
    const button = fixture.nativeElement.querySelector(
      "button",
    ) as HTMLButtonElement;
    expect(observer.observed(), 'Measure the label without observing every animated frame of its host').toBe(button.querySelector('ex-ease-swap span'));
    observer.deliver(40);
    expect(animate).not.toHaveBeenCalled();
    fixture.componentInstance.label.set("Create task");
    fixture.detectChanges();
    await fixture.whenStable();
    expect(observer.observed()?.textContent?.trim()).toBe('Create task');
    observer.deliver(110);
    expect(fixture.nativeElement.querySelector("button")).toBe(button);
    const widthCalls = () =>
      animate.mock.calls.filter(
        (call) => !!call[0][0] && "width" in call[0][0],
      );
    expect(widthCalls().at(-1)?.[0]).toEqual([
      { width: "40px" },
      { width: "110px" },
    ]);
    paintedWidth = 72;
    fixture.componentInstance.label.set("Next");
    fixture.detectChanges();
    await fixture.whenStable();
    observer.deliver(40);
    expect(widthCalls().at(-1)?.[0]).toEqual([
      { width: "72px" },
      { width: "40px" },
    ]);
    media.matches = true;
    reduced();
    expect(
      animations.every((animation) => animation.cancel.mock.calls.length > 0),
    ).toBe(true);
    fixture.destroy();
    expect(observer.observed()).toBeUndefined();
    expect(removed).toHaveBeenCalledWith("change", expect.any(Function));
  });
});
