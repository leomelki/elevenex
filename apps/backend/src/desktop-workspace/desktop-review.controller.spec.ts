import { Test } from '@nestjs/testing';
import { ConflictException } from '@nestjs/common';
import type { Response } from 'express';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { ServerResponse, IncomingMessage } from 'node:http';
import { Socket } from 'node:net';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { ChangeReviewService } from '../git/change-review.service.js';
import { DesktopWorkspaceGitService } from './desktop-workspace-git.service.js';
import { DesktopReviewController } from './desktop-review.controller.js';

const execute = promisify(execFile);
describe('task-scoped changes review', () => {
  jest.setTimeout(60_000);
  let directory: string, controller: DesktopReviewController, service: ChangeReviewService;
  const git = (...args: string[]) => execute('git', args, { cwd: directory });
  let startingCommit: string | null;
  const readyTask = jest.fn(async () => ({ path: directory, startingCommit }));
  const response = () => new ServerResponse(new IncomingMessage(new Socket())) as Response;

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'task-review-'));
    const module = await Test.createTestingModule({
      controllers: [DesktopReviewController], providers: [ChangeReviewService, { provide: DesktopWorkspaceGitService, useValue: { readyTask } }],
    }).compile();
    controller = module.get(DesktopReviewController);
    service = module.get(ChangeReviewService);
    await git('init', '-b', 'main');
    await git('config', 'user.email', 'review@example.test');
    await git('config', 'user.name', 'Review test');
    await git('config', 'core.autocrlf', 'false');
    await writeFile(join(directory, 'file.ts'), 'export const original = 1;\n');
    await git('add', '--', 'file.ts');
    await git('commit', '-m', 'Initial version');
    startingCommit = (await git('rev-parse', 'HEAD')).stdout.trim();
    await git('update-ref', 'refs/remotes/origin/main', 'HEAD');
    await git('switch', '-c', 'feature');
  });
  afterEach(async () => {
    controller.onModuleDestroy(); service.onModuleDestroy();
    await rm(directory, { recursive: true, force: true });
    jest.restoreAllMocks();
  });

  it('distinguishes all comparisons, preserves the two sides and rejects an edited worktree revision', async () => {
    await writeFile(join(directory, 'file.ts'), 'export const original = 2;\n');
    await git('add', '--', 'file.ts');
    await git('commit', '-m', 'Change the value');
    await writeFile(join(directory, 'draft.ts'), 'draft\n');
    await git('add', '--', 'draft.ts');
    await writeFile(join(directory, 'scratch.ts'), 'scratch\n');
    const [local, commit, branch] = await Promise.all(['uncommitted', 'last-commit', 'branch'].map(comparison =>
      controller.files('1', { comparison })));
    expect(local.files.map(file => file.path).sort()).toEqual(['draft.ts', 'scratch.ts']);
    expect(commit.files.map(file => file.path)).toEqual(['file.ts']);
    expect(branch.files.map(file => file.path).sort()).toEqual(['draft.ts', 'file.ts', 'scratch.ts']);
    expect(branch.base).toBe('origin/main');
    const committed = await controller.file('1', { comparison: 'last-commit', revision: commit.revision, path: 'file.ts' }, response());
    expect(committed.lines).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: 'del', text: 'export const original = 1;', oldNumber: 1 }),
      expect.objectContaining({ kind: 'add', text: 'export const original = 2;', newNumber: 1 }),
    ]));
    expect(committed.fileRevision).toMatch(/^[a-f0-9]{64}$/);
    await git('update-ref', '-d', 'refs/remotes/origin/main');
    const withoutRemote = await controller.files('1', { comparison: 'branch' });
    expect(withoutRemote.base).toBe(startingCommit);
    expect(withoutRemote.files.map(file => file.path)).toContain('file.ts');
    await expect(controller.file('1', { comparison: 'last-commit', revision: commit.revision,
      fileRevision: '0'.repeat(64), path: 'file.ts' }, response())).rejects.toBeInstanceOf(ConflictException);
    await writeFile(join(directory, 'scratch.ts'), 'different content\n');
    await expect(controller.file('1', { comparison: 'uncommitted', revision: local.revision, path: 'scratch.ts' }, response())).rejects.toBeInstanceOf(ConflictException);
    await expect(controller.file('1', { comparison: 'branch', revision: branch.revision, path: '../outside' }, response())).rejects.toThrow('Invalid changed file');
  });

  it('expands only the requested edge of an unchanged gap and rejects a stale patch', async () => {
    const lines = Array.from({ length: 100 }, (_, i) => 'const value' + (i + 1) + ' = ' + (i + 1) + ';');
    const write = () => writeFile(join(directory, 'file.ts'), lines.join('\n') + '\n');
    await write();
    await git('add', '--', 'file.ts');
    await git('commit', '-m', 'Add surrounding context');
    lines[11] = 'const value12 = 120;';
    lines[79] = 'const value80 = 800;';
    await write();
    const page = await controller.files('1', { comparison: 'uncommitted' });
    const target = { comparison: 'uncommitted', revision: page.revision, path: 'file.ts' };
    const file = await controller.file('1', target, response());
    expect(file.gaps?.map(gap => gap.placement)).toEqual(['first', 'between', 'last']);
    const middle = file.gaps?.find(gap => gap.placement === 'between');
    expect(middle?.count).toBe(61);
    const input = { ...target, fileRevision: file.fileRevision, offset: String(middle?.row), count: '20' };
    const above = await controller.file('1', { ...input, edge: 'end', skip: '0' }, response());
    const below = await controller.file('1', { ...input, edge: 'start', skip: '0' }, response());
    const nextBelow = await controller.file('1', { ...input, edge: 'start', skip: '20' }, response());
    expect(above.lines.map(line => line.newNumber)).toEqual(Array.from({ length: 20 }, (_, i) => 57 + i));
    expect(below.lines.map(line => line.newNumber)).toEqual(Array.from({ length: 20 }, (_, i) => 16 + i));
    expect(nextBelow.lines[0]).toMatchObject({ kind: 'context', oldNumber: 36, newNumber: 36, text: lines[35] });
    expect(nextBelow.nextOffset).toBeNull();
    await expect(controller.file('1', { ...input, edge: 'start', skip: '60' }, response())).rejects.toBeInstanceOf(ConflictException);
    await expect(controller.file('1', { ...input, edge: 'start', skip: '0', count: '21' }, response())).rejects.toThrow('Invalid diff context request');
    lines[19] = 'const value20 = 200;';
    await write();
    await expect(controller.file('1', { ...input, edge: 'end', skip: '0' }, response())).rejects.toBeInstanceOf(ConflictException);
  });

  it('pages and searches a thousand-file comparison against one coalesced summary', async () => {
    const child = execFile('git', ['fast-import', '--quiet'], { cwd: directory });
    const completed = once(child, 'close');
    const { stdout } = await git('rev-parse', 'HEAD');
    child.stdin!.end([
      'blob', 'mark :1', 'data 6', 'hello', '',
      'commit refs/heads/feature', 'committer Test <review@example.test> 1700000000 +0000', 'data 6', 'Review',
      'from ' + stdout.trim(),
      ...Array.from({ length: 1200 }, (_, i) => `M 100644 :1 changes/file-${String(i).padStart(4, '0')}.ts`), '', 'done', '',
    ].join('\n'));
    expect((await completed)[0]).toBe(0);
    const reads = jest.spyOn(service, 'getSummary');
    const input = { comparison: 'last-commit' };
    const [first, concurrent] = await Promise.all([controller.files('1', input), controller.files('1', input)]);
    expect(concurrent.revision).toBe(first.revision);
    expect(first).toMatchObject({ total: 1200, nextOffset: 100, lineTotals: { add: 1200, del: 0 } });
    expect(first.files).toHaveLength(100);
    const last = await controller.files('1', { ...input, offset: '1100', revision: first.revision });
    expect(last.nextOffset).toBeNull();
    expect(last.files.at(-1)?.path).toBe('changes/file-1199.ts');
    const match = await controller.files('1', { ...input, query: '1199', revision: first.revision });
    expect(match.files).toHaveLength(1);
    expect(match.total).toBe(1);
    expect(reads).toHaveBeenCalledTimes(1);
  });
});
