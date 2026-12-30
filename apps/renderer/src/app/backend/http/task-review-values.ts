import { isTaskReviewComparison, isTaskReviewPath, TASK_REVIEW_CONTEXT_LINES, type TaskReviewFile, type TaskReviewFilePage, type TaskReviewFileRead,
  type TaskReviewPage, type TaskReviewRead } from '@elevenex/shared';
import { chatObject, chatText, chatId, requestId, parseReviewLines } from '@elevenex/shared/backend-http';
import { invalidResponse } from './transport';

function count(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) throw invalidResponse();
  return value;
}
function flag(value: unknown): boolean {
  if (value !== undefined && typeof value !== 'boolean') throw invalidResponse();
  return value === true;
}
function revision(value: unknown): string {
  if (typeof value !== 'string' || !/^[a-f0-9]{64}$/.test(value)) throw invalidResponse();
  return value;
}
function path(value: unknown): string {
  if (!isTaskReviewPath(value)) throw invalidResponse();
  return value;
}
export function reviewRead(value: unknown): TaskReviewRead {
  const raw = chatObject(value), comparison = raw['comparison'];
  if (!isTaskReviewComparison(comparison)) throw invalidResponse();
  return { taskId: chatId(raw['taskId']), comparison, offset: count(raw['offset']), requestId: requestId(raw['requestId']),
    revision: raw['revision'] === undefined ? undefined : revision(raw['revision']), exact: flag(raw['exact']),
    query: raw['query'] === undefined ? undefined : chatText(raw['query'], 200) };
}
export function reviewFileRead(value: unknown): TaskReviewFileRead {
  const raw = chatObject(value);
  const fileRevision = raw['fileRevision'] === undefined ? undefined : revision(raw['fileRevision']);
  let context: TaskReviewFileRead['context'];
  if (raw['context'] !== undefined) {
    const value = chatObject(raw['context']);
    const edge = value['edge'], skip = count(value['skip']), size = count(value['count']);
    if (!fileRevision || (edge !== 'start' && edge !== 'end') || skip >= 100_000_000 ||
        size < 1 || size > TASK_REVIEW_CONTEXT_LINES) throw invalidResponse();
    context = { edge, skip, count: size };
  }
  return { ...reviewRead(raw), path: path(raw['path']), fileRevision, revision: revision(raw['revision']),
    forceFileLoad: flag(raw['forceFileLoad']), context };
}
function identity(raw: Record<string, unknown>, input: TaskReviewRead) {
  const rev = revision(raw['revision']);
  if (raw['taskId'] !== input.taskId || raw['comparison'] !== input.comparison || raw['offset'] !== input.offset ||
      (input.revision !== undefined && !input.exact && rev !== input.revision)) throw invalidResponse();
  const nextOffset = raw['nextOffset'] === null ? null : count(raw['nextOffset']);
  if (nextOffset !== null && nextOffset <= input.offset) throw invalidResponse();
  return { taskId: input.taskId, comparison: input.comparison, revision: rev, offset: input.offset, nextOffset };
}
export function reviewPage(value: unknown, input: TaskReviewRead): TaskReviewPage {
  const raw = chatObject(value), page = identity(raw, input), rows = raw['files'];
  if (!Array.isArray(rows) || rows.length > 100) throw invalidResponse();
  const files = rows.map((row): TaskReviewFile => {
    const file = chatObject(row), status = file['status'];
    if (status !== 'A' && status !== 'M' && status !== 'D' && status !== 'R') throw invalidResponse();
    return { path: path(file['path']), status, add: count(file['add']), del: count(file['del']),
      binary: flag(file['binary']), large: flag(file['large']), uncounted: flag(file['uncounted']), conflicted: flag(file['conflicted']), ...(file['oldPath'] === undefined ? {} : { oldPath: path(file['oldPath']) }) };
  });
  const total = count(raw['total']), end = page.offset + files.length;
  if (new Set(files.map(file => file.path)).size !== files.length || end > total ||
      page.nextOffset !== (end < total ? end : null)) throw invalidResponse();
  const totals = chatObject(raw['lineTotals']);
  const tooMany = raw['tooMany'] === undefined ? undefined : count(raw['tooMany']);
  const head = raw['head'];
  if (head !== null && (typeof head !== 'string' || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(head))) throw invalidResponse();
  if (tooMany && total) throw invalidResponse();
  return { ...page, files, total, head, branch: chatText(raw['branch'], 4096), base: raw['base'] === null ? null : chatText(raw['base'], 4096),
    lineTotals: { add: count(totals['add']), del: count(totals['del']) },
    uncounted: raw['uncounted'] === undefined ? 0 : count(raw['uncounted']), settling: flag(raw['settling']),
    ...(tooMany ? { tooMany } : {}) };
}
export function reviewFilePage(value: unknown, input: TaskReviewFileRead): TaskReviewFilePage {
  const raw = chatObject(value), page = identity(raw, input);
  const fileRevision = revision(raw['fileRevision']);
  if ((input.fileRevision !== undefined && input.fileRevision !== fileRevision) || raw['path'] !== input.path || (page.nextOffset !== null && page.nextOffset > input.offset + 200)) throw invalidResponse();
  const lines = parseReviewLines(raw['lines']), rawGaps = raw['gaps'];
  if (input.context && (rawGaps !== undefined || page.nextOffset !== null || lines.length !== input.context.count ||
      lines.some((line, i) => line.kind !== 'context' || !line.oldNumber || !line.newNumber ||
        (i > 0 && (line.oldNumber !== lines[i - 1]!.oldNumber! + 1 || line.newNumber !== lines[i - 1]!.newNumber! + 1)))))
    throw invalidResponse();
  if (rawGaps !== undefined && (!Array.isArray(rawGaps) || rawGaps.length > 200)) throw invalidResponse();
  const gaps: TaskReviewFilePage['gaps'] = Array.isArray(rawGaps) ? rawGaps.map(value => {
    const gap = chatObject(value), placement = gap['placement'], row = count(gap['row']), size = count(gap['count']);
    if (row < page.offset || row >= (page.nextOffset ?? page.offset + 200) || !size ||
        (placement !== 'first' && placement !== 'last' && placement !== 'between') ||
        (placement === 'first') !== (row === 0)) throw invalidResponse();
    return { row, count: size, placement };
  }) : undefined;
  if (gaps?.some((gap, i) => i > 0 && gap.row <= gaps[i - 1]!.row)) throw invalidResponse();
  return { ...page, fileRevision, path: input.path, lines, ...(gaps ? { gaps } : {}),
    ...(raw['notice'] === undefined ? {} : { notice: chatText(raw['notice'], 4000) }) };
}
