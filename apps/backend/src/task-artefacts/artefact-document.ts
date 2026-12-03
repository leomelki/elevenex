import { documentStyle } from './document-v1.js';

/** Snapshot all styling with the author's HTML so saved revisions work offline. */
export function artefactDocument(title: string, body: string): string {
  const safeTitle = title
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;');
  return `<!doctype html>
<html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${safeTitle}</title><style>${documentStyle}</style></head>
<body>${body}</body></html>`;
}
