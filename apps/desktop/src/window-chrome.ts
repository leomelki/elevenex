import type { BrowserWindow, BrowserWindowConstructorOptions, NativeTheme, SystemPreferences } from 'electron';

export type WindowChromeKind = 'shell' | 'apps' | 'browser' | 'review';

interface ChromeColors {
  /** Behind the title strip, and behind the page until its first frame. */
  readonly canvas: string;
  readonly symbol: string;
  readonly inactiveSymbol: string;
}

/** Each route's title strip. The renderer keeps its strip at least as tall as
 * the controls through `env(titlebar-area-height)`. */
const STRIP_HEIGHT: Record<WindowChromeKind, number> = { shell: 34, apps: 34, browser: 48, review: 48 };

/** `--canvas`, `--ink` and `--ink-muted` from the design tokens. Main needs them
 * before any stylesheet loads; window-chrome.test.cjs checks they still match. */
export const CHROME_PALETTE: Record<'dark' | 'light', ChromeColors> = {
  dark: { canvas: '#090d12', symbol: '#e6ebf1', inactiveSymbol: '#93a0ae' },
  light: { canvas: '#e9edf1', symbol: '#0e1621', inactiveSymbol: '#556271' },
};

/** Owns the native frame of every application window. The minimize, maximize and
 * close buttons stay native: drawn ones would lose Snap Layouts, the system
 * menu, per-monitor scaling and their accessible names. */
export class WindowChrome {
  private readonly windows = new Map<BrowserWindow, { readonly kind: WindowChromeKind; active: boolean }>();

  constructor(
    private readonly theme: Pick<NativeTheme, 'shouldUseDarkColors' | 'inForcedColorsMode'>,
    private readonly system: Pick<SystemPreferences, 'getColor'>,
    private readonly platform: NodeJS.Platform = process.platform,
  ) {}

  options(kind: WindowChromeKind): BrowserWindowConstructorOptions {
    const mac = this.platform === 'darwin';
    return {
      frame: false,
      titleBarStyle: mac ? 'hiddenInset' : 'hidden',
      backgroundColor: this.colors().canvas,
      ...(mac ? { trafficLightPosition: { x: 12, y: 10 } } : { titleBarOverlay: this.overlay(kind, true) }),
    };
  }

  /** Follow focus and theme changes until the window closes. */
  attach(window: BrowserWindow, kind: WindowChromeKind): void {
    const state = { kind, active: true };
    this.windows.set(window, state);
    const activate = (active: boolean) => { state.active = active; this.paint(window); };
    window.on('focus', () => activate(true));
    window.on('blur', () => activate(false));
    window.once('closed', () => this.windows.delete(window));
  }

  themeChanged(): void {
    for (const window of this.windows.keys()) {
      if (window.isDestroyed()) continue;
      window.setBackgroundColor(this.colors().canvas);
      this.paint(window);
    }
  }

  private paint(window: BrowserWindow): void {
    const state = this.windows.get(window);
    if (!state || this.platform === 'darwin' || window.isDestroyed()) return;
    window.setTitleBarOverlay(this.overlay(state.kind, state.active));
  }

  private overlay(kind: WindowChromeKind, active: boolean) {
    const colors = this.colors();
    return {
      // Windows composites a clear overlay, so the page's own strip shows behind
      // the buttons and dims with it under a modal. Hover tints then follow the
      // app theme. Linux keeps a solid strip.
      color: this.platform === 'win32' ? `${colors.canvas.slice(0, 7)}00` : colors.canvas,
      symbolColor: active ? colors.symbol : colors.inactiveSymbol,
      height: STRIP_HEIGHT[kind],
    };
  }

  private colors(): ChromeColors {
    // A contrast theme replaces the page's colors, so token-colored symbols
    // could disappear against it.
    if (this.theme.inForcedColorsMode) {
      const symbol = this.system.getColor('window-text');
      return { canvas: this.system.getColor('window'), symbol, inactiveSymbol: symbol };
    }
    return CHROME_PALETTE[this.theme.shouldUseDarkColors ? 'dark' : 'light'];
  }
}
