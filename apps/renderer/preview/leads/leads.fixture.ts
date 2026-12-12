/**
 * Synthetic data for the `/leads` composition study. Preview-only; never imported by the app.
 * Lead rows, the open lead's plan and its started tasks come from the component fixture so
 * both previews show the same goals; this file adds what reaches you (decisions, stuck leads,
 * your own tasks) and the lead's chat (activity and notable updates).
 */
import type { Project, TaskOutline } from '../../src/app/tasks/task.models';
import type { LeadEntryView, LeadRowView } from '../../src/app/leads';
import type { WorkStep } from '../../src/app/conversation/conversation.models';
import type { Decision, LeadActivityUpdate, StuckLead, WakeEvent } from '../../src/app/leads';
import { CHECKOUT_TASKS, CLAUDE, CODEX, IOS, LEADS as COMPONENT_LEADS, PAYMENTS, STOREFRONT } from './lead-components.fixture';

export { CHECKOUT_ENTRIES, CHECKOUT_HEADER, CLAUDE, CODEX, IOS, PAYMENTS, PROPOSED_PLAN, STOREFRONT } from './lead-components.fixture';

/** The density check's open lead (§4.2): four tasks, one planned. */
export const ADMIN_LEAD = 'lead-4';
const ADMIN_ENTRIES: readonly LeadEntryView[] = [
  { entryKey: 'admin-core', title: 'Admin core and CLI', stage: 'working', taskId: 'admin-core', execution: 'running', elapsed: '9m', agent: CLAUDE },
  { entryKey: 'admin-zone', title: 'Drop zone.js in the admin', stage: 'reported', taskId: 'admin-zone', execution: 'idle', unread: true, agent: CODEX },
  { entryKey: 'admin-forms', title: 'Typed forms migration', stage: 'ready', taskId: 'admin-forms', execution: 'idle', pr: '#2210', agent: CLAUDE },
  { entryKey: 'admin-docs', title: 'Admin upgrade notes', stage: 'planned', after: ['admin-core'] },
];

/** The component fixture's 40 leads, with the density lead's plan added. */
export const LEADS: readonly LeadRowView[] = COMPONENT_LEADS.map(lead => lead.id === ADMIN_LEAD ? { ...lead, entries: ADMIN_ENTRIES } : lead);

const adminTask = (id: string, title: string, status: TaskOutline['sessions'][number]['status']): [string, TaskOutline] =>
  [id, { id, title, stage: 'active', project: STOREFRONT, sessions: [{ id: `${id}-0`, title, status }] }];

/** Started tasks of every lead in the study, as the workspace stream supplies them. */
export const LEAD_TASKS: ReadonlyMap<string, TaskOutline> = new Map([
  ...CHECKOUT_TASKS,
  adminTask('admin-core', 'Admin core and CLI', 'running'),
  adminTask('admin-zone', 'Drop zone.js in the admin', 'review'),
  adminTask('admin-forms', 'Typed forms migration', 'done'),
]);

const MINUTE = 60_000;
/** The study's clock: every age is relative to it, so captures are stable. */
export const NOW = Date.UTC(2026, 11, 7, 14, 30);
const ago = (minutes: number): number => NOW - minutes * MINUTE;

export const PROJECTS: readonly Project[] = [
  { id: 'api', ...PAYMENTS },
  { id: 'web', ...STOREFRONT },
  { id: 'ios', ...IOS },
];

const leadRef = (id: string) => {
  const row = LEADS.find(lead => lead.id === id)!;
  return { id: row.id, title: row.title, project: row.project };
};

