import { isTaskArtefactFilePath, taskArtefactFileType, type TaskArtefactBundle } from '@elevenex/shared';
import { Buffer } from 'node:buffer';
import { artefactFrameDocument } from './frame-document';

type SnapshotFile = { type: string; base64: string } | { type: string; body: string | Blob };

/** Both hosts serve an already validated, bounded publication. Asset bytes are
 * decoded on first use and retained only for the lifetime of the snapshot. */
export class ArtefactSnapshot {
  readonly entryPath: string;
  private readonly files = new Map<string, SnapshotFile>();

  constructor(markup: string, bundle?: TaskArtefactBundle) {
    this.entryPath = bundle ? '/' + bundle.entryPage : '/';
    this.files.set(this.entryPath, { type: 'text/html', body: markup });
    for (const { path, base64 } of bundle?.files ?? []) {
      const type = taskArtefactFileType(path);
      if (type && isTaskArtefactFilePath(path)) this.files.set('/' + path, { type, base64 });
    }
  }

  type(path: string): string | undefined {
    return this.files.get(path)?.type;
  }

  respond(url: URL, shellOrigin: string, initialPage: string, network: 'bundle' | 'filtered-https'): Response {
    let file = this.files.get(url.pathname);
    if (!file) return new Response(null, { status: 403, headers: { 'Cache-Control': 'no-store' } });
    if ('base64' in file) {
      const bytes = Buffer.from(file.base64, 'base64');
      file = { type: file.type, body: file.type === 'text/html' ? bytes.toString('utf8') : new Blob([bytes]) };
      this.files.set(url.pathname, file);
    }
    if (typeof file.body === 'string') {
      return artefactFrameDocument(file.body, shellOrigin, network, this.entryPath === '/' ? undefined : { url, entry: initialPage });
    }
    return new Response(file.body, { headers: {
      'Content-Type': file.type, 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'no-store',
      'Referrer-Policy': 'no-referrer', 'Content-Security-Policy': "default-src 'none'",
      ...(network === 'bundle' ? { 'Cross-Origin-Resource-Policy': 'same-origin' } : {}),
    } });
  }
}
