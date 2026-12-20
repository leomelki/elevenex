import { randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { createServer } from 'node:http';
import { pipeline } from 'node:stream/promises';
import type { AutoUpdater } from 'electron';

/** Squirrel.Mac takes a feed URL. Serve just the verified ZIP over a temporary
 * loopback origin so Squirrel can check the app signature and stage the swap. */
export async function stageMacUpdate(updater: AutoUpdater, file: string): Promise<void> {
  const size = (await stat(file)).size;
  const path = '/' + randomUUID();
  const server = createServer((request, response) => {
    if (request.method === 'GET' && request.url === path) {
      response.writeHead(200, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify({ url: feed + '.zip' }));
    } else if (request.method === 'GET' && request.url === path + '.zip') {
      response.writeHead(200, { 'Content-Type': 'application/zip', 'Content-Length': size });
      void pipeline(createReadStream(file), response).catch(() => response.destroy());
    } else response.writeHead(404).end();
  });
  let feed = '';
  try {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('No update feed');
    feed = 'http://127.0.0.1:' + address.port + path;
    await new Promise<void>((resolve, reject) => {
      const finish = (error?: Error) => {
        clearTimeout(timer);
        updater.off('update-downloaded', complete);
        updater.off('update-not-available', missing);
        updater.off('error', finish);
        if (error) reject(error);
        else resolve();
      };
      const complete = () => finish();
      const missing = () => finish(new Error('Update unavailable'));
      const timer = setTimeout(() => finish(new Error('Update timed out')), 5 * 60_000);
      updater.once('update-downloaded', complete);
      updater.once('update-not-available', missing);
      updater.once('error', finish);
      try {
        updater.setFeedURL({ url: feed });
        updater.checkForUpdates();
      } catch { missing(); }
    });
  } finally {
    server.close();
    server.closeAllConnections();
  }
}
