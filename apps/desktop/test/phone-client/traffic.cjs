const assert = require('node:assert/strict');

function header(headers, name) {
  const match = Object.keys(headers ?? {}).find(key => key.toLowerCase() === name);
  return match && headers[match];
}

// Passive observers only. Never supply an Origin or a cookie on behalf of
// the renderer. Keep codes, credentials, query strings and bodies out of logs.
function observe(page, origin) {
  const network = page.session.webRequest;
  const replies = [], sends = [], documents = new Set(), streams = new Map(), scopes = new Set();
  const expectedStale = new Set();
  let issue;
  const fail = message => { issue ??= message; };
  const check = () => { if (issue) assert.fail(issue); };
  const route = path => path.replace(/^\/phone\/[\da-f-]{36}\//, '/');
  // Echo can only see accepted turns. Count sends before wire delivery too,
  // so an accidental replay with the same delivery ID cannot pass unnoticed.
  function command({ url, method, uploadData }) {
    const path = new URL(url).pathname;
    if (method !== 'POST' || !path.endsWith('/chat')) return;
    const bytes = uploadData?.[0]?.bytes;
    if (!bytes || bytes.length > 64 * 1024 || uploadData.length !== 1) return fail('Unexpected trial chat payload.');
    try {
      if (JSON.parse(bytes.toString()).type === 'send') sends.push(route(path));
    } catch { fail('Invalid chat command.'); }
  }
  const consoleMessage = ({ level, message }) => {
    if (/content security policy|violates the following|refused to (?:load|apply|execute)/i.test(message))
      fail('A production phone resource violated the CSP.');
    else if (level === 'error' && !message.startsWith('Failed to load resource:'))
      fail('Renderer console error during the phone trial at ' + new URL(page.getURL()).pathname);
  };
  page.on('console-message', consoleMessage);
  network.onSendHeaders(({ url, method, requestHeaders, resourceType }) => {
    const path = new URL(url).pathname;
    if (!path.startsWith('/phone/')) return;
    const field = name => header(requestHeaders, name);
    if (method !== 'GET' || resourceType === 'webSocket') {
      const sent = field('origin');
      if (sent !== origin) fail(method + ' ' + route(path) + ' sent ' +
        (sent === 'null' ? 'Origin: null' : sent ? 'the wrong Origin' : 'no Origin'));
    }
    if (resourceType !== 'webSocket' && field('x-elevenex-phone') !== '1') fail('Missing phone CSRF header.');
    if (field('referer') || field('authorization') || field('x-elevenex-key') || field('x-elevenex-client-token'))
      fail('Unexpected referrer or desktop credentials on a phone request.');
  });
  network.onResponseStarted(({ id, url, method, statusCode, responseHeaders, resourceType }) => {
    const path = new URL(url).pathname;
    const name = route(path);
    if (statusCode === 409 && expectedStale.delete(path)) return;
    if (resourceType === 'mainFrame') {
      const policy = header(responseHeaders, 'content-security-policy')?.[0] ?? '';
      const nonce = /style-src 'self' 'nonce-([^']+)'/.exec(policy)?.[1];
      if (!nonce || documents.has(nonce) || !policy.includes("script-src 'self'") ||
          !policy.includes("connect-src 'self' " + origin.replace('https:', 'wss:')) || policy.includes('unsafe-'))
        fail('Missing production CSP or fresh style nonce.');
      documents.add(nonce);
    }
    // The keepalive close can lose the race to a fresh open (409) or logout
    // (401). Neither exception applies to a scoped operation or to logout.
    const retired = name === '/close' && (statusCode === 409 || statusCode === 401);
    if (statusCode >= 400 && !retired && !(statusCode === 401 && ['/phone/open', '/phone/pair'].includes(name)))
      fail(method + ' ' + name + ' returned HTTP ' + statusCode);
    if (!path.startsWith('/phone/')) return;
    const scope = /^\/phone\/([\da-f-]{36})\/api\//.exec(path)?.[1];
    if (scope) scopes.add(scope);
    replies.push({ name, statusCode });
    if (name.endsWith('/events') && statusCode === 200) {
      if (!header(responseHeaders, 'content-type')?.[0].startsWith('text/event-stream')) fail('Missing event stream.');
      streams.set(id, name);
    }
  });
  const finished = ({ id }) => streams.delete(id);
  network.onCompleted(finished);
  network.onErrorOccurred(finished);

  return {
    fail, check, command, sends, streams, scopes, documents,
    scope: () => [...scopes].at(-1),
    expectStale: (...paths) => paths.forEach(path => expectedStale.add(path)),
    statuses: name => replies.filter(item => item.name === name).map(item => item.statusCode),
    dispose() {
      page.off('console-message', consoleMessage);
      network.onSendHeaders(null);
      network.onResponseStarted(null);
      network.onCompleted(null);
      network.onErrorOccurred(null);
    },
  };
}

module.exports = { observe };
