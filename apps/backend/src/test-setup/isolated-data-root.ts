import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * Specs run with the developer's environment, which may point
 * ELEVENEX_DATA_ROOT at a live runtime. Give every spec file its own
 * disposable data root before its modules load, so logs and other
 * runtime state never land in a real data directory. Specs that need a
 * specific root still set and restore the variable themselves.
 * (Synchronous calls are fine here: this is test setup, not backend code.)
 */
const root = mkdtempSync(join(tmpdir(), 'elevenex-test-data-'));
process.env.ELEVENEX_DATA_ROOT = root;
process.env.DB_PATH = join(root, 'test.db');
// A shell launched by an installed engine also inherits its migration directory.
process.env.ELEVENEX_BACKEND_RUNTIME_ROOT = join(__dirname, '..', '..');

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});
