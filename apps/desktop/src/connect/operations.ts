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
  switch (input["op"]) {
    case "projects":
      return read(base + "/projects?" + page);
    case "tasks":
      return read(
        base +
          "/tasks?state=active&projectId=" +
          id(input["project"]) +
          "&" +
          page,
      );
    case "sessions":
      return read(base + "/tasks/" + id(input["task"]) + "/sessions?" + page);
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
      return read(
        chat() +
          (before
            ? "?before=" + encodeURIComponent(before)
            : after
              ? "?after=" + encodeURIComponent(after)
              : ""),
      );
    }
    case "send": {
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
          body: { type: "send", text, queue: false },
          limit: 4096,
        },
        signal,
      );
    }
    default:
      throw Error("Unsupported request");
  }
}
