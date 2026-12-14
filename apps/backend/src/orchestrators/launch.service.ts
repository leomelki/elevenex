import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  OnApplicationBootstrap,
  OnModuleDestroy,
} from '@nestjs/common';
import { and, asc, count, eq, gt, inArray, isNull, ne } from 'drizzle-orm';
import type { LeadInput } from '@elevenex/shared';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { getElevenexDataRoot } from '../config/app-data-paths.js';
import { isLeadDirectory } from '../workspaces/lead-directory.js';
import { AgentRuntimeRegistryService } from '../agent-runtime/agent-runtime-registry.service.js';
import {
  appSettings,
  orchestratorLaunches as launches,
  orchestrators as leads,
  orchestratorPlanEntries as entries,
  repos,
  projects,
  workspaces,
} from '../database/schema/index.js';
import { TasksService } from '../tasks/tasks.service.js';
import { TaskGitService, taskBranchSlug } from '../tasks/task-git.service.js';
import type { TaskSetup } from '../tasks/task.types.js';
import { describeSavedRef } from '../git/remote-ref-refresh.js';
import { SessionsService } from '../sessions/sessions.service.js';
import { NavigationEventsService } from '../navigation/navigation-events.service.js';
import { OrchestratorBoard } from './board.service.js';
import { enqueue, fingerprint, touch } from './orchestrator-events.js';
import { sessionAgentPrompt } from '../sessions/session-agent-message.js';
import { assignmentText } from './instructions.js';
import { defaultLeadTitle } from './lead-title.js';
import { MessageStoreService } from './message-store.service.js';

