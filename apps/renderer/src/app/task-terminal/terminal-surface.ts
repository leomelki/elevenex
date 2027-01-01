import type { TerminalStyleLease } from "./terminal-style-nonce";
import type { TaskTerminalSize } from "@elevenex/shared";
import { type IMarker, Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { Unicode11Addon } from '@xterm/addon-unicode11';
import { findTerminalMatches } from "./terminal-search";
import { TerminalCellRenderer } from "./terminal-cell-renderer";
import { TerminalLocalEcho } from './terminal-local-echo';
import { enableTerminalAccessibility } from './terminal-accessibility';
import { terminalFontFamily } from './terminal-metrics';

export { prepareTerminalFonts } from './terminal-metrics';

/**
 * What a terminal looks like: xterm.js, its element and its theme. The engine
 * answers the questions that programs ask a terminal, and decides on the size:
 * a view only says what would fit.
 */
export class TerminalSurface {
  readonly terminal: Terminal;
  readonly localEcho: TerminalLocalEcho;
  private readonly fitAddon = new FitAddon();
  private readonly disposers: { dispose(): void }[] = [];
  private observer?: ResizeObserver;
  private themeObserver?: MutationObserver;
  private resizeFrame?: number;
  private mounted = false;
  private styleLease?: TerminalStyleLease;
  private cellRenderer?: TerminalCellRenderer;
  private disposed = false;
  private readonly writes = new Set<() => void>();
  /** Its program has ended, so the last screen may be arranged to fit. */
  private ended = false;
  private searchPosition = -1;
  private query = "";
  private commandMarkers: IMarker[] = [];
  private navigationMarker?: IMarker;
  private navigationViewport?: number;
  /** What is on screen: the output of which program, up to which byte. */
  at = 0;
  generation: string | null = null;
  constructor(
    input: (data: string) => boolean | void,
    private readonly fits: (size: TaskTerminalSize) => void,
    private readonly retainStyles: () => TerminalStyleLease,
    private readonly options: {
      readonly binary?: (data: string) => void;
      readonly focused?: () => void;
      readonly renderer?: 'webgl' | 'dom';
    } = {},
  ) {
    this.terminal = new Terminal({
      scrollback: 2000,
      cursorBlink: false,
      cursorInactiveStyle: "outline",
      convertEol: false,
      // Unicode providers are an official, version-pinned xterm addon API.
      allowProposedApi: true,
      disableStdin: true,
      logLevel: "off",
      // The DOM renderer ignores this; the WebGL addon draws shapes to cell edges.
      customGlyphs: true,
      // Output cannot navigate or read/write the clipboard. Browser opening is a separate typed intent.
      linkHandler: { activate: () => {} },
    });
    this.terminal.loadAddon(this.fitAddon);
    this.terminal.loadAddon(new Unicode11Addon());
    this.terminal.unicode.activeVersion = '11';
    this.localEcho = new TerminalLocalEcho(this.terminal);
    this.disposers.push(
      this.terminal.onData(data => {
        this.navigationMarker = undefined;
        if (input(data) !== false) this.localEcho.input(data);
      }),
      this.terminal.onBinary(data => { this.localEcho.suspend(); this.options.binary?.(data); }),
      this.terminal.onScroll(viewport => {
        if (viewport !== this.terminal.buffer.active.baseY) this.localEcho.suspend();
        if (viewport !== this.navigationViewport) this.navigationMarker = undefined;
      }),
      this.terminal.onResize(() => this.localEcho.suspend()),
      this.terminal.parser.registerOscHandler(52, () => true),
    );
    // The engine answers, also when nobody looks. An answer from here would be
    // a second one, and could give away a cursor that is only predicted.
    for (const id of [
      { final: 'n' }, { prefix: '?', final: 'n' }, { final: 'c' },
      { prefix: '>', final: 'c' }, { prefix: '=', final: 'c' },
      { intermediates: '$', final: 'p' }, { prefix: '?', intermediates: '$', final: 'p' },
      { final: 't' },
    ]) this.disposers.push(this.terminal.parser.registerCsiHandler(id, () => true));
    this.disposers.push(this.terminal.parser.registerDcsHandler({ intermediates: '$', final: 'q' }, () => true));
    // Colours may be set but not asked for: nobody waits for the answer any
    // more, and it would arrive as something typed.
    for (const id of [4, 10, 11, 12]) {
      this.disposers.push(this.terminal.parser.registerOscHandler(id, data => data.split(';').includes('?')));
    }
    this.terminal.attachCustomKeyEventHandler((event) => {
      if (event.type === 'keydown' && (event.metaKey || event.ctrlKey) && !event.shiftKey && !event.altKey &&
          (event.key === 'ArrowUp' || event.key === 'ArrowDown') && this.navigateCommand(event.key === 'ArrowUp')) {
        event.preventDefault();
        return false;
      }
      if (
        (event.metaKey || event.ctrlKey) &&
        ["t", "f"].includes(event.key.toLowerCase())
      )
        return false;
      // Let the browser copy the actual user selection; Ctrl-C without a selection interrupts the process.
      if (
        (event.metaKey || event.ctrlKey) &&
        event.key.toLowerCase() === "c" &&
        this.terminal.hasSelection()
      )
        return false;
      return true;
    });
  }
  attach(container: HTMLElement): void {
    if (this.disposed) return;
    if (!this.mounted) {
      const lease = this.retainStyles();
      try {
        lease.open(() => this.terminal.open(container));
        this.disposers.push(enableTerminalAccessibility(this.terminal, container.ownerDocument));
        this.styleLease = lease;
        const element = this.terminal.element;
        const blur = () => this.localEcho.suspend();
        element?.addEventListener('focusout', blur);
        const focused = () => this.options.focused?.();
        element?.addEventListener('focusin', focused);
        this.disposers.push({ dispose: () => element?.removeEventListener('focusout', blur) });
        this.disposers.push({ dispose: () => element?.removeEventListener('focusin', focused) });
        // open() already installed xterm's DOM renderer under the style lease.
        if (this.options.renderer !== 'dom') this.cellRenderer = new TerminalCellRenderer(this.terminal, lease);
        this.mounted = true;
      } catch (error) {
        lease.release();
        throw error;
      }
    } else if (this.terminal.element) container.append(this.terminal.element);
    this.detachObservers();
    this.applyTheme();
    this.cellRenderer?.attach();
    this.themeObserver = new MutationObserver(() => this.applyTheme());
    this.themeObserver.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["data-theme"],
    });
    this.observer = new ResizeObserver(() => this.fit());
    this.observer.observe(container);
    this.fit();
  }
  detach(): void {
    this.localEcho.suspend();
    this.terminal.options.disableStdin = true;
    this.detachObservers();
    this.cellRenderer?.detach();
    this.terminal.element?.remove();
  }
  setEnabled(enabled: boolean): void {
    if (!enabled) this.localEcho.suspend();
    this.terminal.options.disableStdin = !enabled;
  }
  focus(): void {
    this.terminal.focus();
  }
  setEnded(ended: boolean): void {
    if (this.ended === ended) return;
    this.ended = ended;
    this.fit();
  }
  fit(): void {
    if (this.resizeFrame !== undefined) return;
    this.resizeFrame = requestAnimationFrame(() => {
      this.resizeFrame = undefined;
      if (this.disposed || !this.terminal.element?.isConnected || !this.terminal.element.offsetWidth) return;
      const room = this.fitAddon.proposeDimensions();
      if (!room) return;
      const size = { cols: Math.max(2, Math.min(500, room.cols)), rows: Math.max(1, Math.min(300, room.rows)) };
      if (this.ended) void this.arrange(size);
      else this.fits(size);
    });
  }
  private async arrange({ cols, rows }: TaskTerminalSize): Promise<void> {
    if (this.terminal.cols === cols && this.terminal.rows === rows) return;
    // What was predicted has to be gone before lines are wrapped anew.
    this.localEcho.suspend();
    await this.write(new Uint8Array());
    if (!this.disposed) this.terminal.resize(cols, rows);
  }
  /** Draw output that was printed at `size` and follows what is on screen. */
  async draw(data: Uint8Array, size: TaskTerminalSize, commands: readonly (readonly [id: number, at: number])[] = []): Promise<void> {
    if (this.disposed) return;
    await this.arrange(size);
    let written = 0;
    for (const [, start] of commands) {
      const end = start - this.at;
      if (end <= written || end > data.length) continue;
      await this.write(data.subarray(written, end));
      if (this.disposed) return;
      const marker = this.terminal.registerMarker();
      if (marker) this.commandMarkers.push(marker);
      written = end;
    }
    // Also when there is nothing new: what is on screen has to be real when this returns.
    await this.write(data.subarray(written));
    this.commandMarkers = this.commandMarkers.filter(marker => !marker.isDisposed);
    while (this.commandMarkers.length > 200) this.commandMarkers.shift()!.dispose();
  }
  private async write(data: Uint8Array): Promise<void> {
    if (this.disposed) return;
    const predicted = this.localEcho.beforeOutput();
    if (predicted) this.terminal.write(predicted);
    await new Promise<void>(resolve => {
      const complete = () => { this.writes.delete(complete); resolve(); };
      this.writes.add(complete);
      this.terminal.write(data, complete);
    });
  }
  /** To the start of another command's output, as the shell reported it. */
  navigateCommand(backwards: boolean): boolean {
    const markers = this.commandMarkers.filter(marker => !marker.isDisposed);
    if (!markers.length || this.terminal.buffer.active.type !== 'normal') return false;
    const buffer = this.terminal.buffer.active;
    const anchor = this.navigationMarker && !this.navigationMarker.isDisposed ? this.navigationMarker.line :
      buffer.viewportY === buffer.baseY ? buffer.baseY + buffer.cursorY + 1 : buffer.viewportY;
    const marker = backwards ? [...markers].reverse().find(item => item.line < anchor) : markers.find(item => item.line > anchor);
    if (marker) {
      this.navigationViewport = Math.min(marker.line, buffer.baseY);
      this.navigationMarker = marker;
      this.terminal.scrollToLine(marker.line);
    }
    return true;
  }
  private clearMarkers(): void {
    for (const marker of this.commandMarkers) marker.dispose();
    this.commandMarkers = [];
    this.navigationMarker = undefined;
    this.navigationViewport = undefined;
  }
  reset(): void {
    this.localEcho.reset();
    this.clearMarkers();
    // Queue RIS behind any in-flight drawing; a synchronous reset would allow
    // already queued speculative writes to paint into the replacement buffer.
    this.terminal.write('\x1bc');
    this.at = 0;
    this.searchPosition = -1;
  }
  search(
    query: string,
    backwards = false,
  ): { matches: number; current: number } {
    const buffer = this.terminal.buffer.active;
    const needle = query.toLocaleLowerCase();
    if (!needle) {
      this.terminal.clearSelection();
      this.query = "";
      this.searchPosition = -1;
      return { matches: 0, current: 0 };
    }
    const matches = findTerminalMatches(buffer, needle, this.terminal.cols);
    this.searchPosition =
      query !== this.query
        ? backwards
          ? matches.length - 1
          : 0
        : (this.searchPosition + (backwards ? -1 : 1) + matches.length) %
          Math.max(1, matches.length);
    this.query = query;
    const hit = matches[this.searchPosition];
    if (hit) {
      this.terminal.select(hit.col, hit.row, hit.length);
      this.terminal.scrollToLine(hit.row);
    } else this.terminal.clearSelection();
    return {
      matches: matches.length,
      current: hit ? this.searchPosition + 1 : 0,
    };
  }
  private applyTheme(): void {
    if (!this.terminal.element) return;
    const style = getComputedStyle(this.terminal.element),
      token = (name: string) => style.getPropertyValue("--" + name).trim();
    const fontSize = Number.parseFloat(token("text-terminal-size"));
    const lineHeight = Number.parseFloat(token("text-terminal-line"));
    const fontFamily = terminalFontFamily(style);
    if (fontFamily) this.terminal.options.fontFamily = fontFamily;
    if (Number.isFinite(fontSize) && fontSize > 0) {
      this.terminal.options.fontSize = fontSize;
      if (Number.isFinite(lineHeight) && lineHeight > 0)
        this.terminal.options.lineHeight = lineHeight / fontSize;
    }
    this.terminal.options.theme = {
      background: token("surface-sunken"),
      foreground: token("ink"),
      cursor: token("accent"),
      cursorAccent: token("surface-sunken"),
      selectionBackground: token("accent-soft"),
      selectionForeground: token("ink"),
      black: token("surface-sunken"),
      red: token("danger"),
      green: token("diff-add"),
      yellow: token("attention"),
      blue: token("code-function"),
      magenta: token("code-keyword"),
      cyan: token("accent"),
      white: token("ink"),
      brightBlack: token("ink-muted"),
      brightRed: token("danger"),
      brightGreen: token("diff-add"),
      brightYellow: token("attention"),
      brightBlue: token("code-function"),
      brightMagenta: token("code-keyword"),
      brightCyan: token("accent"),
      brightWhite: token("ink"),
    };
  }
  private detachObservers(): void {
    this.observer?.disconnect();
    this.themeObserver?.disconnect();
    if (this.resizeFrame !== undefined) cancelAnimationFrame(this.resizeFrame);
    this.resizeFrame = undefined;
  }
  dispose(): void {
    this.localEcho.dispose();
    this.disposed = true;
    this.clearMarkers();
    this.detachObservers();
    for (const complete of this.writes) complete();
    for (const disposer of this.disposers) disposer.dispose();
    try {
      this.cellRenderer?.detach();
      this.terminal.dispose();
    } finally {
      this.styleLease?.release();
      this.styleLease = undefined;
    }
  }
}

