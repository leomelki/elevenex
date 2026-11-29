export type PreviewZoomAction = 'in' | 'out' | 'reset';

export const PREVIEW_ZOOM_LEVELS = [25, 50, 67, 80, 90, 100, 110, 125, 150, 175, 200, 250, 300, 400] as const;

// These functions are serialized into both preview frames. Keep them self-contained.
export function previewZoomShortcut(key: string, modifier: boolean, alt: boolean): PreviewZoomAction | undefined {
  if (!modifier || alt) return undefined;
  if (key === '+' || key === '=') return 'in';
  if (key === '-' || key === '_') return 'out';
  if (key === '0') return 'reset';
  return undefined;
}

export function listenForPreviewZoom(
  target: Window, shortcut: typeof previewZoomShortcut, zoom: (action: PreviewZoomAction) => void,
): void {
  target.addEventListener('keydown', event => {
    if (!event.isTrusted || event.defaultPrevented || event.isComposing) return;
    const action = shortcut(event.key, event.ctrlKey || event.metaKey, event.altKey);
    if (!action) return;
    event.preventDefault();
    event.stopPropagation();
    zoom(action);
  }, { capture: true });

  let wheelDelta = 0;
  let lastWheel = 0;
  target.addEventListener('wheel', event => {
    // Chromium delivers trackpad pinch as a wheel event with Ctrl held.
    if (!event.isTrusted || !(event.ctrlKey || event.metaKey) || event.altKey || !event.deltaY) return;
    event.preventDefault();
    if (event.timeStamp - lastWheel > 200 || Math.sign(event.deltaY) !== Math.sign(wheelDelta)) wheelDelta = 0;
    lastWheel = event.timeStamp;
    const mode = event.deltaMode;
    wheelDelta += event.deltaY * (mode === 1 ? 16 : mode === 2 ? 40 : 1);
    // Small gesture deltas accumulate, while one wheel notch takes one step.
    if (Math.abs(wheelDelta) < 40) return;
    zoom(wheelDelta < 0 ? 'in' : 'out');
    wheelDelta = 0;
  }, { capture: true, passive: false });
}
