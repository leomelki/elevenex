const assert = require('node:assert/strict');
const { randomUUID, X509Certificate } = require('node:crypto');
const { setTimeout: delay } = require('node:timers/promises');
const { BrowserWindow } = require('electron');
const { observe } = require('./traffic.cjs');

// No preload, persistent partition, machine-wide trust or certificate exception
// on the desktop's default session. Deny even other loopback ports.
async function openBrowser({ origin, cert, listen }) {
  assert.equal(listen, '127.0.0.1');
  assert.match(origin, /^https:\/\/127\.0\.0\.1:\d+$/);
  const leaf = new X509Certificate(cert);
  const allowed = new Set([origin, origin.replace('https:', 'wss:')]);
  const window = new BrowserWindow({
    show: false, width: 390, height: 844, useContentSize: true,
    webPreferences: {
      partition: 'phone-client-' + randomUUID(), backgroundThrottling: false, offscreen: true,
      sandbox: true, contextIsolation: true, nodeIntegration: false, webSecurity: true,
    },
  });
  const page = window.webContents, session = page.session;
  assert.ok(!session.isPersistent(), 'Phone trust must be isolated in a temporary partition.');
  session.setCertificateVerifyProc((request, done) => {
    const pinned = request.hostname === listen && new X509Certificate(request.certificate.data).raw.equals(leaf.raw);
    done(pinned ? 0 : -2);
  });
  session.setPermissionCheckHandler(() => false);
  session.setPermissionRequestHandler((_contents, _permission, done) => done(false));
  page.setWindowOpenHandler(() => ({ action: 'deny' }));
  page.setUserAgent(page.getUserAgent() + ' ElevenexPhone/1');
  const traffic = observe(page, origin);
  session.webRequest.onBeforeRequest((request, done) => {
    const cancel = !allowed.has(new URL(request.url).origin);
    if (cancel) traffic.fail('A phone request left the pinned origin.');
    else traffic.command(request);
    done({ cancel });
  });

  function dispose() {
    traffic.dispose();
    session.webRequest.onBeforeRequest(null);
    session.setCertificateVerifyProc(null);
    session.setPermissionCheckHandler(null);
    session.setPermissionRequestHandler(null);
    if (page.debugger.isAttached()) page.debugger.detach();
    window.destroy();
  }

  // Use only the public DOM and Web APIs. No page globals, patched fetch,
  // Angular internals or hard-coded waits for replies and page transitions.
  const evaluate = (fn, ...args) => page.executeJavaScript('(' + fn + ')(document,...' + JSON.stringify(args) + ')');
  async function until(label, check) {
    for (const end = Date.now() + 15_000; Date.now() < end;) {
      traffic.check();
      const value = await check();
      if (value) return value;
      await delay(25);
    }
    assert.fail('Timed out waiting for ' + label + ' at ' + new URL(page.getURL()).pathname);
  }
  const wait = (selector, text = '') => until(selector, () => evaluate((doc, css, expected) =>
    [...doc.querySelectorAll(css)].some(item => item.checkVisibility() && item.textContent.includes(expected)), selector, text));

  async function click(selector) {
    const hit = await until('an enabled ' + selector, () => evaluate(async (doc, css) => {
      const matches = doc.querySelectorAll(css);
      if (matches.length > 1) throw new Error('Ambiguous phone control: ' + css);
      const item = matches[0];
      if (!item || item.matches(':disabled') || item.closest('[inert]') || !item.checkVisibility()) return;
      if (doc.querySelector('[data-screen][inert]')) return;
      if (item.closest('[data-screen]')?.getAnimations().some(animation => animation.playState === 'running')) return;
      item.scrollIntoView({ block: 'center', behavior: 'instant' });
      const { left, top, width, height } = item.getBoundingClientRect();
      const x = left + width / 2, y = top + height / 2;
      // Fonts and arriving workspace events may move an enabled target. Wait
      // for the original hit to remain valid. Never repeat a tap after sending.
      if (!item.contains(doc.elementFromPoint(x, y))) return;
      const win = doc.defaultView;
      await new Promise(resolve => win.requestAnimationFrame(() => win.requestAnimationFrame(resolve)));
      const current = item.getBoundingClientRect();
      if (Math.abs(current.left + current.width / 2 - x) > 1 || Math.abs(current.top + current.height / 2 - y) > 1) return;
      if (item.isConnected && !item.matches(':disabled') && item.contains(doc.elementFromPoint(x, y))) return { x, y };
    }, selector));
    await page.debugger.sendCommand('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [hit] });
    await page.debugger.sendCommand('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  }

  async function fill(selector, value) {
    await click(selector);
    await until('focus on ' + selector, () => evaluate((doc, css) => doc.activeElement?.matches(css), selector));
    await evaluate(doc => doc.activeElement.select());
    // In particular, never put the one-time invitation in script source.
    await page.insertText(value);
  }

  try {
    await window.loadURL(origin);
    page.debugger.attach();
    await page.debugger.sendCommand('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
    await page.debugger.sendCommand('Emulation.setEmulatedMedia', {
      features: [{ name: 'prefers-reduced-motion', value: 'reduce' }],
    });
    await wait('ex-phone-root[ng-version] ex-phone-pairing form');
    await evaluate(doc => doc.fonts.ready.then(() => true));
    assert.ok(traffic.documents.has(await evaluate(doc => doc.querySelector('style[nonce]')?.nonce)),
      'Angular did not use the document CSP nonce.');
    assert.ok(await evaluate(doc => {
      const win = doc.defaultView;
      return win.isSecureContext && !win.elevenex && !win.require && !win.process &&
        !doc.cookie && !doc.hidden && doc.querySelector('a[href="/phone/machines"][target="_top"]') !== null;
    }), 'Expected a sandboxed phone document with the native picker.');
    return { page, evaluate, until, wait, click, fill, traffic, dispose };
  } catch (error) {
    dispose();
    throw error;
  }
}

module.exports = { openBrowser };
