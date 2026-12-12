import { reviewHunks } from './review-content';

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
] as const)('colors code in %s and preserves its exact text', (path, text, spans) => {
  const [hunk] = reviewHunks(path, [{ id: '1', text, kind: 'add', newNumber: 1 }], 'Changes');
  const line = hunk?.lines[0];
  expect(line?.spans).toEqual(expect.arrayContaining([...spans]));
  expect(line?.spans?.map(span => span.text).join('')).toBe(text);
});

it('keeps unsupported formats and oversized lines as plain text', () => {
  for (const [path, text] of [
    ['notes.txt', '<button class="retry">Retry</button>'],
    ['styles.css', '.retry { ' + ' '.repeat(512) + 'padding: 8px; }'],
  ] as const) {
    const [hunk] = reviewHunks(path, [{ id: '1', text, kind: 'add', newNumber: 1 }], 'Changes');
    expect(hunk?.lines[0]).toMatchObject({ text });
    expect(hunk?.lines[0]?.spans).toBeUndefined();
  }
});
