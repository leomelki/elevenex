// Plays terminal sessions in the app's own xterm.js and describes the result
// in the words of `describe` in src/vt/tests.rs.
const { createRequire } = require('node:module');
const { readFileSync } = require('node:fs');
const load = createRequire(process.argv[2]);
// The browser build runs without a DOM as long as it is never opened.
globalThis.self ??= globalThis;
globalThis.window ??= globalThis;
const { Terminal } = load('@xterm/xterm');
const { Unicode11Addon } = load('@xterm/addon-unicode11');

const colour = (value) => {
  const mode = value & 0x3000000;
  if (mode === 0) return 0;
  return mode === 0x3000000 ? 0x2000000 | (value & 0xffffff) : 0x1000000 | (value & 0xff);
};
function flags(cell) {
  const underline = cell.fg & 0x10000000 ? (cell.bg & 0x10000000 ? (cell.extended._ext & 0x1c000000) >> 26 || 1 : 1) : 0;
  return (cell.isBold() ? 1 : 0) | (cell.isDim() ? 2 : 0) | (cell.isItalic() ? 4 : 0) |
    (cell.isBlink() ? 8 : 0) | (cell.isInverse() ? 16 : 0) | (cell.isInvisible() ? 32 : 0) |
    (cell.isStrikethrough() ? 64 : 0) | (cell.isOverline() ? 128 : 0) | (underline << 8);
}
const hex = (value) => value.toString(16);
function style(core, cell, withExtra = true) {
  const extended = withExtra && cell.bg & 0x10000000 ? cell.extended : undefined;
  const lined = extended && flags(cell) >> 8 && (extended.underlineColor & 0x3ffffff) !== 0x3ffffff;
  const line = lined ? colour(extended.underlineColor) : 0;
  const parts = [colour(cell.fg), colour(cell.bg), flags(cell), line];
  const address = extended?.urlId ? 'link' : '';
  return parts.some(Boolean) || address ? `<${parts.map(hex).join(' ')} ${address}>` : '';
}
function row(core, line) {
  let text = '';
  const cell = new (core._bufferService.buffer.getNullCell().constructor)();
  for (let x = 0; x < line.length; x++) {
    line.loadCell(x, cell);
    const chars = cell.getChars();
    // The right half of a wide character; alone, it is as good as empty.
    if (!chars && cell.getWidth() === 0 && x > 0 && line.getWidth(x - 1) === 2) continue;
    if (!chars) { const bg = colour(cell.bg); text += '_' + (bg ? `<0 ${hex(bg)} 0 0 >` : ''); }
    else text += chars + style(core, cell);
  }
  return text.replace(/_+$/, '');
}
function describe(terminal) {
  const core = terminal._core, set = core._bufferService.buffers, { cols, rows } = core;
  const all = [];
  for (const [name, buffer] of [['normal', set.normal], ['alternate', set.alt]]) {
    if (name === 'alternate' && set.active !== set.alt) continue;
    const saved = buffer.savedCurAttrData;
    const tabs = Array.from({ length: cols }, (_, x) => x).filter((x) => buffer.tabs[x]);
    all.push(`${name} above ${buffer.ybase} region (${buffer.scrollTop}, ${buffer.scrollBottom}) saved ` +
      `${Math.min(buffer.savedX, cols - 1)},${Math.min(Math.max(buffer.savedY - buffer.ybase, 0), rows - 1)} ` +
      `${style(core, saved, false)} ${!!buffer.savedCharset} tabs [${tabs.join(', ')}]`);
    for (let y = 0; y < buffer.lines.length; y++) {
      const line = buffer.lines.get(y);
      all.push((line.isWrapped && y > 0 ? '+' : '|') + row(core, line));
    }
  }
  const active = set.active, service = core.coreService, dec = service.decPrivateModes, options = core.optionsService.rawOptions;
  all.push(`cursor ${Math.min(active.x, cols)},${active.y}`);
  all.push(`pen ${style(core, core._inputHandler._curAttrData)} drawing ${!!core._charsetService.charset}`);
  all.push('modes ' + [dec.applicationCursorKeys, dec.applicationKeypad, dec.bracketedPasteMode, dec.sendFocus,
    dec.origin, dec.wraparound, dec.reverseWraparound, service.modes.insertMode, options.convertEol,
    service.isCursorHidden, options.cursorBlink].map((on) => on ? '1' : '0').join(''));
  const protocol = { NONE: 0, X10: 9, VT200: 1000, DRAG: 1002, ANY: 1003 }[core.coreMouseService.activeProtocol];
  const encoding = { DEFAULT: 0, SGR: 1006, SGR_PIXELS: 1016 }[core.coreMouseService.activeEncoding];
  all.push(`mouse ${protocol} ${encoding}`);
  return all;
}

function resize(core, cols, rows) {
  const buffers = [core._bufferService.buffers.normal, core._bufferService.buffers.alt];
  // It remembers a cursor saved past the edge as such, which only shows here,
  // and tab stops beyond the edge.
  for (const buffer of buffers) buffer.savedX = Math.min(buffer.savedX, core.cols - 1);
  for (const buffer of buffers) for (const x of Object.keys(buffer.tabs)) if (x >= Math.min(cols, core.cols)) delete buffer.tabs[x];
  core.resize(cols, rows);
  // The alternate screen is not told while it is hidden that it shrank, and then
  // keeps a scrollback it should not have.
  if (core._bufferService.buffer !== buffers[1]) buffers[1].lines.maxLength = rows;
  // Rows it does not reflow keep their hidden end, to show it again in a wider
  // window, or half a character at the edge. We forget those: the program draws
  // such rows anew.
  for (const buffer of buffers) {
    // A saved row below the screen only matters if the screen grows back.
    buffer.savedY = Math.min(buffer.savedY, buffer.ybase + rows - 1);
    for (let y = 0; y < buffer.lines.length; y++) {
      const line = buffer.lines.get(y);
      line.resize(cols, buffer.getNullCell());
      if (line.getWidth(cols - 1) === 2) line.setCell(cols - 1, buffer.getNullCell());
    }
  }
}

/** State that outlives its use: a cursor saved on the alternate screen after it
 * was left, and that the first row continues one that is gone. */
function forget({ normal, alt, active }) {
  normal.lines.get(0).isWrapped = false;
  if (active === alt) return;
  alt.savedX = alt.savedY = alt.savedCurAttrData.fg = alt.savedCurAttrData.bg = 0;
  alt.savedCharset = undefined;
}

const results = JSON.parse(readFileSync(process.argv[3], 'utf8')).map((job) => {
  const terminal = new Terminal({
    cols: job.cols, rows: job.rows, scrollback: 2000, allowProposedApi: true, logLevel: 'off',
    ...(job.build ? { windowsPty: { backend: 'conpty', buildNumber: job.build } } : {}),
  });
  terminal.loadAddon(new Unicode11Addon());
  terminal.unicode.activeVersion = '11';
  try {
    for (const step of job.steps) {
      if (Array.isArray(step)) resize(terminal._core, ...step);
      else terminal._core.writeSync(step);
      forget(terminal._core._bufferService.buffers);
    }
  } catch { return []; }
  return describe(terminal);
});
process.stdout.write(JSON.stringify(results));
