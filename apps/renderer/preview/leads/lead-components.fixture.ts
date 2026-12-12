/** Synthetic data for the lead component preview. Preview-only; never imported by the app. */
import type { BranchInfo, ProjectMark, TaskOutline } from '../../src/app/tasks/task.models';
import type { LeadAgentMark, LeadEntryView, LeadHeaderView, LeadRowView } from '../../src/app/leads';

export const CLAUDE: LeadAgentMark = { harness: 'claude', mark: 'CC', label: 'Claude Code · Sonnet' };
export const CODEX: LeadAgentMark = { harness: 'codex', mark: 'CX', label: 'Codex · GPT-5' };

export const PAYMENTS: ProjectMark = { name: 'Payments API', initials: 'PA', hue: 'ocean' };
export const STOREFRONT: ProjectMark = { name: 'Storefront web', initials: 'SW', hue: 'rust' };
export const IOS: ProjectMark = { name: 'iOS app', initials: 'iO', hue: 'plum' };

/** The open lead's plan: every state from the vocabulary, in plan order. */
export const CHECKOUT_ENTRIES: readonly LeadEntryView[] = [
  { entryKey: 'retries', title: 'Idempotent payment retries', stage: 'ready', taskId: 'retries', execution: 'idle', agent: CLAUDE, elapsed: '12m',
    brief: 'One idempotency key per charge; prove retries never bill twice.', line: 'Idempotency keys on every charge; 200/200 retry runs pass.',
    branch: 'fix/idempotent-retries', diff: { add: 92, del: 12 }, pr: '#1931' },
  { entryKey: 'coupons', title: 'Remove legacy coupon flow', stage: 'working', taskId: 'coupons', execution: 'idle', waitingOn: 'you', agent: CODEX,
    brief: 'Delete the v1 coupon code path; keep mobile working.', line: 'Keep /v1/coupons for mobile 3.2?', branch: 'chore/remove-coupons-v1', diff: { add: 210, del: 640 } },
  { entryKey: 'e2e', title: 'E2E checkout tests', stage: 'working', taskId: 'e2e', execution: 'running', elapsed: '6m', agent: CLAUDE,
    brief: 'Cover card, 3DS challenge and retry paths end to end.', line: 'Writing the 3DS challenge spec', branch: 'test/checkout-e2e', diff: { add: 144, del: 3 } },
  { entryKey: 'build', title: 'Speed up the payments CI build', stage: 'working', taskId: 'build', execution: 'running', agent: CODEX,
    longCommand: { command: 'pnpm test', elapsed: '22m' }, line: 'Running the full suite with the new cache', branch: 'ci/cache-payments' },
  { entryKey: 'webhooks', title: 'Harden webhook signature checks', stage: 'working', taskId: 'webhooks', execution: 'quiet', quietFor: '14m', agent: CLAUDE,
    line: 'Reading the signature verifier', branch: 'fix/webhook-signatures' },
  { entryKey: 'refunds', title: 'Refund rounding errors', stage: 'failed', taskId: 'refunds', execution: 'failed', agent: CODEX,
    error: 'npm ERR! code ERESOLVE could not resolve peer dependency', branch: 'fix/refund-rounding' },
  { entryKey: 'contrast', title: 'Receipt email contrast', stage: 'working', taskId: 'contrast', execution: 'idle', waitingOn: 'lead', agent: CLAUDE,
    line: 'Asked whether to use the brand blue or the accessible blue' },
  { entryKey: 'docs', title: 'Update payments docs', stage: 'queued', waitingOn: 'task', after: ['retries', 'coupons'], agent: CLAUDE,
    brief: 'Document retries and the coupon change for integrators.' },
  { entryKey: 'sdk', title: 'Regenerate the SDK clients', stage: 'queued', waitingOn: 'slot', queueReason: '6 of 6 running',
    brief: 'Ruby, Python and Node clients from the new OpenAPI file.' },
  { entryKey: 'flaky', title: 'Fix flaky checkout test', stage: 'working', taskId: 'flaky', execution: 'idle', origin: 'adopted', agent: CLAUDE, unread: true,
    brief: 'Given by you: make the checkout suite pass 50 runs in a row.', line: '50 of 50 runs pass after the clock fix.' },
  { entryKey: 'currency', title: 'Currency formatter cleanup', stage: 'merged', taskId: 'currency', agent: CODEX, pr: '#1902' },
  { entryKey: 'legacy', title: 'Delete legacy PayPal adapter', stage: 'closed', taskId: 'legacy', agent: CLAUDE },
  { entryKey: 'v1-mine', title: 'Rate-limit refunds', stage: 'released', taskId: 'mine' },
];

function outline(id: string, title: string, status: TaskOutline['sessions'][number]['status'], sessions = 1): TaskOutline {
  return {
    id, title, stage: 'active', project: PAYMENTS,
    sessions: Array.from({ length: sessions }, (_, index) => ({ id: `${id}-${index}`, title: index === 0 ? title : `Follow-up ${index}`, status: index === 0 ? status : 'done' })),
  };
}

