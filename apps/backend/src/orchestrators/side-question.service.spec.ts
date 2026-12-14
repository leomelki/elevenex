import type {
  Options,
  Query,
  query as sdkQuery,
} from '@anthropic-ai/claude-agent-sdk';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import { eq } from 'drizzle-orm';
import type { LeadDetail } from '@elevenex/shared';
import * as schema from '../database/schema/index.js';
import {
  DEFAULT_TEXT_GENERATION_TIMEOUT_MS,
  TextAgentGenerationService,
} from '../agent-generation/text-agent-generation.service.js';
import { SettingsService } from '../settings/settings.service.js';
import { MessageStoreService } from './message-store.service.js';
import { SideQuestionService } from './side-question.service.js';

const query = jest.fn<Query, Parameters<typeof sdkQuery>>();
class TestGeneration extends TextAgentGenerationService {
  protected override loadClaudeSdk() {
    return Promise.resolve({ query });
  }
}

let sqlite: Database.Database;
function setup(provider: LeadDetail['leadAgent']['provider'] = 'claude') {
  sqlite = new Database(':memory:');
  const db = drizzle(sqlite, { schema });
  migrate(db, { migrationsFolder: resolve(__dirname, '../../drizzle') });
  const project = db
    .insert(schema.projects)
    .values({
      name: 'Project',
      agentInstructions: 'PRIVATE instructions',
    })
    .returning()
    .get();
  const repo = db
    .insert(schema.repos)
    .values({
      projectId: project.id,
      name: 'Repo',
      path: 'PRIVATE checkout',
    })
    .returning()
    .get();
  const session = db
    .insert(schema.sessions)
    .values({
      repoId: repo.id,
      branchName: 'main',
      worktreePath: repo.path,
      status: 'active',
      activeAgentProvider: provider,
      claudeModelSelection: { model: 'sonnet' },
      claudeSessionId: 'PRIVATE history',
      mcpAgentToken: 'PRIVATE agent credential',
    })
    .returning()
    .get();
  const { id: leadId } = db
    .insert(schema.orchestrators)
    .values({
      projectId: project.id,
      repoId: repo.id,
      sessionId: session.id,
      title: 'Build',
      goal: 'Build it',
      requestId: 'create',
      fingerprint: 'a',
      thinking: true,
      autonomy: 'auto',
      taskPreset: { provider: 'pi' },
      leadAgent: {
        provider,
        model: provider === 'codex' ? 'gpt-test' : 'opus',
      },
    })
    .returning()
    .get();
  const messages = new MessageStoreService(db);
  const service = new SideQuestionService(
    db,
    messages,
    new TestGeneration(new SettingsService(db)),
  );
  messages.seed(leadId, 'Build it');
  const root = messages.send({
    leadId,
    side: true,
    requestId: 'PRIVATE request',
    text: 'Which task?',
  });
  const writes = () => sqlite.prepare('SELECT total_changes()').pluck().get();
  return { db, session, leadId, service, messages, root, writes };
}

const success = {
  type: 'result',
  subtype: 'success',
  is_error: false,
  stop_reason: 'end_turn',
  result: ' Answer ',
  permission_denials: [],
};

// The SDK also exposes dozens of live-session commands. This double supplies
// only a stream and close handle, so using one of those commands fails the test.
function stream(events: unknown[], close: () => void): Query {
  async function* output() {
    for (const event of events) yield await Promise.resolve(event);
  }
  return Object.assign(output(), { close }) as unknown as Query;
}

function respond(...events: unknown[]) {
  const close = jest.fn();
  query.mockImplementation(() => stream(events, close));
  return close;
}

beforeEach(() => {
  const env = { ...process.env };
  delete env.ELEVENEX_SIDE_OPENAI_API_KEY;
  env.OPENAI_API_KEY = 'unrelated-key';
  for (const key of Object.keys(env))
    if (key.startsWith('ANTHROPIC_') || key.startsWith('CLAUDE_CODE_'))
      delete env[key];
  jest.replaceProperty(process, 'env', env);
  jest
    .spyOn(globalThis, 'fetch')
    .mockRejectedValue(new Error('Unexpected request'));
});

