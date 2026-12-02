export const TASK_ARTEFACT_FORMATS = ['html', 'markdown', 'text', 'image', 'chart'] as const;
export const TASK_ARTEFACT_PAGE_SIZE = 32;
export const TASK_ARTEFACT_TEXT_BYTES = 512 * 1024;
export const TASK_ARTEFACT_IMAGE_BYTES = 2 * 1024 * 1024;
export const TASK_ARTEFACT_PART_LIMIT = 24;
export const TASK_ARTEFACT_BUNDLE_FILES = 64;
export const TASK_ARTEFACT_BUNDLE_BYTES = 3 * 1024 * 1024;
export const TASK_ARTEFACT_FILE_TYPES = {
  html: 'text/html', htm: 'text/html', css: 'text/css',
  js: 'text/javascript', mjs: 'text/javascript', json: 'application/json', png: 'image/png',
  jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', svg: 'image/svg+xml',
  woff: 'font/woff', woff2: 'font/woff2', mp4: 'video/mp4', webm: 'video/webm',
  mp3: 'audio/mpeg', wav: 'audio/wav',
  txt: 'text/plain', csv: 'text/csv', md: 'text/markdown', pdf: 'application/pdf',
  avif: 'image/avif', ico: 'image/x-icon', otf: 'font/otf', ttf: 'font/ttf',
} as const;

export interface TaskArtefactBundle {
  readonly entryPage: string;
  /** Entry markup is stored separately in the document content. */
  readonly files: readonly { readonly path: string; readonly base64: string }[];
}

export function isTaskArtefactFilePath(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 240 &&
    value.split('/').every(segment => /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.exec(segment)?.[0] === segment &&
      !segment.endsWith('.') && !/^(con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i.test(segment));
}

export function taskArtefactFileType(path: string): string | undefined {
  if (path.lastIndexOf('.') <= path.lastIndexOf('/') || !path.includes('.')) return undefined;
  const extension = path.slice(path.lastIndexOf('.') + 1).toLowerCase();
  return Object.entries(TASK_ARTEFACT_FILE_TYPES).find(([key]) => extension === key)?.[1];
}

export type TaskArtefactFormat = (typeof TASK_ARTEFACT_FORMATS)[number];
export interface TaskArtefactAddress {
  readonly taskId: number;
  readonly id: string;
  readonly revision?: number;
  readonly part?: string;
  readonly page?: string;
}
export interface TaskArtefactPart {
  readonly id: string;
  readonly label: string;
}
export interface TaskArtefact extends Required<Omit<TaskArtefactAddress, 'part' | 'page'>> {
  readonly version?: number;
  readonly versionLabel?: string;
  readonly title: string;
  readonly folder: readonly string[];
  readonly entry: boolean;
  readonly format: TaskArtefactFormat;
  readonly publishedAt: string;
  readonly bytes: number;
  readonly parts: readonly TaskArtefactPart[];
  readonly sessionId: number | null;
}
export interface TaskArtefactPage {
  readonly taskId: number;
  readonly items: readonly TaskArtefact[];
  readonly next: number | null;
}
export interface TaskArtefactChart {
  readonly type: 'bar' | 'line';
  readonly labels: readonly string[];
  readonly series: readonly { readonly label: string; readonly values: readonly number[] }[];
  readonly unit?: string;
}
export type TaskArtefactPayload =
  | { readonly kind: 'html'; readonly url: string }
  | { readonly kind: 'image'; readonly url: string }
  | { readonly kind: 'markdown'; readonly text: string }
  | { readonly kind: 'text'; readonly text: string }
  | { readonly kind: 'chart'; readonly chart: TaskArtefactChart };
export interface TaskArtefactView {
  readonly artefact: TaskArtefact;
  readonly payload: TaskArtefactPayload;
}

/** Issued to an authenticated web application server for one immutable HTML revision. */
export interface HostedArtefactPreview extends TaskArtefactView {
  readonly payload: { readonly kind: 'html'; readonly url: string };
  readonly leaseId: string;
  /** Absolute deadline in milliseconds since the Unix epoch. */
  readonly expiresAt: number;
}

const idPattern = /^[a-z0-9][a-z0-9-]{0,63}$/;
const partPattern = /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,79}$/;
export function isTaskArtefactId(value: unknown): value is string {
  return typeof value === 'string' && idPattern.exec(value)?.[0] === value;
}
export function isTaskArtefactPart(value: unknown): value is string {
  return typeof value === 'string' && partPattern.exec(value)?.[0] === value;
}
export function isTaskArtefactLabel(value: unknown, limit: number): value is string {
  return typeof value === 'string' && value.length <= limit && value.trim().length > 0 &&
    !Array.from(value).some(character => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127);
}

export interface MarkdownArtefactSection {
  readonly text: string;
  readonly part?: TaskArtefactPart;
}

