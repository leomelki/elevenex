import { isSessionChatDeliveryId } from "@elevenex/shared";
import { randomUUID } from "node:crypto";
import type { ConnectOperation, ConnectReply } from "@elevenex/shared";
import { parseChatPage } from "../backend-client/session-chat-validation";
import { DesktopLink } from "./client";

function id(value: unknown) {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1)
    throw Error("Invalid resource");
  return value;
}
function cursor(value: unknown, limit: number) {
  if (
    value !== undefined &&
    (typeof value !== "string" || value.length > limit)
  )
    throw Error("Invalid cursor");
  return value;
}
// Reconstruct domain requests, dropping unrelated fields at the IPC boundary.
export function operation(input: ConnectOperation): ConnectOperation {
  if (!input || typeof input !== "object") throw Error("Invalid operation");
  switch (input.op) {
    case "projects":
      return { op: input.op, cursor: cursor(input.cursor, 20) };
    case "tasks":
      return {
        op: input.op,
        project: id(input.project),
        cursor: cursor(input.cursor, 20),
      };
    case "sessions":
      return {
        op: input.op,
        task: id(input.task),
        cursor: cursor(input.cursor, 20),
      };
    case "chat":
      return {
        op: input.op,
        task: id(input.task),
        session: id(input.session),
        before: cursor(input.before, 4096),
        after: cursor(input.after, 200),
      };
    case "delivery":
      if (!isSessionChatDeliveryId(input.deliveryId))
        throw Error("Invalid receipt");
      return {
        op: input.op,
        task: id(input.task),
        session: id(input.session),
        deliveryId: input.deliveryId,
      };
    case "send":
      if (
        input.deliveryId !== undefined &&
        !isSessionChatDeliveryId(input.deliveryId)
      )
        throw Error("Invalid delivery ID");
      if (
        typeof input.text !== "string" ||
        !input.text.trim() ||
        input.text.length > 15000
      )
        throw Error("Invalid prompt");
      return {
        op: input.op,
        task: id(input.task),
        session: id(input.session),
        text: input.text,
        ...(input.deliveryId ? { deliveryId: input.deliveryId } : {}),
      };
    default:
      throw Error("Unsupported operation");
  }
}
export function parseReply(
  input: ConnectOperation,
  value: unknown,
): ConnectReply {
  if (input.op === "chat")
    return parseChatPage(
      value,
      input.task,
      input.session,
      undefined,
      false,
      true,
    );
  if (!value || typeof value !== "object") throw Error("Invalid response");
  if (input.op === "delivery") {
    if (
      !("taskId" in value) ||
      value.taskId !== input.task ||
      !("sessionId" in value) ||
      value.sessionId !== input.session ||
      !("deliveryId" in value) ||
      value.deliveryId !== input.deliveryId ||
      !("status" in value)
    )
      throw Error("Wrong receipt");
    const { status } = value;
    if (
      status !== null &&
      status !== "pending" &&
      status !== "accepted" &&
      status !== "unconfirmed" &&
      status !== "failed"
    )
      throw Error("Invalid receipt");
    return {
      taskId: input.task,
      sessionId: input.session,
      deliveryId: input.deliveryId,
      status,
    };
  }
  if (input.op === "send") {
    if (!("accepted" in value) || value.accepted !== true)
      throw Error("Unconfirmed delivery");
    return { accepted: true };
  }
  if (
    !("items" in value) ||
    !Array.isArray(value.items) ||
    value.items.length > 40 ||
    !("nextCursor" in value)
  )
    throw Error("Invalid directory");
  const nextCursor = value.nextCursor;
  if (
    nextCursor !== null &&
    (typeof nextCursor !== "string" || !/^\d{1,20}$/.test(nextCursor))
  )
    throw Error("Invalid cursor");
  const items = value.items.map((row: unknown) => {
    if (
      !row ||
      typeof row !== "object" ||
      !("name" in row) ||
      typeof row.name !== "string" ||
      row.name.length > 4096 ||
      !("id" in row)
    )
      throw Error("Invalid item");
    return { id: id(row.id), name: row.name };
  });
  return { items, nextCursor };
}

export class ConnectWorkspace {
  readonly scope = randomUUID();
  private readonly foreground: DesktopLink;
  private legacyObserver?: DesktopLink;
  private wait?: AbortController;
  constructor(
    private readonly credential: string,
    private readonly machine: string,
    changed?: (connected: boolean) => void,
  ) {
    this.foreground = new DesktopLink(credential, machine);
    // Overlap authorization with loading the deferred workspace view.
    this.foreground.warm(changed);
  }
  async request(raw: ConnectOperation) {
    const input = operation(raw);
    if (input.op === "chat" && input.after) {
      if (this.wait) throw Error("Observation already active");
      const wait = (this.wait = new AbortController());
      // Only pre-v2 hosts require a second physical channel for long polls.
      const link = this.foreground.multiplexed
        ? this.foreground
        : (this.legacyObserver ??= new DesktopLink(
            this.credential,
            this.machine,
          ));
      try {
        const result = await link.request(input, wait.signal);
        wait.signal.throwIfAborted();
        return parseReply(input, result);
      } finally {
        if (this.wait === wait) this.wait = undefined;
      }
    }
    return parseReply(input, await this.foreground.request(input));
  }
  networkChanged() {
    this.foreground.networkChanged();
    this.legacyObserver?.networkChanged();
  }
  cancelWait() {
    this.wait?.abort();
    this.foreground.cancelWait();
    this.wait = undefined;
    this.legacyObserver?.close();
    this.legacyObserver = undefined;
  }
  close() {
    this.cancelWait();
    this.foreground.close();
  }
}
