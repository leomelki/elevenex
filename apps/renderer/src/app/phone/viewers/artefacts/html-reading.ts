import { isTaskArtefactFilePath, isTaskArtefactPart } from '@elevenex/shared';
import type { DocumentBody } from './artefact-values';
import { scanHtml } from './html-scanner';
import { fitsImageBudget } from './raster-size';

export interface ReportLink {
  readonly page?: string;
  readonly part?: string;
}

const supported = [
  'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'p', 'blockquote', 'ol', 'ul', 'li', 'pre', 'code', 'strong', 'em',
  'br', 'table', 'caption', 'thead', 'tbody', 'tfoot', 'tr', 'th', 'td', 'details', 'summary', 'a', 'img',
  'figure', 'figcaption',
] as const;
type Kind = typeof supported[number] | 'group' | 'inline' | 'text' | 'steps';

export interface ReportNode {
  readonly kind: Kind;
  readonly source: number;
  readonly tagEnd: number;
  readonly reading: number;
  children: ReportNode[];
  readonly id?: string;
  readonly text?: string;
  readonly open?: boolean;
  link?: ReportLink;
  picture?: string;
}

export interface Reading {
  readonly text: string;
  readonly nodes: readonly ReportNode[];
  readonly anchors: ReadonlyMap<string, ReportNode>;
  readonly anchor?: ReportNode;
  readonly limited: boolean;
  readonly readable: boolean;
}

const structural = /^(?:article|aside|blockquote|br|div|footer|h[1-6]|header|hr|li|main|nav|p|pre|section|tr|ul|ol|table|caption|details|summary|figure|figcaption)$/;
const single = /^(?:area|base|br|col|embed|hr|img|input|link|meta|param|source|track|wbr)$/;

// Resolve path segments against the saved page's directory only. Never invoke the platform URL resolver.
function relativeFile(page: string | undefined, path: string): string | undefined {
  if (!page || !path || path.length > 240 || path.endsWith('.')) return;
  const segments = page.split('/').slice(0, -1);
  for (const segment of path.split('/')) {
    if (segment === '.') continue;
    if (segment === '..') {
      if (!segments.pop()) return;
    } else if (isTaskArtefactFilePath(segment)) segments.push(segment);
    else return;
  }
  return segments.join('/');
}

function destination(href: string, page: string | undefined, pages: readonly string[]): ReportLink | undefined {
  const [path, part, extra] = href.split('#', 3);
  if (!href || extra !== undefined || part !== undefined && !isTaskArtefactPart(part)) return;
  if (!path) return { part };
  const saved = relativeFile(page, path);
  if (saved && pages.includes(saved)) return { page: saved, part };
  return;
}

function illustrated(node: ReportNode | undefined): boolean {
  return node?.kind === 'figure' && node.children.length === 2 && !!node.children[0]?.picture &&
    node.children[1]?.kind === 'figcaption';
}

function hasLabel(node: ReportNode): boolean {
  return !!node.text?.trim() || node.children.some(hasLabel);
}

/** Group only direct siblings. Each sequence costs one mounted decoder, regardless of length. */
function arrange(nodes: ReportNode[], anchors: ReadonlyMap<string, ReportNode>, budget: { remaining: number }): ReportNode[] {
  const result: ReportNode[] = [];
  for (let i = 0; i < nodes.length; i++) {
    const node = nodes[i]!;
    if (node.link && (!hasLabel(node) || !node.link.page && !anchors.has(node.link.part ?? ''))) node.link = undefined;
    if (illustrated(node) && illustrated(nodes[i + 1]) && budget.remaining > 0) {
      const steps = [node];
      while (illustrated(nodes[i + 1])) steps.push(nodes[++i]!);
      budget.remaining--;
      for (const step of steps) {
        const caption = step.children[1]!;
        caption.children = arrange(caption.children, anchors, budget);
      }
      result.push({ kind: 'steps', children: steps, source: node.source, tagEnd: node.tagEnd, reading: node.reading });
      continue;
    }
    if (node.picture) {
      if (budget.remaining) budget.remaining--;
      else node.picture = undefined;
    }
    if (node.children.length) node.children = arrange(node.children, anchors, budget);
    result.push(node);
  }
  return result;
}

