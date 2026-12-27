const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { readFile } = require('node:fs/promises');
const { WindowChrome, CHROME_PALETTE } = require('../dist/window-chrome');

const system = { getColor: name => ({ window: '#202020ff', 'window-text': '#ffee32ff' })[name] };

class FakeWindow extends EventEmitter {
  destroyed = false;
  overlays = [];
  backgrounds = [];
  isDestroyed() { return this.destroyed; }
  setTitleBarOverlay(overlay) { this.overlays.push(overlay); }
  setBackgroundColor(color) { this.backgrounds.push(color); }
}

test('native frame colors match the design tokens', async () => {
  const css = await readFile(require.resolve('../../../docs/design-system/project/tokens.css'), 'utf8');
  const blocks = {
    light: /:root, \[data-theme="light"\] \{([^}]*)\}/.exec(css)?.[1] ?? '',
    dark: /\n\[data-theme="dark"\] \{([^}]*)\}/.exec(css)?.[1] ?? '',
  };
  for (const [theme, block] of Object.entries(blocks)) {
    const token = name => new RegExp(`--${name}: ([^;]+);`).exec(block)?.[1];
    assert.deepEqual(CHROME_PALETTE[theme], { canvas: token('canvas'), symbol: token('ink'), inactiveSymbol: token('ink-muted') }, theme);
  }
});

test('the controls fit each title strip and let the page show through on Windows', () => {
  const chrome = new WindowChrome({ shouldUseDarkColors: true, inForcedColorsMode: false }, system, 'win32');
  const shell = chrome.options('shell');
  assert.equal(shell.titleBarStyle, 'hidden');
  assert.equal(shell.backgroundColor, '#090d12');
  assert.deepEqual(shell.titleBarOverlay, { color: '#090d1200', symbolColor: '#e6ebf1', height: 34 });
  assert.deepEqual(['apps', 'browser', 'review'].map(kind => chrome.options(kind).titleBarOverlay.height), [34, 48, 48]);
});

test('Linux keeps a solid strip', () => {
  const chrome = new WindowChrome({ shouldUseDarkColors: false, inForcedColorsMode: false }, system, 'linux');
  assert.equal(chrome.options('shell').titleBarOverlay.color, '#e9edf1');
});

test('open windows follow focus and theme until they close', () => {
  const theme = { shouldUseDarkColors: true, inForcedColorsMode: false };
  const chrome = new WindowChrome(theme, system, 'win32');
  const window = new FakeWindow(), review = new FakeWindow();
  chrome.attach(window, 'shell');
  chrome.attach(review, 'review');
  window.emit('blur');
  assert.equal(window.overlays.at(-1).symbolColor, '#93a0ae');
  assert.equal(review.overlays.length, 0);

  // A theme change must not make an inactive window look active.
  theme.shouldUseDarkColors = false;
  chrome.themeChanged();
  assert.deepEqual(window.overlays.at(-1), { color: '#e9edf100', symbolColor: '#556271', height: 34 });
  assert.deepEqual(review.overlays.at(-1), { color: '#e9edf100', symbolColor: '#0e1621', height: 48 });
  assert.deepEqual(window.backgrounds, ['#e9edf1']);
  window.emit('focus');
  assert.equal(window.overlays.at(-1).symbolColor, '#0e1621');

  window.emit('closed');
  const painted = window.overlays.length;
  chrome.themeChanged();
  assert.equal(window.overlays.length, painted);

  review.destroyed = true;
  const reviewed = review.overlays.length;
  review.emit('blur');
  chrome.themeChanged();
  assert.equal(review.overlays.length, reviewed);
});

test('contrast themes use the system colors', () => {
  const chrome = new WindowChrome({ shouldUseDarkColors: false, inForcedColorsMode: true }, system, 'win32');
  const window = new FakeWindow();
  assert.equal(chrome.options('shell').backgroundColor, '#202020ff');
  chrome.attach(window, 'shell');
  for (const event of ['blur', 'focus']) {
    window.emit(event);
    assert.deepEqual(window.overlays.at(-1), { color: '#20202000', symbolColor: '#ffee32ff', height: 34 });
  }
});

test('macOS keeps its traffic lights and is never given an overlay', () => {
  const chrome = new WindowChrome({ shouldUseDarkColors: true, inForcedColorsMode: false }, system, 'darwin');
  const options = chrome.options('shell');
  assert.equal(options.titleBarStyle, 'hiddenInset');
  assert.deepEqual(options.trafficLightPosition, { x: 12, y: 10 });
  assert.equal(options.titleBarOverlay, undefined);
  const window = new FakeWindow();
  chrome.attach(window, 'shell');
  window.emit('blur');
  chrome.themeChanged();
  assert.deepEqual(window.overlays, []);
  assert.deepEqual(window.backgrounds, ['#090d12']);
});
