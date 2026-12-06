import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import { eq } from 'drizzle-orm';
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as schema from '../database/schema/index.js';
import { NavigationEventsService } from '../navigation/navigation-events.service.js';
import type { ToolContext } from '../mcp/tool-registry/tool.types.js';
import { publishArtefactTool, readArtefactTool, saveTaskArtefactTool, writeArtefactFileTool } from '../mcp/tools/artefacts/index.js';
import { removeManagedArtefactDirectory } from './task-artefact-directory.js';
import { resolveNativeArtefactDirectory } from './task-artefact-target.js';
import { TaskArtefactsService, type ArtefactPublication } from './task-artefacts.service.js';
import { artefactRecipes } from '../mcp/tools/artefacts/recipes.js';
import { z } from 'zod';

const markdown = {
  id: 'benchmark', title: 'Benchmark', folder: ['Release', 'Evidence'], entry: true,
  format: 'markdown', parts: [], content: '# Overview\n\nFirst release\n\n## Results\n\n15 ms',
} satisfies ArtefactPublication;
const signal = new AbortController().signal;

describe('task artefact snapshots', () => {
  let sqlite: InstanceType<typeof Database>;
  let root: string;
  let dataRoot: string;
  let previousDataRoot: string | undefined;
  let db: ReturnType<typeof drizzle<typeof schema>>;
  let navigation: NavigationEventsService;
  let artefacts: TaskArtefactsService;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'elevenex-artefacts-'));
    dataRoot = join(root, 'data');
    previousDataRoot = process.env.ELEVENEX_DATA_ROOT;
    process.env.ELEVENEX_DATA_ROOT = dataRoot;
    await mkdir(join(root, 'checkout'));
    sqlite = new Database(':memory:');
    sqlite.pragma('foreign_keys = ON');
    db = drizzle(sqlite, { schema });
    migrate(db, { migrationsFolder: join(__dirname, '../../drizzle') });
    db.insert(schema.projects).values({ id: 1, name: 'Project' }).run();
    const checkout = join(root, 'checkout');
    db.insert(schema.repos).values({ id: 1, projectId: 1, name: 'Repo', path: checkout }).run();
    db.insert(schema.workspaces).values([{ id: 1, repoId: 1, name: 'First task', path: checkout }, { id: 2, repoId: 1, name: 'Second task', path: checkout }]).run();
    db.insert(schema.sessions).values({ id: 1, repoId: 1, workspaceId: 1, branchName: 'task', worktreePath: checkout }).run();
    navigation = new NavigationEventsService();
    artefacts = new TaskArtefactsService(db, navigation);
  });

  afterEach(async () => {
    if (previousDataRoot === undefined) delete process.env.ELEVENEX_DATA_ROOT;
    else process.env.ELEVENEX_DATA_ROOT = previousDataRoot;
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

  it('accepts each guide example through the publication schema and snapshots document styling offline', async () => {
    for (const { example } of Object.values(artefactRecipes)) {
      const input = z.object(saveTaskArtefactTool.inputShape).parse(example);
      const check = await artefacts.check(1, 1, input, signal);
      expect(artefacts.versions(1, input.id).items).toHaveLength(0);
      const saved = await artefacts.publish(1, 1, input, signal);
      expect(check).toMatchObject({ bytes: saved.bytes, files: 1 });
      if (input.body) {
        expect(check.findings).toEqual([]);
        const { content } = artefacts.read(saved);
        expect(content).toContain('<style>');
        expect(content).toContain(input.body);
        expect(content).not.toContain('https://');
        expect(await artefacts.publish(1, 1, input, signal)).toEqual(saved);
      }
    }
    const input = { ...markdown, format: 'html' as const, title: 'Evidence </title>', body: '<p>Draft</p>' };
    await expect(artefacts.check(1, 1, input, signal)).rejects.toThrow('body alone');
    const saved = await artefacts.publish(1, 1, { ...input, content: undefined }, signal);
    expect(artefacts.read(saved).content).toContain('Evidence &lt;/title&gt;</title>');
    await expect(artefacts.check(2, 1, input, signal)).rejects.toMatchObject({ status: 409 });
  });

  it('checks nested bundle resources and entry parts without publishing or fetching dependencies', async () => {
    const checkout = join(root, 'checkout');
    await mkdir(join(checkout, 'pages'));
    await writeFile(join(checkout, 'index.html'), '<a href="pages/detail.html">More</a>');
    await writeFile(join(checkout, 'pages/detail.html'), '<a href="../index.html">Back</a><script src="https://example.com/code.js"></script><img src="absent.png">');
    const input = { ...markdown, format: 'html' as const, content: undefined, path: 'index.html', files: ['pages/detail.html'],
      parts: [{ id: 'result', label: 'Result' }] };
    const check = await artefacts.check(1, 1, input, signal);
    expect(check).toMatchObject({ files: 2, truncated: false, findings: [
      { issue: 'missing-part', page: 'index.html', target: 'result' },
      { issue: 'missing-file', page: 'pages/detail.html', target: '/pages/absent.png' },
    ] });
    expect(navigation.artefactChangesSince(0)).toEqual([]);
    expect(artefacts.list(1).items).toEqual([]);
  });

  it('saves a linked bundle atomically with each version and rejects unsafe bundle paths', async () => {
    await writeFile(join(root, 'checkout', 'index.html'), '<a href="detail.html">Open detail</a>');
    await writeFile(join(root, 'checkout', 'detail.html'), '<h1>Original detail</h1>');
    await writeFile(join(root, 'checkout', 'data.json'), '{"label":"Published data"}');
    await writeFile(join(root, 'checkout', 'app.mjs'), 'export const answer = 42;');
    await writeFile(join(root, 'checkout', 'notes.txt'), 'Published notes');
    const input = { ...markdown, format: 'html' as const, content: undefined, path: 'index.html',
      files: ['detail.html', 'data.json', 'app.mjs', 'notes.txt'] };
    const first = await artefacts.publish(1, 1, input, signal);
    await writeFile(join(root, 'checkout', 'detail.html'), '<h1>Updated detail</h1>');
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
    await writeFile(join(root, 'checkout', path), '<h2 id="summary">Overview</h2>');
    const open = await artefacts.publish(1, 1, {
      ...markdown, format: 'html', content: undefined, path,
      parts: [{ id: 'summary', label: 'Overview' }],
    }, signal);
    await writeFile(join(root, 'checkout', path), '<h2>Changed file</h2>');
    db.update(schema.workspaces).set({ taskState: 'released' }).where(eq(schema.workspaces.id, 1)).run();
    expect(artefacts.read(open).content).toBe('<h2 id="summary">Overview</h2>');
    expect(JSON.stringify(artefacts.list(1))).not.toContain(path);
    await expect(artefacts.publish(1, 1, markdown, signal)).rejects.toMatchObject({ status: 409 });
  });

  it('rejects traversal, symlinks and malformed chart data', async () => {
    const input = { ...markdown, content: undefined };
    await expect(artefacts.publish(1, 1, { ...input, path: '../file.md' }, signal)).rejects.toMatchObject({ status: 400 });
    if (process.platform !== 'win32') {
      await writeFile(join(root, 'checkout', 'real.md'), 'A file');
      await symlink(join(root, 'checkout', 'real.md'), join(root, 'checkout', 'link.md'));
      await expect(artefacts.publish(1, 1, { ...input, path: 'link.md' }, signal)).rejects.toMatchObject({ status: 400 });
    }
    await expect(artefacts.publish(1, 1, {
      ...input, format: 'chart', chart: { type: 'line', labels: ['January'], series: [{ label: 'Quantity', values: [1, 2] }] },
    }, signal)).rejects.toMatchObject({ status: 400 });
    expect(artefacts.list(1).items).toHaveLength(0);
  });

  it('writes and publishes task-scoped files outside the checkout without changing checkout imports', async () => {
    const ctx = {
      agentSessionId: 1, signal,
      services: {
        artefacts,
        sessions: { findOne: async () => ({ id: 1, workspaceId: 1, status: 'running', surface: 'session' }) },
        tasks: { record: async (id: number) => ({ id }) },
      },
    } as unknown as ToolContext;
    const path = 'choices/overview.md';
    const input = { path, content: '# Choose a rollout' };
    const { data: saved } = await writeArtefactFileTool.handler(input, ctx);
    const directory = join(await realpath(root), 'data', 'artefacts', '1', '1', '1');
    expect(saved).toMatchObject({ directory, path });
    await expect(readFile(join(directory, path), 'utf8')).resolves.toBe(input.content);
    const stylesheet = { path: 'choices/base.css', asset: 'document-v1.css' as const };
    await writeArtefactFileTool.handler(stylesheet, ctx);
    expect(await readFile(join(directory, stylesheet.path), 'utf8')).toContain('@layer elevenex-document');
    await expect(writeArtefactFileTool.handler({ ...stylesheet, content: 'custom' }, ctx)).rejects.toMatchObject({ code: 'artefact_asset' });
    await expect(readFile(join(root, 'checkout', path))).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(writeArtefactFileTool.handler({ ...input, taskId: 2 }, ctx)).rejects.toMatchObject({ code: 'artefact_scope' });
    await expect(artefacts.writeFile(1, 1, { ...input, path: '../escape.md' }, signal)).rejects.toMatchObject({ status: 400 });
    await expect(artefacts.writeFile(1, 1, { ...input, content: 'Different bytes' }, signal)).rejects.toMatchObject({ status: 409 });

    await mkdir(join(root, 'checkout', 'choices'));
    await writeFile(join(root, 'checkout', path), '# Project guide');
    const managed = await artefacts.publish(1, 1, { ...markdown, content: undefined, path, source: 'managed' }, signal);
    const checkout = await artefacts.publish(1, 1, { ...markdown, id: 'guide', content: undefined, path, source: 'checkout' }, signal);
    expect(artefacts.read(managed).content).toBe(input.content);
    expect(artefacts.read(checkout).content).toBe('# Project guide');
    const same = await artefacts.writeFile(1, 1, input, signal);
    const update = { ...input, content: '# New choices', expectedFileRevision: same.fileRevision };
    const firstSave = artefacts.writeFile(1, 1, update, signal);
    await expect(artefacts.writeFile(1, 1, { ...update, content: '# Other choices' }, signal)).rejects.toMatchObject({ status: 409 });
    await firstSave;
    await expect(readFile(join(directory, path), 'utf8')).resolves.toBe(update.content);
    expect(artefacts.read(managed).content).toBe(input.content);
    await removeManagedArtefactDirectory([1, 1, 1]);
    await expect(readFile(join(directory, path))).rejects.toMatchObject({ code: 'ENOENT' });
    expect(artefacts.read(managed).content).toBe(input.content);
  });

  it('can publish a managed bundle after the task changes checkouts', async () => {
    const entry = '<a href="details.html">Details</a>';
    const checkout = join(root, 'checkout');
    await expect(resolveNativeArtefactDirectory(db, 1, 2, checkout)).resolves.toBeUndefined();
    await expect(resolveNativeArtefactDirectory(db, 1, 1, root)).resolves.toBeUndefined();
    const directory = join(await realpath(root), 'data', 'artefacts', '1', '1', '1');
    await expect(resolveNativeArtefactDirectory(db, 1, 1, checkout)).resolves.toBe(directory);
    await mkdir(join(directory, 'report'));
    await writeFile(join(directory, 'report', 'index.html'), entry);
    const details = Buffer.from('<h1>Details</h1>').toString('base64');
    await artefacts.writeFile(1, 1, { path: 'report/details.html', content: details, encoding: 'base64' }, signal);
    const nextCheckout = join(root, 'next-checkout');
    await mkdir(nextCheckout);
    db.update(schema.workspaces).set({ path: nextCheckout }).where(eq(schema.workspaces.id, 1)).run();
    await expect(resolveNativeArtefactDirectory(db, 1, 1, checkout)).resolves.toBeUndefined();
    await expect(resolveNativeArtefactDirectory(db, 1, 1, nextCheckout)).resolves.toBe(directory);
    const result = await artefacts.publish(1, 1, {
      ...markdown, content: undefined, source: 'managed', format: 'html',
      bundleRoot: 'report', path: 'index.html', files: ['details.html'],
    }, signal);
    expect(artefacts.read(result)).toMatchObject({
      content: entry, bundle: { entryPage: 'index.html', files: [{ path: 'details.html', base64: details }] },
    });
  });

  it('rejects managed directory links and a data root inside the repository', async () => {
    const input = { path: 'report.md', content: 'A report' };
    await artefacts.writeFile(1, 1, input, signal);
    const directory = join(dataRoot, 'artefacts', '1', '1', '1');
    await symlink(join(root, 'checkout'), join(directory, 'linked'), 'junction');
    await expect(artefacts.writeFile(1, 1, { ...input, path: 'linked/escape.md' }, signal)).rejects.toMatchObject({ status: 400 });
    process.env.ELEVENEX_DATA_ROOT = join(root, 'checkout', 'data');
    await expect(artefacts.writeFile(1, 1, input, signal)).rejects.toMatchObject({ status: 400 });
    await symlink(join(root, 'checkout'), join(root, 'checkout-alias'), 'junction');
    process.env.ELEVENEX_DATA_ROOT = join(root, 'checkout-alias', 'data');
    await expect(artefacts.writeFile(1, 1, input, signal)).rejects.toMatchObject({ status: 400 });
    await expect(realpath(join(root, 'checkout', 'data'))).rejects.toMatchObject({ code: 'ENOENT' });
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

  it('saves through both tool names and resolves revision links within the same task', async () => {
    const ctx = {
      agentSessionId: 1, signal,
      services: {
        artefacts,
        sessions: { findOne: async () => ({ id: 1, workspaceId: 1, status: 'running', surface: 'session' }) },
        tasks: { record: async (id: number) => ({ id }) },
      },
    } as unknown as ToolContext;
    const result = await saveTaskArtefactTool.handler({
      ...markdown, format: 'chart', content: undefined,
      chart: { type: 'bar', unit: 'ms', labels: ['First', 'Second'], series: [{ label: 'After', values: [12, 9] }] },
    }, ctx);
    const revision = artefacts.list(1).items[0].revision;
    expect(result.data).toMatchObject({ chatLink: `[Benchmark](elevenex-artefact:1/benchmark@${revision})` });
    expect((await readArtefactTool.handler({ id: 'benchmark', part: 'point-0-1', offset: 0, revision }, ctx)).data)
      .toMatchObject({ point: { series: 'After', label: 'Second', value: 9, unit: 'ms' } });
    const update = await publishArtefactTool.handler({ ...markdown, expectedRevision: revision }, ctx);
    expect(update.data).toMatchObject({ artefact: { taskId: 1, id: 'benchmark', version: 2 } });
    const target = `elevenex-artefact:1/benchmark@${revision}#point-0-1`;
    for (const link of [target, `[Benchmark](${target})`]) {
      expect((await readArtefactTool.handler({ link, offset: 0 }, ctx)).data).toMatchObject({
        artefact: { revision }, point: { value: 9 },
      });
    }
    await expect(readArtefactTool.handler({ link: 'elevenex-artefact:2/benchmark', offset: 0 }, ctx))
      .rejects.toMatchObject({ code: 'artefact_scope' });
    await expect(readArtefactTool.handler({ link: target, id: 'another', offset: 0 }, ctx))
      .rejects.toMatchObject({ code: 'artefact_address' });
    const section = '<section id="result"><p>' + 'evidence '.repeat(1600) + '</p></section>';
    await writeFile(join(root, 'checkout', 'index.html'), '<a href="details.html">Details</a>');
    await writeFile(join(root, 'checkout', 'details.html'), '<p>Introduction</p>' + section);
    const html = await artefacts.publish(1, 1, { ...markdown, id: 'report', format: 'html', content: undefined,
      path: 'index.html', files: ['details.html'] }, signal);
    const pageLink = `elevenex-artefact:1/report@${html.revision}?page=details.html`;
    for (const offset of [0, 12000]) {
      expect((await readArtefactTool.handler({ link: pageLink + '#result', offset }, ctx)).data).toMatchObject({
        htmlPartFound: true, content: section.slice(offset, offset + 12000),
        next: offset ? null : 12000,
      });
    }
    expect((await readArtefactTool.handler({ link: pageLink + '#dynamic', offset: 0 }, ctx)).data).toMatchObject({
      htmlPartFound: false, content: expect.stringContaining('<p>Introduction</p>'),
    });
    const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9Zl1sAAAAASUVORK5CYII=';
    await artefacts.publish(1, 1, { ...markdown, id: 'sample', format: 'image', content: png }, signal);
    const imageRead = { id: 'sample', offset: 0 };
    expect(await readArtefactTool.handler(imageRead, ctx)).not.toHaveProperty('images');
    const preview = await readArtefactTool.handler({ ...imageRead, includeImage: true }, ctx);
    expect(preview.images).toEqual([{ mimeType: 'image/png', data: png }]);
    expect(JSON.stringify(preview.data)).not.toContain(png);
    await expect(readArtefactTool.handler({ taskId: 2, id: 'benchmark', offset: 0 }, ctx)).rejects.toMatchObject({ code: 'artefact_scope' });
  });
});
