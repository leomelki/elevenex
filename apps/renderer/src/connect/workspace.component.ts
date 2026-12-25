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
  request(input: ConnectOperation): Promise<unknown>;
  observer(): WorkspaceLink;
  close(): void;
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
  // The backend holds an unchanged cursor for eight seconds. Keep that read
  // independent so navigation and prompt delivery never queue behind it.
  private observer?: WorkspaceLink;
  private cancelObservation() {
    clearTimeout(this.timer);
    this.observer?.close();
    this.observer = undefined;
  }

  ngOnInit() {
    this.destroy.onDestroy(() => {
      this.cancelObservation();
      this.link().close();
    });
    void this.read();
  }
  navigate(path: Row[]) {
    if (this.busy()) return;
    this.trail.set(path);
    this.rows.set([]);
    this.messages.set([]);
    this.draft.set("");
    this.warning.set("");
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
        this.update(value as SessionChatPage);
        if (!this.older)
          this.timer = setTimeout(
            () => void this.read(undefined, true),
            document.hidden ? 15000 : 250,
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
      this.timer = setTimeout(
        () => void this.read(cursor, incremental),
        Math.min(20000, 1000 * 2 ** this.attempts++) *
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
  async send() {
    if (this.busy() || this.reconnecting() || !this.draft().trim()) return;
    const { task, session } = this.target();
    if (!task || !session) return;
    this.cancelObservation();
    this.sending.set(true);
    this.busy.set(true);
    this.warning.set("");
    try {
      await this.link().request({
        op: "send",
        task,
        session,
        text: this.draft(),
      });
      this.draft.set("");
    } catch {
      this.warning.set(
        "Delivery uncertain. Check the latest messages before sending again.",
      );
    } finally {
      this.sending.set(false);
      this.busy.set(false);
    }
    await this.read();
  }
}
