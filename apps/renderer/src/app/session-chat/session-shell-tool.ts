import type { SessionChatItem } from "@elevenex/shared";
import type { ShellToolPresentation } from "../conversation/tool-presentation";

type Data = Readonly<Record<string, unknown>>;
const record = (value: unknown): Data =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Data)
    : {};
const text = (data: Data, ...keys: string[]): string => {
  for (const key of keys)
    if (typeof data[key] === "string" && data[key]) return data[key];
  return "";
};
const OUTPUT_LIMIT = 100_000;
const COMMAND_LIMIT = 24_000;

export function hasShellReceiptFields(data: Data): boolean {
  return ["stdout", "stderr", "output"]
    .some(key => Object.hasOwn(data, key));
}

/** Preserve stdout/stderr and provider facts without teaching the view about harness payloads.
 * The adapter bounds source text; ANSI parsing/DOM work belongs to the lazy disclosure. */
export function sessionShellTool(
  item: SessionChatItem,
  result: SessionChatItem | undefined,
  decodedInput: unknown,
  output: unknown,
  { exit: exitCode, outputOffset }: { exit?: number; outputOffset?: number },
): ShellToolPresentation {
  const input = record(decodedInput);
  const data = record(output);
  const command =
    text(input, "command", "cmd", "input") ||
    (typeof decodedInput === "string" ? decodedInput : "");
  const render = (value: unknown): string => typeof value === "string" ? value : "";
  let captured = "";
  if (hasShellReceiptFields(data)) {
    const stdout =
      data["stdout"] === ""
        ? data["output"]
        : (data["stdout"] ?? data["output"]);
    captured = [
      render(stdout),
      data["stdout"] && data["output"] !== data["stdout"]
        ? render(data["output"])
        : "",
      render(data["stderr"]),
    ]
      .filter(Boolean)
      .join("\n");
  } else if (result) {
    captured = result.text.slice(outputOffset);
  }
  const ms = data["duration_ms"] ?? data["durationMs"];
  const seconds =
    typeof ms === "number" && Number.isFinite(ms) && ms >= 0
      ? ms / 1000
      : undefined;
  return {
    command: command.slice(0, COMMAND_LIMIT),
    directory: (
      item.execution?.cwd ??
      result?.execution?.cwd ??
      text(input, "cwd", "workdir", "working_directory")
    ).slice(0, 4000),
    description: text(input, "description").slice(0, 1000),
    output: captured.slice(-OUTPUT_LIMIT),
    ...(exitCode !== undefined ? { exitCode } : {}),
    interrupted:
      result?.execution?.interrupted ?? (result?.execution?.exitCode === undefined && data["interrupted"] === true),
    failed:
      item.error ||
      result?.error === true ||
      (exitCode !== undefined && exitCode !== 0 && !result?.execution?.expectedExit),
    ...(seconds !== undefined
      ? {
          duration:
            seconds < 1
              ? "<1s"
              : seconds < 60
                ? `${Math.floor(seconds)}s`
                : `${Math.floor(seconds / 60)}m ${Math.floor(seconds % 60)}s`,
        }
      : {}),
    commandShortened: item.truncated || command.length > COMMAND_LIMIT,
    outputShortened:
      result?.truncated === true || captured.length > OUTPUT_LIMIT,
  };
}