/** Every kind of decision, each from a different lead. */
export const DECISIONS: readonly Decision[] = [
  {
    id: 'coupons-v1', kind: 'question', lead: leadRef('checkout'), version: 1, since: ago(18), blocks: 1, state: 'open',
    question: 'Remove the legacy coupon flow now, or keep a shim for iOS 3.2?',
    source: { taskId: 'coupons', sessionId: 'coupons-0', title: 'Remove legacy coupon flow', agent: CODEX },
    brief: {
      id: 'brief-coupons', title: 'Who still calls /v1/coupons',
      summary: 'The v1 coupon code is gone from the API (−640 lines, 311/311 tests pass). **One live caller remains**: iOS before 3.3 calls `/v1/coupons`, about **4%** of checkouts last week. The goal says mobile must keep working, so removing it is a product call.',
      evidence: [
        { kind: 'metric', label: 'iOS < 3.3', detail: '4.1% of checkouts' },
        { kind: 'file', label: 'payments/coupons/v1.ts', detail: '−640' },
        { kind: 'session', label: 'Remove legacy coupon flow', detail: 'turn 6' },
        { kind: 'pr', label: '#1934', detail: 'draft' },
      ],
      excerpt: { label: 'access log · /v1/coupons · last 7 days', lines: ['  GET /v1/coupons  ios/3.2.4  18,204', '  GET /v1/coupons  ios/3.2.1   2,117', '- GET /v1/coupons  web/*          0'] },
      source: 'From 2 sessions · 40 s read',
    },
    options: [
      { id: 'shim', label: 'Keep it behind a shim', detail: 'v1 answers from the new service and sends a deprecation header.', suggested: true },
      { id: 'remove', label: 'Remove it now', detail: 'iOS 3.2 checkouts fail until people update (about 4%).' },
      { id: 'wait', label: 'Wait for iOS 3.3 adoption', detail: 'The task pauses; the other tasks keep going.' },
    ],
  },
  {
    id: 'merge-angular', kind: 'approval', lead: leadRef('lead-3'), version: 2, since: ago(9), blocks: 0, state: 'open',
    question: 'Merge the Angular 22 upgrade into main?',
    source: { taskId: 'ng-core', sessionId: 'ng-core-0', title: 'Core and CLI', agent: CLAUDE },
    brief: {
      id: 'brief-angular', title: 'Angular 22: three PRs, green together',
      summary: 'Core, zone.js removal and Material are in three PRs that pass on their own and stacked: **1,204/1,204** tests, bundle **−38 kB**. Merging changes `main` for everyone.',
      evidence: [{ kind: 'pr', label: '#1931', detail: 'checks ✓' }, { kind: 'pr', label: '#1932', detail: 'checks ✓' }, { kind: 'metric', label: 'Bundle', detail: '−38 kB' }],
      source: 'From 3 reports · 20 s read',
    },
    options: [],
    approval: { action: 'Merge #1931, #1932, #1933 into main', summary: '41 files · checks passed', primaryLabel: 'Merge 3 PRs', deliberate: true },
  },
  {
    id: 'plan-dark', kind: 'plan', lead: leadRef('lead-6'), version: 1, since: ago(6), blocks: 0, state: 'open',
    question: 'Start these 3 tasks for Dark mode for account pages?',
    brief: null, options: [],
    plan: [
      { key: 'tokens', title: 'Theme tokens pass', brief: 'Map hard-coded colors to tokens.' },
      { key: 'contrast', title: 'Contrast audit', brief: 'Check 18 account screens in both themes.' },
      { key: 'screens', title: 'Screenshots for the changelog', brief: 'Both themes, every account page.', after: 'after 1 and 2' },
    ],
  },
  {
    id: 'stuck-ipad', kind: 'stuck', lead: leadRef('lead-8'), version: 1, since: ago(3), blocks: 1, state: 'open', escalatedBy: 'elevenex',
    question: 'Ship the iPad split-view fix behind a flag, or for everyone?',
    source: { taskId: 'ipad', sessionId: 'ipad-0', title: 'Fix iPad split-view crash', agent: CLAUDE },
    brief: {
      id: 'brief-ipad', title: 'The agent asked 12 minutes ago',
      summary: 'Its lead didn\'t answer within 10 minutes, so Elevenex brought the question to you. The fix stops the crash in 31 of 31 runs on iPadOS 19.',
      evidence: [{ kind: 'session', label: 'Fix iPad split-view crash', detail: 'turn 4' }],
      source: 'Written by Elevenex · 15 s read',
    },
    options: [
      { id: 'flag', label: 'Behind a flag', detail: 'Ships dark; you turn it on per cohort.', suggested: true },
      { id: 'everyone', label: 'For everyone', detail: 'Ships in the next build.' },
    ],
  },
];

/** A lead that stopped responding (the component fixture's second lead). */
export const STUCK: readonly StuckLead[] = [
  { lead: leadRef('lead-1'), since: ago(24), reason: 'stopped', pendingUpdates: 3 },
];

const task = (id: string, title: string, project: Project, sessions: TaskOutline['sessions']): TaskOutline =>
  ({ id, title, project, stage: 'active', sessions });

/** Eight tasks you drive yourself; one waits on you. */
export const MANUAL_TASKS: readonly TaskOutline[] = [
  task('limits', 'Rate-limit refunds', PROJECTS[0]!, [{ id: 'limits-plan', title: 'Limits per merchant tier?', status: 'attention' }]),
  task('flaky-mine', 'Investigate slow cart hydration', PROJECTS[1]!, [
    { id: 'hydrate', title: 'Profile cart hydration', status: 'running', diff: { add: 12, del: 3 } },
    { id: 'boot', title: 'Why 250ms boot?', status: 'done' },
  ]),
  task('a11y', 'Keyboard order in checkout', PROJECTS[1]!, [{ id: 'a11y-0', title: 'Fix tab order', status: 'review' }]),
  task('push', 'Push notification opt-in copy', PROJECTS[2]!, [{ id: 'push-0', title: 'Rewrite the opt-in sheet', status: 'done' }]),
  task('ledger', 'Ledger export to CSV', PROJECTS[0]!, [{ id: 'ledger-0', title: 'CSV export endpoint', status: 'running' }]),
  task('search', 'Search result ranking', PROJECTS[1]!, [{ id: 'search-0', title: 'Boost exact matches', status: 'done' }]),
  task('widgets', 'Home screen widgets', PROJECTS[2]!, [{ id: 'widgets-0', title: 'Small widget layout', status: 'queued' }]),
  task('sentry', 'Sentry release tags', PROJECTS[0]!, [{ id: 'sentry-0', title: 'Tag releases on deploy', status: 'done' }]),
];

