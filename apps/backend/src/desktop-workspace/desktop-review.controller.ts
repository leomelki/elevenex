import { BadRequestException, ConflictException, Controller, Get, Param, Query, Res } from '@nestjs/common';
import { isTaskReviewComparison, isTaskReviewPath, TASK_REVIEW_CONTEXT_LINES } from '@elevenex/shared';
import type { TaskReviewContextRead, TaskReviewFilePage, TaskReviewPage } from '@elevenex/shared';
import type { Response } from 'express';
import { ChangeReviewService } from '../git/change-review.service.js';
import { ReviewSnapshots } from './desktop-review-snapshots.js';
import type { ChangeReviewFileStatus, ChangeReviewFileWindow } from '../git/change-review.types.js';
import { DesktopWorkspaceGitService } from './desktop-workspace-git.service.js';
import { resourceId } from './desktop-workspace.service.js';

const statuses = { added: 'A', deleted: 'D', modified: 'M', renamed: 'R' } as const satisfies Record<ChangeReviewFileStatus, string>;
const filePageSize = 100;
const rowPageSize = 200;

function reviewQuery(query: Record<string, unknown>) {
  const { comparison, offset = '0', revision, forceLoad } = query;
  if (!isTaskReviewComparison(comparison) || typeof offset !== 'string' || !/^(?:0|[1-9]\d{0,7})$/.test(offset) ||
      (revision !== undefined && (typeof revision !== 'string' || !/^[a-f0-9]{64}$/.test(revision))) ||
      (forceLoad !== undefined && forceLoad !== '1')) throw new BadRequestException('Invalid review window.');
  return { comparison, offset: Number(offset), revision, forceLoad: forceLoad === '1' };
}

/** A service row can contain both sides of an edit. Cursors always count source rows. */
function filePage(taskId: number, revision: string, file: ChangeReviewFileWindow, expanded: boolean): TaskReviewFilePage {
  const lines: TaskReviewFilePage['lines'][number][] = [];
  const lineLimit = expanded ? 1000 : 4000;
  const gaps: NonNullable<TaskReviewFilePage['gaps']>[number][] = [];
  let heading: string | undefined, bytes = 0, consumed = 0, clipped = false;
  for (const row of file.rows) {
    if (row.type === 'hunk') heading = row.content.slice(0, 300);
    else if (row.type === 'expand' && row.count && !expanded) {
      const position = file.offset + consumed;
      gaps.push({ row: position, count: row.count, placement: position === 0 ? 'first' : position === file.totalRows - 1 ? 'last' : 'between' });
    }
    else if (row.type === 'change' || row.type === 'add' || row.type === 'context' || row.type === 'delete') {
      const pair: typeof lines = [];
      const id = expanded ? `context:${row.oldLine}:${row.newLine}` : String(file.offset + consumed);
      if (row.type === 'delete' || row.type === 'change') {
        const old = row.oldContent ?? row.content;
        pair.push({ id: id + '-', kind: 'del', text: old.slice(0, lineLimit), oldNumber: row.oldLine ?? undefined, evidence: heading });
        clipped ||= old.length > lineLimit;
      }
      if (row.type !== 'delete') {
        pair.push({ id, kind: row.type === 'context' ? 'context' : 'add', text: row.content.slice(0, lineLimit),
          newNumber: row.newLine ?? undefined, oldNumber: row.type === 'context' ? row.oldLine ?? undefined : undefined, evidence: heading });
        clipped ||= row.content.length > lineLimit;
      }
      const cost = Buffer.byteLength(JSON.stringify(pair));
      if (bytes + cost > 128 * 1024) break;
      bytes += cost;
      lines.push(...pair);
    }
    consumed++;
  }
  const end = file.offset + consumed;
  const notice = [file.message, clipped ? `Long lines are shown up to ${lineLimit.toLocaleString('en-US')} characters.` : ''].filter(Boolean).join(' ');
  return { taskId, comparison: file.scope, revision, path: file.path, fileRevision: file.changeHash, offset: file.offset, lines,
    nextOffset: !expanded && end < file.totalRows ? end : null, ...(notice ? { notice } : {}), ...(gaps.length ? { gaps } : {}) };
}