afterEach(() => {
  sqlite.close();
  jest.useRealTimers();
  jest.resetAllMocks();
  jest.restoreAllMocks();
});

it('answers while the Lead runs with its current model and only this side thread and public work', async () => {
  const { service, leadId, messages, root, db, writes } = setup();
  db.insert(schema.orchestratorPlanEntries)
    .values({
      orchestratorId: leadId,
      entryKey: 'build',
      position: 0,
      title: 'Build API',
      brief: 'PRIVATE instructions',
      doneWhen: 'PRIVATE requirement',
      reportSpec: 'PRIVATE spec',
      lastReport: 'PRIVATE report',
      stage: 'working',
      scope: [],
      after: [],
      base: 'default',
      origin: 'planned',
    })
    .run();
  messages.send({
    leadId,
    side: true,
    text: 'PRIVATE unrelated question',
    requestId: 'other',
  });
  const main = messages.publish({
    leadId,
    requestId: 'update',
    text: 'Public update',
  });
  messages.publish({
    leadId,
    rootId: main.id,
    requestId: 'hidden',
    text: 'PRIVATE other thread',
  });
  messages.publish({
    leadId,
    rootId: root.id,
    requestId: 'answer',
    text: 'Prior answer',
  });
  const followup = messages.send({
    leadId,
    rootId: root.id,
    requestId: 'next',
    text: 'Why? @file /command',
  });
  messages.send({
    leadId,
    rootId: root.id,
    requestId: 'later',
    text: 'PRIVATE later question',
  });
  jest.replaceProperty(process, 'env', {
    ...process.env,
    ELEVENEX_AGENT_TOKEN: 'PRIVATE inherited',
    NODE_OPTIONS: 'PRIVATE preload',
    OPENAI_API_KEY: 'PRIVATE key',
  });
  const before = writes();
  const close = respond(success);
  expect(service.available(leadId)).toBe(true);
  await expect(service.answer(leadId, followup)).resolves.toBe('Answer');
  expect(writes()).toEqual(before);
  expect(query).toHaveBeenCalledTimes(1);
  const { prompt, options } = query.mock.calls[0][0];
  expect(JSON.stringify({ prompt, options })).not.toContain('PRIVATE');
  expect(JSON.parse(prompt as string)).toEqual({
    conversation: [
      { author: 'user', text: 'Build it' },
      { author: 'lead', text: 'Public update' },
    ],
    progress: [{ title: 'Build API', stage: 'working' }],
    root: { author: 'user', text: 'Which task?' },
    replies: [{ author: 'lead', text: 'Prior answer' }],
    question: 'Why? @file /command',
  });
  expect(options).toMatchObject({
    model: 'sonnet',
    tools: [],
    allowedTools: [],
    permissionMode: 'dontAsk',
    permissionPrompts: 'none',
    strictMcpConfig: true,
    mcpServers: {},
    maxTurns: 1,
    persistSession: false,
    settingSources: [],
    skills: [],
    plugins: [],
    verbatimPrompts: true,
    settings: {
      disableAllHooks: true,
      autoMemoryEnabled: false,
      fallbackModel: [],
    },
  });
  expect(options?.resume).toBeUndefined();
  expect(options?.sessionId).toBeUndefined();
  expect(close).toHaveBeenCalledTimes(1);
  expect(existsSync(options!.cwd!)).toBe(false);
});

it('bounds public context and preserves the entire current question', async () => {
  const { service, leadId, messages } = setup();
  for (let i = 0; i < 16; i++)
    messages.publish({ leadId, requestId: String(i), text: 'x'.repeat(64000) });
  const question = messages.send({
    leadId,
    side: true,
    requestId: 'large',
    text: 'q'.repeat(16000),
  });
  respond(success);
  await service.answer(leadId, question);
  const prompt = query.mock.calls[0][0].prompt as string;
  expect(prompt.length).toBeLessThan(32000);
  expect(JSON.parse(prompt)).toMatchObject({ question: question.text });
  expect(prompt).not.toContain('Which task?');
  expect(prompt).not.toContain('Build it');
});

