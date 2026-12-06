/** Synthetic data for the leads design study. Preview-only. */
import type { Project, TaskOutline } from '../../src/app/tasks/task.models';
import type { WorkStep } from '../../src/app/conversation/conversation.models';
import type { CrewAgent, Decision, LeadSummary, LeadTask, WakeEvent } from './lead.models';

export const CLAUDE: CrewAgent = { harness: 'claude', mark: 'CC', label: 'Claude Code · Sonnet' };
export const CODEX: CrewAgent = { harness: 'codex', mark: 'CX', label: 'Codex · GPT-5' };

export const PROJECTS: readonly Project[] = [
  { id: 'api', name: 'Payments API', initials: 'PA', hue: 'ocean', attention: 1, running: 1 },
  { id: 'web', name: 'Storefront web', initials: 'SW', hue: 'rust', running: 2 },
  { id: 'ios', name: 'iOS app', initials: 'iO', hue: 'plum', attention: 1, running: 1 },
  { id: 'docs', name: 'Docs site', initials: 'DS', hue: 'steel' },
];

const [payments, storefront, ios] = PROJECTS as [Project, Project, Project, Project];

export const CHECKOUT_TASKS: readonly LeadTask[] = [
  {
    id: 'retries', title: 'Idempotent payment retries', status: 'done', agent: CLAUDE, time: '12m',
    brief: 'One idempotency key per charge; prove retries never bill twice.',
    line: 'Idempotency keys on every charge; 200/200 retry runs pass.',
    branch: 'fix/idempotent-retries', diff: { add: 92, del: 12 }, pr: '#482',
  },
  {
    id: 'coupons', title: 'Remove legacy coupon flow', status: 'attention', agent: CODEX, time: '4m',
    brief: 'Delete the v1 coupon code path; keep mobile working.',
    line: 'Keep /v1/coupons for mobile 3.2?',
    branch: 'chore/remove-coupons-v1', diff: { add: 210, del: 640 },
  },
  {
    id: 'e2e', title: 'E2E checkout tests', status: 'running', agent: CLAUDE, time: '6m',
    brief: 'Cover card, 3DS challenge and retry paths end to end.',
    line: 'Writing the 3DS challenge spec',
    branch: 'test/checkout-e2e', diff: { add: 144, del: 3 },
  },
  {
    id: 'docs', title: 'Update payments docs', status: 'queued', planned: true, after: 'after 1 and 2', agent: CLAUDE,
    brief: 'Document retries and the coupon change for integrators.',
    line: 'Starts when retries and coupons are done',
  },
];

export const LEADS: readonly LeadSummary[] = [
  {
    id: 'checkout', title: 'Checkout revamp', project: payments, status: 'done', autonomy: 'auto', decisions: 1,
    line: '1 decision · 1 working', tasks: CHECKOUT_TASKS,
  },
  {
    id: 'dark', title: 'Dark mode for settings', project: storefront, status: 'running', autonomy: 'ask', decisions: 0,
    line: 'Planning the work',
    tasks: [
      { id: 'tokens', title: 'Theme tokens pass', status: 'running', agent: CLAUDE, time: '3m', line: 'Mapping 42 hard-coded colors to tokens', branch: 'feat/settings-tokens', diff: { add: 61, del: 58 } },
      { id: 'contrast', title: 'Contrast audit', status: 'running', agent: CODEX, time: '2m', line: 'Checking 18 settings screens in both themes', askedLead: true },
    ],
  },
  {
    id: 'angular', title: 'Upgrade to Angular 22', project: storefront, status: 'review', autonomy: 'auto', decisions: 1, unread: true,
    line: '3 PRs ready',
    tasks: [
      { id: 'core', title: 'Core and CLI', status: 'done', agent: CLAUDE, time: '41m', line: 'Builds; 1,204/1,204 tests pass.', pr: '#1931', diff: { add: 380, del: 402 } },
      { id: 'zoneless', title: 'Drop zone.js', status: 'done', agent: CODEX, time: '33m', line: 'Zoneless; no test changes needed.', pr: '#1932', diff: { add: 96, del: 211 } },
      { id: 'material', title: 'Material 22', status: 'done', agent: CLAUDE, time: '28m', line: '3 deprecated APIs replaced.', pr: '#1933', diff: { add: 74, del: 81 } },
    ],
  },
  {
    id: 'sentry', title: 'Triage Sentry crashes', project: ios, status: 'done', autonomy: 'auto', decisions: 1,
    line: '1 decision · 1 working',
    tasks: [
      { id: 'image-cache', title: 'Fix ImageCache crash', status: 'attention', agent: CLAUDE, time: '18m', line: 'Silence it until 4.2?', branch: 'fix/image-cache', diff: { add: 18, del: 4 } },
      { id: 'login', title: 'Login timeout on 5G', status: 'running', agent: CODEX, time: '9m', line: 'Reproducing with network conditioner', branch: 'fix/login-timeout' },
    ],
  },
];