/** Initial fit uses the same local font/tokens as xterm. Actual FitAddon
 * measurement follows attachment; no guessed fixed character size is persisted. */
export function initialTerminalSize(host: HTMLElement): TaskTerminalSize | undefined {
  const style = getComputedStyle(host), parent = host.parentElement;
  const width = host.clientWidth || parent?.clientWidth || 0, height = host.clientHeight || parent?.clientHeight || 0;
  const fontSize = Number.parseFloat(style.getPropertyValue('--text-terminal-size'));
  const lineHeight = Number.parseFloat(style.getPropertyValue('--text-terminal-line'));
  if (!width || !height || !fontSize || !lineHeight) return undefined;
  const context = document.createElement('canvas').getContext('2d');
  if (!context) return undefined;
  context.font = `${fontSize}px ${style.getPropertyValue('--font-mono')}`;
  const cellWidth = context.measureText('W').width;
  if (!cellWidth) return undefined;
  const horizontal = Number.parseFloat(style.paddingLeft) + Number.parseFloat(style.paddingRight);
  const vertical = Number.parseFloat(style.paddingTop) + Number.parseFloat(style.paddingBottom);
  return { cols: Math.max(2, Math.min(500, Math.floor((width - horizontal) / cellWidth))),
    rows: Math.max(1, Math.min(300, Math.floor((height - vertical) / lineHeight))) };
}
