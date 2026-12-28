import type { WorkspaceApi, WorkspaceChange, WorkspaceWatchEvent } from '@elevenex/shared';

/** Somebody who goes through the tasks does not open a stream for each of them. */
const settledMs = 30;

/** What a window can follow: changes after a position, and the task it shows. */
export interface Followed {
  readonly scope: string;
  readonly task: number | undefined;
}

/**
 * Follows the changes of the workspace while the window shows it. The stream is
 * opened anew for another task, or when the window can be seen again, and goes
 * on where it was: nothing in between is missed, and nothing goes on meanwhile.
 */
export class WorkspaceFollower {
  private connection?: { close(): void };
  private position?: { readonly scope: string; readonly at: string };
  private followed: Followed | null = null;
  private timer?: ReturnType<typeof setTimeout>;

  constructor(
    private readonly api: Pick<WorkspaceApi, 'workspaceEvents'>,
    private readonly changed: (change: WorkspaceChange) => void,
    private readonly lost: (message: string) => void,
  ) {}

  /** The window has read parts of the workspace as they were at these positions. From
   * the earliest one on the stream itself knows. */
  begin(scope: string, ...read: readonly string[]): void {
    if (this.position?.scope === scope) return;
    const number = (at: string) => Number(at.slice(at.lastIndexOf(':') + 1));
    this.position = { scope, at: read.reduce((first, at) => number(at) < number(first) ? at : first) };
    this.connect();
  }

  /** Null while nobody looks. */
  follow(next: Followed | null): void {
    if (next?.scope === this.followed?.scope && next?.task === this.followed?.task) return;
    this.followed = next;
    this.connect();
  }

  close(): void { this.position = undefined; this.follow(null); }

  private connect(): void {
    this.connection?.close();
    this.connection = undefined;
    clearTimeout(this.timer);
    if (this.followed && this.followed.scope === this.position?.scope) this.timer = setTimeout(() => this.open(), settledMs);
  }

  private open(): void {
    const { followed, position } = this;
    if (!followed || position?.scope !== followed.scope) return;
    const { scope, task } = followed;
    let live = true;
    const receive = (event: WorkspaceWatchEvent) => {
      if (!live) return;
      if (event.type === 'change') {
        this.position = { scope, at: event.change.at };
        this.changed(event.change);
      } else if (event.type === 'closed') {
        // Reading the workspace again begins it anew.
        this.connection = undefined;
        this.position = undefined;
        this.lost(event.error.message);
      }
    };
    const connection = this.api.workspaceEvents(scope, { after: position.at, ...(task === undefined ? {} : { task }) }, receive);
    this.connection = { close: () => { live = false; connection.close(); } };
  }
}