export const DECISIONS: readonly Decision[] = [
  {
    id: 'coupons-v1', leadId: 'checkout', leadTitle: 'Checkout revamp', project: payments,
    from: { title: 'Remove legacy coupon flow', agent: CODEX },
    question: 'Keep /v1/coupons for mobile 3.2?', age: '4m', blocks: 1,
    options: [
      { label: 'Keep it behind a shim', detail: 'A 40-line shim maps v1 to v2. The cleanup ships today; the endpoint goes after 15 January.', suggested: true },
      { label: 'Remove it now', detail: '3.2 users see “Coupon not valid” until they update. No other client is affected.' },
    ],
    brief: {
      id: 'brief-coupons', title: 'Who still calls /v1/coupons',
      summary: 'Removing the legacy flow deletes `/v1/coupons`. Mobile **3.2** still calls it for about **12%** of checkouts; 3.3 and later use `/v2/coupons`. The forced update to 3.3 ships on 15 January.',
      excerpt: {
        label: 'payments/coupons/router.ts',
        lines: [
          '  router.get("/v2/coupons/:code", v2.lookup);',
          '- router.get("/v1/coupons/:code", v1.lookup);',
          '+ router.get("/v1/coupons/:code", v1Shim(v2.lookup));',
        ],
      },
      evidence: [
        { kind: 'metric', label: 'coupon_v1_calls', detail: '18.4k in 7 days' },
        { kind: 'file', label: 'payments/coupons/v1.ts' },
        { kind: 'session', label: 'Remove legacy coupon flow', detail: 'turn 3' },
      ],
      source: 'From 2 sessions · 40 s read',
    },
  },
  {
    id: 'image-cache', leadId: 'sentry', leadTitle: 'Triage Sentry crashes', project: ios,
    from: { title: 'Fix ImageCache crash', agent: CLAUDE },
    question: 'Silence the ImageCache crash until 4.2?', age: '18m', blocks: 1,
    options: [
      { label: 'Silence it until 4.2', detail: 'Alerts stop for iOS 17.0; nothing ships.', suggested: true },
      { label: 'Ship the workaround', detail: '+40 ms per image on iOS 17.0; the crash goes away.' },
    ],
    brief: {
      id: 'brief-image-cache', title: 'An Apple decoder bug on iOS 17.0',
      summary: 'The crash is inside Apple’s image decoder and only on iOS **17.0** (0.3% of sessions). Version 4.2 drops iOS 17.0 in February.',
      evidence: [
        { kind: 'metric', label: 'crash-free sessions', detail: '99.7% on 17.0' },
        { kind: 'link', label: 'Sentry IOS-8812' },
        { kind: 'file', label: 'ImageCache/Decoder.swift' },
      ],
      source: 'From 1 session · 30 s read',
    },
  },
  {
    id: 'merge-angular', leadId: 'angular', leadTitle: 'Upgrade to Angular 22', project: storefront,
    question: 'Merge the three upgrade PRs together?', age: '26m', blocks: 0,
    options: [
      { label: 'Merge all three', detail: 'CI passed on the combined branch; one merge, no rebases.', suggested: true },
      { label: 'One at a time', detail: 'Two rebases and two more CI runs, about 40 minutes.' },
      { label: 'Not yet', detail: 'I’ll keep them open and up to date with main.' },
    ],
    brief: {
      id: 'brief-angular', title: 'Three PRs, green together',
      summary: '**#1931**, **#1932** and **#1933** pass CI on their own and together (checked on a scratch branch). Merging leaves the repository on Angular 22 with zoneless change detection.',
      evidence: [
        { kind: 'pr', label: '#1931', detail: '+380 −402' },
        { kind: 'pr', label: '#1932', detail: '+96 −211' },
        { kind: 'pr', label: '#1933', detail: '+74 −81' },
      ],
      source: 'Written by the lead · 20 s read',
    },
  },
];

