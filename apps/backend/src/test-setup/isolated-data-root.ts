import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * Specs run with the developer's environment, which may point
 * ELEVENEX_DATA_ROOT at a live runtime. Give every spec file its own
 * disposable data root before its modules load, so logs, leads and other
 * runtime state never land in a real data directory. Specs that need a
 * specific root still set and restore the variable themselves.
 * (Synchronous calls are fine here: this is test setup, not backend code.)
 */
const root = mkdtempSync(join(tmpdir(), 'elevenex-test-data-'));
process.env.ELEVENEX_DATA_ROOT = root;

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});