/** Started tasks, as the workspace stream supplies them to `TaskList`. */
export const CHECKOUT_TASKS: ReadonlyMap<string, TaskOutline> = new Map<string, TaskOutline>([
  ['retries', outline('retries', 'Idempotent payment retries', 'done', 2)],
  ['coupons', outline('coupons', 'Remove legacy coupon flow', 'attention')],
  ['e2e', outline('e2e', 'E2E checkout tests', 'running')],
  ['build', outline('build', 'Speed up the payments CI build', 'running')],
  ['webhooks', outline('webhooks', 'Harden webhook signature checks', 'running')],
  ['refunds', outline('refunds', 'Refund rounding errors', 'failed')],
  ['contrast', outline('contrast', 'Receipt email contrast', 'queued')],
  ['flaky', outline('flaky', 'Fix flaky checkout test', 'review')],
  ['currency', outline('currency', 'Currency formatter cleanup', 'done')],
  ['legacy', outline('legacy', 'Delete legacy PayPal adapter', 'done')],
]);

const GOALS = [
  'Checkout revamp', 'Checkout revamp for mobile web', 'Checkout revamp follow-ups', 'Upgrade to Angular 22', 'Upgrade to Angular 22 in the admin',
  'Dark mode for settings', 'Dark mode for account pages', 'Triage Sentry crashes', 'Triage Sentry crashes on iPad', 'Reduce cold start time',
];

/** 40 leads across three projects, with long similar names and every aggregate signal. */
export const LEADS: readonly LeadRowView[] = Array.from({ length: 40 }, (_, index): LeadRowView => {
  const project = [PAYMENTS, STOREFRONT, IOS][index % 3]!;
  const base: LeadRowView = {
    id: index === 0 ? 'checkout' : `lead-${index}`,
    title: index < GOALS.length ? GOALS[index]! : `${GOALS[index % GOALS.length]} · batch ${Math.floor(index / GOALS.length) + 1}`,
    project, health: 'ok', goal: 'working', thinking: false, decisions: 0, working: 0, readyForReview: 0, unread: false, caption: 'Planning the work',
  };
  if (index === 0) return { ...base, decisions: 1, working: 3, readyForReview: 1, caption: '1 decision · 3 working · 1 ready for review', entries: CHECKOUT_ENTRIES };
  if (index === 1) return { ...base, health: 'stuck', caption: 'Stopped responding · Retry' };
  if (index === 2) return { ...base, thinking: true, goal: 'planning', caption: 'Planning the work' };
  if (index === 3) return { ...base, readyForReview: 3, goal: 'ready_for_review', caption: '3 ready for review' };
  if (index === 4) return { ...base, unread: true, working: 0, caption: 'New reply · 2 working' };
  if (index === 5) return { ...base, goal: 'paused', caption: 'Paused · 3 updates waiting' };
  if (index % 7 === 0) return { ...base, decisions: 2, working: 1, caption: '2 decisions · 1 working' };
  if (index % 11 === 0) return { ...base, goal: 'done', caption: 'Goal done · 3 PRs merged' };
  return { ...base, working: (index % 4) + 1, caption: `${(index % 4) + 1} working` };
});

export const CHECKOUT_HEADER: LeadHeaderView = {
  id: 'checkout', title: 'Checkout revamp', project: PAYMENTS, thinking: false,
  checkout: { repo: 'payments-api', ref: 'main', commit: '3f2a1c9', freshness: 'refreshed 2 min ago', behindBy: 0 },
  entries: CHECKOUT_ENTRIES, autonomy: 'auto', paused: false, taskLimit: 6, rulesCount: 2, spend: 'about $4.20 today',
};

/** A proposed plan, as an Ask first lead shows it before anything starts. */
export const PROPOSED_PLAN: readonly LeadEntryView[] = [
  { entryKey: 'tokens', title: 'Theme tokens pass', stage: 'planned', brief: 'Map hard-coded colors to tokens.' },
  { entryKey: 'contrast', title: 'Contrast audit', stage: 'planned', brief: 'Check 18 settings screens in both themes.' },
  { entryKey: 'screens', title: 'Screenshots for the changelog', stage: 'planned', brief: 'Both themes, every settings page.', after: ['tokens', 'contrast'] },
];

/** WorkStart's project menu and simulated bounded branch search. */
export const START_PROJECTS: readonly (ProjectMark & { readonly id: string })[] = [
  { id: 'payments', ...PAYMENTS },
  { id: 'storefront', ...STOREFRONT },
  { id: 'ios', ...IOS },
];
export const START_BRANCHES: readonly BranchInfo[] = [
  { name: 'main', isDefault: true },
  { name: 'feat/checkout-retries', when: '2h ago' },
  { name: 'feat/coupon-cleanup', task: 'Remove legacy coupon flow' },
  { name: 'fix/idempotency-keys', when: 'yesterday' },
  { name: 'release/2026-12', ref: 'refs/remotes/origin/release/2026-12', remote: true, remoteBranch: 'origin/release/2026-12' },
  { name: 'chore/upgrade-angular', when: '3d ago' },
];
