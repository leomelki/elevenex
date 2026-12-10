import { createTestDb } from '../database/testing/create-test-db.js';
import * as schema from '../database/schema/index.js';
import { readProjectActivity } from './desktop-project-activity.js';

describe('readProjectActivity', () => {
  let database: ReturnType<typeof createTestDb>;
  const statuses = new Map<number, string>();
  const source = {
    priorityCandidateIds: () => [...statuses.keys()],
    turnStatus: (session: { id: number }) => statuses.get(session.id) ?? 'idle',
  };

  beforeEach(() => {
    database = createTestDb();
    statuses.clear();
  });
  afterEach(() => database.sqlite.close());

  function fixture() {
    const db = database.db;
    const project = db
      .insert(schema.projects)
      .values({ name: 'Payments' })
      .returning()
      .get();
    const repo = db
      .insert(schema.repos)
      .values({ projectId: project.id, name: 'api', path: '/api' })
      .returning()
      .get();
    const lead = (
      title: string,
      values: Partial<typeof schema.orchestrators.$inferInsert> = {},
    ) =>
      db
        .insert(schema.orchestrators)
        .values({
          projectId: project.id,
          repoId: repo.id,
          requestId: title,
          fingerprint: title,
          title,
          goal: title,
          autonomy: 'auto',
          taskPreset: { provider: 'claude' },
          leadAgent: { provider: 'codex' },
          ...values,
        })
        .returning()
        .get();
    const checkout = lead('Checkout revamp');
    const task = (name: string, owner: number | null) =>
      db
        .insert(schema.workspaces)
        .values({
          repoId: repo.id,
          name,
          path: `/api/${name}`,
          ownerOrchestratorId: owner,
        })
        .returning()
        .get();
    const session = (workspaceId: number, status: string) => {
      const row = db
        .insert(schema.sessions)
        .values({
          repoId: repo.id,
          workspaceId,
          branchName: 'b',
          worktreePath: '/w',
        })
        .returning()
        .get();
      statuses.set(row.id, status);
      return row;
    };
    const entry = db
      .insert(schema.orchestratorPlanEntries)
      .values({
        orchestratorId: checkout.id,
        entryKey: 'coupons',
        position: 0,
        title: 'Coupons',
        brief: '',
        doneWhen: '',
        reportSpec: '',
        scope: [],
        after: [],
        base: 'default',
      })
      .returning()
      .get();
    const route = (sessionId: number, pendingKey: string | null) =>
      db
        .insert(schema.orchestratorActivity)
        .values({
          sessionId,
          orchestratorId: checkout.id,
          entryId: entry.id,
          ownershipVersion: 0,
          pendingKey,
        })
        .run();
    const decide = (
      values: Partial<typeof schema.orchestratorDecisions.$inferInsert>,
    ) =>
      db
        .insert(schema.orchestratorDecisions)
        .values({
          orchestratorId: checkout.id,
          kind: 'question',
          question: 'Keep a shim?',
          options: [],
          ...values,
        })
        .run();
    return { db, project, checkout, lead, task, session, route, decide };
  }

  it('keeps ordinary attention unless lead-aware counts are requested', async () => {
    const { project, checkout, task, session, route, decide } = fixture();
    const led = task('coupons', checkout.id);
    const routed = session(led.id, 'attention');
    route(routed.id, 'pa_1');
    decide({});
    const plain = await readProjectActivity(database.db, source);
    expect(plain.byProject.get(project.id)).toEqual({
      running: 0,
      attention: 1,
    });
  });

  it('counts each ask once: routed questions are the lead’s, decisions and failing leads are yours', async () => {
    const { db, project, checkout, lead, task, session, route, decide } =
      fixture();
    const mine = task('mine', null);
    session(mine.id, 'attention');
    session(mine.id, 'failed');
    session(mine.id, 'running');

    const led = task('coupons', checkout.id);
    // Routed to its lead: not yours; its escalated decision counts instead.
    const routed = session(led.id, 'attention');
    route(routed.id, 'pa_1');
    decide({ sourceSessionId: routed.id, pendingActionKey: 'pa_1' });
    // Not routed yet (or an ask the lead can't take): still yours, and a decision
    // raised from it adds nothing.
    const unrouted = session(led.id, 'attention');
    route(unrouted.id, null);
    decide({
      sourceSessionId: unrouted.id,
      kind: 'stuck',
      escalatedBy: 'elevenex',
    });
    // A failed led agent is still visible attention.
    session(led.id, 'failed');
    // A lead-level decision without a source.
    decide({ kind: 'approval', question: 'Merge #1931?' });
    // Settled or drafting decisions never count.
    decide({ state: 'answered' });
    decide({ state: 'drafting' });

    // A lead that stopped responding counts once; with its own stuck decision, only the decision counts.
    lead('Search', { health: 'stuck' });
    const failed = lead('Docs', { health: 'failed' });
    db.insert(schema.orchestratorDecisions)
      .values({
        orchestratorId: failed.id,
        kind: 'stuck',
        question: 'Docs stopped responding',
        options: [],
        escalatedBy: 'elevenex',
      })
      .run();
    lead('Closed', { health: 'stuck', state: 'closed' });

    const counts = await readProjectActivity(db, source, { leads: true });
    // mine: attention + failed (2); led: unrouted (1) + failed agent (1);
    // decisions: routed escalation (1) + approval (1) + Docs stuck decision (1); Search stuck lead (1).
    expect(counts.byProject.get(project.id)).toEqual({
      running: 1,
      attention: 8,
    });
    expect(counts.total).toEqual({ running: 1, attention: 8 });
  });

  it('ignores hidden projects and closed leads for decisions', async () => {
    const { db, project, checkout, decide } = fixture();
    decide({});
    db.update(schema.orchestrators).set({ state: 'closed' }).run();
    expect(
      (await readProjectActivity(db, source, { leads: true })).byProject.get(
        project.id,
      ),
    ).toBeUndefined();
    db.update(schema.orchestrators).set({ state: 'active' }).run();
    db.update(schema.projects).set({ hidden: true }).run();
    expect(
      (await readProjectActivity(db, source, { leads: true })).total,
    ).toEqual({ running: 0, attention: 0 });
    expect(checkout.id).toBeGreaterThan(0);
  });
});