/** Use one heading identity algorithm when publishing and when revealing a reference in the viewer. */
export function markdownArtefactSections(text: string): readonly MarkdownArtefactSection[] {
  const lines = text.split(/\r?\n/);
  const sections: MarkdownArtefactSection[] = [];
  const ids = new Set<string>();
  let from = 0;
  let current: TaskArtefactPart | undefined;
  let fence: string | undefined;
  for (let index = 0; index < lines.length && ids.size < TASK_ARTEFACT_PART_LIMIT; index++) {
    const line = lines[index]!;
    const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (fence) {
      if (marker && marker[1]![0] === fence[0] && marker[1]!.length >= fence.length && !marker[2]!.trim()) fence = undefined;
      continue;
    }
    if (marker) { fence = marker[1]; continue; }
    const heading = /^ {0,3}#{1,3}[ \t]+(.+)$/.exec(line);
    const label = heading?.[1]?.trim().slice(0, 512).replace(/[ \t]+#+$/, '')
      .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1').replace(/[*_~`]/g, '')
      .replace(/\s+/g, ' ').trim().slice(0, 80);
    if (!label) continue;
    const base = label.normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
      .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 72).replace(/-+$/, '') || 'section';
    let id = base;
    for (let suffix = 2; ids.has(id); suffix++) id = `${base}-${suffix}`;
    ids.add(id);
    const previous = lines.slice(from, index).join('\n');
    if (current || previous.trim()) sections.push({ text: previous, ...(current ? { part: current } : {}) });
    current = { id, label };
    from = index;
  }
  const remaining = lines.slice(from).join('\n');
  if (current || remaining.trim()) sections.push({ text: remaining, ...(current ? { part: current } : {}) });
  return sections;
}
export function taskArtefactLink({ taskId, id, revision, part, page }: TaskArtefactAddress): string {
  return `elevenex-artefact:${taskId}/${id}${revision === undefined ? '' : `@${revision}`}${page ? `?page=${page}` : ''}${part ? `#${part}` : ''}`;
}
export function taskArtefactMarkdownLink(address: TaskArtefactAddress, label: string): string {
  return `[${label.replace(/[[\]\\]/g, '\\$&')}](${taskArtefactLink(address)})`;
}
export function parseTaskArtefactLink(link: string): TaskArtefactAddress | null {
  const match = /^elevenex-artefact:([1-9][0-9]{0,15})\/([a-z0-9][a-z0-9-]{0,63})(?:@([1-9][0-9]{0,15}))?(?:\?page=([a-zA-Z0-9/._-]{1,240}))?(?:#([a-zA-Z0-9][a-zA-Z0-9_.:-]{0,79}))?$/.exec(link);
  if (!match || match[0] !== link) return null;
  const taskId = Number(match[1]);
  const revision = match[3] === undefined ? undefined : Number(match[3]);
  if (!Number.isSafeInteger(taskId) || (revision !== undefined && !Number.isSafeInteger(revision))) return null;
  const page = match[4];
  if (page && (!isTaskArtefactFilePath(page) || taskArtefactFileType(page) !== 'text/html')) return null;
  return { taskId, id: match[2]!, ...(revision === undefined ? {} : { revision }), ...(page ? { page } : {}), ...(match[5] ? { part: match[5] } : {}) };
}

export type ArtefactProsePart =
  | { readonly text: string }
  | { readonly label: string; readonly target: string };

/** Sent user text stays plain prose apart from typed artefact references. */
export function splitArtefactReferences(text: string): readonly ArtefactProsePart[] {
  if (!text.includes('](elevenex-artefact:')) return [{ text }];
  const parts: ArtefactProsePart[] = [];
  let offset = 0;
  for (const match of text.matchAll(/\[((?:[^\]\\\r\n]|\\.){1,600})\]\((elevenex-artefact:[^\s)]{1,450})\)/g)) {
    if (!parseTaskArtefactLink(match[2]!)) continue;
    if (match.index > offset) parts.push({ text: text.slice(offset, match.index) });
    parts.push({ label: match[1]!.replace(/\\([[\]\\])/g, '$1'), target: match[2]! });
    offset = match.index + match[0].length;
  }
  if (offset < text.length) parts.push({ text: text.slice(offset) });
  return parts;
}

function chartRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}
/** Strictly bound the data and work needed to present charts on both sides of IPC. */
export function parseTaskArtefactChart(value: unknown): TaskArtefactChart | null {
  const chart = chartRecord(value);
  const type = chart?.['type'], labels: unknown = chart?.['labels'], rows: unknown = chart?.['series'], unit = chart?.['unit'];
  if ((type !== 'bar' && type !== 'line') ||
      !Array.isArray(labels) || labels.length < 1 || labels.length > 60 || !labels.every(label => isTaskArtefactLabel(label, 80)) ||
      !Array.isArray(rows) || rows.length < 1 || rows.length > 6 ||
      (unit !== undefined && !isTaskArtefactLabel(unit, 24))) return null;
  const series: TaskArtefactChart['series'][number][] = [];
  for (const row of rows) {
    const data = chartRecord(row), label = data?.['label'], values: unknown = data?.['values'];
    if (!isTaskArtefactLabel(label, 80) || !Array.isArray(values) || values.length !== labels.length ||
        !values.every(number => typeof number === 'number' && Number.isFinite(number) && Math.abs(number) <= 1e12)) return null;
    series.push({ label, values });
  }
  return { type, labels, series, ...(unit === undefined ? {} : { unit }) };
}
