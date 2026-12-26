import { isSessionChatDeliveryId } from "@elevenex/shared";
import {
  requestBackendJson,
  type BackendEndpoint,
} from "../backend-client/transport";

function id(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1)
    throw Error("Invalid ID");
  return value;
}

/** Only these domain operations can cross the link. Never accept a URL or headers. */
export async function executeRemote(
  endpoint: BackendEndpoint,
  request: unknown,
  signal: AbortSignal,
  compact = false,
): Promise<unknown> {
  if (!request || typeof request !== "object" || Array.isArray(request))
    throw Error("Invalid request");
  const input: Record<string, unknown> = { ...request };
  const base = "/api/desktop-workspace";
  const page = new URLSearchParams({ limit: "40" });
  const cursor = input["cursor"];
  if (cursor !== undefined) {
    if (typeof cursor !== "string" || !/^[1-9]\d{0,19}$/.test(cursor))
      throw Error("Bad cursor");
    page.set("cursor", cursor);
  }
  const chat = () =>
    base +
    "/tasks/" +
    id(input["task"]) +
    "/sessions/" +
    id(input["session"]) +
    "/chat";
  const read = (path: string) =>
    requestBackendJson(endpoint, { path, limit: 4 * 1024 * 1024 }, signal);
  const list = async (path: string) => {
    const value = await read(path);
    if (!compact) return value;
    if (
      !value ||
      typeof value !== "object" ||
      !("items" in value) ||
      !Array.isArray(value.items) ||
      value.items.length > 40 ||
      !("nextCursor" in value)
    )
      throw Error("Invalid page");
    return {
      nextCursor: value.nextCursor,
      items: value.items.map((row: unknown) => {
        if (
          !row ||
          typeof row !== "object" ||
          !("id" in row) ||
          !("name" in row) ||
          typeof row.name !== "string" ||
          row.name.length > 4096
        )
          throw Error("Invalid row");
        return { id: id(row.id), name: row.name };
      }),
    };
  };
  switch (input["op"]) {
    case "projects":
      return list(base + "/projects?" + page);
    case "tasks":
      return list(
        base +
          "/tasks?state=active&projectId=" +
          id(input["project"]) +
          "&" +
          page,
      );
    case "sessions":
      return list(base + "/tasks/" + id(input["task"]) + "/sessions?" + page);
    case "chat": {
      const before = input["before"];
      if (
        before !== undefined &&
        (typeof before !== "string" || before.length > 4096)
      )
        throw Error("Bad history cursor");
      const after = input["after"];
      if (
        after !== undefined &&
        (typeof after !== "string" || after.length > 200)
      )
        throw Error("Bad live cursor");
      const query = new URLSearchParams();
      if (before) query.set("before", before);
      else if (after) query.set("after", after);
      // The account workspace does not display full command output.
      if (compact) query.set("deferToolDetails", "1");
      return read(chat() + (query.size ? "?" + query : ""));
    }
    case "delivery": {
      const deliveryId = input["deliveryId"];
      if (!isSessionChatDeliveryId(deliveryId)) throw Error("Invalid receipt");
      return requestBackendJson(
        endpoint,
        { path: chat() + "/delivery/" + deliveryId, limit: 1024 },
        signal,
      );
    }
    case "send": {
      const deliveryId = input["deliveryId"];
      if (deliveryId !== undefined && !isSessionChatDeliveryId(deliveryId))
        throw Error("Invalid delivery ID");
      const text = input["text"];
      if (
        typeof text !== "string" ||
        !text.trim() ||
        Buffer.byteLength(text) > 60000
      )
        throw Error("Bad prompt");
      return requestBackendJson(
        endpoint,
        {
          path: chat(),
          method: "POST",
          body: {
            type: "send",
            text,
            queue: false,
            ...(deliveryId ? { deliveryId } : {}),
          },
          limit: 4096,
        },
        signal,
      );
    }
    default:
      throw Error("Unsupported request");
  }
}