type Launch = typeof launches.$inferSelect;
type Lead = typeof leads.$inferSelect;
type Entry = typeof entries.$inferSelect;
const activeStages = ['starting', 'working'] as const;
@Injectable()
export class OrchestratorLaunches
  implements OnApplicationBootstrap, OnModuleDestroy
{
  private readonly log = new Logger(OrchestratorLaunches.name);
  private readonly lifetime = new AbortController();
  private readonly preparing = new Map<string, Promise<void>>();
  private readonly leadCheckouts = new Map<number, number>();
  private queueTimer?: ReturnType<typeof setTimeout>;
  private get db() {
    return this.board.db;
  }
  constructor(
    private readonly board: OrchestratorBoard,
    private readonly tasks: TasksService,
    private readonly git: TaskGitService,
    private readonly sessions: SessionsService,
    private readonly runtime: AgentRuntimeRegistryService,
    private readonly navigation: NavigationEventsService,
    private readonly messages: MessageStoreService = new MessageStoreService(board.db),
  ) {}
  onApplicationBootstrap() {
    this.navigation.on('orchestrator-changed', this.schedule);
    this.navigation.on('task-preparation-stage', this.checkoutProgress);
    this.recover().catch((e) => this.log.error(e));
  }
  onModuleDestroy() {
    this.lifetime.abort();
    this.navigation.off('orchestrator-changed', this.schedule);
    this.navigation.off('task-preparation-stage', this.checkoutProgress);
    this.leadCheckouts.clear();
    clearTimeout(this.queueTimer);
  }
  private readonly checkoutProgress = (taskId: number) => {
    const leadId = this.leadCheckouts.get(taskId);
    if (leadId !== undefined) this.navigation.orchestratorPreparationChanged(leadId);
  };
  private async recover() {
    let last = '';
    for (;;) {
      const rows = this.db
        .select()
        .from(launches)
        .where(
          and(
            gt(launches.key, last),
            inArray(launches.state, ['dispatching', 'preparing']),
          ),
        )
        .orderBy(asc(launches.key))
        .limit(12)
        .all();
      if (!rows.length || this.lifetime.signal.aborted) break;
      last = rows[rows.length - 1].key;
      const preparing: Promise<void>[] = [];
      for (const row of rows) {
        if (row.state === 'preparing') preparing.push(this.start(row.key));
        else
          this.failed(
            row,
            'Prompt acceptance is unknown after restart. Inspect the conversation before retrying.',
            true,
          );
      }
      await Promise.all(preparing);
    }
    this.schedule();
  }
  private readonly schedule = () => {
    if (this.queueTimer || this.lifetime.signal.aborted) return;
    this.queueTimer = setTimeout(() => {
      this.queueTimer = undefined;
      this.drain().catch((e) => this.log.error(e));
    }, 20);
    this.queueTimer.unref();
  };
  private async drain() {
    // Keyset windows avoid starving later leads behind a paused or dependency-blocked batch.
    let after = 0;
    for (;;) {
      if (this.lifetime.signal.aborted) return;
      const rows = this.db
        .select({ entry: entries, lead: leads })
        .from(entries)
        .innerJoin(leads, eq(leads.id, entries.orchestratorId))
        .where(
          and(
            eq(entries.stage, 'queued'),
            eq(entries.approved, true),
            eq(leads.state, 'active'),
            gt(entries.id, after),
          ),
        )
        .orderBy(asc(entries.id))
        .limit(64)
        .all();
      if (!rows.length) return;
      for (const row of rows) this.reserve(row.entry, row.lead);
      if (rows.length < 64) return;
      after = rows[rows.length - 1].entry.id;
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
  }
  private reserve(entry: Entry, lead: Lead) {
    const key = `assignment:${lead.id}:${entry.id}`;
    const accepted = this.db.transaction(
      (tx) => {
        const current = tx
          .select()
          .from(entries)
          .where(
            and(
              eq(entries.id, entry.id),
              eq(entries.approved, true),
              eq(entries.stage, 'queued'),
            ),
          )
          .get();
        if (!current || this.board.row(lead.id).state !== 'active')
          return false;
        const dependencies = entry.after.length
          ? tx
              .select()
              .from(entries)
              .where(
                and(
                  eq(entries.orchestratorId, lead.id),
                  inArray(entries.entryKey, [...entry.after]),
                ),
              )
              .limit(40)
              .all()
          : [];
        const waiting = dependencies.filter((dep) =>
          entry.base === 'after_merge'
            ? dep.stage !== 'merged'
            : !['reported', 'ready', 'merged', 'closed'].includes(dep.stage),
        );
        const active = tx
          .select({ n: count() })
          .from(entries)
          .where(
            and(
              eq(entries.orchestratorId, lead.id),
              inArray(entries.stage, [...activeStages]),
            ),
          )
          .get()!.n;
        const machine = tx
          .select({ n: count() })
          .from(entries)
          .where(inArray(entries.stage, [...activeStages]))
          .get()!.n;
        const maximum =
          tx
            .select({ n: appSettings.leadsMaxRunningAgents })
            .from(appSettings)
            .limit(1)
            .get()?.n ?? 12;
        const reason = waiting.length
          ? `waiting_for:${waiting.map((r) => r.entryKey).join(',')}`
          : active >= lead.taskLimit
            ? 'lead_limit'
            : machine >= maximum
              ? 'machine_limit'
              : null;
        if (reason) {
          if (reason !== current.queueReason) {
            tx.update(entries)
              .set({ queueReason: reason })
              .where(eq(entries.id, entry.id))
              .run();
            this.navigation.orchestratorChanged(lead.id);
          }
          return false;
        }
        const branch = `lead-${lead.id}/${taskBranchSlug(entry.entryKey)}-${entry.id}`;
        const base =
          entry.base === 'stacked' && dependencies[0]?.taskId
            ? tx
                .select({ branch: workspaces.taskBranch })
                .from(workspaces)
                .where(
                  and(
                    eq(workspaces.id, dependencies[0].taskId),
                    eq(workspaces.repoId, lead.repoId),
                  ),
                )
                .get()?.branch
            : undefined;
        if (entry.base === 'stacked' && !base) {
          tx.update(entries)
            .set({
              stage: 'failed',
              lastReport: 'The dependency branch is unavailable.',
            })
            .where(eq(entries.id, entry.id))
            .run();
          return false;
        }
        tx.insert(launches)
          .values({
            key,
            kind: 'assignment',
            fingerprint: fingerprint(entry.id),
            orchestratorId: lead.id,
            entryId: entry.id,
            repoId: lead.repoId,
            setup: {
              name: entry.title,
              branch,
              ...(base ? { base: `refs/heads/${base}` } : {}),
              preset: entry.agent ?? lead.taskPreset,
            },
            prompt: assignmentText(
              entry.title,
              entry.brief,
              entry.doneWhen,
              entry.reportSpec,
              base ?? 'default branch',
              lead.title,
            ),
          })
          .onConflictDoUpdate({
            target: launches.key,
            set: { state: 'preparing', error: null },
            setWhere: eq(launches.state, 'failed'),
          })
          .run();
        tx.update(entries)
          .set({ stage: 'starting', startRequestId: key, queueReason: null })
          .where(eq(entries.id, entry.id))
          .run();
        touch(tx, lead.id);
        return true;
      },
      { behavior: 'immediate' },
    );
    if (accepted) {
      this.navigation.orchestratorChanged(lead.id);
      void this.start(key);
    }
  }
  repository(projectId: number, repoId: number) {
    const repo = this.db
      .select({ id: repos.id })
      .from(repos)
      .innerJoin(projects, eq(projects.id, repos.projectId))
      .where(
        and(
          eq(repos.id, repoId),
          eq(projects.id, projectId),
          eq(projects.hidden, false),
          isNull(projects.archivedAt),
        ),
      )
      .get();
    if (!repo)
      throw new BadRequestException('Choose an active project repository.');
  }
  createLead(input: LeadInput<'leadsCreate'>) {
    this.repository(input.projectId, input.repoId);
    const hash = fingerprint(input);
    const lead = this.db.transaction(
      (tx) => {
        const prior = tx
          .select()
          .from(leads)
          .where(eq(leads.requestId, input.requestId))
          .get();
        if (prior) {
          if (prior.fingerprint !== hash)
            throw new ConflictException(
              'This request already created a different lead.',
            );
          return prior;
        }
        const title = defaultLeadTitle(input.goal);
        const row = tx
          .insert(leads)
          .values({
            projectId: input.projectId,
            repoId: input.repoId,
            title,
            goal: input.goal,
            autonomy: input.autonomy,
            taskPreset: input.taskPreset,
            leadAgent: input.leadAgent,
            requestId: input.requestId,
            fingerprint: hash,
          })
          .returning()
          .get();
        this.messages.seed(row.id, row.goal);
        tx.insert(launches)
          .values({
            key: `lead:${row.id}`,
            fingerprint: hash,
            kind: 'lead',
            orchestratorId: row.id,
            repoId: row.repoId,
            setup: { name: title, preset: input.leadAgent },
            prompt: input.goal,
          })
          .run();
        return row;
      },
      { behavior: 'immediate' },
    );
    void this.start(`lead:${lead.id}`);
    // Assignments usually follow within seconds and start from the default
    // base; begin its (possibly slow) refresh now so they join it.
    void this.tasks
      .repo(lead.repoId)
      .then(async (repo) =>
        this.git.prewarm(repo.path, await this.newTaskBase('assignment', repo)),
      )
      .catch(() => undefined);
    this.navigation.orchestratorChanged(lead.id);
    return this.board.summary(lead.id);
  }
  async createTask(input: LeadInput<'tasksCreateWithSession'>) {
    this.repository(input.projectId, input.repoId);
    const key = `work:${input.requestId}`,
      hash = fingerprint(input);
    const row = this.db.transaction((tx) => {
      const prior = tx
        .select()
        .from(launches)
        .where(eq(launches.key, key))
        .get();
      if (prior) {
        if (prior.fingerprint !== hash)
          throw new ConflictException(
            'Request already used for a different task.',
          );
        return prior;
      }
      return tx
        .insert(launches)
        .values({
          key,
          kind: 'task',
          fingerprint: hash,
          repoId: input.repoId,
          setup: {
            name: input.prompt.trim().split(/\r?\n/)[0].slice(0, 100),
            branch: input.branch,
            base: input.base,
            mode: input.mode,
            preset: input.preset,
            permissions: input.permissions,
          },
          prompt: input.prompt,
        })
        .returning()
        .get();
    });
    if (row.state === 'failed' || row.state === 'unconfirmed')
      throw new ConflictException(row.error);
    await this.start(key);
    const saved = this.row(key);
    if (!saved.taskId || saved.state !== 'accepted')
      throw new ConflictException(
        saved.error ?? 'Open the task to inspect its setup.',
      );
    return { taskId: saved.taskId, sessionId: saved.sessionId };
  }
  resume(leadId: number): void {
    const pending = this.db
      .select({ key: launches.key })
      .from(launches)
      .where(
        and(
          eq(launches.orchestratorId, leadId),
          eq(launches.state, 'preparing'),
        ),
      )
      .limit(41)
      .all();
    for (const row of pending) void this.start(row.key);
    this.schedule();
  }
  retryLead(leadId: number) {
    const row = this.row(`lead:${leadId}`);
    if (row.state === 'unconfirmed')
      throw new ConflictException(
        'Open the conversation to reconcile the last prompt.',
      );
    if (row.state === 'failed') {
      this.db
        .update(launches)
        .set({ state: 'preparing', error: null })
        .where(eq(launches.key, row.key))
        .run();
      void this.start(row.key);
    } else if (row.state === 'accepted') {
      enqueue(this.db, this.board.row(leadId), {
        kind: 'retry',
        key: `retry:${this.board.row(leadId).version}`,
        summary:
          'The user asked you to resume. Read lead_board and reconcile pending updates.',
      });
    }
  }
  /** Starts the lead's saved launch again, for example in a new conversation. */
  restartLead(leadId: number): void {
    void this.start(`lead:${leadId}`);
  }
  private row(key: string) {
    const row = this.db
      .select()
      .from(launches)
      .where(eq(launches.key, key))
      .get();
    if (!row) throw new ConflictException('The launch no longer exists.');
    return row;
  }
  private start(key: string): Promise<void> {
    const existing = this.preparing.get(key);
    if (existing) return existing;
    const job = this.prepare(key)
      .catch((e) => {
        if (!this.lifetime.signal.aborted) {
          const row = this.row(key);
          if (
            row.state === 'preparing' &&
            row.orchestratorId &&
            this.board.row(row.orchestratorId).state === 'paused'
          )
            return;
          if (row.state === 'preparing' || row.state === 'dispatching')
            this.failed(
              row,
              e instanceof Error
                ? e.message
                : 'Could not start this conversation.',
              row.state === 'dispatching',
            );
        }
      })
      .finally(() => this.preparing.delete(key));
    this.preparing.set(key, job);
    return job;
  }
  private failed(row: Launch, error: string, uncertain: boolean) {
    this.db.transaction((tx) => {
      tx.update(launches)
        .set({
          state: uncertain ? 'unconfirmed' : 'failed',
          error: error.slice(0, 1000),
        })
        .where(eq(launches.key, row.key))
        .run();
      if (row.kind === 'lead' && row.orchestratorId)
        tx.update(leads)
          .set({ health: 'failed', error: error.slice(0, 1000) })
          .where(eq(leads.id, row.orchestratorId))
          .run();
      if (row.entryId && row.orchestratorId) {
        tx.update(entries)
          .set({ stage: 'failed', lastReport: error.slice(0, 1500) })
          .where(
            and(eq(entries.id, row.entryId), ne(entries.stage, 'released')),
          )
          .run();
        enqueue(tx, this.board.row(row.orchestratorId), {
          kind: 'failed',
          key: `launch-error:${row.entryId}`,
          entryId: row.entryId,
          summary: error,
        });
      }
      if (row.orchestratorId) touch(tx, row.orchestratorId);
    });
    this.navigation.orchestratorChanged(row.orchestratorId ?? undefined);
  }
  private async hostWorkspace(lead: Lead, requestId: string) {
    // The workspace ID scopes chat, history and permissions. Only older hosts
    // have a Git checkout behind that ID. Recover those with their original cwd.
    const workspace = this.db.transaction(tx => {
      this.repository(lead.projectId, lead.repoId);
      const saved = tx.select().from(workspaces)
        .where(eq(workspaces.taskRequestId, requestId)).get();
      if (saved && (saved.role !== 'lead_checkout' || saved.repoId !== lead.repoId))
        throw new ConflictException('This request belongs to another workspace.');
      const host = saved ?? tx.insert(workspaces).values({
        repoId: lead.repoId,
        name: lead.title,
        role: 'lead_checkout',
        path: join(getElevenexDataRoot(), 'leads', String(lead.id)),
        checkoutMode: 'directory',
        taskRequestId: requestId,
      }).returning().get();
      tx.update(leads).set({ checkoutWorkspaceId: host.id, checkoutRef: host.sourceRef })
        .where(eq(leads.id, lead.id)).run();
      tx.update(launches).set({ taskId: host.id }).where(eq(launches.key, `lead:${lead.id}`)).run();
      return host;
    }, { behavior: 'immediate' });
    if (isLeadDirectory(workspace))
      await mkdir(workspace.path, { recursive: true, mode: 0o700 });
    this.lifetime.signal.throwIfAborted();
    this.board.active(lead.id);
    return this.tasks.get(workspace.id);
  }

  /**
   * The base a new task branch starts from when the launch names none. Lead
   * prewarming resolves it the same way so assignments join that fetch.
   */
  private async newTaskBase(
    kind: Launch['kind'],
    repo: { path: string; taskBaseRef: string | null },
  ): Promise<string | null> {
    const configuredBase = kind === 'task' ? repo.taskBaseRef : null;
    return configuredBase ?? (await this.git.defaultBase(repo.path));
  }

  private async taskWorkspace(row: Launch, requestId: string) {
    const { setup } = row;
    const repo = await this.tasks.repo(row.repoId);
    const mode = setup.mode ?? 'new';
    let base = setup.base;
    if (mode === 'new') {
      base = base ?? (await this.newTaskBase(row.kind, repo)) ?? undefined;
      if (!base) throw new BadRequestException('Create a default branch first.');
    }
    const branchName = setup.branch ?? (await this.tasks.defaults(row.repoId, setup.name)).branchName;
    this.lifetime.signal.throwIfAborted();
    if (this.row(row.key).state !== 'preparing') throw new ConflictException('Launch already settled.');
    return this.tasks.create(
      row.repoId,
      {
        requestId,
        name: setup.name,
        branchName,
        baseRef: base,
        mode,
        checkoutMode: 'branch',
        ...(setup.useSavedRef ? { useSavedRef: true } : {}),
      },
      undefined,
      row.orchestratorId ?? undefined,
    );
  }

  private async prepare(key: string) {
    const row = this.row(key);
    if (row.state !== 'preparing') return;
    const { setup } = row,
      lead = row.orchestratorId ? this.board.row(row.orchestratorId) : null;
    if (lead && lead.state !== 'active') return;
    const isHost = row.kind === 'lead';
    const hostRuntime = isHost ? this.runtime.getProvider(setup.preset.provider) : undefined;
    // Codex uses the same coalesced catalog on first dispatch. Start discovery
    // alongside workspace preparation without starting a thread or accepting a prompt.
    if (hostRuntime?.getModelCatalog)
      void hostRuntime.getModelCatalog().catch(() => this.log.debug('Lead model catalog warmup failed.'));
    const requestId = `orchestrator-${fingerprint(key)}`;
    const task = isHost
      ? await this.hostWorkspace(lead!, requestId)
      : await this.taskWorkspace(row, requestId);
    if (!isHost) this.db.transaction((tx) => {
      tx.update(launches)
        .set({ taskId: task.id })
        .where(eq(launches.key, key))
        .run();
      if (row.entryId)
        tx.update(entries)
          .set({ taskId: task.id })
          .where(eq(entries.id, row.entryId))
          .run();
    });
    if (isHost && lead) {
      this.leadCheckouts.set(task.id, lead.id);
      this.checkoutProgress(task.id);
    }
    let prepared = task;
    try {
      if (
        row.taskId &&
        prepared.taskState === 'failed' &&
        !isLeadDirectory(prepared)
      )
        // An explicit saved-base choice from start_tasks survives the retry.
        prepared = await this.tasks.retry(
          task.id,
          setup.useSavedRef ? { useSavedRef: true } : {},
        );
      while (prepared.taskState === 'preparing')
        prepared = (
          await this.tasks.waitForPreparation(
            task.id,
            30000,
            this.lifetime.signal,
          )
        ).task;
    } finally {
      if (isHost) this.leadCheckouts.delete(task.id);
    }
    if (prepared.taskState !== 'ready' || prepared.archivedAt)
      throw new ConflictException(launchFailureMessage(prepared.error, setup));
    if (isHost && lead) this.navigation.orchestratorPreparationChanged(lead.id);
    const session = await this.tasks.openConversation(task.id);
    const canLaunch = () => {
      this.lifetime.signal.throwIfAborted();
      if (this.row(key).state !== 'preparing')
        throw new ConflictException('Launch already settled.');
      if (lead) this.board.active(lead.id);
      if (
        row.entryId &&
        this.db
          .select({ owner: workspaces.ownerOrchestratorId })
          .from(workspaces)
          .where(eq(workspaces.id, task.id))
          .get()?.owner !== lead!.id
      )
        throw new ConflictException('Task changed owner before launch.');
    };
    canLaunch();
    if (isHost && session.activeAgentProvider !== setup.preset.provider)
      throw new ConflictException('The lead conversation uses a different harness.');
    if (!isHost && session.activeAgentProvider !== setup.preset.provider)
      await this.sessions.updateActiveAgentProvider(
        session.id,
        setup.preset.provider,
      );
    const runtime = hostRuntime ?? this.runtime.getProvider(setup.preset.provider);
    if ((!isHost || !session.agentSelection) && setup.preset.model)
      await runtime.setSelectedModel(session.id, setup.preset.model);
    if ((!isHost || !session.agentSelection) && setup.preset.reasoningEffort)
      await this.runtime
        .getProviderFeature(setup.preset.provider, 'setReasoningEffort')
        .setReasoningEffort(session.id, setup.preset.reasoningEffort);
    if ((!isHost || !session.agentSelection) && setup.preset.fastMode !== undefined)
      await this.runtime
        .getProviderFeature(setup.preset.provider, 'setFastMode')
        .setFastMode(session.id, setup.preset.fastMode);
    if (!isHost && setup.permissions)
      await this.runtime
        .getProviderFeature(setup.preset.provider, 'setPermissionMode')
        .setPermissionMode(session.id, setup.permissions);
    if (session.status !== 'active') await this.sessions.start(session.id);
    canLaunch();
    this.db.transaction((tx) => {
      tx.update(launches)
        .set({ sessionId: session.id })
        .where(eq(launches.key, key))
        .run();
      if (isHost)
        tx.update(leads)
          .set({
            sessionId: session.id,
            checkoutCommit: prepared.startingCommit,
            checkoutRefreshedAt: prepared.startingCommit ? new Date().toISOString() : null,
            health: 'ok',
            error: null,
          })
          .where(eq(leads.id, lead!.id))
          .run();
      if (row.entryId)
        tx.update(entries)
          .set({
            agentSessionId: session.id,
            lastActivityAt: new Date().toISOString(),
          })
          .where(eq(entries.id, row.entryId))
          .run();
    });
    const text =
      row.kind === 'assignment' && lead?.sessionId
        ? sessionAgentPrompt(
            `${row.prompt}\nBase commit: ${prepared.startingCommit}${savedBaseNote(prepared.taskConfig)}\nTask #${task.id} · session #${session.id}`,
            {
              sessionId: lead.sessionId,
              taskId: lead.checkoutWorkspaceId ?? undefined,
              title: lead.title,
            },
            'assignment',
          )
        : row.prompt;
    await runtime.submitPrompt(session.id, text, undefined, undefined, {
      waitForCompletion: false,
      beforeDispatch: () => {
        canLaunch();
        this.db
          .update(launches)
          .set({ state: 'dispatching' })
          .where(eq(launches.key, key))
          .run();
        if (isHost && lead) this.navigation.orchestratorPreparationChanged(lead.id);
      },
      onAccepted: () => {
        this.db.transaction((tx) => {
          tx.update(launches)
            .set({ state: 'accepted' })
            .where(eq(launches.key, key))
            .run();
          if (row.entryId && lead) {
            tx.update(entries)
              .set({ stage: 'working' })
              .where(
                and(eq(entries.id, row.entryId), eq(entries.stage, 'starting')),
              )
              .run();
            enqueue(tx, lead, {
              kind: 'task_started',
              key: `start:${row.entryId}`,
              entryId: row.entryId,
              sessionId: session.id,
              summary: `Started ${setup.name}, task #${task.id}, session #${session.id} at ${prepared.startingCommit}.`,
            });
          }
          if (lead) touch(tx, lead.id);
        });
        this.navigation.orchestratorChanged(lead?.id);
      },
    });
    if (this.row(key).state !== 'accepted') {
      const state = await runtime.getRuntimeState(session.id, {
        initialize: false,
      });
      const error: unknown = Reflect.get(state, 'lastError');
      throw new ConflictException(
        typeof error === 'string'
          ? error.slice(0, 1000)
          : 'The provider did not confirm the launch.',
      );
    }
  }
}

/** Launch failures reach the lead; name the saved base and how to use it. */
export function launchFailureMessage(
  error: Record<string, unknown> | null | undefined,
  setup: { useSavedRef?: boolean },
): string {
  const message =
    typeof error?.message === 'string'
      ? error.message
      : 'Task setup failed. Inspect its workspace and retry.';
  if (
    error?.code === 'fetch_failed' &&
    typeof error.savedCommit === 'string' &&
    !setup.useSavedRef
  )
    return `${message} To start from that saved revision instead, call start_tasks for this entry with useSavedRef: true.`;
  return message;
}

/** Tells an assignment its base was not refreshed, with the commit's age. */
export function savedBaseNote(taskConfig: string | null | undefined): string {
  if (!taskConfig) return '';
  try {
    const saved = (JSON.parse(taskConfig) as TaskSetup).savedBase;
    if (!saved?.commit) return '';
    return ` (saved ${saved.ref.replace(/^refs\/remotes\//, '')} ${describeSavedRef(saved)}; the remote refresh was skipped, so it may be behind)`;
  } catch {
    return '';
  }
}