export const RETRIES_REPORT: WakeEvent = {
  id: 'w-retries', kind: 'reported', task: 'Idempotent payment retries', agent: CLAUDE, time: '12m',
  summary: 'Idempotency keys on every charge; 200 of 200 retry runs pass. Draft PR #482 is open.',
  report: 'Every charge now carries an idempotency key, generated once per payment and reused across retries.\n\n- `payments/client.ts` sends the key; `payments/retry.ts` keeps it across attempts.\n- Ran the retry suite 200 times: no double charge, no timeout.\n- Opened **PR #482** as a draft.',
  facts: ['+92 −12', '200/200 passed', 'PR #482'],
};

export const COUPONS_ASK: WakeEvent = {
  id: 'w-coupons', kind: 'asked', task: 'Remove legacy coupon flow', agent: CODEX, time: '4m',
  summary: 'Mobile 3.2 still calls /v1/coupons. Keep it behind a shim, or remove it?',
  report: 'I found one live caller of `/v1/coupons`: the mobile app before 3.3 (`CouponService.swift` in the iOS repo, still shipping). Removing the route breaks coupons there. I can add a small shim that maps v1 to v2, or remove it now. Which do you want?',
};

export const E2E_ASK: WakeEvent = {
  id: 'w-e2e-ask', kind: 'asked', task: 'E2E checkout tests', agent: CLAUDE, time: 'now',
  summary: 'Use the staging Stripe keys or the local mocks for the 3DS spec?',
};

export const E2E_REPORT: WakeEvent = {
  id: 'w-e2e', kind: 'reported', task: 'E2E checkout tests', agent: CLAUDE, time: 'now',
  summary: '3 specs added (card, 3DS challenge, retry); 64 of 64 pass, 20 runs in a row.',
  report: 'Added `checkout-card.spec.ts`, `checkout-3ds.spec.ts` and `checkout-retry.spec.ts`, all against the local mocks.\n\n- 64/64 pass; ran the suite 20 times in a row with no flake.\n- Opened **PR #486** as a draft.',
  facts: ['+212 −3', '64/64 passed', 'PR #486'],
};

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

/** Fix flaky checkout test, once you hand it to Checkout revamp. */
export const FLAKY_LEAD_TASK: LeadTask = {
  id: 'flaky', title: 'Fix flaky checkout test', status: 'running', agent: CLAUDE, time: 'now',
  brief: 'Handed over by you: make the checkout suite pass 50 runs in a row.',
  line: 'Reproducing the flake locally', branch: 'fix/flaky-checkout', diff: { add: 92, del: 35 },
};

export const HANDED_EVENT: WakeEvent = {
  id: 'w-handed', kind: 'handed', task: 'Fix flaky checkout test', agent: CLAUDE, time: 'now',
  summary: 'You gave this task to the lead. Its agent and its session stay as they are.',
};

export const TOOK_EVENT: WakeEvent = {
  id: 'w-took', kind: 'took', task: 'Remove legacy coupon flow', agent: CODEX, time: 'now',
  summary: 'You took this task over. It no longer reports here.',
};

export const ANGULAR_REPORTS: readonly WakeEvent[] = [
  { id: 'w-core', kind: 'reported', task: 'Core and CLI', agent: CLAUDE, time: '41m', summary: 'Builds; 1,204 of 1,204 tests pass. PR #1931.', facts: ['+380 −402', 'PR #1931'] },
  { id: 'w-zone', kind: 'reported', task: 'Drop zone.js', agent: CODEX, time: '33m', summary: 'Zoneless change detection; no test changes needed. PR #1932.', facts: ['+96 −211', 'PR #1932'] },
  { id: 'w-material', kind: 'reported', task: 'Material 22', agent: CLAUDE, time: '28m', summary: '3 deprecated APIs replaced. PR #1933.', facts: ['+74 −81', 'PR #1933'] },
];

export const MANUAL_TASKS: readonly TaskOutline[] = [
  {
    id: 'flaky', title: 'Fix flaky checkout test', project: payments, stage: 'active',
    sessions: [
      { id: 'reproduce', title: 'Reproduce flake locally', status: 'running', diff: { add: 92, del: 35 } },
      { id: 'boot', title: 'Why 250ms boot?', status: 'done' },
    ],
  },
  {
    id: 'limits', title: 'Rate-limit refunds', project: payments, stage: 'active',
    sessions: [{ id: 'limits-plan', title: 'Limits per merchant tier', status: 'attention' }],
  },
];
