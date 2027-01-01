import { createRequire } from 'node:module';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { buffer } from 'node:stream/consumers';

const require = createRequire(new URL('../../../../desktop/package.json', import.meta.url));
const { phoneAssets, secureHeaders } = require('./dist/phone/assets.js');

/** Run the production HTTPS document handler inside a temporary partition.
 * No listener, certificate exception, invitation or workspace is needed. */
export async function browserEntry() {
  const origin = 'https://127.0.0.1:4464';
  const assets = await phoneAssets(new URL('../../../../desktop/phone/', import.meta.url), origin);
  const state = { documents: 0, opens: 0 };
  async function respond(request) {
    const url = new URL(request.url);
    if (url.origin !== origin || url.search || url.hash) throw Error('Unexpected browser route');
    if (url.pathname === '/phone/open' && request.method === 'POST') {
      state.opens++;
      return { responseCode: 401, responsePhrase: 'Unauthorized' };
    }
    if (request.method !== 'GET') throw Error('Unexpected method');
    if (url.pathname === '/') state.documents++;
    const headers = new Map();
    const stream = Object.assign(new PassThrough(), {
      req: Object.assign(new EventEmitter(), { method: request.method }),
      setHeader: (name, value) => headers.set(name, value),
    });
    secureHeaders(stream);
    const body = buffer(stream);
    if (!await assets(url.pathname, stream)) {
      stream.end();
      throw Error('Missing browser asset');
    }
    return { responseCode: 200, body: (await body).toString('base64'),
      responseHeaders: Array.from(headers, ([name, value]) => ({ name, value })) };
  }
  return { origin, state, open: page => page.loadURL(origin + '/'), respond };
}
