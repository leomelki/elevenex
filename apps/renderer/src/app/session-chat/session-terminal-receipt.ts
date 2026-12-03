import type { ToolBlock, ToolPresentation } from "../conversation";
import { taskTerminalLinkId } from "../conversation";

function record(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    return undefined;
  return value as Record<string, unknown>;
}

/** Only an Elevenex tool's structured run identity can create an internal terminal link. */
export function sessionTerminalReceipt(
  name: string | null,
  input: Readonly<Record<string, unknown>>,
  raw: unknown,
): ToolPresentation | undefined {
  const operation = name?.startsWith("mcp__elevenex__")
    ? name.slice("mcp__elevenex__".length)
    : input["server"] === "elevenex"
      ? input["tool"]
      : null;
  if (
    operation !== "run_terminal" &&
    operation !== "read_terminal" &&
    operation !== "write_terminal" &&
    operation !== "stop_terminal"
  )
    return undefined;
  const envelope = record(raw);
  let payload =
    record(record(envelope?.["structuredContent"])?.["data"]) ??
    record(envelope?.["data"]);
  if (!payload) {
    const content = envelope?.["content"] ?? raw;
    const text = Array.isArray(content)
      ? record(content[0])?.["text"]
      : undefined;
    if (typeof text === "string" && text.length <= 64000) {
      try {
        payload = record(record(JSON.parse(text))?.["data"]);
      } catch {
        return undefined;
      }
    }
  }
  if (!payload || typeof payload["terminal"] !== "string") return undefined;
  const target = "elevenex-terminal:" + payload["terminal"];
  if (!taskTerminalLinkId(target)) return undefined;
  const labels = {
    run_terminal: "Run terminal",
    read_terminal: "Read terminal",
    write_terminal: "Send terminal input",
    stop_terminal: "Stop terminal",
  };
  const state = payload["state"];
  const meta =
    state === "pending_approval"
      ? "Awaiting approval"
      : state === "exited" && Number.isInteger(payload["exitCode"])
        ? "Exit " + String(payload["exitCode"])
        : typeof state === "string"
          ? state.replaceAll("_", " ").slice(0, 40)
          : undefined;
  const blocks: ToolBlock[] = [];
  const args = record(input["arguments"]) ?? input;
  const command =
    args["command"] ??
    (Array.isArray(args["argv"]) ? JSON.stringify(args["argv"]) : undefined);
  if (operation === "run_terminal" && typeof command === "string")
    blocks.push({
      kind: "code",
      title: "Command",
      text: command.slice(0, 4096),
    });
  const output = payload["output"];
  if (typeof output === "string" && output)
    blocks.push({
      kind: "code",
      title: "Terminal output",
      text: output.slice(0, 8000),
    });
  if (typeof payload["detail"] === "string")
    blocks.push({ kind: "text", text: payload["detail"].slice(0, 512) });
  if (payload["outputExpired"] === true)
    blocks.push({ kind: "text", text: "Live terminal output has expired." });
  else
    blocks.push({ kind: "markdown", text: "[Open terminal](" + target + ")" });
  return {
    summary:
      typeof payload["title"] === "string"
        ? payload["title"].slice(0, 100)
        : labels[operation],
    meta,
    blocks,
    outputShortened: typeof output === "string" && output.length > 8000,
  };
}
