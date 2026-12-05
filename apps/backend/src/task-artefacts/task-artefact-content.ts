import { BadRequestException } from '@nestjs/common';
import { realpath } from 'node:fs/promises';
import {
  markdownArtefactSections,
  parseTaskArtefactChart,
  TASK_ARTEFACT_IMAGE_BYTES,
  TASK_ARTEFACT_TEXT_BYTES,
  TASK_ARTEFACT_BUNDLE_FILES,
  TASK_ARTEFACT_BUNDLE_BYTES,
  isTaskArtefactFilePath,
  taskArtefactFileType,
  type TaskArtefactBundle,
  type TaskArtefactFormat,
} from '@elevenex/shared';
import { codeRead } from '../code-workspace/code-files.js';
import { imageType } from '../desktop-workspace/desktop-chat-media.js';

export interface ArtefactSource {
  readonly format: TaskArtefactFormat;
  readonly source?: 'managed' | 'checkout';
  readonly content?: string;
  readonly path?: string;
  readonly chart?: unknown;
  readonly bundleRoot?: string;
  readonly files?: readonly string[];
}

/** Read one regular file under the selected root. The path is never part of the snapshot. */
async function importFile(root: string, path: string): Promise<Buffer> {
  if (path.includes('\\') || path.includes(':') ||
      path.split('/').some(part => !part || part.startsWith('.'))) {
    throw new BadRequestException('Use a task-relative file path with forward slashes.');
  }
  try {
    const imported = await codeRead({ root: await realpath(root) }, `/${path}`);
    return Buffer.from(imported.content, 'base64');
  } catch {
    throw new BadRequestException('Could not read that task file. Check that it is a regular file in the selected source directory.');
  }
}

interface SavedArtefactContent {
  readonly content: string;
  readonly bytes: number;
  readonly parts?: readonly { readonly id: string; readonly label: string }[];
  readonly bundle?: TaskArtefactBundle;
}

function decodeText(bytes: Buffer): string {
  if (bytes.length > TASK_ARTEFACT_TEXT_BYTES) throw new BadRequestException('Each text file must be at most 512 KiB.');
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    if (!text.includes('\0')) return text;
  } catch { /* Report invalid text uniformly. */ }
  throw new BadRequestException('Text artefacts must use UTF-8.');
}

async function importBundle(root: string, source: ArtefactSource, signal: AbortSignal): Promise<SavedArtefactContent> {
  const { path, bundleRoot, files = [] } = source;
  if (source.format !== 'html' || source.content !== undefined || source.chart !== undefined ||
      !isTaskArtefactFilePath(path) || taskArtefactFileType(path) !== 'text/html' ||
      (bundleRoot !== undefined && !isTaskArtefactFilePath(bundleRoot))) {
    throw new BadRequestException('Supply an HTML entry path, optional source-relative bundleRoot, and bundle-relative files.');
  }
  if (files.length >= TASK_ARTEFACT_BUNDLE_FILES || files.some(file => !isTaskArtefactFilePath(file) || !taskArtefactFileType(file)) ||
      new Set([path, ...files].map(file => file.toLowerCase())).size !== files.length + 1) {
    throw new BadRequestException('A bundle needs distinct paths of supported types, up to 64 files including the entry.');
  }
  const read = (file: string) => importFile(root, bundleRoot ? `${bundleRoot}/${file}` : file);
  const entry = await read(path);
  const content = decodeText(entry);
  if (!content.trim()) throw new BadRequestException('An HTML entry needs content.');
  let total = entry.length;
  const saved: TaskArtefactBundle['files'][number][] = [];
  for (const file of [...files].sort()) {
    signal.throwIfAborted();
    const bytes = await read(file);
    total += bytes.length;
    if (total > TASK_ARTEFACT_BUNDLE_BYTES) throw new BadRequestException('An artefact bundle must be at most 3 MiB.');
    const type = taskArtefactFileType(file);
    if (type?.startsWith('text/') || type === 'image/svg+xml' || type === 'application/json') decodeText(bytes);
    else if (type && ['image/png', 'image/jpeg', 'image/webp', 'image/gif'].includes(type) &&
        (bytes.length > TASK_ARTEFACT_IMAGE_BYTES || imageType(bytes) !== type)) {
      throw new BadRequestException('Raster image bytes must match the file type and stay within 2 MiB.');
    }
    saved.push({ path: file, base64: bytes.toString('base64') });
  }
  return { content, bytes: Buffer.byteLength(content), bundle: { entryPage: path, files: saved } };
}

export async function artefactContent(root: string, source: ArtefactSource, signal: AbortSignal): Promise<SavedArtefactContent> {
  if (source.files !== undefined || source.bundleRoot !== undefined) return importBundle(root, source, signal);
  const { format, path, content, chart } = source;
  if ([path, content, chart].filter(value => value !== undefined).length !== 1 ||
      chart !== undefined && format !== 'chart') {
    throw new BadRequestException('Provide exactly one of content, path or chart.');
  }
  const imported = path === undefined ? undefined : await importFile(root, path);
  if (format === 'image') {
    const base64 = content?.replace(/^data:image\/(png|jpeg|webp|gif);base64,/, '');
    if (!imported && (!base64 || base64.length > Math.ceil(TASK_ARTEFACT_IMAGE_BYTES / 3) * 4 ||
        base64.length % 4 !== 0 || !/^[a-zA-Z0-9+/]+={0,2}$/.test(base64))) {
      throw new BadRequestException('Provide a PNG, JPEG, WebP or GIF file or its base64 bytes.');
    }
    const bytes = imported ?? Buffer.from(base64 ?? '', 'base64');
    const mime = imageType(bytes);
    if (!mime || bytes.length > TASK_ARTEFACT_IMAGE_BYTES) {
      throw new BadRequestException('Images must be PNG, JPEG, WebP or GIF and at most 2 MiB.');
    }
    return { content: `data:${mime};base64,${bytes.toString('base64')}`, bytes: bytes.length };
  }
  let text = content ?? '';
  if (imported) {
    text = decodeText(imported);
  }
  if (Buffer.byteLength(text) > TASK_ARTEFACT_TEXT_BYTES || text.includes('\0')) {
    throw new BadRequestException('Text artefacts must use UTF-8 and be at most 512 KiB.');
  }
  if (format === 'chart') {
    let data: unknown = chart;
    if (chart === undefined) {
      try { data = JSON.parse(text); }
      catch { throw new BadRequestException('The chart file or content must be valid JSON.'); }
    }
    const normalized = parseTaskArtefactChart(data);
    if (!normalized) throw new BadRequestException('Use a bar or line chart with up to 60 labels and 6 series. Supply one finite number per label in each series.');
    text = JSON.stringify(normalized);
    return { content: text, bytes: Buffer.byteLength(text), parts: normalized.series.map((series, index) => ({ id: `series-${index}`, label: series.label })) };
  }
  if (!text.trim()) throw new BadRequestException('An artefact needs content.');
  return {
    content: text, bytes: Buffer.byteLength(text),
    ...(format === 'markdown' ? { parts: markdownArtefactSections(text).flatMap(section => section.part ? [section.part] : []) } : {}),
  };
}
