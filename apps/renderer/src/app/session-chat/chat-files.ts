import type { BackendResult, ChatAttachmentReceipt, ChatAttachmentUpload } from '@elevenex/shared';
import type { AttachmentDraft } from './session-chat-draft';

const MB = 1024 * 1024;
const PART = 512 * 1024;
export const CHAT_FILE_LIMITS = 'Attach up to 8 files: 20 MB each, 32 MB total, with up to 8 MB of images.';

function fileKind(name: string): AttachmentDraft['kind'] {
  return /\.(png|jpe?g|gif|webp)$/i.test(name) ? 'image' : /\.(mp4|webm|mov|m4v|ogv)$/i.test(name) ? 'video' : 'file';
}

/** The files that fit beside those a message has already, and whether any did not. */
export function acceptChatFiles(files: readonly File[], present: readonly AttachmentDraft[]): { readonly accepted: readonly AttachmentDraft[]; readonly refused: boolean } {
  const accepted: AttachmentDraft[] = [], all = () => [...present, ...accepted];
  const bytes = (rows: readonly AttachmentDraft[]) => rows.reduce((sum, row) => sum + row.file.size, 0);
  let refused = false;
  for (const file of files.slice(0, 9)) {
    const kind = fileKind(file.name);
    if (all().length >= 8 || file.size > 20 * MB || bytes(all()) + file.size > 32 * MB ||
        (kind === 'image' && bytes(all().filter(row => row.kind === 'image')) + file.size > 8 * MB)) {
      refused = true;
      continue;
    }
    // Repeated paste/drop of the same selection should not duplicate an upload.
    if (all().some(({ file: row }) => row.name === file.name && row.size === file.size && row.lastModified === file.lastModified)) continue;
    accepted.push({ id: crypto.randomUUID(), path: '', name: file.name, kind, size: file.size, file, status: 'uploading', progress: 0 });
  }
  return { accepted, refused };
}

/** Reads files as data URLs until it is stopped. */
export class ChatFileReader {
  private readonly readers = new Set<FileReader>();

  read(blob: Blob): Promise<string> {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      this.readers.add(reader);
      const done = () => this.readers.delete(reader);
      reader.onload = () => {
        done();
        if (typeof reader.result === 'string') resolve(reader.result);
        else reject(new Error('File read failed'));
      };
      reader.onerror = reader.onabort = () => { done(); reject(new Error('File read interrupted')); };
      reader.readAsDataURL(blob);
    });
  }

  stop(): void {
    for (const reader of this.readers) reader.abort();
    this.readers.clear();
  }
}

interface ChatFileUpload {
  readonly target: { readonly taskId: number; readonly sessionId: number };
  readonly file: Pick<AttachmentDraft, 'id' | 'name' | 'file'>;
  readonly reader: ChatFileReader;
  readonly send: (part: ChatAttachmentUpload) => Promise<BackendResult<ChatAttachmentReceipt>>;
  readonly current: () => boolean;
  /** What the engine has of this file already, to go on after an interruption. */
  readonly from?: number;
  /** The path arrives with the last part. */
  readonly progress: (percent: number, path: string | null, offset: number) => void;
}

/** Sends one file in parts, each after the engine has the one before. Stops quietly when it is not wanted any more. */
export async function uploadChatFile({ target, file, reader, send, current, from = 0, progress }: ChatFileUpload): Promise<void> {
  const size = file.file.size;
  let offset = from;
  do {
    if (!current()) return;
    const data = (await reader.read(file.file.slice(offset, offset + PART))).split(',')[1] ?? '';
    if (!current()) return;
    const reply = await send({ ...target, requestId: crypto.randomUUID(), id: file.id, name: file.name, size, offset, data });
    if (!current()) return;
    if (!reply.ok) throw new Error(reply.error.message);
    offset = reply.value.offset;
    progress(size ? Math.round(offset / size * 100) : 100, reply.value.path, offset);
  } while (offset < size);
}
