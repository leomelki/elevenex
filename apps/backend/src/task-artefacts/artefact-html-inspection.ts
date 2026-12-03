import { parse, type DefaultTreeAdapterTypes } from 'parse5';
import { setImmediate } from 'node:timers/promises';
import {
  taskArtefactFileType,
  type TaskArtefactBundle,
  type TaskArtefactPart,
} from '@elevenex/shared';

function* elements(html: string, locations = false) {
  const pending: DefaultTreeAdapterTypes.Node[] = [
    parse(html, { sourceCodeLocationInfo: locations }),
  ];
  while (pending.length) {
    const node = pending.pop()!;
    if ('tagName' in node) yield node;
    if ('childNodes' in node) {
      for (let i = node.childNodes.length - 1; i >= 0; i--)
        pending.push(node.childNodes[i]);
    }
  }
}

export function htmlPartSource(html: string, id: string): string | undefined {
  for (const element of elements(html, true)) {
    if (element.attrs.some((attr) => attr.name === 'id' && attr.value === id)) {
      const location = element.sourceCodeLocation;
      if (location) return html.slice(location.startOffset, location.endOffset);
    }
  }
}

export interface ArtefactHtmlFinding {
  page: string;
  issue: 'missing-file' | 'missing-part';
  target: string;
}

/** Inspect only saved bytes. Scripts, styles and network resources are never executed or fetched. */
export async function inspectArtefactHtml(
  html: string,
  parts: readonly TaskArtefactPart[],
  bundle: TaskArtefactBundle | undefined,
  signal: AbortSignal,
) {
  const entry = bundle?.entryPage ?? '';
  const paths = new Set(
    [entry, ...(bundle?.files.map((file) => file.path) ?? [])].map(
      (path) => '/' + path,
    ),
  );
  const findings: ArtefactHtmlFinding[] = [];
  let truncated = false;
  const report = (
    page: string,
    issue: ArtefactHtmlFinding['issue'],
    target: string,
  ) => {
    if (findings.length >= 30) {
      truncated = true;
      return;
    }
    findings.push({
      page: page || '(entry)',
      issue,
      target: target.slice(0, 240),
    });
  };
  const inspect = (page: string, source: string) => {
    const url = new URL('/' + page, 'https://artefact.invalid');
    let base = url;
    const ids = new Set<string>();
    const nodes = [...elements(source)];
    for (const node of nodes) {
      const href =
        node.tagName === 'base' &&
        node.attrs.find((attr) => attr.name === 'href');
      if (href) {
        const candidate = URL.parse(href.value, url);
        if (candidate?.origin === url.origin) base = candidate;
        break;
      }
    }
    for (const node of nodes) {
      for (const { name, value } of node.attrs) {
        if (name === 'id') ids.add(value);
        if (
          name !== 'src' &&
          name !== 'poster' &&
          !(name === 'href' && ['link', 'a', 'area'].includes(node.tagName))
        )
          continue;
        const target = URL.parse(value, base);
        if (target?.origin === url.origin && !paths.has(target.pathname))
          report(page, 'missing-file', target.pathname);
      }
    }
    if (page === entry)
      for (const part of parts) {
        if (!ids.has(part.id)) report(page, 'missing-part', part.id);
      }
  };
  inspect(entry, html);
  for (const file of bundle?.files ?? []) {
    if (truncated) break;
    if (taskArtefactFileType(file.path) === 'text/html') {
      await setImmediate(undefined, { signal });
      inspect(file.path, Buffer.from(file.base64, 'base64').toString('utf8'));
    }
  }
  return { findings, truncated };
}
