import { TerminalSurface } from './terminal-surface';

// xterm installs media listeners at import time. The test runner's partial
// matchMedia shim lacks these methods; establish them before static imports.
vi.hoisted(() => vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} })));
afterAll(() => vi.unstubAllGlobals());

const bytes = (text: string) => new TextEncoder().encode(text);
const screen = { cols: 80, rows: 24 };
const line = (surface: TerminalSurface, row = 0) => surface.terminal.buffer.active.getLine(row)?.translateToString(true);

// Real ANSI parsing and buffer reflow; only container measurement needs a browser.
describe('Terminal output geometry', () => {
  function setup() {
    const fits = vi.fn();
    const surface = new TerminalSurface(() => {}, fits, () => {
      throw new Error('These buffer tests must not mount a DOM renderer');
    });
    return { surface, fits };
  }

  it('draws every piece of output at the size it was printed at', async () => {
    const { surface, fits } = setup();
    try {
      surface.terminal.resize(32, 8);
      // zsh PROMPT_SP clears a partial line with a full row of spaces, then CR.
      // Parsing this at 32 columns would leave two blank rows above READY>.
      const startup = '\x1b[7m%\x1b[0m' + ' '.repeat(79) + '\r \r\r\x1b[JREADY> ';
      await surface.draw(bytes(startup), screen);
      expect(surface.terminal.buffer.active.cursorY).toBe(0);
      expect(line(surface)).toBe('READY> ');
      // The next piece was printed after the program heard of the new size.
      await surface.draw(bytes('\r\x1b[2KREADY> '), { cols: 32, rows: 8 });
      expect([surface.terminal.cols, surface.terminal.rows]).toEqual([32, 8]);
      expect(surface.terminal.buffer.active.cursorY).toBe(0);
      await surface.draw(new Uint8Array(), { cols: 40, rows: 10 });
      expect([surface.terminal.cols, surface.terminal.rows]).toEqual([40, 10]);
      expect(fits, 'only the room on screen is reported').not.toHaveBeenCalled();
    } finally { surface.dispose(); }
  });

  it('shows characters whose bytes arrive in two pieces', async () => {
    const { surface } = setup();
    try {
      const text = bytes('é日👩');
      for (const [start, end] of [[0, 1], [1, 4], [4, 7], [7, text.length]] as const) await surface.draw(text.subarray(start, end), screen);
      expect(line(surface)).toBe('é日👩');
    } finally { surface.dispose(); }
  });
});

describe('Command navigation', () => {
  it('uses trusted boundaries through replay and reset', async () => {
    const surface = new TerminalSurface(() => {}, () => {}, () => { throw new Error('No DOM'); });
    vi.spyOn(surface, 'fit').mockImplementation(() => {});
    try {
      const scroll = vi.spyOn(surface.terminal, 'scrollToLine');
      const first = 'first> command\r\n', second = 'result\r\nsecond> command\r\n';
      surface.at = 100;
      await surface.draw(bytes(first + second + 'done\r\n'), screen, [[1, 100 + first.length], [2, 100 + first.length + second.length]]);
      expect(surface.navigateCommand(true)).toBe(true);
      expect(scroll).toHaveBeenLastCalledWith(3);
      surface.navigateCommand(true);
      expect(scroll).toHaveBeenLastCalledWith(1);
      surface.navigateCommand(false);
      expect(scroll).toHaveBeenLastCalledWith(3);
      surface.reset();
      expect(surface.navigateCommand(true)).toBe(false);
      await surface.draw(bytes('\x1b]133;C;aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa\x07'), screen);
      expect(surface.navigateCommand(true)).toBe(false);
    } finally { surface.dispose(); }
  });
});

