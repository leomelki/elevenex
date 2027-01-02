import { MAX_BROWSER_ELEMENTS, type BrowserElementSnapshot } from '@elevenex/shared';
import {
  DestroyRef,
  Injectable,
  computed,
  inject,
  signal,
} from "@angular/core";
import { SessionChatClient } from "../backend/session-chat-client.service";
import { acceptChatFiles, ChatFileReader, CHAT_FILE_LIMITS, uploadChatFile } from './chat-files';
import { SessionChatDrafts, type AttachmentDraft } from "./session-chat-drafts";
import type { ChatSelection } from "./session-chat.store";

/** Owns selected-file reads/uploads. Draft data has workspace lifetime; requests have selection lifetime. */
@Injectable()
export class SessionChatAttachments {
  private readonly client = inject(SessionChatClient);
  private readonly drafts = inject(SessionChatDrafts);
  private readonly entry = signal<ReturnType<
    SessionChatDrafts["entry"]
  > | null>(null);
  private selection: ChatSelection | null = null;
  private generation = 0;
  private work: (() => Promise<void>)[] = [];
  private working = false;
  private readonly reader = new ChatFileReader();
  private readonly requests = new Map<string, string>();
  readonly files = computed(() => this.entry()?.files() ?? []);
  readonly error = signal("");
  constructor() {
    inject(DestroyRef).onDestroy(() => this.cancel());
  }
  open(selection: ChatSelection | null): void {
    if (!selection) { this.cancel(); this.selection = null; this.entry.set(null); this.error.set(''); return; }
    if (
      this.selection?.scopeId === selection.scopeId &&
      this.selection.sessionId === selection.sessionId &&
      this.selection.taskId === selection.taskId
    )
      return;
    this.cancel();
    this.selection = selection;
    this.entry.set(this.drafts.entry(selection));
    this.error.set("");
  }
  private cancel(): void {
    this.generation++;
    this.work = [];
    this.reader.stop();
    if (this.selection)
      for (const request of this.requests.values())
        this.client.cancel(this.selection.scopeId, request);
    this.requests.clear();
    this.entry()?.files.update((files) =>
      files.map((file) =>
        file.status === "uploading"
          ? { ...file, status: "error", error: "Upload interrupted" }
          : file,
      ),
    );
  }
  /**
   * Stages a picked element and returns its pin: the lowest number free in this
   * draft, so a removed pin is never silently reassigned while its text remains.
   * The same snapshot added twice keeps its pin and upload.
   */
  addElement(snapshot: BrowserElementSnapshot): number | null {
    const entry = this.entry();
    if (!entry || !this.selection) { this.error.set('Open an active conversation before adding the snapshot.'); return null; }
    if (!snapshot.jpeg) { this.error.set(snapshot.error || 'Snapshot unavailable. Point at the element again.'); return null; }
    const existing = this.files().find(file => file.element?.id === snapshot.reference.id);
    if (existing?.marker) return existing.marker;
    // A rejected send can rejoin this draft with its original inline pins.
    const used = new Set([...this.files(), ...(entry.delivery()?.files ?? []), ...entry.retained().flatMap(item => item.files ?? [])].map(file => file.marker));
    const marker = Array.from({ length: MAX_BROWSER_ELEMENTS }, (_, index) => index + 1).find(n => !used.has(n));
    if (!marker) { this.error.set(`Point at up to ${MAX_BROWSER_ELEMENTS} elements in one message.`); return null; }
    const bytes = Uint8Array.from(atob(snapshot.jpeg), char => char.charCodeAt(0));
    this.add([new File([bytes], `element-${snapshot.reference.id}.jpg`, { type: 'image/jpeg' })], { snapshot, marker });
    return this.files().find(file => file.element?.id === snapshot.reference.id)?.marker ?? null;
  }
  add(files: readonly File[], element?: { readonly snapshot: BrowserElementSnapshot; readonly marker: number }): void {
    const entry = this.entry(),
      selection = this.selection;
    if (!entry || !selection) return;
    this.error.set("");
    const { accepted: fitting, refused } = acceptChatFiles(files, this.files());
    if (refused) this.error.set(CHAT_FILE_LIMITS);
    const accepted = element ? fitting.map(file => ({ ...file, element: element.snapshot.reference, marker: element.marker })) : fitting;
    entry.files.update((current) => [...current, ...accepted]);
    // Sequential files keep binary memory and network work bounded.
    const generation = this.generation;
    for (const file of accepted)
      this.work.push(() => this.upload(file, selection, entry, generation));
    void this.pump();
  }
  remove(id: string): void {
    const request = this.requests.get(id);
    if (request && this.selection)
      this.client.cancel(this.selection.scopeId, request);
    this.requests.delete(id);
    this.entry()?.files.update((files) =>
      files.filter((file) => file.id !== id),
    );
    this.error.set("");
  }
  retry(id: string): void {
    const entry = this.entry(),
      selection = this.selection,
      file = this.files().find((f) => f.id === id);
    if (!entry || !selection || !file || file.status !== "error") return;
    const next = {
      ...file,
      id: crypto.randomUUID(),
      status: "uploading" as const,
      error: undefined,
      progress: 0,
    };
    entry.files.update((files) => files.map((f) => (f.id === id ? next : f)));
    const generation = this.generation;
    this.work.push(() => this.upload(next, selection, entry, generation));
    void this.pump();
  }
  private async pump(): Promise<void> {
    if (this.working) return;
    this.working = true;
    try {
      while (this.work.length) await this.work.shift()?.();
    } finally {
      this.working = false;
    }
  }
  private async upload(
    file: AttachmentDraft,
    selection: ChatSelection,
    entry: ReturnType<SessionChatDrafts["entry"]>,
    generation: number,
  ): Promise<void> {
    const current = () =>
      generation === this.generation &&
      entry.files().some((f) => f.id === file.id);
    const update = (patch: Partial<AttachmentDraft>) => {
      if (current())
        entry.files.update((files) =>
          files.map((f) => (f.id === file.id ? { ...f, ...patch } : f)),
        );
    };
    try {
      if (file.kind === "image") update({ preview: await this.reader.read(file.file) });
      const { taskId, sessionId } = selection;
      await uploadChatFile({
        target: { taskId, sessionId }, file, reader: this.reader, current,
        send: async part => {
          this.requests.set(file.id, part.requestId);
          const reply = await this.client.upload(selection.scopeId, part);
          this.requests.delete(file.id);
          return reply;
        },
        progress: (percent, path) => update({ progress: percent, ...(path ? { path, status: "ready" } : {}) }),
      });
    } catch {
      update({ status: "error", error: "Upload failed" });
    }
  }
}
