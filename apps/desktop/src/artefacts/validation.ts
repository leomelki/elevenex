import {
  isTaskArtefactId, isTaskArtefactLabel, isTaskArtefactPart, parseTaskArtefactChart,
  isTaskArtefactFilePath, taskArtefactFileType, TASK_ARTEFACT_BUNDLE_BYTES, TASK_ARTEFACT_BUNDLE_FILES,
  TASK_ARTEFACT_FORMATS, TASK_ARTEFACT_IMAGE_BYTES, TASK_ARTEFACT_PAGE_SIZE, TASK_ARTEFACT_PART_LIMIT, TASK_ARTEFACT_TEXT_BYTES,
  type TaskArtefact, type TaskArtefactAddress, type TaskArtefactBundle, type TaskArtefactFormat, type TaskArtefactPage, type TaskArtefactPayload,
} from '@elevenex/shared';
import { invalidResponse } from '../backend-client/transport';

export function positive(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}
function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw invalidResponse();
  return value as Record<string, unknown>;
}
function label(value: unknown, max: number): string {
  if (!isTaskArtefactLabel(value, max)) throw invalidResponse();
  return value;
}
function format(value: unknown): value is TaskArtefactFormat {
  return TASK_ARTEFACT_FORMATS.some(kind => kind === value);
}
export function artefactAddress(value: unknown): TaskArtefactAddress {
  const { taskId, id, revision, part, page } = object(value);
  if (!positive(taskId) || !isTaskArtefactId(id) ||
      (revision !== undefined && !positive(revision)) || (part !== undefined && !isTaskArtefactPart(part)) ||
      (page !== undefined && (!isTaskArtefactFilePath(page) || taskArtefactFileType(page) !== 'text/html')))
    throw new Error('Invalid artefact address.');
  return { taskId, id, revision, part, page };
}
function metadata(value: unknown, task: number): TaskArtefact {
  const { taskId, id, revision, title, folder, entry, format: kind, publishedAt, bytes, parts, sessionId, versionLabel } = object(value);
  const most = kind === 'image' ? TASK_ARTEFACT_IMAGE_BYTES : kind === 'html' ? TASK_ARTEFACT_BUNDLE_BYTES : TASK_ARTEFACT_TEXT_BYTES;
  if (taskId !== task || !isTaskArtefactId(id) || !positive(revision) ||
      !Array.isArray(folder) || folder.length > 5 || typeof entry !== 'boolean' ||
      !format(kind) || !positive(bytes) || bytes > most ||
      typeof publishedAt !== 'string' || publishedAt.length !== 24 || !Number.isFinite(Date.parse(publishedAt)) ||
      !Array.isArray(parts) || parts.length > TASK_ARTEFACT_PART_LIMIT || (sessionId !== null && !positive(sessionId))) throw invalidResponse();
  const parsedParts = parts.map(value => {
    const { id, label: name } = object(value);
    if (!isTaskArtefactPart(id)) throw invalidResponse();
    return { id, label: label(name, 80) };
  });
  if (new Set(parsedParts.map(part => part.id)).size !== parsedParts.length) throw invalidResponse();
  return {
    taskId, id, revision, title: label(title, 120), folder: folder.map(name => label(name, 60)),
    entry, format: kind, bytes, publishedAt, parts: parsedParts, sessionId,
    ...(versionLabel === undefined ? {} : { versionLabel: label(versionLabel, 80) }),
  };
}
/** The documents of a task, or with `versionOf` the saved states of one. */
export function artefactPage(value: unknown, taskId: number, versionOf?: string): TaskArtefactPage {
  const { taskId: owner, items, next } = object(value);
  if (owner !== taskId || !Array.isArray(items) || items.length > TASK_ARTEFACT_PAGE_SIZE) throw invalidResponse();
  const rows = items.map(item => metadata(item, taskId));
  const keys = new Set(rows.map(item => versionOf === undefined ? item.id : item.revision));
  if (keys.size !== rows.length || versionOf !== undefined && rows.some(item => item.id !== versionOf) || next !== null && !positive(next)) throw invalidResponse();
  return { taskId, items: rows, next };
}
function artefactBundle(value: unknown, entryBytes: number): TaskArtefactBundle {
  const { entryPage, files } = object(value);
  if (!isTaskArtefactFilePath(entryPage) || taskArtefactFileType(entryPage) !== 'text/html' ||
      !Array.isArray(files) || files.length >= TASK_ARTEFACT_BUNDLE_FILES) throw invalidResponse();
  const seen = new Set([entryPage.toLowerCase()]);
  let bytes = entryBytes;
  const parsedFiles = files.map(file => {
    const { path, base64 } = object(file);
    if (!isTaskArtefactFilePath(path) || seen.has(path.toLowerCase()) || typeof base64 !== 'string' ||
        base64.length > Math.ceil((TASK_ARTEFACT_BUNDLE_BYTES - bytes) / 3) * 4 ||
        base64.length % 4 !== 0 || /^[A-Za-z0-9+/]*={0,2}$/.exec(base64)?.[0] !== base64) throw invalidResponse();
    const type = taskArtefactFileType(path);
    const size = Buffer.byteLength(base64, 'base64');
    const limit = type?.startsWith('text/') || type === 'image/svg+xml' || type === 'application/json'
      ? TASK_ARTEFACT_TEXT_BYTES
      : type && ['image/png', 'image/jpeg', 'image/webp', 'image/gif'].includes(type)
        ? TASK_ARTEFACT_IMAGE_BYTES : TASK_ARTEFACT_BUNDLE_BYTES;
    bytes += size;
    if (!type || size > limit || bytes > TASK_ARTEFACT_BUNDLE_BYTES) throw invalidResponse();
    seen.add(path.toLowerCase());
    return { path, base64 };
  });
  return { entryPage, files: parsedFiles };
}
export function artefactDocument(value: unknown, address: TaskArtefactAddress): {
  readonly artefact: TaskArtefact;
  readonly payload: Exclude<TaskArtefactPayload, { readonly kind: 'html' }> | { readonly kind: 'html'; readonly markup: string; readonly bundle?: TaskArtefactBundle };
} {
  const raw = object(value);
  const artefact = metadata(raw['artefact'], address.taskId);
  const kind = artefact.format;
  const content = raw['content'];
  if (artefact.id !== address.id || (address.revision !== undefined && address.revision !== artefact.revision) || typeof content !== 'string') throw invalidResponse();
  if (kind !== 'html' && (address.page !== undefined || raw['bundle'] !== undefined)) throw invalidResponse();
  if (kind === 'image') {
    if (content.length > Math.ceil(TASK_ARTEFACT_IMAGE_BYTES / 3) * 4 + 28) throw invalidResponse();
    const match = /^data:image\/(?:png|jpeg|webp|gif);base64,([a-zA-Z0-9+/]+={0,2})$/.exec(content);
    if (!match || match[0] !== content || match[1]!.length % 4 !== 0 || Buffer.byteLength(match[1]!, 'base64') !== artefact.bytes) throw invalidResponse();
    return { artefact, payload: { kind, url: content } };
  }
  const bytes = Buffer.byteLength(content);
  if (bytes > TASK_ARTEFACT_TEXT_BYTES || content.includes('\0')) throw invalidResponse();
  const bundle = raw['bundle'] === undefined ? undefined : artefactBundle(raw['bundle'], bytes);
  if (bytes + (bundle?.files.reduce((sum, file) => sum + Buffer.byteLength(file.base64, 'base64'), 0) ?? 0) !== artefact.bytes) throw invalidResponse();
  if (kind === 'html') {
    return { artefact, payload: { kind, markup: content, bundle } };
  }
  if (kind === 'chart') {
    let data: unknown;
    try { data = JSON.parse(content); } catch { throw invalidResponse(); }
    const chart = parseTaskArtefactChart(data);
    if (!chart) throw invalidResponse();
    return { artefact, payload: { kind, chart } };
  }
  return { artefact, payload: { kind, text: content } };
}
