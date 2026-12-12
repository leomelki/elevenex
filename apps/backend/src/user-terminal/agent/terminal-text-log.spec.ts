import { TerminalOutputSpools } from './terminal-output-spool.js';
import { TerminalTextLog } from './terminal-text-log.js';

it('retains incremental plain text across split controls and private intervals', () => {
  const log = new TerminalTextLog();
  log.append('prompt \x1b]52;');
  log.append('private\x1b');
  log.append('\\>\r');
  log.append('\n\x1b[32mready\x1b[0m');
  expect(log.page(0, 100).output).toBe('prompt >\nready');
  const previous = log.sequence;
  log.share(false);
  log.append('human input');
  log.share(true);
  log.append('new epoch 😀');
  expect(log.page(previous, 64)).toMatchObject({
    gap: true,
    output: 'new epoch 😀',
  });
  expect(log.page(previous, 11).output).toBe('new epoch ');
});

it('pages the beginning of a long command after the indexed ring turns over', async () => {
  const pool = new TerminalOutputSpools(),
    log = new TerminalTextLog(pool);
  try {
    log.append('first diagnostic\n' + 'x'.repeat(650000) + '\nlast diagnostic');
    expect(await log.read(0, 16)).toMatchObject({
      output: 'first diagnostic',
      nextCursor: 16,
      gap: false,
    });
    expect(log.page(0, 15, true).output).toContain('last diagnostic');
    log.share(false);
    log.append('private');
    log.share(true);
    log.append('new output');
    expect(await log.read(0, 100)).toMatchObject({
      gap: true,
      output: 'new output',
    });
  } finally {
    log.dispose();
    await pool.dispose();
  }
});