describe('Terminal accessibility selection', () => {
  it.each([undefined, 'dom'] as const)('keeps selection scoped to accessible rows after reopening (renderer %s)', async renderer => {
    const context = vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
    const resizeObserver = globalThis.ResizeObserver;
    vi.stubGlobal('ResizeObserver', class {
      observe() {}
      disconnect() {}
    });
    const surface = new TerminalSurface(() => {}, () => {}, () => ({
      open: operation => operation(),
      release: () => {},
    }), { renderer });
    vi.spyOn(surface, 'fit').mockImplementation(() => {});
    const before = document.createTextNode('Before the panel');
    const after = document.createTextNode('After the panel');
    const page = document.createElement('div');
    const host = document.createElement('div');
    page.append(before, host, after);
    document.body.append(page);
    const selection = document.getSelection()!;
    const notifySelection = () => document.dispatchEvent(new Event('selectionchange'));
    try {
      surface.attach(host);
      await surface.draw(bytes('terminal output'), screen);
      const firstRow = surface.terminal.element!.querySelector('.xterm-accessibility-tree [role="listitem"]')!;
      // xterm throttles accessibility rows to one refresh per second. Allow
      // that refresh plus a render frame before testing the DOM selection.
      await vi.waitFor(() => expect(firstRow.textContent).toContain('terminal output'), { timeout: 3000 });
      surface.detach();

      selection.setBaseAndExtent(before, 0, after, after.length);
      surface.attach(host);
      notifySelection();
      expect(context.mock.calls.some(([kind]) => kind.startsWith('webgl'))).toBe(renderer === undefined);
      expect(surface.terminal.getSelection()).toBe('');
      expect(selection.anchorNode).toBe(before);
      expect(selection.focusNode).toBe(after);

      selection.setBaseAndExtent(firstRow.firstChild!, 0, firstRow.firstChild!, 8);
      notifySelection();
      expect(surface.terminal.getSelection()).toBe('terminal');

      selection.setBaseAndExtent(after, after.length, before, 0);
      notifySelection();
      expect(surface.terminal.getSelection()).toBe('terminal');
    } finally {
      selection.removeAllRanges();
      surface.dispose();
      page.remove();
      vi.restoreAllMocks();
      vi.stubGlobal('ResizeObserver', resizeObserver);
    }
  });
});

describe('Terminal color query ownership', () => {
  beforeEach(() => vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null));
  afterEach(() => vi.restoreAllMocks());

  function setup() {
    const input = vi.fn();
    const surface = new TerminalSurface(input, () => {}, () => { throw new Error('No style adapter needed'); });
    vi.spyOn(surface, 'fit').mockImplementation(() => {});
    // Color replies require a mounted xterm theme service, unlike CPR/DA.
    const host = document.createElement('div');
    document.body.append(host);
    surface.terminal.open(host);
    surface.setEnabled(true);
    return { surface, input, dispose: () => { surface.dispose(); host.remove(); } };
  }

  it('leaves the OSC 11 / CPR probe to the engine without sending a late color reply as keyboard input', async () => {
    const { surface, input, dispose } = setup();
    try {
      // termenv (used by gh) stops waiting for color when the server's CPR
      // arrives. The view may receive this output after gh starts its prompt.
      await surface.draw(bytes('\x1b]11;?\x1b\\\x1b[6n'), screen);
      expect(input).not.toHaveBeenCalled();
      surface.terminal.input('\x1b[B', true);
      surface.terminal.input('\r', true);
      expect(input.mock.calls).toEqual([['\x1b[B'], ['\r']]);
    } finally { dispose(); }
  });

  it('suppresses palette, foreground, background and cursor queries across chunks and terminators', async () => {
    const { surface, input, dispose } = setup();
    try {
      for (const query of ['4;0;?;255;?', '10;?', '11;?', '12;?', '10;?;?;?']) {
        for (const end of ['\x07', '\x1b\\']) {
          const data = `\x1b]${query}${end}`;
          for (const char of data) await surface.draw(bytes(char), screen);
        }
      }
      expect(input).not.toHaveBeenCalled();
    } finally { dispose(); }
  });

  it('lets programs set colors', async () => {
    const { surface, input, dispose } = setup();
    const setBackground = vi.fn(() => false);
    try {
      surface.terminal.parser.registerOscHandler(11, setBackground);
      await surface.draw(bytes('\x1b]11;#123456\x07'), screen);
      expect(setBackground).toHaveBeenCalledWith('#123456');
      expect(input).not.toHaveBeenCalled();
    } finally { dispose(); }
  });
});
