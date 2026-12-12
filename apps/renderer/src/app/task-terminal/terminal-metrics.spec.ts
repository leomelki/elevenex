import { terminalCellSize } from './terminal-metrics';

describe('terminalCellSize', () => {
  let host: HTMLElement;
  let font = '';

  beforeEach(() => {
    host = document.createElement('div');
    host.style.setProperty('--text-terminal-size', '11.5px');
    host.style.setProperty('--text-terminal-line', '17.25px');
    host.style.setProperty('--font-mono', '"Geist Mono", monospace');
    document.body.append(host);
    // Canvas text metrics need a real font engine; supply the two members the measurement reads.
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(() => ({
      set font(value: string) { font = value; },
      measureText: () => ({ width: 6.9, fontBoundingBoxAscent: 11.2, fontBoundingBoxDescent: 3.1 }),
    }) as unknown as CanvasRenderingContext2D);
  });
  afterEach(() => { host.remove(); vi.restoreAllMocks(); });

  it('snaps to the device-pixel grid xterm paints, not the line-height token', () => {
    // Glyph box 14.3px: ceil(14.3) = 15 device px, then floor(15 * 1.5) = 22.
    expect(terminalCellSize(host, 1)).toEqual({ width: 6, height: 22 });
    // ceil(28.6) = 29, floor(29 * 1.5) = 43; floor(13.8) = 13.
    expect(terminalCellSize(host, 2)).toEqual({ width: 6.5, height: 21.5 });
    expect(font).toBe('11.5px "Elevenex Terminal Symbols", "Geist Mono", monospace');
  });

  it('declines to guess without usable terminal tokens', () => {
    host.style.setProperty('--text-terminal-size', '0px');
    expect(terminalCellSize(host, 1)).toBeUndefined();
  });
});
