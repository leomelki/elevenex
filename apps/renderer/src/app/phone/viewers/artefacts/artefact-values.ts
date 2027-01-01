import {
  isTaskArtefactFilePath, isTaskArtefactId, isTaskArtefactLabel, isTaskArtefactPart,
  parseTaskArtefactChart, taskArtefactFileType,
  TASK_ARTEFACT_BUNDLE_BYTES, TASK_ARTEFACT_BUNDLE_FILES, TASK_ARTEFACT_FORMATS, TASK_ARTEFACT_IMAGE_BYTES,
  TASK_ARTEFACT_PAGE_SIZE, TASK_ARTEFACT_PART_LIMIT, TASK_ARTEFACT_TEXT_BYTES,
  type TaskArtefact, type TaskArtefactAddress, type TaskArtefactChart, type TaskArtefactPage,
} from '@elevenex/shared';
import { safeArtefactImageUrl } from '../../../artefacts';
import { invalidResponse } from '../../../backend/http/transport';
import { boolean, id, list, object, text } from '../../../backend/http/workspace-values';

export interface DocumentBody {
  readonly artefact: TaskArtefact;
  readonly content: string;
  readonly chart?: TaskArtefactChart;
  readonly pages: readonly string[];
  readonly images: readonly { readonly path: string; readonly url: string }[];
}

function label(value: unknown, limit: number): string {
  if (!isTaskArtefactLabel(value, limit)) throw invalidResponse();
  return value;
}

function metadata(value: unknown, taskId: number): TaskArtefact {
  const raw = object(value), name = raw['id'], format = TASK_ARTEFACT_FORMATS.find(item => item === raw['format']);
  if (taskId !== raw['taskId'] || !isTaskArtefactId(name) || !format) throw invalidResponse();
  const parts = list(raw['parts'], TASK_ARTEFACT_PART_LIMIT, value => {
    const row = object(value), key = row['id'];
    if (!isTaskArtefactPart(key)) throw invalidResponse();
    return { id: key, label: label(row['label'], 80) };
  });
  const publishedAt = text(raw['publishedAt'], 24), bytes = id(raw['bytes']);
  const max = format === 'image' ? TASK_ARTEFACT_IMAGE_BYTES : format === 'html' ? TASK_ARTEFACT_BUNDLE_BYTES : TASK_ARTEFACT_TEXT_BYTES;
  if (bytes > max || publishedAt.length !== 24 || !Number.isFinite(Date.parse(publishedAt)) ||
      new Set(parts.map(part => part.id)).size !== parts.length) throw invalidResponse();
  return {
    taskId, id: name, format, parts, bytes, publishedAt, revision: id(raw['revision']), title: label(raw['title'], 120),
    folder: list(raw['folder'], 5, name => label(name, 60)), entry: boolean(raw['entry']),
    sessionId: raw['sessionId'] === null ? null : id(raw['sessionId']),
    versionLabel: raw['versionLabel'] === undefined ? undefined : label(raw['versionLabel'], 80),
  };
}

export function artefactPage(value: unknown, taskId: number, versionOf?: string, after?: number): TaskArtefactPage {
  const raw = object(value);
  if (raw['taskId'] !== taskId) throw invalidResponse();
  const items = list(raw['items'], TASK_ARTEFACT_PAGE_SIZE, item => metadata(item, taskId));
  const next = raw['next'] === null ? null : id(raw['next']);
  const names = new Set(items.map(item => versionOf ? item.revision : item.id));
  if (items.length !== names.size || versionOf && items.some(item => item.id !== versionOf) ||
      next !== null && (!items.length || after !== undefined && next >= after)) throw invalidResponse();
  return { taskId, items, next };
}

const image = /^image\/(?:png|jpeg|gif|webp)$/;
const base64 = /^[a-zA-Z0-9+/]*={0,2}$/;

function byteCount(value: string): number {
  if (value.length % 4 !== 0 || !base64.test(value)) throw invalidResponse();
  return value.length / 4 * 3 - (value.endsWith('==') ? 2 : value.endsWith('=') ? 1 : 0);
}

