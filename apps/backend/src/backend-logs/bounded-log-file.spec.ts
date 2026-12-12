import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BoundedLogFile } from './bounded-log-file';

describe('BoundedLogFile', () => {
  let root: string;
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'elevenex-log-'));
  });
  afterEach(() => rm(root, { recursive: true, force: true }));

  it('appends timestamped entries, creating the directory', async () => {
    const file = join(root, 'logs', 'git-refresh.log');
    const log = new BoundedLogFile(() => file);
    await log.append('first');
    await log.append('second\ndetail');
    const text = await readFile(file, 'utf8');
    expect(text).toMatch(
      /^\[\d{4}-\d{2}-\d{2}T[^\]]+\] first\n\[[^\]]+\] second\n {2}detail\n$/,
    );
  });

  it('rotates once so disk use stays bounded', async () => {
    const file = join(root, 'refresh.log');
    const log = new BoundedLogFile(() => file, 200);
    await Promise.all(
      Array.from({ length: 20 }, (_, index) =>
        log.append(`entry ${index} ${'x'.repeat(40)}`),
      ),
    );
    expect((await stat(file)).size).toBeLessThanOrEqual(200);
    expect((await stat(`${file}.1`)).size).toBeLessThanOrEqual(200);
    expect(await readFile(file, 'utf8')).toContain('entry 19');
  });

  it('never rejects when the file cannot be written', async () => {
    const log = new BoundedLogFile(() =>
      join('/dev/null', 'not-a-dir', 'x.log'),
    );
    await expect(log.append('lost')).resolves.toBeUndefined();
  });
});
