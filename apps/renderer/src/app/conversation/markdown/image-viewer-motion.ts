import { measureModalOrigin, MODAL_LAUNCH_EASING, type ModalBox, type ModalLayerMotion } from '../../ui/sheet';

interface ImageSize {
  readonly width: number;
  readonly height: number;
}

export function measureImageViewport(viewport: HTMLElement): ImageSize {
  const style = getComputedStyle(viewport);
  const padding = (value: string) => parseFloat(value) || 0;
  return {
    width: Math.max(0, viewport.clientWidth - padding(style.paddingLeft) - padding(style.paddingRight)),
    height: Math.max(0, viewport.clientHeight - padding(style.paddingTop) - padding(style.paddingBottom)),
  };
}

export function fitImageScale(image: ImageSize, viewport: ImageSize): number {
  return image.width && image.height && viewport.width && viewport.height
    ? Math.min(1, viewport.width / image.width, viewport.height / image.height)
    : 1;
}

/** Flies the photo independently of the dialog, which stays at its final size. */
export class ImageViewerMotion implements ModalLayerMotion {
  private readonly backdrop: HTMLElement;
  private readonly header: HTMLElement;
  private readonly footer: HTMLElement;
  private readonly viewport: HTMLElement;
  private readonly flight: HTMLImageElement;
  private readonly reduced = typeof matchMedia === 'function' ? matchMedia('(prefers-reduced-motion: reduce)') : undefined;
  private readonly preferenceChanged = () => { if (this.reduced?.matches) this.finish(); };
  private animations: Animation[] = [];
  private restoreThumbnail?: () => void;
  private entered = false;

  constructor(private readonly layer: HTMLElement) {
    this.backdrop = layer.querySelector<HTMLElement>('.viewer-backdrop')!;
    this.header = layer.querySelector<HTMLElement>('.image-viewer > header')!;
    this.footer = layer.querySelector<HTMLElement>('.image-viewer > footer')!;
    this.viewport = layer.querySelector<HTMLElement>('.image-viewer > .viewport')!;
    this.flight = layer.querySelector<HTMLImageElement>('.flight')!;
    this.reduced?.addEventListener('change', this.preferenceChanged);
  }

  async retarget(open: boolean, from: HTMLElement | null): Promise<boolean> {
    if (this.reduced?.matches || !this.layer.animate) {
      this.entered = true;
      this.clear();
      return true;
    }

    const first = !this.entered;
    const picture = this.viewport.querySelector<HTMLButtonElement>('.picture');
    const thumbnail = from?.querySelector('img');
    const hasOrigin = thumbnail?.naturalWidth && thumbnail.naturalHeight
      && thumbnail.src === picture?.querySelector('img')?.src && thumbnailVisible(thumbnail);
    const previousFlight = !this.flight.hidden;
    const origin = hasOrigin && thumbnail ? measureModalOrigin(this.layer, thumbnail, open ? 'painted' : 'resting') : null;
    const destination = origin && thumbnail && picture ? this.fitPose(thumbnail, picture) : null;
    const painted = previousFlight ? this.flightPose() : null;
    const start = painted ?? (open ? origin : picture?.matches('.ready:not(.enlarged)') ? measureModalOrigin(this.layer, picture) : null);
    const end = open ? destination : origin;
    // When reopening a fade (from a zoomed image or a missing opener), keep its
    // painted opacity. There is no travelling photo to take over from.
    const travels = !!(thumbnail && start && end && (first || previousFlight || !open));
    const alpha = (element: HTMLElement) => first ? '0' : getComputedStyle(element).opacity;
    const backdropOpacity = alpha(this.backdrop);
    const headerOpacity = alpha(this.header);
    const footerOpacity = alpha(this.footer);
    const viewportOpacity = alpha(this.viewport);
    this.cancelAnimations();
    this.entered = true;

    const style = getComputedStyle(this.layer);
    const fullDuration = parseFloat(style.getPropertyValue(open ? '--dur-slow' : '--dur-base')) || (open ? 280 : 200);
    const remaining = painted && travels && origin && destination
      ? flightDistance(start, end) / (flightDistance(origin, destination) || 1) : 1;
    const duration = fullDuration * Math.max(.45, Math.min(1, remaining));
    const easing = style.getPropertyValue(open ? '--ease-out' : '--ease-in').trim() || (open ? 'ease-out' : 'ease-in');
    const options: KeyframeAnimationOptions = { duration, easing, fill: 'both' };
    const next = open ? '1' : '0';
    const fade = (element: HTMLElement, opacity: string, endOpacity = next) =>
      element.animate([{ opacity }, { opacity: endOpacity }], options);
    const animations = [
      fade(this.backdrop, backdropOpacity),
      fade(this.header, headerOpacity),
      fade(this.footer, footerOpacity),
    ];
    if (travels) {
      this.flight.hidden = false;
      this.flight.src = thumbnail.src;
      this.flight.style.width = `${end.width}px`;
      this.flight.style.height = `${end.height}px`;
      if (!this.restoreThumbnail) {
        const visibility = thumbnail.style.visibility;
        thumbnail.style.visibility = 'hidden';
        this.restoreThumbnail = () => { thumbnail.style.visibility = visibility; };
      }
      animations.push(fade(this.viewport, '0', '0'), this.flight.animate([
        flightFrame(start, end.width), flightFrame(end, end.width),
      ], { ...options, easing: MODAL_LAUNCH_EASING }));
    } else {
      animations.push(fade(this.viewport, viewportOpacity));
      if (previousFlight) animations.push(this.flight.animate([{ opacity: 1 }, { opacity: 0 }], options));
    }
    this.animations = animations;
    try { await Promise.all(animations.map(animation => animation.finished)); }
    catch { return false; }
    if (this.animations !== animations) return false;
    if (open) this.clear();
    return true;
  }