it.each(['codex', 'opencode', 'pi', 'antigravity'] as const)(
  'fails closed for %s without provider substitution',
  async (provider) => {
    const { leadId, service, root } = setup(provider);
    expect(service.available(leadId)).toBe(false);
    await expect(service.answer(leadId, root)).rejects.toThrow('unavailable');
    expect(query).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  },
);

describe('explicit OpenAI side questions', () => {
  const message = {
    type: 'message',
    role: 'assistant',
    status: 'completed',
    content: [{ type: 'output_text', text: 'Final answer' }],
  };
  const complete = {
    status: 'completed',
    model: 'gpt-test',
    output: [message],
  };

  beforeEach(() => {
    process.env.ELEVENEX_SIDE_OPENAI_API_KEY = 'dedicated-key';
  });

  it('uses the exact selected model, no tools, redirects or provider history', async () => {
    const { leadId, service, root, messages, session, db, writes } =
      setup('codex');
    db.update(schema.sessions)
      .set({
        agentSelection: { provider: 'codex', model: 'gpt-current' },
        codexSessionId: 'PRIVATE identity',
      })
      .where(eq(schema.sessions.id, session.id))
      .run();
    messages.send({
      leadId,
      requestId: 'other',
      side: true,
      text: 'PRIVATE unrelated question',
    });
    expect(process.env.ELEVENEX_SIDE_OPENAI_API_KEY).toBeUndefined();
    expect(service.available(leadId)).toBe(true);
    jest.mocked(fetch).mockResolvedValueOnce(
      Response.json({
        ...complete,
        model: 'gpt-current-2026-01-01',
        output: [
          { type: 'reasoning', summary: [{ text: 'PRIVATE reasoning' }] },
          { ...message, phase: 'commentary' },
          { ...message, phase: 'final_answer' },
        ],
      }),
    );
    const before = writes();
    await expect(service.answer(leadId, root)).resolves.toBe('Final answer');
    expect(writes()).toEqual(before);
    expect(fetch).toHaveBeenCalledTimes(1);
    const [url, init] = jest.mocked(fetch).mock.calls[0];
    expect(url).toBe('https://api.openai.com/v1/responses');
    expect(init).toMatchObject({
      method: 'POST',
      credentials: 'omit',
      redirect: 'error',
      headers: { Authorization: 'Bearer dedicated-key' },
    });
    expect(init?.body).toContain('Which task?');
    expect(init?.body).not.toContain('PRIVATE');
    expect(init?.body).not.toContain('dedicated-key');
    const request: unknown = JSON.parse(init?.body as string);
    expect(request).toMatchObject({
      model: 'gpt-current',
      tools: [],
      tool_choice: 'none',
      store: false,
      max_output_tokens: 4096,
    });
    expect(request).not.toHaveProperty('conversation');
    expect(request).not.toHaveProperty('previous_response_id');
    expect(query).not.toHaveBeenCalled();
  });

  it('requires an explicit model when the user has cleared the selection', async () => {
    const { leadId, service, root, db, session } = setup('codex');
    db.update(schema.sessions)
      .set({ agentSelection: { provider: 'codex', model: null } })
      .where(eq(schema.sessions.id, session.id))
      .run();
    expect(service.available(leadId)).toBe(false);
    await expect(service.answer(leadId, root)).rejects.toThrow('unavailable');
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each([
    () => new Response('PRIVATE upstream failure', { status: 403 }),
    () => new Response('x'.repeat(512 * 1024 + 1)),
    () => Response.json({ ...complete, status: 'incomplete' }),
    () => Response.json({ ...complete, model: 'gpt-different' }),
    () =>
      Response.json({
        ...complete,
        output: [{ type: 'function_call' }, message],
      }),
    () =>
      Response.json({
        ...complete,
        output: [{ ...message, phase: 'commentary' }],
      }),
  ])(
    'fails closed without leaking or retrying failed response %#',
    async (reply) => {
      const { leadId, service, root } = setup('codex');
      jest.mocked(fetch).mockResolvedValueOnce(reply());
      await expect(service.answer(leadId, root)).rejects.toThrow(
        /^Could not answer the side question\. Check the Lead connection and try again\.$/,
      );
      expect(query).not.toHaveBeenCalled();
      expect(fetch).toHaveBeenCalledTimes(1);
    },
  );

  it('bounds unresponsive requests and aborts their transport', async () => {
    const { leadId, service, root } = setup('codex');
    jest.useFakeTimers();
    jest.mocked(fetch).mockReturnValueOnce(new Promise<never>(() => {}));
    const pending = service.answer(leadId, root);
    jest.advanceTimersByTime(DEFAULT_TEXT_GENERATION_TIMEOUT_MS);
    await expect(pending).rejects.toThrow('timed out');
    expect(jest.mocked(fetch).mock.calls[0][1]?.signal?.aborted).toBe(true);
    expect(jest.getTimerCount()).toBe(0);
  });
});

it.each(['ANTHROPIC_BASE_URL', 'ANTHROPIC_API_KEY', 'CLAUDE_CODE_USE_VERTEX'])(
  'does not silently switch APIs or accounts when %s is configured',
  async (key) => {
    const { leadId, service, root } = setup();
    process.env[key] = '1';
    expect(service.available(leadId)).toBe(false);
    await expect(service.answer(leadId, root)).rejects.toThrow('unavailable');
    expect(query).not.toHaveBeenCalled();
  },
);

it('refuses other leads, ordinary messages and already cancelled work before invocation', async () => {
  const { leadId, service, messages, root } = setup();
  await expect(service.answer(leadId, { ...root, leadId: 99 })).rejects.toThrow(
    'Invalid',
  );
  const ordinary = messages.send({
    leadId,
    requestId: 'ordinary',
    text: 'Hello',
  });
  await expect(
    service.answer(leadId, { ...ordinary, side: true }),
  ).rejects.toThrow('Invalid');
  await expect(
    service.answer(leadId, root, AbortSignal.abort()),
  ).rejects.toThrow('cancelled');
  expect(query).not.toHaveBeenCalled();
});

it('discards the result if the Lead changes model while the answer is running', async () => {
  const { service, leadId, root, db, session } = setup();
  const close = respond(success);
  const pending = service.answer(leadId, root);
  db.update(schema.sessions)
    .set({ claudeModelSelection: { model: 'opus' } })
    .where(eq(schema.sessions.id, session.id))
    .run();
  await expect(pending).rejects.toThrow('Could not answer');
  expect(close).toHaveBeenCalledTimes(1);
});

it.each([
  { ...success, is_error: true, result: 'PRIVATE error' },
  { ...success, stop_reason: 'max_tokens' },
  { ...success, result: '  ' },
  { ...success, result: 'x'.repeat(64001) },
  { type: 'system', subtype: 'init', tools: ['Bash'], mcp_servers: [] },
  { type: 'system', subtype: 'model_refusal_fallback' },
])(
  'discards incomplete or unsafe results %# and closes the query',
  async (event) => {
    const { service, root, leadId } = setup();
    const close = respond(event, success);
    await expect(service.answer(leadId, root)).rejects.toThrow(
      'Could not answer',
    );
    expect(close).toHaveBeenCalledTimes(1);
  },
);

it.each(['timeout', 'abort'] as const)(
  'closes a stuck query on %s',
  async (mode) => {
    const { service, root, leadId } = setup();
    jest.useFakeTimers();
    const caller = new AbortController();
    const close = jest.fn();
    const started = new Promise<Options>((resolve) => {
      query.mockImplementation(({ options }) => {
        resolve(options!);
        return stream([new Promise<never>(() => {})], close);
      });
    });
    const pending = service.answer(leadId, root, caller.signal);
    const options = await started;
    expect(existsSync(options.cwd!)).toBe(true);
    if (mode === 'timeout')
      jest.advanceTimersByTime(DEFAULT_TEXT_GENERATION_TIMEOUT_MS);
    else caller.abort();
    await expect(pending).rejects.toThrow(
      mode === 'timeout' ? 'timed out' : 'cancelled',
    );
    expect(options.abortController?.signal.aborted).toBe(true);
    expect(close).toHaveBeenCalledTimes(1);
    expect(existsSync(options.cwd!)).toBe(false);
    expect(jest.getTimerCount()).toBe(0);
  },
);