/** First time each of your own questions was seen, for the oldest-first merge. */
export const ATTENTION_SINCE: ReadonlyMap<string, number> = new Map([['attention:limits:limits-plan', ago(12)]]);

const event = (id: string, kind: WakeEvent['kind'], title: string, summary: string, minutes: number, extra: Partial<WakeEvent> = {}): WakeEvent =>
  ({ id, kind, task: { taskId: title.toLowerCase().replace(/\W+/g, '-'), title }, sessionId: `${id}-session`, agent: CLAUDE, summary, at: ago(minutes), ...extra });

/** Silent updates the lead handled alone; they collapse into one Activity line. */
export const ACTIVITY: readonly LeadActivityUpdate[] = [
  { id: 'u1', at: ago(16), actions: ['answered'], answer: 'Answered: use the staging card for 3DS.',
    events: [event('a1', 'asked', 'E2E checkout tests', 'Which card should the 3DS spec use?', 16)] },
  { id: 'u2', at: ago(13), actions: ['started'], answer: 'Started Speed up the payments CI build in the freed slot.',
    events: [event('a2', 'reported', 'Idempotent payment retries', 'Idempotency keys on every charge; 200/200 retry runs pass.', 13, {
      report: 'Every charge now carries an idempotency key.\n\n- 200/200 retry runs pass.\n- Draft **PR #1931** is open.', facts: ['+92 −12', '200/200 passed', 'PR #1931'] })] },
  { id: 'u3', at: ago(8), actions: ['messaged'], answer: 'Asked it to check the signature verifier first.',
    events: [event('a3', 'quiet', 'Harden webhook signature checks', 'No activity for 11 minutes; nothing running.', 8)] },
  { id: 'u4', at: ago(4), actions: ['answered'], answer: 'Answered: use the accessible blue.',
    events: [event('a4', 'asked', 'Receipt email contrast', 'Brand blue or the accessible blue?', 4, { agent: CODEX })] },
];

/** Further silent updates the study can deliver one at a time. */
export const MORE_ACTIVITY: readonly LeadActivityUpdate[] = [
  { id: 'u5', at: NOW, actions: ['answered'], answer: 'Answered: keep the old fixture.',
    events: [event('a5', 'asked', 'E2E checkout tests', 'Keep the old card fixture or regenerate it?', 0)] },
  { id: 'u6', at: NOW, actions: ['started'], answer: 'Started Regenerate the SDK clients.',
    events: [event('a6', 'long_command', 'Speed up the payments CI build', '`pnpm test` has run for 45 minutes; still producing output.', 0, { agent: CODEX })] },
  { id: 'u7', at: NOW, actions: ['messaged'], answer: 'Told it the person prefers fewer mocks.',
    events: [event('a7', 'you', 'E2E checkout tests', 'You: use real 3DS sandboxes where you can.', 0, { agent: undefined })] },
];

/** The notable update: an agent asked, and the lead brought it to you. */
export const COUPONS_ASK: readonly WakeEvent[] = [
  event('n1', 'asked', 'Remove legacy coupon flow', 'One live caller of /v1/coupons remains (iOS < 3.3). Remove it anyway?', 18, { agent: CODEX }),
];

export const PLAN_STEPS: readonly WorkStep[] = [
  { id: 'read', kind: 'read', detail: 'payments/', status: 'done', meta: '14 files' },
  { id: 'search', kind: 'search', detail: '/v1/coupons', status: 'done', meta: '6 results' },
  { id: 'start-1', kind: 'tool', icon: 'plus', verb: 'Started', detail: 'Idempotent payment retries', status: 'done' },
  { id: 'start-2', kind: 'tool', icon: 'plus', verb: 'Started', detail: 'Remove legacy coupon flow', status: 'done' },
  { id: 'start-3', kind: 'tool', icon: 'plus', verb: 'Started', detail: 'E2E checkout tests', status: 'done' },
];

export const COUPON_STEPS: readonly WorkStep[] = [
  { id: 'say', kind: 'say', text: 'Mobile support is a product call, not something the goal answers. Writing a brief.' },
  { id: 'read-support', kind: 'read', detail: 'docs/mobile-support.md', status: 'done' },
  { id: 'brief', kind: 'create', icon: 'brief', verb: 'Wrote', detail: 'brief · Who still calls /v1/coupons', status: 'done' },
];
