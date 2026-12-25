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
    case "send":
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
    return parseChatPage(value, input.task, input.session);
  if (!value || typeof value !== "object") throw Error("Invalid response");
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
  private observer?: DesktopLink;
  constructor(
    private readonly credential: string,
    private readonly machine: string,
  ) {
    this.foreground = new DesktopLink(credential, machine);
  }
  async request(raw: ConnectOperation) {
    const input = operation(raw);
    const link =
      input.op === "chat" && input.after
        ? (this.observer ??= new DesktopLink(this.credential, this.machine))
        : this.foreground;
    return parseReply(input, await link.request(input));
  }
  cancelWait() {
    this.observer?.close();
    this.observer = undefined;
  }
  close() {
    this.cancelWait();
    this.foreground.close();
  }
}
