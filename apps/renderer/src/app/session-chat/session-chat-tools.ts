import {
  sessionChatToolCategory, sessionChatToolHeading,
  type SessionChatItem, type SessionChatToolReference, type SessionChatToolSource,
} from "@elevenex/shared";
import type {
  StepKind,
  ToolBlock,
  ToolField,
  ToolFileItem,
  ToolListItem,
  ToolEvidence,
  ToolPresentation,
  ToolQuestion,
  ToolSource,
} from "../conversation";
import { sessionTerminalReceipt } from './session-terminal-receipt';
import { sessionToolEvidenceLayout } from "./session-tool-evidence-layout";
import { hasShellReceiptFields, sessionShellTool } from "./session-shell-tool";
import {
  agentReport, commonDirectory, numberedLines, pathReceipt, questionAnswers,
  searchReceipt, webSearchReceipt, withoutReminders,
} from "./session-tool-receipts";

function toolReference(row?: Pick<SessionChatItem, 'id' | 'toolDetails'>): SessionChatToolReference | undefined {
  return row?.toolDetails ? { id: row.id, revision: row.toolDetails.revision } : undefined;
}

export function sessionToolDetailsSource(row: SessionChatItem, result?: SessionChatItem, turnId?: string): SessionChatToolSource | undefined {
  const item = toolReference(row);
  const scope = turnId ? { turnId } : {};
  if (row.kind === 'tool_use') {
    const receipt = toolReference(result) ?? toolReference(row.receipt);
    return item ? { ...scope, item, result: receipt } : receipt ? { ...scope, item: receipt } : undefined;
  }
  if (row.kind === 'tool_result' && item) {
    const call = toolReference(row.invocation);
    return call ? { ...scope, item: call, result: item } : { ...scope, item };
  }
  return undefined;
}

type Data = Readonly<Record<string, unknown>>;
const MAX_ROWS = 40;
const MAX_BLOCKS = 18;
const TEXT_BUDGET = 16000;
const record = (value: unknown): Data =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Data)
    : {};
const list = (value: unknown): readonly unknown[] =>
  Array.isArray(value) ? value : [];
function string(data: Data, ...keys: string[]): string {
  for (const key of keys)
    if (typeof data[key] === "string" && data[key]) return data[key];
  return "";
}
function decode(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return text;
  }
}
function label(value: string): string {
  return value
    .replace(/([a-z])([A-Z])/g, "$1 $2")
    .replace(/[_-]+/g, " ")
    .replace(/\b(?:url|uri|id|cwd)\b/gi, (value) =>
      value === "cwd" ? "Working directory" : value.toUpperCase(),
    )
    .replace(/^./, (value) => value.toUpperCase());
}
function scalar(value: unknown): string {
  return typeof value === "string"
    ? value
    : typeof value === "number" || typeof value === "boolean"
      ? String(value)
      : value === null
        ? "None"
        : "";
}
function sameData(left: unknown, right: unknown, depth = 0): boolean {
  if (Object.is(left, right)) return true;
  if (
    depth >= 4 ||
    left === null ||
    right === null ||
    typeof left !== "object" ||
    typeof right !== "object" ||
    Array.isArray(left) !== Array.isArray(right)
  )
    return false;
  const leftEntries = Object.entries(left),
    rightData = record(right);
  if (
    leftEntries.length > MAX_ROWS ||
    leftEntries.length !== Object.keys(right).length
  )
    return false;
  return leftEntries.every(
    ([key, value]) =>
      Object.hasOwn(right, key) &&
      sameData(
        value,
        Array.isArray(right) ? right[Number(key)] : rightData[key],
        depth + 1,
      ),
  );
}
function containsData(value: unknown, target: unknown, depth = 0): boolean {
  if (sameData(value, target)) return true;
  return (
    depth < 3 &&
    value !== null &&
    typeof value === "object" &&
    Object.values(value)
      .slice(0, MAX_ROWS)
      .some(
        (child) =>
          child !== null &&
          typeof child === "object" &&
          containsData(child, target, depth + 1),
      )
  );
}
function status(value: unknown): ToolListItem["status"] {
  return value === "completed" || value === "done" || value === "success" || value === "succeeded" || value === "passed"
    ? "done"
    : value === "in_progress" || value === "running"
      ? "running"
      : value === "failed" || value === "error" || value === "failure"
        ? "failed"
        : value === "pending" || value === "queued"
          ? "pending"
          : undefined;
}
const extension = (path: string): string => /\.(\w+)$/.exec(path)?.[1] ?? "";
/** The requested range of a read that has no receipt yet, e.g. "20–23". */
function readRange(input: Data): string {
  const start = Number(input["offset"] ?? input["start_line"]);
  const limit = Number(input["limit"]);
  const end = Number(input["end_line"]);
  const first = Number.isInteger(start) && start > 0 ? start : 1;
  const last = Number.isInteger(end) && end >= first ? end
    : Number.isInteger(limit) && limit > 0 ? first + limit - 1 : undefined;
  if (last !== undefined) return `${first}–${last}`;
  return first > 1 ? `From ${first}` : "";
}
export function sessionToolKind(item: Pick<SessionChatItem, 'toolKind'>): StepKind {
  return sessionChatToolCategory(item.toolKind);
}
export function imageViewCallIds(items: readonly SessionChatItem[]): ReadonlySet<string> {
  const ids = new Set<string>();
  for (const item of items) {
    if (isImageViewCall(item)) ids.add(item.toolId ?? item.id);
  }
  return ids;
}
export function isImageViewCall(item: SessionChatItem): boolean {
  return item.kind === 'tool_use' && isImageView(item);
}
function isImageView(item: SessionChatItem): boolean {
  const kind = item.invocation?.toolKind ?? item.toolKind;
  return kind === 'image_view' || (kind === null && /^view[ _-]?image$/i.test(item.toolName ?? ''));
}
export function isViewedImageResult(item: SessionChatItem, viewCalls: ReadonlySet<string>): boolean {
  return item.kind === 'tool_result' && (isImageView(item) || (item.toolId !== null && viewCalls.has(item.toolId)));
}
/** Parsing never evaluates tool content or fetches returned links/media. A single budget
 * bounds both nested provider responses and their DOM representation. Original payloads
 * remain available through the transcript's separate raw-content reader. */
