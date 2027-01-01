import { readdir } from 'node:fs/promises';
import { join } from 'node:path';

export async function phoneTestArgs(desktop) {
  const directory = join(desktop, 'test');
  const entries = await readdir(directory, { withFileTypes: true });
  const files = entries
    .filter(entry => entry.isFile() && /^phone-.*\.test\.cjs$/.test(entry.name))
    .map(entry => join(directory, entry.name))
    .sort();
  // An empty file list would let node --test discover unrelated suites.
  if (!files.length) throw new Error(`No phone gateway tests found in ${directory}`);
  return ['--test', '--test-concurrency=1', ...files];
}
