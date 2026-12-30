import type { BackendResult, SessionChatChangeLine, TaskReviewComparison, TaskReviewFile, TaskReviewFileRead,
  TaskReviewFilePage, TaskReviewPage, TaskReviewRead } from '@elevenex/shared';

interface Example {
  readonly path: string;
  readonly status: TaskReviewFile['status'];
  readonly before?: string;
  readonly heading: string;
  readonly start: number;
  readonly patch: readonly string[];
}
const retry: Example = {
  path: 'src/payments/retry.ts', status: 'M', heading: '@@ -18,6 +18,10 @@ async function retryPayment', start: 18,
  patch: [
    ' export async function retryPayment(payment: Payment) {',
    '-  const result = await gateway.charge(payment);',
    '-  return result;',
    '+  const key = payment.idempotencyKey;',
    '+  const previous = await receipts.find(key);',
    '+  if (previous) return previous;',
    '+',
    '+  const result = await gateway.charge(payment, { key });',
    '+  await receipts.save(key, result);  ',
    '+  return result;', ' }',
  ],
};
const receipt: Example = {
  path: 'src/payments/receipts.ts', status: 'A', heading: '@@ -0,0 +1,5 @@', start: 1,
  patch: ['+import type { Receipt } from "./types";', '+', '+export async function find(key: string): Promise<Receipt | null> {', '+  return database.receipts.get(key);', '+}'],
};
const test: Example = {
  path: 'tests/payments/retry.spec.ts', status: 'M', heading: '@@ -42,2 +42,5 @@', start: 42, patch: [
    ' it("reuses the receipt for a repeated charge", async () => {',
    '+  const first = await retryPayment(payment);',
    '+  const second = await retryPayment(payment);',
    '+  expect(second.id).toBe(first.id);', ' });',
  ],
};
const docs: Example = { path: 'docs/payments.md', before: 'docs/charges.md', status: 'R', start: 1, heading: '@@ -1 +1 @@', patch: ['-# Charges', '+# Payments'] };
const retryTemplate: Example = {
  path: 'src/payments/retry-button.html', status: 'M', heading: '@@ -1,3 +1,3 @@', start: 1, patch: [
    ' <div class="payment-actions">',
    '-  <button class="retry">Retry</button>',
    '+  <button class="retry" [disabled]="pending">Retry payment</button>',
    ' </div>',
  ],
};
const retryStyles: Example = {
  path: 'src/payments/retry-button.css', status: 'M', heading: '@@ -1,3 +1,4 @@', start: 1, patch: [
    ' .retry {', '-  padding: 8px;', '+  padding: 8px 16px;', '+  color: var(--accent);', ' }',
  ],
};
const workers: readonly Example[] = [
  {
    path: 'workers/backoff.rs', status: 'M', heading: '@@ -12,4 +12,5 @@', start: 12, patch: [
      ' pub fn delay_ms(attempt: u32) -> u64 {',
      '-    let delay = 100 * attempt as u64;',
      '+    // Cap the exponent before shifting.',
      '+    let delay = 250 << attempt.min(5);',
      '     delay',
      ' }',
    ],
  },
  {
    path: 'workers/retry.go', status: 'M', heading: '@@ -24,4 +24,5 @@', start: 24, patch: [
      ' func retry(attempt int) bool {',
      '-\tconst limit = 3',
      '+\tconst limit = 5',
      '+\tlog.Printf("attempt %d", attempt)',
      ' \treturn attempt < limit',
      ' }',
    ],
  },
  {
    path: 'workers/Dockerfile.ci', status: 'M', heading: '@@ -1,2 +1,2 @@', start: 1, patch: [
      '-FROM golang:1.24', '+FROM golang:1.25', ' WORKDIR /app',
    ],
  },
  {
    path: 'workers/Makefile', status: 'M', heading: '@@ -1,2 +1,2 @@', start: 1, patch: [
      ' test:', '-\t$(GO) test ./...', '+\t$(GO) test -race ./...',
    ],
  },
];
const comparisons: Record<TaskReviewComparison, readonly Example[]> = {
  uncommitted: [retry, receipt, test], 'last-commit': [docs],
  branch: [retry, receipt, test, docs, retryTemplate, retryStyles, ...workers, ...Array.from({ length: 120 - workers.length }, (_, index) => ({
    ...test, path: `tests/payments/cases/retry-${String(index + workers.length + 1).padStart(3, '0')}.spec.ts`,
  }))],
};

