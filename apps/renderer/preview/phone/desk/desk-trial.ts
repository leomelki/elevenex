import type { LeadCard, LeadDetail, LeadGoal, LeadPage, LeadQuestion, LeadTalk, LeadWorker } from '@elevenex/shared';

/** Shared by the isolated phone tests and capture. IDs identify conversations in the gallery's phone fixture. */
export function deskTrial() {
  const now = Date.now(), candidate = 'b91df6dc935a64a7731cfdf5a415664b60fe023a';
  const minute = (ago: number) => now - ago * 60_000;
  const worker = (task: number, name: string, patch: Partial<LeadWorker> = {}): LeadWorker => ({
    task, session: task + 90, name, agent: 'Codex', state: 'planned', role: 'builder', group: 'Implementation',
    branch: 'work/' + task, scope: ['src/maps'], after: [], brief: 'Keep existing callers working.',
    changed: 1, tip: null, note: '', ...patch,
  });
  const goal = (task: number, project: number, title: string, patch: Partial<LeadGoal> = {}): LeadGoal => ({
    task, project, title, session: task + 90, branch: 'work/' + task, candidate, revision: 6, next: 'Review the changes',
    paused: false, brief: title, summary: title, criteria: [], used: 2, workers: [], proof: null, changes: [],
    canUndo: false, question: null, limits: { parallel: 3, assignments: 24, integrate: true,
      builder: null, investigator: null, verifier: null }, ...patch,
  });
  const question: LeadQuestion = {
    id: '2456a763-e49d-4c48-b339-a855ec3f6222', deferred: false, choice: {
      title: 'Which maps should we save for offline use?',
      reason: 'Two agents need a download limit.', evidence: 'The smallest test phone had 100 MB free.',
      waiting: 'Download and search are waiting', continues: 'Map styling can continue.', delegable: false,
      measures: ['Storage', 'Download', 'Coverage'], better: [0, 0, 1], recommend: 0,
      options: [
        { title: 'Route areas', values: ['42 MB per route', '14 seconds', 'Planned route'], risk: 'Detours may need a connection.',
          impacts: [{ task: 16, brief: 'Index only the tiles on the route.' }] },
        { title: 'Entire cities', values: ['280 MB per city', '94 seconds', 'All city streets'], risk: 'Large cities may fill the phone.',
          impacts: [{ task: 16, brief: 'Index the entire city in one pass.' }, { task: 13, brief: 'Keep zoom smooth while files download.' }] },
        { title: 'Choose a radius for each download', values: ['80 MB on average', '26 seconds', 'Nearby streets'],
          risk: 'The download needs another choice.', impacts: [] },
      ],
    },
  };
  const maps = goal(12, 2, 'Offline maps', {
    branch: 'work/offline-maps', question, next: 'Choose what to download',
    criteria: ['Search while offline', 'Pan and zoom smoothly'],
    workers: [
      worker(16, 'Rebuild the search index', { state: 'blocked', note: 'Needs a download boundary.' }),
      worker(13, 'Smooth map zoom', { state: 'assigned', note: 'Checking memory use.' }),
    ],
  });
  const retry = goal(11, 1, 'Retry failed payments', {
    branch: 'fix/retries', summary: 'Network errors retry once. Declined cards stop immediately.',
    brief: 'Protect customers from duplicate charges when the network drops.', next: 'Try the retry flow',
    criteria: ['Keep one payment key', 'Return faster after timeout', 'Show a readable retry summary'],
    workers: [
      worker(20, 'Keep one payment key', { state: 'integrated', scope: ['src/billing'], tip: candidate }),
      worker(18, 'Check retries', { state: 'checked', role: 'verifier', scope: [], group: 'Verification' }),
    ],
    moments: [
      { revision: 6, kind: 'passed', text: 'All three checks passed', task: 18, at: minute(2) },
      { revision: 5, kind: 'joined', text: 'Merged retry handling', task: 20, at: minute(5) },
    ],
    proof: {
      task: 18, session: 108, checker: 'Codex', candidate, stale: false, accepted: false,
      gaps: '', risk: '', undo: 'Revert the retry change on the task branch.', attempts: [1, 2, 1],
      checkedAt: minute(2), headline: 'Declined cards no longer trigger retries',
      open: [{ kind: 'untested', text: 'Spotty cellular connections' }, { kind: 'risk', text: 'Old clients can retry twice' }],
      result: { id: 'retry-strategy', version: 2, title: 'Retry strategy' },
      checks: [
        { criterion: 'Keep one payment key', verdict: 'passed', observation: 'A dropped response never created another charge.',
          proof: { kind: 'count', value: 34, unit: 'tests', items: ['One key across attempts', 'No retries on declines'] } },
        { criterion: 'Return faster after timeout', verdict: 'passed', observation: 'Measured over 50 runs with a local server.',
          proof: { kind: 'change', before: 3.8, after: 2.1, unit: 'seconds' } },
        { criterion: 'Show a readable retry summary', verdict: 'passed', observation: 'Read the whole summary at phone width.',
          proof: { kind: 'shots', shots: [{ id: 'retry-summary', version: 7, label: 'Retry summary' }] } },
      ],
    },
  });
  const talk = (id: number, text: string, reply: string, patch: Partial<LeadTalk> = {}): LeadTalk => ({
    id: '84c45ca8-89e2-4721-944a-1e85bd77c00' + id, at: minute(id), text, reply, state: 'answered',
    cut: false, tasks: [], unread: 2, ...patch,
  });
  const notes = goal(14, 3, 'Notebook sync', {
    summary: 'Keep pinned notes and older attachments in sync.', next: 'Verify the offline merge',
    brief: 'Never lose the last edit when two devices change the same notebook.',
    criteria: ['Sync pinned notebooks', 'Recover a conflicting edit'], used: 7,
    workers: [
      worker(17, 'Sort shared notebooks', { state: 'assigned', scope: ['src/notes'], brief: 'Preserve the order of pinned notes across devices.' }),
      worker(22, 'Reconcile offline attachments', { state: 'held', scope: ['src/files'], note: 'Checkpoint saved. Dispatch stopped.' }),
      worker(25, 'Import meeting notes', { state: 'returned', role: 'investigator', group: 'Discovery', note: 'One import case reproduced.' }),
      worker(26, 'Verify document export', { state: 'planned', after: [17], role: 'verifier', group: 'Verification', scope: [] }),
    ],
    moments: [
      { revision: 6, kind: 'added', at: minute(5), text: 'Started sorting shared notebooks', task: 17 },
      { revision: 4, kind: 'returned', at: minute(8), text: 'Reproduced missing imports', task: 25 },
      { revision: 1, kind: 'plan', at: minute(22), text: 'Planned sync work', task: null },
    ],
  });
  const routes = goal(19, 2, 'Route suggestions', {
    question: { ...question, id: '03a42fdd-2184-46da-8a4c-88a67c7ac662', choice: { ...question.choice, delegable: true,
      title: 'How should we label alternate routes?', reason: 'People compare routes while driving.',
      evidence: 'The short label fits on three devices.', waiting: 'One designer is waiting', continues: 'Routing work continues.',
      measures: ['Name length'], better: [-1], recommend: 1, options: [
        { title: 'Road name', values: ['Up to 40 characters'], risk: 'Long names can wrap.', impacts: [] },
        { title: 'Travel time', values: ['8 characters'], risk: 'Road names stay hidden.', impacts: [] },
      ] } },
  });
  const waiting = goal(21, 2, 'Keyboard shortcuts', { limits: { ...notes.limits, parallel: null, assignments: null } });
  const finished = goal(28, 1, 'Scheduled transfers', { closed: { remote: 'origin', at: minute(32) }, published: { remote: 'origin', candidate } });
  const details: LeadDetail[] = [
    { goal: maps, live: [{ session: 103, status: 'running', agent: 'Codex', doing: 'Measuring frame time' }], problem: null },
    { goal: routes, live: [], problem: null },
    { goal: retry, live: [], problem: null },
    { goal: notes, started: { 107: minute(4), 104: minute(6) }, live: [
      { session: 104, agent: 'Claude', status: 'running', harness: 'claude', doing: 'Comparing device logs' },
      { session: 107, agent: 'Codex', status: 'running', harness: 'codex', doing: 'Sorting pinned notes' },
    ], talks: [
      talk(1, 'Any remaining gaps?', '', { state: 'replying' }),
      talk(2, 'Which import broke?', 'A blank meeting note caused the import to stop.'),
      talk(3, 'Can you keep the order of starred notes?', 'Yes. **Pinned notes** now stay in the same order across devices. A second agent is checking imports.', { tasks: [17, 25] }),
    ], problem: null },
    { goal: waiting, live: [], problem: null, talks: [talk(4, 'Test an external keyboard.', '', { state: 'waiting', held: true, unread: 0 })] },
    { goal: finished, live: [], problem: null },
  ];
  return details;
}

