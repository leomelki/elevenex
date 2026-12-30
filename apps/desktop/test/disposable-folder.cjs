const { spawn } = require('node:child_process');
const { mkdtempSync, realpathSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');

const cleaner = `
  const { rm } = require('node:fs/promises'), { setTimeout: delay } = require('node:timers/promises');
  const [folder, owner] = process.argv.slice(1);
  const lives = () => { try { process.kill(Number(owner), 0); return true; } catch (error) { return error.code !== 'ESRCH'; } };
  (async () => {
    while (lives()) await delay(200);
    // Its engine and the helpers of Chromium need a moment longer.
    for (let attempt = 0; attempt < 40; attempt++) {
      try { return await rm(folder, { recursive: true, force: true }); } catch { await delay(500); }
    }
  })();
`;

/**
 * A folder for one run of a native test. Chromium holds its profile until the
 * process has ended, and a test can be killed. So another process waits for the
 * end of this one and deletes the folder then, whatever happened.
 *
 * Call it when the test is loaded: a process started after Chromium inherits
 * handles of it on Windows, and Electron then never ends.
 */
module.exports = function disposableFolder(name) {
  // The real path, because the engine reports folders by it.
  const folder = realpathSync.native(mkdtempSync(join(tmpdir(), `elevenex-${name}-`)));
  spawn(process.execPath, ['-e', cleaner, folder, String(process.pid)], {
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, cwd: tmpdir(), stdio: 'ignore', windowsHide: true, detached: true,
  }).unref();
  return folder;
};