  finish(): void {
    for (const animation of this.animations) animation.finish();
  }

  dispose(): void {
    this.reduced?.removeEventListener('change', this.preferenceChanged);
    this.clear();
  }

  private fitPose(image: HTMLImageElement, picture: HTMLElement): ModalBox | null {
    const size = measureImageViewport(this.viewport);
    if (!size.width || !size.height) return null;
    const scale = fitImageScale({ width: image.naturalWidth, height: image.naturalHeight }, size);
    const stage = measureModalOrigin(this.layer, this.viewport);
    const width = image.naturalWidth * scale;
    const height = image.naturalHeight * scale;
    return {
      left: stage.left + (stage.width - width) / 2,
      top: stage.top + (stage.height - height) / 2,
      width,
      height,
      radius: (parseFloat(getComputedStyle(picture).borderTopLeftRadius) || 0) * scale,
    };
  }

  private flightPose(): ModalBox {
    const box = measureModalOrigin(this.layer, this.flight);
    return { ...box, radius: box.radius * (box.width / parseFloat(this.flight.style.width)) };
  }

  private cancelAnimations(): void {
    const animations = this.animations;
    this.animations = [];
    for (const animation of animations) animation.cancel();
  }

  private clear(): void {
    this.cancelAnimations();
    this.flight.hidden = true;
    this.flight.removeAttribute('src');
    this.restoreThumbnail?.();
    this.restoreThumbnail = undefined;
  }
}

function flightFrame(box: ModalBox, baseWidth: number): Keyframe {
  const scale = box.width / baseWidth;
  return {
    transform: `translate(${box.left}px, ${box.top}px) scale(${scale})`,
    borderRadius: `${box.radius / scale}px`,
  };
}

function flightDistance(from: ModalBox, to: ModalBox): number {
  return Math.hypot(to.left - from.left, to.top - from.top, to.width - from.width);
}

/** Fully clipped or partially scrolled thumbnails have no reliable shared pose. */
function thumbnailVisible(image: HTMLImageElement): boolean {
  const box = image.getBoundingClientRect();
  if (!box.width || !box.height || box.top < 0 || box.left < 0
    || box.bottom > document.documentElement.clientHeight || box.right > document.documentElement.clientWidth) return false;
  for (let ancestor = image.parentElement; ancestor; ancestor = ancestor.parentElement) {
    const style = getComputedStyle(ancestor);
    if (style.overflowX === 'visible' && style.overflowY === 'visible') continue;
    const bounds = ancestor.getBoundingClientRect();
    // Allow subpixel bounds from an ancestor's composited transform.
    if ((style.overflowX !== 'visible' && (box.left < bounds.left - 1 || box.right > bounds.right + 1))
      || (style.overflowY !== 'visible' && (box.top < bounds.top - 1 || box.bottom > bounds.bottom + 1))) return false;
  }
  return true;
}
