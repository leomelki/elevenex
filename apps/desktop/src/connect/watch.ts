import type { ConnectOperation } from "@elevenex/shared";
import { Reply } from "./frames";

type Chat = Extract<ConnectOperation, { op: "chat" }>;

/** Two pages cover the current read and one page of lookahead. Return a
 * credit only when the renderer asks for the cursor that it actually applied. */
export class ChatWatch {
  private assembler = new Reply();
  private readonly pages: Promise<unknown>[] = [];
  private delivered?: string;
  private waiting?: { wake: () => void; fail: () => void };
  private stopped = false;
  private timer?: ReturnType<typeof setTimeout>;
  private reading = false;

  constructor(
    readonly id: number,
    private readonly first: Chat,
    private readonly credit: () => void,
    private readonly failed: () => void,
  ) {}
  matches(input: Chat) {
    return (
      !this.stopped &&
      this.delivered === input.after &&
      this.first.session === input.session &&
      this.first.task === input.task
    );
  }
  get active() {
    return this.reading;
  }
  push(kind: number, body: Buffer) {
    if (this.pages.length >= 2) throw Error("Too many unacknowledged pages");
    this.timer?.refresh();
    const page = this.assembler.add(body, kind);
    if (!page) return;
    this.assembler = new Reply();
    this.pages.push(page);
    // A decode failure must terminate the channel even for a queued page.
    void page.catch(this.failed);
    this.waiting?.wake();
    this.waiting = undefined;
  }
  async next(signal: AbortSignal) {
    if (this.reading || this.stopped) throw Error("Watch unavailable");
    this.reading = true;
    const cancel = () => this.close();
    signal.addEventListener("abort", cancel, { once: true });
    this.timer = setTimeout(this.failed, 30000);
    try {
      if (this.delivered) this.credit();
      if (!this.pages.length)
        await new Promise<void>((resolve, reject) => {
          this.waiting = {
            wake: resolve,
            fail: () => reject(Error("Observation ended")),
          };
        });
      const value = await this.pages.shift();
      if (
        this.stopped ||
        !value ||
        typeof value !== "object" ||
        !("cursor" in value) ||
        typeof value.cursor !== "string"
      )
        throw Error("Invalid page");
      this.delivered = value.cursor;
      return value;
    } finally {
      signal.removeEventListener("abort", cancel);
      clearTimeout(this.timer);
      this.timer = undefined;
      this.reading = false;
    }
  }
  close() {
    this.stopped = true;
    clearTimeout(this.timer);
    this.pages.length = 0;
    this.waiting?.fail();
    this.waiting = undefined;
  }
}