/** Only raster data from this response can be handed to the native image decoder. */
function raster(url: string): string {
  if (!safeArtefactImageUrl(url)) throw invalidResponse();
  const header = atob(url.slice(url.indexOf(',') + 1, url.indexOf(',') + 1 + 32));
  const valid = url.startsWith('data:image/png;') ? header.startsWith('\x89PNG\r\n\x1a\n') :
    url.startsWith('data:image/jpeg;') ? header.startsWith('\xff\xd8\xff') :
    url.startsWith('data:image/gif;') ? /^GIF8[79]a/.test(header) :
    header.startsWith('RIFF') && header.slice(8, 12) === 'WEBP';
  if (!valid) throw invalidResponse();
  return url;
}

function readPage(base64: string): string {
  const bytes = Uint8Array.from(atob(base64), c => c.charCodeAt(0));
  // Keep a saved byte order mark in the exact source and its copied text.
  const source = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  if (source.includes('\0')) throw invalidResponse();
  return source;
}

export function artefactDocument(value: unknown, address: TaskArtefactAddress): DocumentBody {
  const raw = object(value), artefact = metadata(raw['artefact'], address.taskId);
  if (artefact.id !== address.id || address.revision !== undefined && address.revision !== artefact.revision ||
      artefact.format !== 'html' && (address.page !== undefined || raw['bundle'] !== undefined)) throw invalidResponse();
  const pages: string[] = [], images: { path: string; url: string }[] = [];
  if (artefact.format === 'image') {
    const data = text(raw['content'], Math.ceil(TASK_ARTEFACT_IMAGE_BYTES / 3) * 4 + 28);
    if (byteCount(data.slice(data.indexOf(',') + 1)) !== artefact.bytes) throw invalidResponse();
    return { artefact, content: raster(data), pages, images };
  }
  let content = text(raw['content'], TASK_ARTEFACT_TEXT_BYTES);
  let bytes = new TextEncoder().encode(content).length;
  if (bytes > TASK_ARTEFACT_TEXT_BYTES || content.includes('\0')) throw invalidResponse();
  if (raw['bundle'] !== undefined) {
    const bundle = object(raw['bundle']), entry = bundle['entryPage'];
    if (!isTaskArtefactFilePath(entry) || taskArtefactFileType(entry) !== 'text/html') throw invalidResponse();
    const seen = new Set([entry.toLowerCase()]);
    pages.push(entry);
    for (const file of list(bundle['files'], TASK_ARTEFACT_BUNDLE_FILES - 1, object)) {
      const path = file['path'];
      if (!isTaskArtefactFilePath(path) || seen.has(path.toLowerCase())) throw invalidResponse();
      seen.add(path.toLowerCase());
      const type = taskArtefactFileType(path);
      if (!type) throw invalidResponse();
      const encoded = text(file['base64'], Math.ceil((TASK_ARTEFACT_BUNDLE_BYTES - bytes) / 3) * 4);
      const size = byteCount(encoded);
      bytes += size;
      if (bytes > TASK_ARTEFACT_BUNDLE_BYTES) throw invalidResponse();
      if (type.startsWith('text/') || type === 'image/svg+xml' || type === 'application/json') {
        if (size > TASK_ARTEFACT_TEXT_BYTES) throw invalidResponse();
        if (type === 'text/html') {
          pages.push(path);
          if (path === address.page) content = readPage(encoded);
        }
      } else if (image.test(type)) {
        if (size > TASK_ARTEFACT_IMAGE_BYTES) throw invalidResponse();
        images.push({ path, url: raster('data:' + type + ';base64,' + encoded) });
      }
    }
  }
  if (bytes !== artefact.bytes || address.page !== undefined && !pages.includes(address.page)) throw invalidResponse();
  if (artefact.format === 'chart') {
    const chart = parseTaskArtefactChart(JSON.parse(content));
    if (!chart) throw invalidResponse();
    return { artefact, pages, images, content, chart };
  }
  return { artefact, pages, images, content };
}
