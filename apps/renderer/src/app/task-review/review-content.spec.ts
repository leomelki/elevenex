import type { SessionChatChangeLine } from '@elevenex/shared';
import { remainingSpans, reviewHunks } from './review-content';
import { ReviewSyntax } from './review-syntax';

async function highlighted(path: string, lines: readonly SessionChatChangeLine[]) {
  const tokenize = await new ReviewSyntax().forFile(path, lines);
  return reviewHunks(path, lines, 'Changes', tokenize);
}

it.each([
  ['src/banner.component.html', '<button [disabled]="count > 0">Retry</button>',
    [{ text: '<button', token: 'keyword' }, { text: '[disabled]', token: 'function' },
      { text: '"count > 0"', token: 'string' }, { text: '</button', token: 'keyword' }]],
  ['src/banner.component.html', '  class="retry" aria-label="Retry">',
    [{ text: 'class', token: 'function' }, { text: '"retry"', token: 'string' }]],
  ['src/banner.component.CSS', '  padding-inline: clamp(8px, 2vw, 16px); /* Keep space */',
    [{ text: 'padding-inline', token: 'keyword' }, { text: 'clamp', token: 'function' },
      { text: '8px', token: 'number' }, { text: '/* Keep space */', token: 'comment' }]],
  ['src/banner.component.ts', 'const retry = retryPayment("now");',
    [{ text: 'const', token: 'keyword' }, { text: 'retryPayment', token: 'function' }]],
  ['src/banner.component.mjsx', 'export const id = "retry";',
    [{ text: 'export', token: 'keyword' }, { text: '"retry"', token: 'string' }]],
  ['src/payment.vue', '<section id="retry">',
    [{ text: '<section', token: 'keyword' }, { text: 'id', token: 'function' }]],
  ['src/payment.less', '  margin: 0.5rem;',
    [{ text: 'margin', token: 'keyword' }, { text: '0.5rem', token: 'number' }]],
] as const)('colors code in %s and preserves its exact text', async (path, text, spans) => {
  const [hunk] = await highlighted(path, [{ id: '1', text, kind: 'add', newNumber: 1 }]);
  const line = hunk?.lines[0];
  expect(line?.spans).toEqual(expect.arrayContaining([...spans]));
  expect(line?.spans?.map(span => span.text).join('')).toBe(text);
});

it('keeps unsupported formats and oversized lines as plain text', async () => {
  for (const [path, text] of [
    ['notes.txt', '<button class="retry">Retry</button>'],
    ['styles.css', '.retry { ' + ' '.repeat(512) + 'padding: 8px; }'],
    ['handler.rs', 'let value = 5;'.padEnd(513)],
    ['a.go/README', 'func retry() {}'],
    ['a.constructor', 'func retry() {}'],
  ] as const) {
    const [hunk] = await highlighted(path, [{ id: '1', text, kind: 'add', newNumber: 1 }]);
    expect(hunk?.lines[0]).toMatchObject({ text });
    expect(hunk?.lines[0]?.spans).toBeUndefined();
  }
});

it.each([
  ['src\\lib.RS', 'pub fn retry() {', 'fn', 'let', ';'],
  ['cmd/retry.Go', 'func retry() {', 'func', 'const', ''],
])('colors both sides and context of %s without changing source, hunk IDs or lint', async (path, header, keyword, binding, end) => {
  const lines: SessionChatChangeLine[] = [
    { id: '1:0', kind: 'context', text: header, oldNumber: 8, newNumber: 8 },
    { id: '1:1', kind: 'del', text: '\t' + binding + ' limit = 3' + end + ' // old\r', oldNumber: 9 },
    { id: '1:2', kind: 'add', text: '\t' + binding + ' limit = 5' + end + '  ', newNumber: 9 },
    { id: '2:0', kind: 'add', text: '  ' + binding + ' label = "<img onerror=run()> &amp; ☀"' + end, newNumber: 30 },
  ];
  const hunks = await highlighted(path, lines);
  expect(hunks.map(hunk => hunk.id)).toEqual(['1:0', '2:0']);
  const result = hunks.flatMap(hunk => hunk.lines);
  expect(result).toMatchObject(lines);
  expect(result.map(line => line.spans?.map(span => span.text).join(''))).toEqual(lines.map(line => line.text));
  expect(result[0]!.spans).toEqual(expect.arrayContaining([{ text: keyword, token: 'keyword' }, { text: 'retry', token: 'function' }]));
  expect(result[1]!.spans).toContainEqual({ text: '3', token: 'number' });
  expect(result[1]!.spans?.some(span => span.token === 'comment')).toBe(true);
  expect(result[2]!.spans).toContainEqual({ text: '5', token: 'number' });
  expect(result[2]!.lint).toBe('Trailing whitespace');
  expect(result[3]!.spans).toContainEqual({ text: '"<img onerror=run()> &amp; ☀"', token: 'string' });
});

it('charges repeated spans to one window across hunks and leaves whole lines plain on overflow', async () => {
  const text = 'let limit = 3;'.padEnd(512);
  const lines = Array.from({ length: 400 }, (_, i) => ({ id: i + ':0', text, kind: 'add' as const }));
  const hunks = await highlighted('lib.rs', lines);
  const first = hunks[0]!.lines[0]!.spans!;
  expect(first.map(span => span.text).join('')).toBe(text);
  const capacity = Math.floor(1600 / first.length);
  expect(hunks[capacity - 1]!.lines[0]!.spans).toBe(first);
  expect(hunks[capacity]!.lines[0]!.spans).toBeUndefined();
  expect(hunks.at(-1)!.lines[0]!.text).toBe(text);
  expect(remainingSpans(hunks)).toBe(1600 % first.length);
});

it('stops tokenizing after the first dense row overflows and still preserves source and lint', async () => {
  const lines = Array.from({ length: 190 }, (_, i) => ({
    id: String(i), kind: 'add' as const, text: '  [' + i + ',1'.repeat(244) + '],',
  }));
  lines.push({ id: '190', kind: 'add', text: ']  ' });
  const tokenize = vi.fn((await new ReviewSyntax().forFile('matrix.json', lines))!);
  const hunks = reviewHunks('matrix.json', lines, 'Changes', tokenize);
  const result = hunks.flatMap(hunk => hunk.lines);
  expect(result.map(line => line.text)).toEqual(lines.map(line => line.text));
  expect(result.at(-1)?.lint).toBe('Trailing whitespace');
  expect(remainingSpans(hunks)).toBeGreaterThan(0);
  expect(result.filter(line => line.spans)).toHaveLength(3);
  expect(tokenize).toHaveBeenCalledTimes(4);
});
