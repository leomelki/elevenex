import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import { eq } from 'drizzle-orm';
import { mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as schema from '../database/schema/index.js';
import { NavigationEventsService } from '../navigation/navigation-events.service.js';
import type { ToolContext } from '../mcp/tool-registry/tool.types.js';
import { publishArtefactTool, readArtefactTool } from '../mcp/tools/artefacts/index.js';
import { TaskArtefactsService, type ArtefactPublication } from './task-artefacts.service.js';

const markdown = {
  id: 'benchmark', title: 'Benchmark', folder: ['Release', 'Evidence'], entry: true,
  format: 'markdown', parts: [], content: '# Overview\n\nFirst release\n\n## Results\n\n15 ms',
} satisfies ArtefactPublication;
const signal = new AbortController().signal;

describe('task artefact snapshots', () => {
  let sqlite: InstanceType<typeof Database>;
  let root: string;
  let db: ReturnType<typeof drizzle<typeof schema>>;
  let navigation: NavigationEventsService;
  let artefacts: TaskArtefactsService;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'elevenex-artefacts-'));
    sqlite = new Database(':memory:');
    sqlite.pragma('foreign_keys = ON');
    db = drizzle(sqlite, { schema });
    migrate(db, { migrationsFolder: join(__dirname, '../../drizzle') });
    db.insert(schema.projects).values({ id: 1, name: 'Project' }).run();
    db.insert(schema.repos).values({ id: 1, projectId: 1, name: 'Repo', path: root }).run();
    db.insert(schema.workspaces).values([{ id: 1, repoId: 1, name: 'First task', path: root }, { id: 2, repoId: 1, name: 'Second task', path: root }]).run();
    db.insert(schema.sessions).values({ id: 1, repoId: 1, workspaceId: 1, branchName: 'task', worktreePath: root }).run();
    navigation = new NavigationEventsService();
    artefacts = new TaskArtefactsService(db, navigation);
  });

  afterEach(async () => {
    navigation?.onModuleDestroy();
    sqlite?.close();
    await rm(root, { recursive: true, force: true });
  });

  it('keeps old links readable after an update and rejects a concurrent stale writer', async () => {
    const first = await artefacts.publish(1, 1, markdown, signal);
    expect(first.parts).toEqual([{ id: 'overview', label: 'Overview' }, { id: 'results', label: 'Results' }]);
    expect(await artefacts.publish(1, 1, markdown, signal)).toEqual(first);
    expect(navigation.artefactChangesSince(0)).toEqual([{ taskId: 1, revision: 1 }]);
    const update = { ...markdown, content: '# Overview\n Second release', expectedRevision: first.revision };
    const second = await artefacts.publish(1, 1, update, signal);
    expect(artefacts.versions(1, markdown.id).items.map(item => item.version)).toEqual([2, 1]);
    await expect(artefacts.publish(1, 1, { ...update, content: 'Stale change' }, signal)).rejects.toMatchObject({ status: 409 });
    expect(artefacts.list(1)).toEqual({ taskId: 1, items: [second], next: null });
    expect(artefacts.read(first)).toEqual({ artefact: first, content: markdown.content });
    expect(() => artefacts.read({ ...first, taskId: 2 })).toThrow('not found');
    await expect(artefacts.publish(2, 1, markdown, signal)).rejects.toMatchObject({ status: 409 });
  });

  it('saves a linked bundle atomically with each version and rejects unsafe bundle paths', async () => {
    await writeFile(join(root, 'index.html'), '<a href="detail.html">Open detail</a>');
    await writeFile(join(root, 'detail.html'), '<h1>Original detail</h1>');
    await writeFile(join(root, 'data.json'), '{"label":"Published data"}');
    await writeFile(join(root, 'app.mjs'), 'export const answer = 42;');
    await writeFile(join(root, 'notes.txt'), 'Published notes');
    const input = { ...markdown, format: 'html' as const, content: undefined, path: 'index.html',
      files: ['detail.html', 'data.json', 'app.mjs', 'notes.txt'] };
    const first = await artefacts.publish(1, 1, input, signal);
    await writeFile(join(root, 'detail.html'), '<h1>Updated detail</h1>');
    const second = await artefacts.publish(1, 1, { ...input, expectedRevision: first.revision, versionLabel: 'Updated' }, signal);
    expect(second).toMatchObject({ version: 2, versionLabel: 'Updated' });
    expect(artefacts.read(first).bundle).toEqual({
      entryPage: 'index.html',
      files: [
        { path: 'app.mjs', base64: Buffer.from('export const answer = 42;').toString('base64') },
        { path: 'data.json', base64: Buffer.from('{"label":"Published data"}').toString('base64') },
        { path: 'detail.html', base64: Buffer.from('<h1>Original detail</h1>').toString('base64') },
        { path: 'notes.txt', base64: Buffer.from('Published notes').toString('base64') },
      ],
    });
    await expect(artefacts.publish(1, 1, { ...input, files: ['../detail.html'] }, signal)).rejects.toMatchObject({ status: 400 });
    await expect(artefacts.publish(1, 1, { ...input, files: ['missing.html'] }, signal)).rejects.toMatchObject({ status: 400 });
    expect(artefacts.versions(1, first.id).items.map(item => item.revision)).toEqual([second.revision, first.revision]);
  });

  it('imports one file before release and keeps the saved bytes after the source is overwritten', async () => {
    const path = 'overview.html';
    await writeFile(join(root, path), '<h2 id="summary">Overview</h2>');
    const open = await artefacts.publish(1, 1, {
      ...markdown, format: 'html', content: undefined, path,
      parts: [{ id: 'summary', label: 'Overview' }],
    }, signal);
    await writeFile(join(root, path), '<h2>Changed file</h2>');
    db.update(schema.workspaces).set({ taskState: 'released' }).where(eq(schema.workspaces.id, 1)).run();
    expect(artefacts.read(open).content).toBe('<h2 id="summary">Overview</h2>');
    expect(JSON.stringify(artefacts.list(1))).not.toContain(path);
    await expect(artefacts.publish(1, 1, markdown, signal)).rejects.toMatchObject({ status: 409 });
  });

  it('rejects traversal, symlinks and malformed chart data', async () => {
    const input = { ...markdown, content: undefined };
    await expect(artefacts.publish(1, 1, { ...input, path: '../file.md' }, signal)).rejects.toMatchObject({ status: 400 });
    if (process.platform !== 'win32') {
      await writeFile(join(root, 'real.md'), 'A file');
      await symlink(join(root, 'real.md'), join(root, 'link.md'));
      await expect(artefacts.publish(1, 1, { ...input, path: 'link.md' }, signal)).rejects.toMatchObject({ status: 400 });
    }
    await expect(artefacts.publish(1, 1, {
      ...input, format: 'chart', chart: { type: 'line', labels: ['January'], series: [{ label: 'Quantity', values: [1, 2] }] },
    }, signal)).rejects.toMatchObject({ status: 400 });
    expect(artefacts.list(1).items).toHaveLength(0);
  });

  it('pages the catalogue by revision and cascades history only on task deletion', async () => {
    for (let index = 0; index < 34; index++) await artefacts.publish(1, 1, { ...markdown, id: `sample-${index}` }, signal);
    const first = artefacts.list(1);
    expect(first.items).toHaveLength(32);
    const second = artefacts.list(1, first.next!);
    expect(second.items.map(item => item.id)).toEqual(['sample-1', 'sample-0']);
    db.delete(schema.sessions).where(eq(schema.sessions.id, 1)).run();
    expect(artefacts.read(second.items[0]).artefact.sessionId).toBeNull();
    db.delete(schema.workspaces).where(eq(schema.workspaces.id, 1)).run();
    expect(artefacts.list(1).items).toEqual([]);
  });

  it('gives the publishing agent a revision link and resolves a referenced chart point in the same task', async () => {
    const ctx = {
      agentSessionId: 1, signal,
      services: {
        artefacts,
        sessions: { findOne: async () => ({ id: 1, workspaceId: 1, status: 'running', surface: 'session' }) },
        tasks: { record: async (id: number) => ({ id }) },
      },
    } as unknown as ToolContext;
    const result = await publishArtefactTool.handler({
      ...markdown, format: 'chart', content: undefined,
      chart: { type: 'bar', unit: 'ms', labels: ['First', 'Second'], series: [{ label: 'After', values: [12, 9] }] },
    }, ctx);
    const revision = artefacts.list(1).items[0].revision;
    expect(result.data).toMatchObject({ chatLink: `[Benchmark](elevenex-artefact:1/benchmark@${revision})` });
    expect((await readArtefactTool.handler({ id: 'benchmark', part: 'point-0-1', offset: 0, revision }, ctx)).data)
      .toMatchObject({ point: { series: 'After', label: 'Second', value: 9, unit: 'ms' } });
    await expect(readArtefactTool.handler({ taskId: 2, id: 'benchmark', offset: 0 }, ctx)).rejects.toMatchObject({ code: 'artefact_scope' });
  });
});
