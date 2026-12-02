import {
  isTaskArtefactPart,
  isTaskArtefactFilePath,
  taskArtefactFileType,
  type TaskArtefact,
  type TaskArtefactAddress,
  type TaskArtefactFormat,
  type TaskArtefactView,
} from '@elevenex/shared';

/** A selection the person made inside an artefact, used for mentions and references. */
export interface ArtefactReference {
  readonly part?: string;
  readonly quote?: string;
  readonly page?: string;
}

/** One virtual folder in the order the agent's artefacts first appear. */
export interface ArtefactFolderGroup {
  readonly key: string;
  readonly path: readonly string[];
  readonly items: readonly TaskArtefact[];
}

export const ARTEFACT_ZOOM_STEPS = [0.5, 0.67, 0.8, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2] as const;
export const ARTEFACT_ZOOM_MIN = 0.5;
export const ARTEFACT_ZOOM_MAX = 2;
/** Quotes are references for a prompt, not a copy of the artefact. */
export const ARTEFACT_QUOTE_LIMIT = 2000;

export function artefactKey(address: Pick<TaskArtefactAddress, 'taskId' | 'id'>): string {
  return `${address.taskId}/${address.id}`;
}

export function sameArtefact(
  left: Pick<TaskArtefactAddress, 'taskId' | 'id'> | null | undefined,
  right: Pick<TaskArtefactAddress, 'taskId' | 'id'> | null | undefined,
): boolean {
  return !!left && !!right && left.taskId === right.taskId && left.id === right.id;
}

/** A view belongs to the selection only when its task, id and requested revision agree. */
export function viewMatches(view: TaskArtefactView | null, selected: TaskArtefactAddress | null): boolean {
  if (!view || !selected || !sameArtefact(view.artefact, selected)) return false;
  return selected.revision === undefined || selected.revision === view.artefact.revision;
}

export function groupArtefacts(items: readonly TaskArtefact[]): readonly ArtefactFolderGroup[] {
  const groups = new Map<string, { path: readonly string[]; items: TaskArtefact[] }>();
  for (const item of items) {
    const key = item.folder.join('\u0000');
    const group = groups.get(key) ?? { path: item.folder, items: [] };
    group.items.push(item);
    groups.set(key, group);
  }
  // Root artefacts lead; entries lead their folder; otherwise the supplied order is kept.
  return [...groups.entries()]
    .map(([key, group]) => ({
      key,
      path: group.path,
      items: [...group.items.filter(item => item.entry), ...group.items.filter(item => !item.entry)],
    }))
    .sort((left, right) => Number(left.path.length > 0) - Number(right.path.length > 0));
}

export function clampZoom(value: number): number {
  if (!Number.isFinite(value)) return 1;
  return Math.round(Math.min(ARTEFACT_ZOOM_MAX, Math.max(ARTEFACT_ZOOM_MIN, value)) * 100) / 100;
}

export function stepZoom(value: number, direction: 1 | -1): number {
  const steps: readonly number[] = ARTEFACT_ZOOM_STEPS;
  const next = direction > 0
    ? steps.find(step => step > value + 0.001)
    : [...steps].reverse().find(step => step < value - 0.001);
  return next ?? clampZoom(value);
}

export const ARTEFACT_FORMAT_LABELS: Readonly<Record<TaskArtefactFormat, string>> = {
  html: 'Page',
  markdown: 'Document',
  text: 'Text',
  image: 'Image',
  chart: 'Chart',
};

export function formatArtefactBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 1024) return `${Math.max(0, Math.round(bytes || 0))} B`;
  const kilobytes = bytes / 1024;
  if (kilobytes < 1024) return `${kilobytes < 10 ? kilobytes.toFixed(1) : Math.round(kilobytes)} KB`;
  return `${(kilobytes / 1024).toFixed(1)} MB`;
}

/** A short, stable time: today's clock time, otherwise the date. */
export function formatArtefactTime(iso: string, now = new Date()): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  const today = date.toDateString() === now.toDateString();
  return new Intl.DateTimeFormat(undefined, today
    ? { hour: '2-digit', minute: '2-digit' }
    : { month: 'short', day: 'numeric' }).format(date);
}

export function formatArtefactFullTime(iso: string): string {
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? '' : new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' }).format(date);
}