export function presentSessionTool(
  item: SessionChatItem,
  result?: SessionChatItem,
): ToolPresentation {
  const decodedInput = decode(item.input),
    input = record(decodedInput);
  const blocks: ToolBlock[] = [];
  let reserved = result?.error ? 6000 : 0;
  let remaining = TEXT_BUDGET - reserved,
    shortened = item.truncated || result?.truncated === true;
  let blockLimit = reserved ? MAX_BLOCKS - 4 : MAX_BLOCKS;
  let resultStart: number | undefined;
  let outputShortened = result?.truncated === true;
  const markShortened = () => {
    shortened = true;
    if (resultStart !== undefined) outputShortened = true;
  };
  const beginOutput = (): void => {
    resultStart ??= blocks.length;
    remaining += reserved;
    reserved = 0;
    blockLimit = MAX_BLOCKS;
  };
  const take = (text: string, limit = 8000): string => {
    const length = Math.min(remaining, limit);
    if (text.length > length) markShortened();
    const value = text.slice(0, length);
    remaining -= value.length;
    return value;
  };
  const add = (block: ToolBlock): void => {
    if (blocks.length < blockLimit) blocks.push(block);
    else markShortened();
  };
  const text = (
    title: string,
    value: string,
    code = false,
    patch = false,
  ): void => {
    if (resultStart !== undefined) value = withoutReminders(value).text || value;
    if (!value.trim()) return;
    const bounded = take(value);
    if (!bounded) return;
    // Prose in a failed receipt is the failure itself.
    const danger = !code && !patch && result?.error === true && resultStart !== undefined;
    add({
      kind: patch ? "patch" : code ? "code" : "text",
      ...(title ? { title } : {}),
      text: bounded,
      ...(danger ? { tone: "danger" as const } : {}),
    });
  };
  const quiet = (title: string, value: string): void => {
    if (!value.trim()) return;
    const bounded = take(value, 2400);
    if (bounded) add({ kind: "text", ...(title ? { title } : {}), text: bounded, tone: "quiet" });
  };
  const prose = (value: string, title?: string): void => {
    if (!value.trim()) return;
    if (result?.error) return text(title ?? "Error", value);
    const bounded = take(value);
    if (bounded) add({ kind: "markdown", ...(title ? { title } : {}), text: bounded });
  };
  /** Code with optional positions; copying it yields the file text without numbers. */
  const source = (value: string, extra: { title?: string; startLine?: number; meta?: string; language?: string } = {}): void => {
    if (!value) return;
    const bounded = take(value);
    if (!bounded) return;
    const lines = bounded.replace(/\r?\n$/, "").split("\n").length;
    const meta = extra.meta ?? count(lines, "line", bounded.length < value.length);
    add({ kind: "code", ...(extra.title ? { title: extra.title } : {}), text: bounded,
      ...(extra.startLine !== undefined ? { startLine: extra.startLine } : {}),
      ...(extra.language ? { language: extra.language } : {}), meta });
  };
  const bound = (values: readonly ToolField[]): ToolField[] => {
    const present = values.filter((field) => field.value !== "");
    if (present.length > MAX_ROWS) markShortened();
    return present
      .slice(0, MAX_ROWS)
      .map((field) => ({
        label: take(field.label, 100),
        value: take(field.value, 1600),
      }))
      .filter((field) => field.value);
  };
  const fields = (values: readonly ToolField[], title?: string): void => {
    const bounded = bound(values);
    if (bounded.length) add({ kind: "fields", ...(title ? { title } : {}), fields: bounded });
  };
  const facts = (values: readonly ToolField[]): void => {
    const bounded = bound(values);
    if (bounded.length) add({ kind: "facts", fields: bounded });
  };
  /** Paths below a shared absolute directory are listed relative to it. */
  const files = (paths: readonly ToolFileItem[], meta?: string, title?: string): void => {
    if (paths.length > MAX_ROWS) markShortened();
    const shown = paths.slice(0, MAX_ROWS);
    const prefix = commonDirectory(shown.map(item => item.path));
    const items = shown.map(item => ({
      path: take(item.path.slice(prefix.length), 800),
      ...(item.detail ? { detail: take(item.detail, 200) } : {}),
    })).filter(item => item.path);
    const heading = title ?? (prefix ? take(prefix, 400) : undefined);
    if (items.length) add({ kind: "files", ...(heading ? { title: heading } : {}), ...(meta ? { meta } : {}), items });
  };
  const count = (value: number, noun: string, more = false): string =>
    `${value}${more ? "+" : ""} ${noun}${value === 1 && !more ? "" : /(?:s|sh|ch|x)$/.test(noun) ? "es" : "s"}`;
  const rows = (
    title: string,
    values: readonly unknown[],
    convert: (value: unknown) => ToolListItem,
  ): void => {
    if (values.length > MAX_ROWS) markShortened();
    const items = values
      .slice(0, MAX_ROWS)
      .map(convert)
      .map((row) => ({
        ...row,
        label: take(row.label, 800),
        detail: row.detail ? take(row.detail, 1600) : undefined,
        ...(row.facts ? { facts: bound(row.facts) } : {}),
      }))
      .filter((row) => row.label || row.detail);
    if (items.length) add({ kind: "list", ...(title ? { title } : {}), items });
  };
  const field = (name: string, ...keys: string[]): ToolField => ({
    label: name,
    value: string(input, ...keys),
  });
  const compact = (value: unknown, depth = 0): string => {
    if (value === null || typeof value !== "object") {
      const rendered = scalar(value);
      if (rendered.length > 800) markShortened();
      return rendered.slice(0, 800);
    }
    if (depth >= 3) {
      markShortened();
      return "Nested values omitted";
    }
    const data = record(value);
    if (["image", "audio"].includes(String(data["type"])))
      return `${label(String(data["type"]))} attachment${string(data, "mimeType", "mime_type") ? ` (${string(data, "mimeType", "mime_type")})` : ""}`;
    const entries = Object.entries(value);
    if (entries.length > 8) markShortened();
    return entries
      .slice(0, 8)
      .map(([key, nested]) =>
        Array.isArray(value)
          ? compact(nested, depth + 1)
          : `${label(key)}: ${compact(nested, depth + 1)}`,
      )
      .join(" · ");
  };
  const genericRow = (value: unknown): ToolListItem => {
    if (typeof value !== "object" || value === null)
      return { label: scalar(value) };
    const entry = record(value);
    if (Array.isArray(value)) return { label: "Group", detail: compact(value) };
    if (["image", "audio"].includes(String(entry["type"])))
      return {
        label: `${label(String(entry["type"]))} attachment`,
        detail: string(entry, "mimeType", "mime_type"),
      };
    const heading = string(
      entry,
      "title",
      "label",
      "name",
      "path",
      "file_path",
      "file",
      "content",
      "text",
      "description",
      "query",
      "q",
      "question",
      "subject",
      "summary",
      "branch",
      "command",
      "url",
      "id",
      "uri",
    );
    const details: string[] = [];
    const properties: ToolField[] = [];
    for (const [key, value] of Object.entries(entry)
      .filter(
        ([key, value]) =>
          value !== undefined &&
          (typeof value === "object" || scalar(value) !== heading) &&
          !["type", "mimeType"].includes(key) &&
          !(key === "status" && status(value)),
      )
      .slice(0, 8)) {
      const rendered = compact(value);
      // Short scalars read as properties; prose and nested values read as a line.
      if (value !== null && typeof value === "object") details.push(`${label(key)}: ${rendered}`);
      else if (rendered.length > 80 || rendered.includes("\n")) details.push(rendered);
      else properties.push({ label: label(key), value: rendered });
    }
    if (Object.keys(entry).length > 8) markShortened();
    return {
      label: heading || label(string(entry, "type") || "Item"),
      ...(details.length ? { detail: details.join(" · ") } : {}),
      ...(properties.length ? { facts: properties } : {}),
      status: status(entry["status"]),
    };
  };
  const showValue = (title: string, value: unknown, depth = 0): void => {
    if (remaining <= 0 || blocks.length >= blockLimit) {
      markShortened();
      return;
    }
    if (typeof value === "string") {
      const decoded = decode(value);
      if (decoded !== value && depth < 3) showValue(title, decoded, depth + 1);
      else if (
        /^\s*[[{]/.test(value) &&
        (title === "Parameters" || result?.truncated)
      ) {
        text(
          title,
          "The tool returned incomplete structured content.",
        );
      } else text(title, value);
      return;
    }
    if (Array.isArray(value)) {
      rows(title, value, genericRow);
      return;
    }
    if (value === null || typeof value !== "object") {
      text(title, scalar(value));
      return;
    }
    if (depth > 3) {
      text(title, "Nested values omitted.");
      markShortened();
      return;
    }
    const data = record(value);
    // Errors must survive large content blocks and scalar metadata fields.
    const priority = (key: string): boolean =>
      ["error", "stderr", "message", "reason", "final"].includes(key);
    for (const [key, entry] of Object.entries(data).filter(([key]) =>
      priority(key),
    ))
      showValue(label(key), entry, depth + 1);
    // MCP commonly supplies the same result as both JSON text and structured data.
    // Prefer the structured copy while retaining prose and attachment descriptions.
    const structured = data["structuredContent"];
    const hasStructured =
      structured !== null &&
      typeof structured === "object" &&
      Object.keys(structured).length > 0;
    if (Array.isArray(data["content"])) {
      for (const part of data["content"].slice(0, MAX_ROWS)) {
        const content = record(part),
          type = content["type"];
        if (typeof part === "string") text(title, part);
        else if (type === "text" || typeof content["text"] === "string") {
          const parsed =
            typeof content["text"] === "string"
              ? decode(content["text"])
              : undefined;
          if (
            !(
              hasStructured &&
              parsed !== null &&
              typeof parsed === "object" &&
              containsData(structured, parsed)
            )
          )
            showValue(title, content["text"], depth + 1);
        } else if (type === "image" || type === "audio")
          fields(
            [
              { label: "Attachment", value: label(type) },
              {
                label: "Format",
                value: string(content, "mimeType", "mime_type"),
              },
            ],
            title,
          );
        else if (type === "resource")
          showValue(title, content["resource"], depth + 1);
        else showValue(title, content, depth + 1);
      }
      if (data["content"].length > MAX_ROWS) markShortened();
    }
    const values: ToolField[] = [];
    const nested: [string, unknown][] = [];
    for (const [key, entry] of Object.entries(data)
      .filter(([key]) => !priority(key))
      .slice(0, MAX_ROWS)) {
      if (
        (key === "content" && Array.isArray(entry)) ||
        ["_meta", "annotations"].includes(key) ||
        (key === "data" && ["image", "audio"].includes(String(data["type"])))
      )
        continue;
      if (entry !== null && typeof entry === "object")
        nested.push([label(key), entry]);
      else if (
        typeof entry === "string" &&
        (entry.includes("\n") || entry.length > 300)
      )
        nested.push([label(key), entry]);
      else values.push({ label: label(key), value: scalar(entry) });
    }
    fields(values, title);
    for (const [key, entry] of nested) showValue(key, entry, depth + 1);
    if (Object.keys(data).length > MAX_ROWS) markShortened();
  };

  const output = result?.execution?.outputIsText ? result.text : result ? decode(result.text) : undefined;
  if (item.toolKind === 'mcp' && !result?.error) {
    const terminal = sessionTerminalReceipt(item.toolName, input, output);
    if (terminal) return terminal;
  }
  const heading = sessionChatToolHeading(item, decodedInput, result, output);
  const shell = item.toolKind === "bash"
    ? sessionShellTool(item, result, decodedInput, output, heading) : undefined;
  const shellFailed = shell?.failed || shell?.interrupted;
  const meta = shell?.interrupted ? "Interrupted"
    : shell?.exitCode !== undefined ? `Exit ${shell.exitCode}` : heading.meta;
  const succeeded = result !== undefined && !result.error;
  let outputHandled = false;
  // A successful acknowledgement ("Updated file.") repeats the artifact shown.
  let quietReceipt = false;
  /** Flat requests read as chips; nested ones keep their structure. */
  const parameters = (value: unknown): void => {
    const chip = (entry: unknown): string | undefined => {
      const values = Array.isArray(entry) && entry.length <= 8 ? entry : [entry];
      if (values.some(part => part !== null && typeof part === "object")) return undefined;
      const rendered = values.map(scalar).join(", ");
      return rendered.length <= 200 && !rendered.includes("\n") ? rendered : undefined;
    };
    const entries = value !== null && typeof value === "object" && !Array.isArray(value) ? Object.entries(value) : [];
    const chips = entries.map(([key, entry]) => ({ label: label(key), value: chip(entry) }));
    if (chips.length && chips.length <= 12 && chips.every(entry => entry.value !== undefined))
      facts(chips.map(entry => ({ label: entry.label, value: entry.value ?? "" })));
    else showValue("Parameters", value);
  };
  switch (item.toolKind) {
    case "bash": {
      const data = record(output);
      if (hasShellReceiptFields(data)) {
        beginOutput();
        const representedFields = ["stdout", "stderr", "output", "exit_code", "exitCode"];
        const reportedDuration = data["duration_ms"] ?? data["durationMs"];
        const siblings = Object.fromEntries(Object.entries(data).filter(([key, value]) => {
          if (representedFields.includes(key)) return false;
          if (shell?.duration && (key === "duration_ms" || key === "durationMs") && value === reportedDuration) return false;
          return key !== "interrupted" || value !== true || !shell?.interrupted;
        }));
        showValue(shellFailed ? "Error" : "Command metadata", siblings);
        const stdout = data["stdout"] === "" ? data["output"] : data["stdout"] ?? data["output"];
        const structured = (title: string, value: unknown) => {
          if (value != null && typeof value !== "string") showValue(title, value);
        };
        if (shellFailed) structured("Standard error", data["stderr"]);
        structured("Output", stdout);
        if (data["stdout"] && !sameData(stdout, data["output"])) structured("Additional output", data["output"]);
        if (!shellFailed) structured("Standard error", data["stderr"]);
      }
      outputHandled = true;
      break;
    }
    case "read": {
      const actions = list(input["commandActions"] ?? input["command_actions"]);
      const command = string(input, "command", "cmd");
      rows("Command steps", actions, value => {
        const action = record(value);
        const type = string(action, "type");
        const description = string(action, "path", "name", "query", "cmd");
        return {
          label: description
            ? `${type && type !== "unknown" ? label(type) : "Command"} · ${description}`
            : "",
        };
      });
      text("Command", command, true);
      const paths = list(input["paths"] ?? input["files"]).map(scalar).filter(Boolean);
      files(paths.map(path => ({ path })), count(paths.length, "file"));
      if (result) {
        beginOutput();
        if (result.error) text("", result.text);
        else {
          const { text: body, reminder } = withoutReminders(result.text);
          const numbered = command ? undefined : numberedLines(body);
          if (numbered) {
            const last = numbered.startLine + numbered.text.split("\n").length - 1;
            source(numbered.text, {
              startLine: numbered.startLine,
              language: extension(string(input, "file_path", "path", "filePath")),
              meta: last === numbered.startLine ? `Line ${last}` : `Lines ${numbered.startLine}–${last}`,
            });
          } else if (body) source(body, command ? { title: "Command output" } : {});
          else quiet("", reminder || "Empty file");
        }
        outputHandled = true;
      } else facts([{ label: "Lines", value: readRange(input) }]);
      break;
    }
    case "image_view":
      fields([field("Image", "path", "file_path")]);
      break;
    case "write": {
      const content = string(input, "content", "new_string", "text");
      if (content) source(content, {
        startLine: 1,
        language: extension(string(input, "file_path", "path", "filePath")),
        ...(succeeded ? {} : { title: "Proposed content" }),
      });
      else if (typeof input["content"] === "string") quiet("", "Empty file");
      quietReceipt = blocks.length > 0;
      break;
    }
    case "edit": {
      const language = extension(string(input, "file_path", "path", "filePath"));
      const badge = [succeeded ? "" : "Proposed", input["replace_all"] === true ? "All occurrences" : ""]
        .filter(Boolean).join(" · ");
      // The row names the file; the card adds only what changed.
      const extra = { ...(badge ? { badge } : {}), ...(language ? { language } : {}) };
      const edits = Array.isArray(input["edits"]) ? input["edits"] : [input];
      if (edits.length > 8) markShortened();
      for (const value of edits.slice(0, 8)) {
        const edit = record(value);
        const before = string(edit, "old_string", "oldString"),
          after = string(edit, "new_string", "newString");
        if (after.startsWith("*** Begin Patch"))
          add({ kind: "patch", text: take(after), ...extra });
        else if (before || after)
          add({
            kind: "diff",
            before: take(before, 4000),
            after: take(after, 4000),
            ...extra,
          });
      }
      quietReceipt = blocks.length > 0;
      break;
    }
    case "file_changes": {
      const changes = list(input["changes"]);
      const listed: ToolFileItem[] = [];
      if (changes.length > MAX_ROWS) markShortened();
      for (const [index, value] of changes.slice(0, MAX_ROWS).entries()) {
        const change = record(value);
        const kind = record(change["kind"]);
        const operation =
          string(change, "kind", "type", "status") || string(kind, "type");
        const destination =
          string(kind, "move_path", "movePath") ||
          string(change, "move_path", "movePath");
        const path = string(change, "path", "file_path");
        const title = destination ? `${path} → ${destination}` : path || "Patch";
        const outcome = destination ? "Renamed" : operation === "add" ? "Added"
          : operation === "delete" ? "Deleted" : "Modified";
        const badge = !succeeded ? "Proposed" : operation === "add" ? "New file"
          : operation === "delete" ? "Deleted" : "";
        if (index >= 8) {
          markShortened();
          listed.push({ path: title, detail: outcome });
          continue;
        }
        const patch = [
          change["diff"],
          change["patch"],
          change["unified_diff"],
        ].find((value): value is string => typeof value === "string");
        const content = [
          change["content"],
          operation === "add" ? change["new_string"] : change["old_string"],
        ].find((value): value is string => typeof value === "string");
        // Native Codex additions/deletions contain a whole file, including in
        // its `diff` field. Older saved calls lack the explicit format marker.
        const wholeFile = operation === "add" || operation === "delete";
        const unified =
          typeof change["patch"] === "string" ||
          typeof change["unified_diff"] === "string" ||
          (patch !== undefined &&
            (/(?:^|\n)@@ -\d+(?:,\d+)? \+\d+(?:,\d+)? @@/.test(patch) ||
              patch.startsWith("*** Begin Patch")));
        if (
          wholeFile &&
          (content !== undefined ||
            (patch !== undefined &&
              (change["diffFormat"] === "content" || !unified)))
        ) {
          const whole = content ?? patch ?? "";
          if (whole === "") listed.push({ path: title, detail: operation === "add" ? "Empty file" : outcome });
          else {
            const bounded = take(whole, 8000);
            add({
              kind: "diff",
              title,
              before: operation === "delete" ? bounded : "",
              after: operation === "add" ? bounded : "",
              ...(badge ? { badge } : {}),
            });
          }
          continue;
        }
        if (patch?.trim()) add({ kind: "patch", title, text: take(patch), ...(badge ? { badge } : {}) });
        else listed.push({ path: title, detail: outcome });
      }
      // The row already counts the files.
      files(listed);
      const raw = string(input, "patch", "input", "new_string");
      if (raw.trim()) add({ kind: "patch", title: "Patch", text: take(raw), ...(succeeded ? {} : { badge: "Proposed" }) });
      quietReceipt = blocks.length > 0;
      break;
    }
    case "notebook_edit": {
      const cell = string(input, "new_source", "source", "content");
      source(cell, succeeded ? {} : { title: "Proposed cell" });
      facts([
        field("Cell", "cell_id"),
        field("Type", "cell_type"),
        { label: "Mode", value: label(string(input, "edit_mode")) },
      ]);
      quietReceipt = cell !== "";
      break;
    }
    case "grep":
    case "glob": {
      facts([
        field("In", "path", "directory", "root"),
        field("Files", "glob", "include", "type"),
      ]);
      if (result && (typeof output === "string" || Array.isArray(output))) {
        beginOutput();
        const raw = typeof output === "string" ? output : "";
        if (result.error) text("", raw || result.text);
        else if (item.toolKind === "glob") {
          const found = Array.isArray(output)
            ? { paths: output.map(scalar).filter(Boolean), truncated: false }
            : pathReceipt(raw);
          if (found.paths.length)
            files(found.paths.map(path => ({ path })), count(found.paths.length, "file", found.truncated || result.truncated));
          else quiet("", "No files found");
        } else {
          const receipt = searchReceipt(raw);
          switch (receipt?.kind) {
            case "empty":
              quiet("", "No matches");
              break;
            case "files":
              files(receipt.paths.map(path => ({ path })), count(receipt.total ?? receipt.paths.length, "file", result.truncated));
              break;
            case "counts": {
              const total = receipt.items.reduce((sum, entry) => sum + entry.count, 0);
              files(receipt.items.map(entry => ({ path: entry.path, detail: count(entry.count, "match") })), count(total, "match"));
              break;
            }
            case "matches": {
              const prefix = commonDirectory(receipt.groups.map(group => group.path));
              const groups = receipt.groups.map(group => ({
                path: take(group.path.slice(prefix.length), 800),
                lines: group.lines.map(line => ({ ...line, text: take(line.text, 400) })),
              }));
              add({
                kind: "matches",
                ...(prefix ? { title: take(prefix, 400) } : {}),
                meta: `${count(receipt.count, "match", result.truncated)} in ${count(groups.length, "file")}`,
                groups,
              });
              break;
            }
            default:
              source(raw);
          }
        }
        outputHandled = true;
      }
      break;
    }
    case "web_search":
    case "web_fetch": {
      const queries = list(input["queries"]);
      const action = record(input["action"]);
      const actionType = string(action, "type");
      facts([
        { label: "Action", value: actionType && !/^search$/i.test(actionType) ? label(actionType) : "" },
        { label: "Page", value: string(action, "url") === heading.summary ? "" : string(action, "url") },
        { label: "Find", value: string(action, "pattern") },
      ]);
      if (queries.length > 1)
        rows("Queries", queries, (value) => ({
          label:
            typeof value === "string"
              ? value
              : string(record(value), "q", "query"),
        }));
      quiet("Prompt", string(input, "prompt"));
      const parsed = typeof output === "string" ? webSearchReceipt(output) : undefined;
      const sources = parsed?.sources ?? (Array.isArray(output)
        ? output
        : list(record(output)["results"] ?? record(output)["sources"]));
      if (sources.length) {
        beginOutput();
        const siblings = parsed ? {} : Object.fromEntries(
          Object.entries(record(output)).filter(
            ([key]) => !["results", "sources"].includes(key),
          ),
        );
        if (result?.error && !Array.isArray(output))
          showValue("Error", siblings);
        if (sources.length > MAX_ROWS) markShortened();
        const items = sources.slice(0, MAX_ROWS).flatMap((value): ToolSource[] => {
          const entry = record(value);
          const url = string(entry, "url", "link", "href", "uri");
          const title = string(entry, "title", "name") || url;
          const snippet = string(entry, "snippet", "description", "content", "text", "summary");
          return title ? [{
            title: take(title, 300),
            ...(url ? { url: take(url, 2000) } : {}),
            ...(snippet ? { snippet: take(snippet, 600) } : {}),
          }] : [];
        });
        if (items.length) add({ kind: "sources", items });
        if (parsed?.summary) prose(parsed.summary);
        if (!result?.error && !Array.isArray(output))
          showValue("", siblings);
        outputHandled = true;
      } else if (result && !result.text.trim()) {
        beginOutput();
        quiet("", "No results");
        outputHandled = true;
      } else if (result && typeof output === "string") {
        beginOutput();
        prose(parsed?.summary ?? output);
        outputHandled = true;
      }
      break;
    }
    case "todo_write": {
      const todos = list(input["todos"] ?? input["items"] ?? input["plan"]);
      rows("", todos, (value) => {
        const todo = record(value);
        return {
          label: string(todo, "content", "text", "step", "title"),
          status:
            todo["completed"] === true
              ? "done"
              : (status(todo["status"]) ?? "pending"),
        };
      });
      quietReceipt = blocks.length > 0;
      break;
    }
    case "task_agent":
    case "agent_collaboration": {
      const task = string(input, "task_name");
      facts([
        field("Agent", "subagent_type", "agent_type", "name"),
        field("Model", "model"),
        { label: "Task", value: task === heading.summary ? "" : task },
      ]);
      quiet("Prompt", string(input, "prompt", "message", "task"));
      const data = record(output);
      const states = record(data["agentsStates"]);
      if (Object.keys(states).length) {
        beginOutput();
        const siblings = Object.fromEntries(
          Object.entries(data).filter(
            ([key]) => !["agentsStates", "agent_id"].includes(key),
          ),
        );
        if (result?.error) showValue("Error", siblings);
        rows("", Object.entries(states), (value) => {
          const pair = list(value),
            id = scalar(pair[0]),
            state = pair[1],
            info = record(state);
          return {
            label: id,
            detail:
              typeof state === "string"
                ? state
                : string(info, "message", "status", "state"),
            status: status(typeof state === "string" ? state : info["status"]),
          };
        });
        if (!result?.error) showValue("", siblings);
        outputHandled = true;
      } else if (result && !result.error) {
        beginOutput();
        const message = string(data, "message", "result", "final");
        if (message) {
          prose(message);
          // Identifiers and a completed state repeat the row; other fields are evidence.
          const rest = Object.fromEntries(Object.entries(data).filter(([key, value]) =>
            !["message", "result", "final", "agent_id", "agentId"].includes(key) &&
            !(key === "status" && status(value) === "done")));
          showValue("", rest);
        } else {
          const report = agentReport(output);
          if (report) prose(report);
          else showValue("", output);
        }
        outputHandled = true;
      }
      break;
    }
    case "ask_user_question": {
      const answers = questionAnswers(output);
      const questions = list(input["questions"]);
      if (questions.length > MAX_ROWS) markShortened();
      const items = questions.slice(0, MAX_ROWS).flatMap((value): ToolQuestion[] => {
        const entry = record(value);
        const question = string(entry, "question", "title", "header");
        if (!question) return [];
        const header = string(entry, "header");
        const options = list(entry["options"]).slice(0, 12).map(option => typeof option === "string"
          ? { label: take(option, 200) }
          : { label: take(string(record(option), "label"), 200), detail: take(string(record(option), "description", "detail"), 400) || undefined })
          .filter(option => option.label);
        const answer = answers.get(question) ?? (header ? answers.get(header) : undefined) ?? "";
        const parts = answer.split(", ");
        const chosen = parts.length > 1 && parts.every(part => options.some(option => option.label === part)) ? parts
          : answer ? [answer] : [];
        return [{
          ...(header && header !== question ? { header: take(header, 100) } : {}),
          question: take(question, 600),
          options,
          answers: chosen.map(part => take(part, 600)),
        }];
      });
      if (items.length) add({ kind: "questions", items });
      quietReceipt = items.some(entry => entry.answers.length);
      break;
    }
    case "enter_plan_mode":
    case "exit_plan_mode": {
      const plan = string(input, "plan", "text", "content");
      if (plan.trim()) add({ kind: "markdown", text: take(plan) });
      facts([
        field("Saved to", "planFilePath", "plan_file_path", "file_path"),
      ]);
      quietReceipt = plan.trim() !== "";
      break;
    }
    case "worktree": {
      const data = record(output);
      fields([
        { label: "Branch", value: string(data, "branch") || string(input, "branch") },
        { label: "Path", value: string(data, "path", "worktree_path", "worktreePath") || string(input, "path") },
      ]);
      facts([{ label: "Action", value: label(string(input, "action")) }]);
      if (result && !result.error && typeof output !== "string") {
        // Structured receipts are summarized by the fields above.
        beginOutput();
        const rest = Object.fromEntries(Object.entries(data).filter(([key, value]) =>
          !["branch", "path", "worktree_path", "worktreePath", "name"].includes(key) &&
          !(key === "status" && ["ready", "created", "done", "success"].includes(String(value)))));
        showValue("", rest);
        outputHandled = true;
      }
      break;
    }
    case "lsp": {
      const file = string(input, "filePath", "file_path", "path");
      const line = scalar(input["line"]);
      const column = scalar(input["character"] ?? input["column"]);
      facts([{ label: "At", value: file ? [file, line, line && column].filter(Boolean).join(":") : "" }]);
      if (result && !result.error && Array.isArray(output)) {
        const groups = new Map<string, { line?: number; text: string }[]>();
        for (const value of output.slice(0, MAX_ROWS)) {
          const entry = record(value);
          const path = string(entry, "file", "path", "uri", "filePath");
          if (!path) continue;
          const position = Number(entry["line"]);
          const group = groups.get(path) ?? [];
          group.push({
            ...(Number.isFinite(position) && position > 0 ? { line: position } : {}),
            text: take(string(entry, "text", "preview", "content", "name"), 400),
          });
          groups.set(path, group);
        }
        if (groups.size) {
          beginOutput();
          if (output.length > MAX_ROWS) markShortened();
          const references = [...groups.values()].reduce((sum, entries) => sum + entries.length, 0);
          add({
            kind: "matches",
            meta: `${count(references, "result")} in ${count(groups.size, "file")}`,
            groups: [...groups].map(([path, lines]) => ({ path: take(path, 800), lines })),
          });
          outputHandled = true;
        }
      }
      break;
    }
    case "skill": {
      const args = input["args"];
      if (typeof args === "string") facts([{ label: "Arguments", value: args }]);
      else if (args !== undefined) showValue("Arguments", args);
      quietReceipt = typeof output === "string" && /^Launching skill\b/i.test(output.trim());
      break;
    }
    case "mcp": {
      const args =
        input["arguments"] ??
        Object.fromEntries(
          Object.entries(input).filter(
            ([key]) => !["tool", "server"].includes(key),
          ),
        );
      parameters(args);
      break;
    }
    default:
      parameters(decodedInput);
  }
  beginOutput();
  if (result && !outputHandled && !(quietReceipt && succeeded))
    showValue(result.error ? "Error" : "", output);
  return {
    summary: heading.summary,
    ...(meta ? { meta } : {}),
    blocks: shell
      ? blocks
      : sessionToolEvidenceLayout(item.toolKind, blocks.slice(0, resultStart), blocks.slice(resultStart), item.error || result?.error === true),
    ...(shell ? { shell } : {}),
    ...(outputShortened ? { outputShortened } : {}),
    ...(shortened
      ? {
          notice:
            "Some content was shortened.",
        }
      : {}),
  };
}

/** Both inline and on-demand calls open the same bounded evidence view. */
export function presentSessionToolEvidence(item: SessionChatItem, result?: SessionChatItem, receiptId?: string): ToolEvidence {
  if (item.kind === "tool_result") {
    const presentation = presentSessionTool({ ...item, input: "" }, item);
    const outputId = presentation.outputShortened || presentation.shell?.outputShortened ? plainToolOutput(item, item) : undefined;
    return {
      presentation,
      fullContent: outputId ? { outputId } : undefined,
    };
  }
  const presentation = presentSessionTool(item, result);
  const outputId = result && (presentation.outputShortened || presentation.shell?.outputShortened)
    ? plainToolOutput(item, result)
    : receiptId;
  return {
    presentation,
    fullContent: outputId ? { outputId } : undefined,
  };
}

/** Structured receipts have a bounded semantic view. The text reader is for actual output. */
function plainToolOutput(call: SessionChatItem, result: SessionChatItem): string | undefined {
  if (call.toolKind === "read" || result.execution?.outputIsText) return result.id;
  const text = result.text.trimStart();
  return /^(?:\{\s*(?:"|\}|$)|\[\s*(?:[[{"\d\]-]|true\b|false\b|null\b|$))/.test(text)
    ? undefined
    : result.id;
}
