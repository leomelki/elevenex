import type { ToolMatchGroup, ToolSource } from "../conversation";

/**
 * Parsers for the plain-text receipts that provider tools return. Each one
 * recognizes a documented format or returns `undefined`, so the presenter
 * can fall back to showing the original text unchanged. Inputs are already
 * bounded by the transcript; no parser evaluates content or fetches links.
 */

const MAX_GROUPS = 40;
const MAX_MATCH_LINES = 200;

function lines(text: string): string[] {
  return text.replace(/\r\n?/g, "\n").replace(/\n+$/, "").split("\n");
}

/** Claude Code appends `<system-reminder>` instructions to receipts. They are addressed to the agent. */
export function withoutReminders(text: string): { readonly text: string; readonly reminder: string } {
  let reminder = "";
  const stripped = text.replace(/\n*<system-reminder>([\s\S]*?)<\/system-reminder>\n*/g, (_match, inner: string) => {
    reminder ||= inner.trim();
    return "\n";
  });
  return { text: stripped.replace(/^\n+|\n+$/g, ""), reminder };
}

/**
 * `cat -n` style file reads (`    12→code` or `12\tcode`). Line numbers must
 * be consecutive so that a file whose own lines start with digits and a tab
 * is never mistaken for numbered output.
 */
export function numberedLines(text: string): { readonly startLine: number; readonly text: string } | undefined {
  const rows = lines(text);
  let start: number | undefined;
  const content: string[] = [];
  for (const [index, row] of rows.entries()) {
    const match = /^\s*(\d+)(?:→|\t)(.*)$/.exec(row);
    if (!match) return undefined;
    const line = Number(match[1]);
    start ??= line;
    if (line !== start + index) return undefined;
    content.push(match[2]!);
  }
  return start === undefined ? undefined : { startLine: start, text: content.join("\n") };
}

export type SearchReceipt =
  | { readonly kind: "empty" }
  | { readonly kind: "files"; readonly paths: readonly string[]; readonly total?: number }
  | { readonly kind: "counts"; readonly items: readonly { readonly path: string; readonly count: number }[] }
  | { readonly kind: "matches"; readonly groups: readonly ToolMatchGroup[]; readonly count: number };