/** Only a unique-origin artefact lease may be framed; the trusted shell script lives there. */
export function safeArtefactFrameUrl(value: string, previewDomain = 'invalid'): string | null {
  try {
    const url = new URL(value);
    const page = url.pathname.slice(1);
    const validPath = !page || isTaskArtefactFilePath(page) && taskArtefactFileType(page) === 'text/html';
    const [lease, ...domain] = url.hostname.split('.');
    return url.protocol === 'https:' && /^elevenex-artefact-[0-9a-f]{32}$/.test(lease ?? '') &&
      domain.join('.') === previewDomain && url.href === `${url.origin}${url.pathname}` && validPath && !url.username && !url.password && !url.port
      ? url.href : null;
  } catch {
    return null;
  }
}

const imageData = /^data:image\/(?:png|jpeg|gif|webp);base64,[A-Za-z0-9+/]+={0,2}$/;
export function safeArtefactImageUrl(value: string): string | null {
  return imageData.test(value) && value.slice(value.indexOf(',') + 1).length % 4 === 0 ? value : null;
}

/** Bounded UI messages from the untrusted artefact frame. */
export type ArtefactFrameMessage =
  | { readonly type: 'ready'; readonly page?: string }
  | { readonly type: 'selection'; readonly part: string | null; readonly quote: string; readonly page?: string };

export function readArtefactFrameMessage(data: unknown): ArtefactFrameMessage | null {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
  const record = data as Record<string, unknown>;
  const page = record['page'];
  if (page !== undefined && (!isTaskArtefactFilePath(page) || taskArtefactFileType(page) !== 'text/html')) return null;
  const location = page === undefined ? {} : { page };
  if (record['type'] === 'elevenex-artefact:ready') return { type: 'ready', ...location };
  if (record['type'] !== 'elevenex-artefact:selection') return null;
  const part = record['part'];
  const quote = record['quote'];
  if (typeof quote !== 'string' || (part !== null && !isTaskArtefactPart(part))) return null;
  return { type: 'selection', part, quote: boundQuote(quote), ...location };
}

export function boundQuote(value: string): string {
  const quote = value.replace(/\s+/g, ' ').trim();
  return quote.length > ARTEFACT_QUOTE_LIMIT ? `${quote.slice(0, ARTEFACT_QUOTE_LIMIT - 1)}…` : quote;
}

/** Chart parts: `series-<i>` and `point-<i>-<j>` (series i, label j), zero-based. */
export function chartSeriesPart(series: number): string {
  return `series-${series}`;
}
export function chartPointPart(series: number, label: number): string {
  return `point-${series}-${label}`;
}
export function readChartPart(part: string | null | undefined):
  | { readonly series: number; readonly label: number | null }
  | null {
  const match = /^(?:series-(\d{1,2})|point-(\d{1,2})-(\d{1,3}))$/.exec(part ?? '');
  if (!match) return null;
  return match[1] !== undefined
    ? { series: Number(match[1]), label: null }
    : { series: Number(match[2]), label: Number(match[3]) };
}

export function artefactPartLabel(view: TaskArtefactView, part: string): string | undefined {
  const named = view.artefact.parts.find(item => item.id === part)?.label;
  if (named || view.payload.kind !== 'chart') return named;
  const point = readChartPart(part);
  if (!point || point.label === null) return undefined;
  const { chart } = view.payload;
  const series = chart.series[point.series], label = chart.labels[point.label];
  return series && label !== undefined ? `${series.label} · ${label}` : undefined;
}

/**
 * The compact ordinal such as `v3`, always shown. `revision` is a task-wide publish
 * sequence, so it names a version only when the catalogue supplies no ordinal.
 */
export function artefactVersionOrdinal(artefact: Pick<TaskArtefact, 'revision' | 'version'>): string {
  return artefact.version !== undefined && Number.isSafeInteger(artefact.version) && artefact.version > 0
    ? `v${artefact.version}` : `rev ${artefact.revision}`;
}

/** The ordinal with the optional publisher-supplied name, such as `v2 · Full concurrency run`. */
export function artefactVersionLabel(artefact: Pick<TaskArtefact, 'revision' | 'version' | 'versionLabel'>): string {
  const name = artefact.versionLabel?.trim();
  const ordinal = artefactVersionOrdinal(artefact);
  return name ? `${ordinal} · ${name}` : ordinal;
}
