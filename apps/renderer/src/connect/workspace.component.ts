import {
  type OnInit,
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  inject,
  input,
  output,
  signal,
} from "@angular/core";
import type {
  SessionChatItem,
  SessionChatPage,
  WorkspacePage,
} from "@elevenex/shared";
import { MarkdownComponent } from "../app/conversation";
import { IconComponent, ButtonComponent } from "../app/ui";
import type { ConnectOperation } from "@elevenex/shared";

export interface WorkspaceLink {
  readonly receipts?: boolean;
  onState?(listener: (connected: boolean) => void): () => void;
  request(input: ConnectOperation): Promise<unknown>;
  observer(): WorkspaceLink;
  close(): void;
}

interface UncertainDelivery {
  id: string;
  text: string;
  checks: number;
}

interface Row {
  id: number;
  name: string;
}
@Component({
  selector: "ex-connect-workspace",
  imports: [MarkdownComponent, IconComponent, ButtonComponent],
  templateUrl: "./workspace.component.html",
  styleUrl: "./workspace.component.css",
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class WorkspaceComponent implements OnInit {
  readonly link = input.required<WorkspaceLink>();
  readonly name = input.required<string>();
  readonly exitRequested = output<void>();
  readonly trail = signal<Row[]>([]);
  readonly labels = ["Projects", "Tasks", "Sessions", "Conversation"];
  readonly rows = signal<readonly Row[]>([]);
  readonly messages = signal<readonly SessionChatItem[]>([]);
  readonly busy = signal(false);
  readonly reconnecting = signal(false);
  readonly sending = signal(false);
  readonly warning = signal("");
  readonly next = signal<string | null>(null);
  readonly draft = signal("");
  private readonly destroy = inject(DestroyRef);
  private timer?: ReturnType<typeof setTimeout>;
  private after?: string;
  private older = false;
  private attempts = 0;
  private scheduled?: () => void;
  private uncertain?: UncertainDelivery;
  private readonly drafts = new Map<
    string,
    { text: string; uncertain?: UncertainDelivery; warning: string }
  >();
  private schedule(run: () => void, delay: number) {
    clearTimeout(this.timer);
    this.scheduled = run;
    this.timer = setTimeout(run, delay);
  }
  // The backend holds an unchanged cursor for eight seconds. Keep that read
  // independent so navigation and prompt delivery never queue behind it.
  private observer?: WorkspaceLink;
  private cancelObservation() {
    clearTimeout(this.timer);
    this.scheduled = undefined;
    this.observer?.close();
    this.observer = undefined;
  }

  ngOnInit() {
    const resume = () => {
      if (document.hidden || this.busy()) return;
      this.attempts = 0;
      this.scheduled?.();
    };
    const stop = this.link().onState?.((connected) => {
      this.reconnecting.set(!connected);
      // The native dialer has authenticated a fresh connection. Resume only
      // scheduled reads, without waiting for the retry backoff to expire.
      if (connected) resume();
    });
    window.addEventListener("online", resume);
    document.addEventListener("visibilitychange", resume);
    this.destroy.onDestroy(() => {
      stop?.();
      window.removeEventListener("online", resume);
      document.removeEventListener("visibilitychange", resume);
      this.drafts.clear();
      this.cancelObservation();
      this.link().close();
    });
    void this.read();
  }
  navigate(path: Row[]) {
    if (this.busy()) return;
    // Drafts belong to this window and machine only. No persistence or
    // automatic dispatch of prompts when the transport comes back.
    const key = this.trail()
      .map((row) => row.id)
      .join("/");
    if (this.trail().length === 3) {
      this.drafts.delete(key);
      if (this.draft() || this.uncertain)
        this.drafts.set(key, {
          text: this.draft(),
          uncertain: this.uncertain,
          warning: this.warning(),
        });
      if (this.drafts.size > 8)
        this.drafts.delete(this.drafts.keys().next().value!);
    }
    const saved = this.drafts.get(path.map((row) => row.id).join("/"));
    this.trail.set(path);
    this.rows.set([]);
    this.messages.set([]);
    this.draft.set(saved?.text ?? "");
    this.uncertain = saved?.uncertain;
    this.warning.set(saved?.warning ?? "");
    this.next.set(null);
    this.attempts = 0;
    void this.read();
  }
  enter(row: Row) {
    this.navigate([...this.trail(), row]);
  }
  target() {
    const [project, task, session] = this.trail();
    return { project: project?.id, task: task?.id, session: session?.id };
  }
  async read(cursor?: string, incremental = false) {
    if (this.busy() || this.destroy.destroyed) return;
    clearTimeout(this.timer);
    this.scheduled = undefined;
    if (!incremental) {
      this.cancelObservation();
      this.busy.set(true);
    }
    const connection = incremental
      ? (this.observer ??= this.link().observer())
      : this.link();
    const current = () =>
      !this.destroy.destroyed && (!incremental || connection === this.observer);
    const { project, task, session } = this.target();
    const operation: ConnectOperation =
      task && session
        ? {
            op: "chat",
            task,
            session,
            before: cursor,
            after: incremental ? this.after : undefined,
          }
        : task
          ? { op: "sessions", task, cursor }
          : project
            ? { op: "tasks", project, cursor }
            : { op: "projects", cursor };
    if (!incremental) {
      this.after = undefined;
      this.older = !!cursor;
    }
    try {
      const value = await connection.request(operation);
      if (!current()) return;
      if (operation.op === "chat") {
        const page = value as SessionChatPage;
        const changed = page.cursor !== this.after;
        if (changed || page.reset || page.events.length) this.update(page);
        if (this.uncertain)
          await this.reconcile(operation.task, operation.session);
        if (!current()) return;
        if (!this.older)
          this.schedule(
            () => void this.read(undefined, true),
            document.hidden ? 12000 : changed ? 32 : 250,
          );
      } else {
        const page = value as WorkspacePage<Row>;
        if (!Array.isArray(page.items) || page.items.length > 40) throw Error();
        this.rows.set(page.items);
        this.next.set(page.nextCursor);
      }
      this.attempts = 0;
      this.reconnecting.set(false);
    } catch {
      if (!current()) return;
      this.reconnecting.set(true);
      this.schedule(
        () => void this.read(cursor, incremental),
        Math.min(5000, 400 * 2 ** Math.min(this.attempts++, 5)) *
          (0.8 + Math.random() / 2),
      );
    } finally {
      if (!incremental) this.busy.set(false);
    }
  }
  private update(page: SessionChatPage) {
    if (
      page.taskId !== this.target().task ||
      page.sessionId !== this.target().session
    )
      throw Error();
    const records = new Map(
      (page.reset || !this.after ? page.items : this.messages()).map((item) => [
        item.id,
        item,
      ]),
    );
    for (const event of page.events) {
      if (event.type === "item") records.set(event.item.id, event.item);
      if (event.type === "delta") {
        const row = records.get(event.id);
        if (row) records.set(row.id, { ...row, text: row.text + event.text });
      }
    }
    if (page.reset || !this.after) this.next.set(page.before);
    this.after = page.cursor;
    this.messages.set(
      [...records.values()]
        .slice(-250)
        .filter((m) =>
          ["user", "assistant", "error", "system"].includes(m.kind),
        ),
    );
  }
  private async reconcile(task: number, session: number) {
    const attempt = this.uncertain;
    if (!attempt || attempt.checks >= 12) return;
    attempt.checks++;
    try {
      const reply = await this.link().request({
        op: "delivery",
        task,
        session,
        deliveryId: attempt.id,
      });
      if (
        this.destroy.destroyed ||
        this.uncertain !== attempt ||
        !reply ||
        typeof reply !== "object" ||
        !("deliveryId" in reply) ||
        reply.deliveryId !== attempt.id ||
        !("taskId" in reply) ||
        reply.taskId !== task ||
        !("sessionId" in reply) ||
        reply.sessionId !== session ||
        !("status" in reply)
      )
        return;
      if (reply.status === "accepted") {
        if (this.draft() === attempt.text) this.draft.set("");
        this.warning.set("");
        this.uncertain = undefined;
      } else if (reply.status === "failed") {
        this.warning.set("Not sent. Try again.");
        this.uncertain = undefined;
      }
    } catch {
      /* Absence of a receipt is never proof the prompt failed. */
    }
  }

  async send() {
    if (this.busy() || this.reconnecting() || !this.draft().trim()) return;
    const { task, session } = this.target();
    if (!task || !session) return;
    this.cancelObservation();
    const text = this.draft();
    const deliveryId = this.link().receipts
      ? this.uncertain?.text === text
        ? this.uncertain.id
        : crypto.randomUUID()
      : undefined;
    this.uncertain = undefined;
    this.sending.set(true);
    this.busy.set(true);
    this.warning.set("");
    try {
      await this.link().request({
        op: "send",
        task,
        session,
        text,
        ...(deliveryId ? { deliveryId } : {}),
      });
      this.draft.set("");
    } catch {
      if (deliveryId) this.uncertain = { id: deliveryId, text, checks: 0 };
      this.warning.set("Delivery uncertain. Check the chat before resending.");
      if (this.uncertain && !this.destroy.destroyed)
        await this.reconcile(task, session);
    } finally {
      this.sending.set(false);
      this.busy.set(false);
    }
    if (this.destroy.destroyed) return;
    if (this.after && !this.older && this.link().receipts) {
      // Continue from the applied tail, including after a lost acknowledgement.
      this.schedule(() => void this.read(undefined, true), 0);
    } else await this.read();
  }
}
