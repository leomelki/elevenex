import type { Dialog, Download, FileChooser } from 'patchright-core';
import { randomUUID } from 'node:crypto';
import { open, type FileHandle } from 'node:fs/promises';
import type { TaskBrowserWorkflow } from '@elevenex/shared';
import { checkRequester, type ChooserRequest, type ChooserReview } from './chooser.js';
import {
  completedDownload, downloadName, downloadOrigin, readChunk, workflowChunk, workflowLimit,
  type CompletedDownload, type DownloadReceipt, type DownloadRequest,
} from './download.js';

export { workflowChunk, workflowLimit };
const lifetime = 5 * 60_000;
const uploadMime: Readonly<Record<string, string>> = {
  txt: 'text/plain', csv: 'text/csv', tsv: 'text/tab-separated-values', md: 'text/markdown', html: 'text/html', css: 'text/css', js: 'text/javascript', json: 'application/json', xml: 'application/xml', pdf: 'application/pdf', zip: 'application/zip', gz: 'application/gzip',
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', svg: 'image/svg+xml', avif: 'image/avif', ico: 'image/x-icon', heic: 'image/heic', mp4: 'video/mp4', webm: 'video/webm', mov: 'video/quicktime', mp3: 'audio/mpeg', wav: 'audio/wav', ogg: 'audio/ogg',
  doc: 'application/msword', docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', xls: 'application/vnd.ms-excel', xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
};
interface Pending {
  view: TaskBrowserWorkflow;
  timer: ReturnType<typeof setTimeout>;
  expires: number;
  dialog?: Dialog;
  chooser?: FileChooser;
  address?: string;
  review?: ChooserReview;
  download?: Download;
  file?: FileHandle;
  completed?: CompletedDownload;
  reader?: { viewer: symbol; current: () => boolean; token: string; next: number };
  buffers?: { name: string; size: number; data: Buffer[]; received: number }[];
  busy?: boolean;
  release?: () => void;
}
/** Aggregate task budget, shared by all of its pages. */
export class WorkflowBudget {
  private uploadBytes = 0;
  private uploads = 0;
  private downloads = 0;
  acquire(kind: 'upload' | 'download', bytes = 0): () => void {
    if (kind === 'upload' ? this.uploads >= 2 || this.uploadBytes + bytes > workflowLimit : this.downloads >= 2) throw new Error('Task file transfer capacity reached');
    if (kind === 'upload') { this.uploads++; this.uploadBytes += bytes; } else this.downloads++;
    let released = false;
    return () => { if (released) return; released = true; if (kind === 'upload') { this.uploads--; this.uploadBytes -= bytes; } else this.downloads--; };
  }
}
/** Page-owned, expiring requests. Only the private viewer can answer or transfer bytes. */
export class BrowserWorkflows {
  private readonly pending = new Map<string, Pending>();
  private disposed = false;
  constructor(private readonly changed: () => void, private readonly needsUser: () => void, private readonly budget = new WorkflowBudget(), private readonly failed: (message: string) => void = () => undefined) {}
  snapshot(): readonly TaskBrowserWorkflow[] { return [...this.pending.values()].map(item => item.view); }
  private add(view: TaskBrowserWorkflow): Pending | undefined {
    if (this.disposed || this.pending.size >= 4) return undefined;
    const timer = setTimeout(() => void this.cancel(view.id), lifetime);
    timer.unref();
    const item = { view, timer, expires: Date.now() + lifetime };
    this.pending.set(view.id, item);
    this.needsUser();
    this.changed();
    return item;
  }
  dialog(dialog: Dialog): void {
    const type = dialog.type();
    if (type !== 'alert' && type !== 'confirm' && type !== 'prompt' && type !== 'beforeunload') { void dialog.dismiss().catch(() => undefined); return; }
    const item = this.add({ id: randomUUID(), kind: 'dialog', type, message: dialog.message().slice(0, 4000), defaultValue: dialog.defaultValue().slice(0, 4096) });
    if (item) item.dialog = dialog;
    else void dialog.dismiss().catch(() => undefined);
  }
  upload(chooser: FileChooser): void {
    this.invalidateChooser();
    const item = this.add({ id: randomUUID(), kind: 'upload', multiple: chooser.isMultiple() });
    if (item) { item.chooser = chooser; item.address = chooser.page().url(); }
    else void chooser.element().dispose().catch(() => undefined);
  }
  // A replaced request can never become shareable again when its successor closes.
  // Preserve the existing native desktop workflow for unclaimed requests.
  invalidateChooser(): void {
    for (const item of this.pending.values()) item.address = undefined;
    this.revokeReview();
  }
  revokeReview(): void {
    for (const [id, item] of this.pending) {
      item.reader = undefined;
      if (!item.review) continue;
      item.review = undefined;
      if (item.buffers) void this.cancel(id);
    }
  }
  download(download: Download): void {
    if ([...this.pending.values()].filter(item => item.download).length >= 2) { this.failed('Two downloads are already waiting. Save or cancel them before downloading again.'); void download.cancel().catch(() => undefined); return; }
    const name = downloadName(download.suggestedFilename()), origin = downloadOrigin(download.url());
    const item = this.add({ id: randomUUID(), kind: 'download', name, status: 'receiving' });
    if (!item) { void download.cancel().catch(() => undefined); return; }
    try { item.release = this.budget.acquire('download'); }
    catch { this.failed('Two task downloads are already waiting. Save or cancel them before downloading again.'); this.remove(item.view.id); void download.cancel().catch(() => undefined); return; }
    item.download = download;
    void download.path().then(async path => {
      if (!path || !this.pending.has(item.view.id)) return;
      const file = await open(path, 'r');
      if (!this.pending.has(item.view.id)) { await file.close(); return; }
      item.file = file;
      const completed = await completedDownload(file, origin);
      if (!this.pending.has(item.view.id)) return;
      item.completed = completed;
      item.view = { id: item.view.id, kind: 'download', name, status: 'ready' };
      this.changed();
    }).catch(() => {
      if (this.pending.has(item.view.id)) this.failed('Download stopped or exceeded the 32 MB limit. Try again or use Open outside for larger files.');
      return this.cancel(item.view.id);
    });
  }
  async respond(id: string, accept: boolean, text: string): Promise<void> {
    const item = this.get(id);
    if (!item.dialog || item.busy) throw new Error('Dialog changed');
    item.busy = true;
    try { if (accept) await item.dialog.accept(text); else await item.dialog.dismiss(); }
    finally { this.remove(id); }
  }
  private get(id: string): Pending {
    const item = this.pending.get(id);
    if (!item || this.disposed) throw new Error('Site request expired');
    return item;
  }
  async share(request: ChooserRequest, viewer: symbol, current: () => boolean) {
    const { requestId: id, origin, part } = request;
    const item = this.get(id), { chooser, address } = item;
    if (!chooser || !address || item.busy || !current() || this.pending.size !== 1)
      throw new Error('File request unavailable');
    let review = item.review;
    if ('token' in request) {
      if (!review || review.viewer !== viewer || review.token !== request.token || !review.current())
        throw new Error('Review expired');
    } else {
      if (item.buffers) throw new Error('Already sharing');
      review = item.review = { viewer, current, token: randomUUID() };
    }
    item.busy = true;
    try {
      await checkRequester(chooser, address, origin);
      if (this.get(id) !== item || this.pending.size !== 1 || review !== item.review || !review.current() || !current())
        throw new Error('File request changed');
      if (part.kind !== 'check' && part.kind !== 'verify') await this.applyUpload(item, id, part, review);
      if (!current() || !review.current()) throw new Error('Sharing interrupted');
      return { kind: part.kind, token: review.token };
    } catch (error) {
      if (item.review === review) {
        item.review = undefined;
        if (item.buffers) await this.cancel(id);
      }
      throw error;
    } finally { item.busy = false; }
  }
  async reviewDownload(request: DownloadRequest, viewer: symbol, current: () => boolean): Promise<DownloadReceipt> {
    const item = this.get(request.requestId), { completed, view } = item;
    if (!completed || view.kind !== 'download' || view.status !== 'ready' || item.busy ||
        Date.now() >= item.expires || !current()) throw new Error('Download unavailable');
    const reader = 'token' in request ? item.reader : { viewer, current, token: randomUUID(), next: 0 };
    if (!reader || reader.viewer !== viewer || !reader.current() ||
        ('token' in request && (reader.token !== request.token || reader.next !== request.part.offset)))
      throw new Error('Download review expired');
    item.reader = reader;
    item.busy = true;
    const { token, next: offset } = reader, { size, origin } = completed;
    try {
      const bytes = 'token' in request ? await completed.read(offset) : await completed.check();
      if (this.get(view.id) !== item || Date.now() >= item.expires || item.reader !== reader || !reader.current() || !current())
        throw new Error('Download interrupted');
      if (bytes === undefined) return { kind: 'inspect', token, name: view.name, origin, size };
      reader.next += bytes.length;
      if (reader.next === size) item.reader = undefined;
      return { kind: 'read', token, offset, size, data: bytes.toString('base64') };
    } catch (error) {
      if (item.reader === reader) item.reader = undefined;
      throw error;
    } finally { item.busy = false; }
  }
  async transfer(id: string, input: WorkflowTransfer): Promise<unknown> {
    const item = this.get(id);
    if (item.busy || item.review) throw new Error('Transfer already in progress');
    item.busy = true;
    try {
      if (input.kind !== 'download-read') {
        await this.applyUpload(item, id, input);
        return {};
      }
      if (!item.file || item.view.kind !== 'download' || item.view.status !== 'ready') throw new Error('Download unavailable');
      const size = (await item.file.stat()).size;
      const buffer = await readChunk(item.file, size, input.offset);
      return { offset: input.offset, size, data: buffer.toString('base64') };
    } finally { item.busy = false; }
  }
  private async applyUpload(item: Pending, id: string, input: Exclude<WorkflowTransfer, { kind: 'download-read' }>,
    review?: ChooserReview): Promise<void> {
    if (input.kind === 'upload-start') {
      const size = input.files.reduce((sum, file) => sum + file.size, 0);
      if (!item.chooser || item.buffers || (!item.chooser.isMultiple() && input.files.length !== 1) || size > workflowLimit)
        throw new Error('Upload exceeds bounds');
      item.release = this.budget.acquire('upload', size);
      item.buffers = input.files.map(file => ({ ...file, received: 0, data: [] }));
      return;
    }
    if (input.kind === 'upload-chunk') {
      const file = item.buffers?.[input.index], data = Buffer.from(input.data, 'base64');
      // Bound the number of retained Buffer objects as well as payload bytes.
      if (review && file && data.length !== Math.min(workflowChunk, file.size - file.received)) throw new Error('Unexpected chunk size');
      if (!file || file.received !== input.offset || data.length > workflowChunk || data.toString('base64') !== input.data ||
          file.received + data.length > file.size) throw new Error('Upload chunk changed');
      file.data.push(data);
      file.received += data.length;
      return;
    }
    if (!item.chooser || !item.buffers || item.buffers.some(file => file.received !== file.size)) throw new Error('Upload incomplete');
    const files = item.buffers.map(file => ({
      name: file.name, mimeType: uploadMime[file.name.split('.').at(-1)?.toLowerCase() ?? ''] ?? 'application/octet-stream',
      buffer: Buffer.concat(file.data),
    }));
    await item.chooser.setFiles(files, { timeout: 15000 });
    if (review && (this.get(id) !== item || item.review !== review || !review.current())) throw new Error('Sharing interrupted');
    await this.cancel(id);
  }
  private remove(id: string): void {
    const item = this.pending.get(id);
    if (!item) return;
    clearTimeout(item.timer); item.release?.(); this.pending.delete(id); this.changed();
  }
  async cancel(id: string): Promise<void> {
    const item = this.pending.get(id);
    if (!item) return;
    this.remove(id);
    await item.dialog?.dismiss().catch(() => undefined);
    await item.chooser?.element().dispose().catch(() => undefined);
    await item.file?.close().catch(() => undefined);
    await item.download?.cancel().catch(() => undefined);
    await item.download?.delete().catch(() => undefined);
  }
  async documentChanged(): Promise<void> {
    for (const item of this.pending.values()) item.reader = undefined;
    await Promise.all([...this.pending.values()].filter(item => item.view.kind !== 'download').map(item => this.cancel(item.view.id)));
  }
  /** Files that a viewer was in the middle of sending will not be complete. */
  viewerLeft(): void {
    for (const [id, item] of this.pending) {
      item.review = undefined;
      item.reader = undefined;
      if (item.buffers) void this.cancel(id);
    }
  }
  async clear(): Promise<void> { await Promise.all([...this.pending.keys()].map(id => this.cancel(id))); }
  async destroy(): Promise<void> { this.disposed = true; await this.clear(); }
}
export type WorkflowTransfer =
  | { kind: 'upload-start'; files: { name: string; size: number }[] }
  | { kind: 'upload-chunk'; index: number; offset: number; data: string }
  | { kind: 'upload-finish' }
  | { kind: 'download-read'; offset: number };