/** Search receipts in ripgrep's file-list, count and `path:line:text` content forms. */
export function searchReceipt(text: string): SearchReceipt | undefined {
  const rows = lines(text.trim()).filter(row => row.trim() && !/^\(Results are truncated/.test(row));
  if (!rows.length || /^No (?:matches|files) found/i.test(rows[0]!)) return { kind: "empty" };
  const found = /^Found (\d+) (?:files?|matches?)\b/i.exec(rows[0]!);
  if (found) {
    const paths = rows.slice(1).filter(row => !/^Found \d+ total/i.test(row));
    if (paths.some(row => /:\d+:/.test(row))) return contentReceipt(paths);
    return { kind: "files", paths, total: Number(found[1]) };
  }
  const counted = rows.filter(row => !/^Found \d+ total occurrences/i.test(row));
  const counts = counted.map(row => /^(.+):(\d+)$/.exec(row));
  if (counts.every(Boolean))
    return { kind: "counts", items: counts.map(match => ({ path: match![1]!, count: Number(match![2]) })) };
  return contentReceipt(rows);
}

function contentReceipt(rows: readonly string[]): SearchReceipt | undefined {
  const groups = new Map<string, { line?: number; text: string; context?: boolean }[]>();
  const pending: string[] = [];
  let count = 0;
  for (const row of rows) {
    if (row === "--") continue;
    const match = /^(.+?):(\d+):(.*)$/.exec(row);
    if (!match) {
      pending.push(row);
      continue;
    }
    count++;
    const group = groups.get(match[1]!) ?? [];
    group.push({ line: Number(match[2]), text: match[3]! });
    groups.set(match[1]!, group);
  }
  if (!groups.size) return undefined;
  // Context lines use `path-line-text`; recognize them only for known paths.
  for (const row of pending) {
    const path = [...groups.keys()].find(path => row.startsWith(path + "-"));
    const context = path ? /^-(\d+)-(.*)$/.exec(row.slice(path.length)) : null;
    if (!path || !context) return undefined;
    groups.get(path)!.push({ line: Number(context[1]), text: context[2]!, context: true });
  }
  let budget = MAX_MATCH_LINES;
  const bounded: ToolMatchGroup[] = [];
  for (const [path, matches] of [...groups].slice(0, MAX_GROUPS)) {
    if (budget <= 0) break;
    const sorted = matches.sort((left, right) => (left.line ?? 0) - (right.line ?? 0)).slice(0, budget);
    budget -= sorted.length;
    bounded.push({ path, lines: sorted });
  }
  return { kind: "matches", groups: bounded, count };
}

/** Glob receipts: one path per line, with optional empty and truncation notes. */
export function pathReceipt(text: string): { readonly paths: readonly string[]; readonly truncated: boolean } {
  const rows = lines(text.trim()).filter(row => row.trim());
  if (rows.length === 1 && /^No files found/i.test(rows[0]!)) return { paths: [], truncated: false };
  const truncated = rows.some(row => /^\(Results are truncated/.test(row));
  return { paths: rows.filter(row => !/^\(Results are truncated/.test(row)), truncated };
}

const absolute = /^(?:[A-Za-z]:[\\/]|\/)/;

/** The directory shared by two or more absolute paths, including its trailing separator. */
export function commonDirectory(paths: readonly string[]): string {
  if (paths.length < 2 || !paths.every(path => absolute.test(path))) return "";
  let prefix = paths[0]!;
  for (const path of paths.slice(1)) {
    let index = 0;
    while (index < prefix.length && prefix[index] === path[index]) index++;
    prefix = prefix.slice(0, index);
  }
  const end = Math.max(prefix.lastIndexOf("/"), prefix.lastIndexOf("\\"));
  // Keep at least one directory below the root so the prefix stays informative.
  return end > 2 ? prefix.slice(0, end + 1) : "";
}

function hostname(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./, "");
  } catch {
    return "";
  }
}

export function sourceHost(source: ToolSource): string {
  return source.url ? hostname(source.url) : "";
}

/**
 * Claude Code's web search receipt: a query line, a `Links: [...]` JSON line,
 * the model's summary and a reminder addressed to the agent.
 */
export function webSearchReceipt(text: string): { readonly sources: readonly ToolSource[]; readonly summary: string } | undefined {
  const rows = lines(text);
  const linkRow = rows.findIndex(row => row.startsWith("Links: ["));
  if (linkRow < 0) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(rows[linkRow]!.slice("Links: ".length));
  } catch {
    return undefined;
  }
  if (!Array.isArray(parsed)) return undefined;
  const sources = parsed.flatMap((value): ToolSource[] => {
    if (value === null || typeof value !== "object") return [];
    const entry = value as Readonly<Record<string, unknown>>;
    const title = typeof entry["title"] === "string" ? entry["title"] : "";
    const url = typeof entry["url"] === "string" ? entry["url"] : "";
    return title || url ? [{ title: title || url, ...(url ? { url } : {}) }] : [];
  });
  const summary = rows
    .filter((row, index) => index !== linkRow && !/^Web search results for query:/.test(row) && !/^REMINDER:/.test(row))
    .join("\n").trim();
  return { sources, summary };
}

/** A subagent's report without the resume handle and token accounting addressed to the caller. */
export function agentReport(output: unknown): string {
  const text = Array.isArray(output)
    ? output.map(part => part !== null && typeof part === "object" && typeof (part as { text?: unknown }).text === "string"
      ? (part as { text: string }).text : typeof part === "string" ? part : "").join("\n\n")
    : typeof output === "string" ? output : "";
  return text
    .replace(/<usage>[\s\S]*?<\/usage>/g, "")
    .replace(/^agentId: .*$/gm, "")
    .trim();
}

/** Answers keyed by question text or header, from structured or Claude Code text receipts. */
export function questionAnswers(output: unknown): ReadonlyMap<string, string> {
  const answers = new Map<string, string>();
  const record = output !== null && typeof output === "object" && !Array.isArray(output)
    ? (output as Readonly<Record<string, unknown>>)["answers"] : undefined;
  if (record !== null && typeof record === "object" && !Array.isArray(record)) {
    for (const [key, value] of Object.entries(record))
      if (typeof value === "string") answers.set(key, value);
      else if (Array.isArray(value)) answers.set(key, value.filter(item => typeof item === "string").join(", "));
    return answers;
  }
  if (typeof output === "string")
    for (const match of output.matchAll(/"([^"\n]+)"="([^"\n]*)"/g)) answers.set(match[1]!, match[2]!);
  return answers;
}