/** Only the verified bundle supplies pixels and page names. Preserve a separate plain-text projection
 * for copying and offsets into the original for source selection. Never repair arbitrary HTML. */
export function inspectHtml(source: string, part?: string, bundle?: Pick<DocumentBody, 'pages' | 'images'>,
  page = bundle?.pages[0]): Reading {
  const anchors = new Map<string, ReportNode>();
  const images = new Map<string, string>();
  const checked = new Set<string>();
  const roots: ReportNode[] = [];
  const stack: { tag: string; node: ReportNode }[] = [];
  const scanner = scanHtml(source);
  let length = 0, count = 0, limited = true, hasImage = false;
  const chunks: string[] = [];
  const append = (value: string) => { chunks.push(value); length += value.length; };
  const lineStart = () => !length || chunks.at(-1)?.endsWith('\n');
  const newline = () => { if (!lineStart()) append('\n'); };
  while (true) {
    const token = scanner.next();
    if (token.done) { limited = !token.value; break; }
    const value = token.value;
    const children = stack.at(-1)?.node.children ?? roots;
    if (typeof value === 'string') {
      let content = value;
      if (!stack.some(parent => parent.tag === 'pre')) {
        content = value.replace(/\s+/g, ' ');
        if (lineStart()) content = content.trimStart();
      }
      if (!content) continue;
      if (++count > 2048) break;
      children.push({ kind: 'text', text: content, children: [], reading: length, source: -1, tagEnd: -1 });
      append(content);
      continue;
    }
    const { tag, closing, attributes, source: start, tagEnd } = value;
    if (structural.test(tag)) newline();
    if (closing) {
      for (let i = stack.length - 1; i >= 0; i--) {
        if (stack[i]!.tag === tag) { stack.length = i; break; }
      }
      if (tag === 'td' || tag === 'th') append('\t');
      continue;
    }
    if (single.test(tag) && tag !== 'br' && tag !== 'img') continue;
    if (++count > 2048 || stack.length >= 24) break;
    const literal = attributes.get('id');
    const id = isTaskArtefactPart(literal) && !anchors.has(literal) ? literal : undefined;
    let kind: Kind = supported.find(name => name === tag) ?? (structural.test(tag) ? 'group' : 'inline');
    if (kind === 'table' && stack.some(parent => parent.tag === 'table')) break;
    // Do not nest controls inside another link, a disclosure label or a code sample.
    if (stack.some(parent => /^(?:a|summary|pre|code)$/.test(parent.tag)) && !/^(?:strong|em|code|br|img)$/.test(kind)) kind = 'inline';
    const node: ReportNode = { kind, id, children: [], reading: length, source: start, tagEnd,
      open: kind === 'details' && attributes.has('open'), text: kind === 'img' ? attributes.get('alt') : undefined };
    if (id) anchors.set(id, node);
    if (kind === 'li') append('• ');
    if (kind === 'a') node.link = destination(attributes.get('href') ?? '', page, bundle?.pages ?? []);
    if (kind === 'img') {
      const path = relativeFile(page, attributes.get('src') ?? '');
      if (path && bundle) {
        if (!checked.has(path)) {
          checked.add(path);
          const asset = bundle.images.find(file => file.path === path);
          if (asset && fitsImageBudget(asset.url)) images.set(path, asset.url);
        }
        node.picture = images.get(path);
        if (node.picture) hasImage = true;
      }
      if (node.text) { append(node.text); newline(); }
    }
    children.push(node);
    if (!single.test(tag)) stack.push({ tag, node });
  }
  const text = chunks.join('').trimEnd();
  return { text, nodes: arrange(roots, anchors, { remaining: 4 }), anchors, limited, readable: !!text || hasImage,
    anchor: part ? anchors.get(part) : undefined };
}

export function highlight(text: string, at?: number, stop = text.length) {
  if (at === undefined || at >= text.length) return { before: text, selected: '', after: '' };
  const newline = text.indexOf('\n', at + 1), end = Math.min(at + 240, stop, newline < 0 ? text.length : newline);
  return { before: text.slice(0, at), selected: text.slice(at, end), after: text.slice(end) };
}