function metadata(example: Example): TaskReviewFile {
  return { path: example.path, status: example.status, oldPath: example.before,
    add: example.patch.filter(line => line.startsWith('+')).length, del: example.patch.filter(line => line.startsWith('-')).length };
}
export async function reviewList(_scope: string, input: TaskReviewRead): Promise<BackendResult<TaskReviewPage>> {
  const files = comparisons[input.comparison].map(metadata).filter(file => file.path.includes(input.query ?? ''));
  const end = input.offset + 100;
  return { ok: true, value: {
    taskId: input.taskId, comparison: input.comparison, revision: (input.comparison === 'branch' ? 'b' : 'a').repeat(64),
    offset: input.offset, nextOffset: end < files.length ? end : null, branch: 'fix/idempotent-retries', base: 'origin/main', head: 'c'.repeat(40),
    files: files.slice(input.offset, end), total: files.length, lineTotals: files.reduce((total, file) => ({ add: total.add + file.add, del: total.del + file.del }), { add: 0, del: 0 }),
  } };
}
export async function reviewFile(_scope: string, input: TaskReviewFileRead): Promise<BackendResult<TaskReviewFilePage>> {
  const file = comparisons[input.comparison].find(item => item.path === input.path);
  if (!file) return { ok: false, error: { code: 'http', status: 404, message: 'File unavailable.' } };
  const gaps: TaskReviewFilePage['gaps'] = file === retry ? [
    { row: 0, count: 17, placement: 'first' },
    { row: file.patch.length + 1, count: 44, placement: 'last' },
  ] : [];
  if (input.context) {
    const gap = gaps.find(item => item.row === input.offset);
    if (!gap) return { ok: false, error: { code: 'http', status: 404, message: 'Context unavailable.' } };
    const { edge, skip, count } = input.context;
    const start = (gap.placement === 'first' ? 1 : 28) + (edge === 'start' ? skip : gap.count - count - skip);
    const head = [
      'import { gateway } from "./gateway";',
      'import { receipts } from "./receipts";',
      'import type { Payment } from "./types";',
      '',
      'const RETRY_DELAY_MS = 250;',
      'const MAX_ATTEMPTS = 3;',
      '',
      'function canRetry(attempt: number) {',
      '  return attempt < MAX_ATTEMPTS;',
      '}',
      '',
      '',
      'function delay(attempt: number) {',
      '  return RETRY_DELAY_MS * (1 << attempt);',
      '}',
      '// Use the same key during every retry.',
      '',
    ];
    const lines: SessionChatChangeLine[] = Array.from({ length: count }, (_, i) => {
      const number = start + i;
      return { id: 'context:' + number, kind: 'context', oldNumber: number, newNumber: number,
        text: gap.placement === 'first' ? head[number - 1] ?? '' : '  // Retry handling · ' + number };
    });
    return { ok: true, value: { ...input, fileRevision: 'c'.repeat(64), nextOffset: null, lines } };
  }
  let before = file.start, after = file.start;
  const lines = file.patch.map((row, i): SessionChatChangeLine => {
    const kind = row[0] === '+' ? 'add' : row[0] === '-' ? 'del' : 'context';
    return { id: String(i + (gaps.length ? 1 : 0)), kind, text: row.slice(1), oldNumber: kind === 'add' ? undefined : before++,
      newNumber: kind === 'del' ? undefined : after++, evidence: file.heading };
  });
  return { ok: true, value: { ...input, fileRevision: 'c'.repeat(64), offset: 0, nextOffset: null, lines, gaps } };
}
