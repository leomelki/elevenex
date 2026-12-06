/** Terminal font and cell geometry without loading xterm, so startup placeholders
 * can match the grid xterm will paint. */

export interface TerminalCellSize {
  readonly width: number;
  readonly height: number;
}

/** Bundled prompt glyphs take precedence; text falls back to the design system's mono face. */
export function terminalFontFamily(style: CSSStyleDeclaration): string {
  const mono = style.getPropertyValue('--font-mono').trim();
  return mono ? `"Elevenex Terminal Symbols", ${mono}` : '';
}

/** Load bundled prompt glyphs before xterm measures and caches their cell widths. */
export async function prepareTerminalFonts(): Promise<void> {
  const style = getComputedStyle(document.documentElement);
  const size = style.getPropertyValue('--text-terminal-size').trim();
  const textFamily = style.getPropertyValue('--font-mono').trim();
  try {
    await Promise.all([
      document.fonts.load(`${size} "Elevenex Terminal Symbols"`, String.fromCodePoint(0xe0a0, 0xe718, 0xf0001)),
      document.fonts.load(`${size} ${textFamily}`, 'MWmw0123'),
      document.fonts.load(`bold ${size} ${textFamily}`, 'MWmw0123'),
    ]);
  } catch {
    /* A missing font asset must not prevent shell interaction. */
  }
}

/**
 * CSS cell size xterm 6 will use for the terminal tokens at this device pixel ratio.
 * Mirrors its canvas text-metrics measurement and the device-pixel snapping shared by
 * the WebGL and DOM renderers (floored width, ceiled glyph height, floored row height);
 * the token line height alone is not the painted row height. Revisit on xterm upgrades.
 */
export function terminalCellSize(element: Element, devicePixelRatio = window.devicePixelRatio || 1): TerminalCellSize | undefined {
  const style = getComputedStyle(element);
  const fontSize = Number.parseFloat(style.getPropertyValue('--text-terminal-size'));
  const lineHeight = Number.parseFloat(style.getPropertyValue('--text-terminal-line'));
  const family = terminalFontFamily(style);
  if (!(fontSize > 0) || !(lineHeight > 0) || !family) return undefined;
  const context = document.createElement('canvas').getContext('2d');
  if (!context) return undefined;
  context.font = `${fontSize}px ${family}`;
  const metrics = context.measureText('W');
  const glyphHeight = metrics.fontBoundingBoxAscent + metrics.fontBoundingBoxDescent;
  if (!(metrics.width > 0) || !(glyphHeight > 0)) return undefined;
  const width = Math.floor(metrics.width * devicePixelRatio);
  const height = Math.floor(Math.ceil(glyphHeight * devicePixelRatio) * (lineHeight / fontSize));
  return width > 0 && height > 0 ? { width: width / devicePixelRatio, height: height / devicePixelRatio } : undefined;
}