export function deskPage(details: readonly LeadDetail[], legacy = false): LeadPage {
  const items = details.flatMap<LeadCard>(({ goal, talks }) => {
    if (goal.task === 28 && goal.closed) return [];
    const proof = goal.proof, q = goal.question;
    const owner = ['All', 'Atlas', 'Orbit', 'Slate'][goal.project];
    const unread = talks?.filter(talk => talk.state === 'answered' || talk.state === 'stopped') ?? [];
    const pinned = unread.at(-1) ?? talks?.[0];
    return [{
      task: goal.task, session: goal.session, title: goal.title, project: goal.project,
      projectName: owner, revision: goal.revision, next: goal.next, paused: goal.paused, done: 0,
      children: goal.workers.map(w => ({ task: w.task, session: w.session, name: w.name, state: w.state })),
      question: q && { id: q.id, deferred: q.deferred, title: q.choice.title, reason: q.choice.reason,
        urgent: goal.task === 12, created: Date.now() - 3_600_000, blocked: goal.task === 12 ? 2 : 1 },
      accepted: !!proof?.accepted, stale: !!proof?.stale, closing: !!goal.closed, headline: proof?.headline,
      checks: goal.criteria.map((_, i) => proof?.stale ? 'open' : proof?.checks[i]?.verdict ?? 'open'),
      talks: pinned ? [{ ...pinned, unread: unread.length }] : [], stopped: !!pinned?.held,
    }];
  });
  return { items, more: false, optionalLeadLimits: !legacy, started: { 107: Date.now() - 240_000 }, running: [103, 104, 107],
    requests: [{ task: 15, session: 105, name: 'Faster exports', project: 1, projectName: 'Atlas' }],
    closed: details.flatMap(({ goal }) => goal.task === 28 && goal.closed ? [{ task: goal.task, title: goal.title,
      project: goal.project, session: goal.session, revision: goal.revision, published: !!goal.closed.remote }] : []),
  };
}