@Controller('desktop-workspace/tasks/:id/review')
export class DesktopReviewController {
  private readonly snapshots: ReviewSnapshots;
  constructor(private readonly tasks: DesktopWorkspaceGitService, private readonly review: ChangeReviewService) {
    this.snapshots = new ReviewSnapshots(review);
  }
  onModuleDestroy(): void { this.snapshots.close(); }

  @Get('files')
  async files(@Param('id') rawId: string, @Query() query: Record<string, unknown>): Promise<TaskReviewPage> {
    const taskId = resourceId(rawId);
    const { comparison, offset, revision: expected, forceLoad } = reviewQuery(query);
    const filter = query.query ?? '';
    if (typeof filter !== 'string' || filter.length > 200) throw new BadRequestException('Invalid file filter.');
    const { path, startingCommit } = await this.tasks.readyTask(taskId);
    const { summary, revision } = await this.snapshots.read(taskId, path, comparison, forceLoad, startingCommit, expected);
    const search = filter.trim().toLowerCase();
    const matches = search ? summary.files.filter(file => file.path.toLowerCase().includes(search) ||
      file.oldPath?.toLowerCase().includes(search)) : summary.files;
    if (offset > matches.length) throw new ConflictException('Refresh the changes review.');
    const files = matches.slice(offset, offset + filePageSize).map(file => ({
      path: file.path, status: statuses[file.status], add: file.additions, del: file.deletions,
      ...(file.oldPath ? { oldPath: file.oldPath } : {}), ...(file.binary ? { binary: true } : {}),
      ...(file.large ? { large: true } : {}),
    }));
    const end = offset + files.length;
    return { taskId, comparison, branch: summary.branch, base: summary.baseRef, head: summary.headSha, revision,
      offset, files, total: matches.length, nextOffset: end < matches.length ? end : null,
      lineTotals: search ? matches.reduce((sum, file) => ({ add: sum.add + file.additions, del: sum.del + file.deletions }), { add: 0, del: 0 })
        : { add: summary.totals.additions, del: summary.totals.deletions },
      ...(summary.loadGuard?.blocked ? { guard: { count: summary.loadGuard.totalFiles, canLoad: !forceLoad } } : {}) };
  }

  @Get('file')
  async file(@Param('id') rawId: string, @Query() query: Record<string, unknown>, @Res({ passthrough: true }) response: Response): Promise<TaskReviewFilePage> {
    const taskId = resourceId(rawId);
    const { comparison, offset, revision, forceLoad } = reviewQuery(query);
    if (!revision || !isTaskReviewPath(query.path) ||
        (query.fileRevision !== undefined && (typeof query.fileRevision !== 'string' || !/^[a-f0-9]{64}$/.test(query.fileRevision))) ||
        (query.forceFileLoad !== undefined && query.forceFileLoad !== '1'))
      throw new BadRequestException('Invalid changed file.');
    const { edge, skip, count } = query;
    const expanding = edge !== undefined || skip !== undefined || count !== undefined;
    if (expanding && (!query.fileRevision || (edge !== 'start' && edge !== 'end') ||
        typeof skip !== 'string' || !/^\d{1,8}$/.test(skip) || typeof count !== 'string' ||
        !/^\d{1,2}$/.test(count) || Number(count) < 1 || Number(count) > TASK_REVIEW_CONTEXT_LINES))
      throw new BadRequestException('Invalid diff context request.');
    const expandContext: TaskReviewContextRead | undefined = expanding && (edge === 'start' || edge === 'end')
      ? { edge, skip: Number(skip), count: Number(count) } : undefined;
    const { path, startingCommit } = await this.tasks.readyTask(taskId);
    const controller = new AbortController();
    const close = () => controller.abort();
    response.once('close', close);
    try {
      const file = await this.review.getFileWindow(path, comparison, query.path, {
        offset, limit: rowPageSize, context: 3, expectedRevision: revision, forceLoad, includeFingerprint: false, startingCommit,
        forceFileLoad: query.forceFileLoad === '1', signal: controller.signal,
        expectedPatch: typeof query.fileRevision === 'string' ? query.fileRevision : undefined, expandContext,
      });
      if (file.path !== query.path || offset > file.totalRows) throw new ConflictException('Refresh the changes review.');
      return filePage(taskId, revision, file, expanding);
    } finally { response.off('close', close); }
  }
}
