import { describe, expect, it } from "vitest";
import type { SessionChatItem } from "@elevenex/shared";
import { presentSessionTool, presentSessionToolEvidence } from "./session-chat-tools";

function call(toolKind: string, input: unknown): SessionChatItem {
  return {
    id: "call", kind: "tool_use", text: "", toolKind,
    timestamp: "2026-10-28T12:00:00Z", toolId: "call", toolName: toolKind,
    input: JSON.stringify(input), error: false, truncated: false,
  };
}

function receipt(value: unknown, error = false): SessionChatItem {
  return {
    ...call("", {}), id: "receipt", kind: "tool_result",
    text: typeof value === "string" ? value : JSON.stringify(value), error,
  };
}

describe("expanded tool evidence", () => {
  it("keeps every bounded read line in the primary block and includes the read range", () => {
    const text = Array.from({ length: 24 }, (_, i) => `Line ${i + 1}`).join("\n");
    const tool = presentSessionTool(call("read", { path: "src/retry.ts", offset: 42 }), receipt(text));
    expect(tool.blocks[0]).toEqual({ kind: "code", title: "File content", text });
    expect(tool.blocks[1]).toMatchObject({ kind: "fields", fields: [
      { label: "File", value: "src/retry.ts" }, { label: "Start line", value: "42" },
    ] });
  });

  it("shows all changed files and plan states through their semantic blocks", () => {
    const changes = presentSessionTool(call("file_changes", {
      changes: [{ path: "one.ts", content: "first", kind: "add" },
        { path: "two.ts", content: "second", kind: "add" },
        { path: "three.ts", content: "third", kind: "add" }],
    }), receipt("Applied"));
    expect(changes.blocks.filter(block => block.kind === "diff")).toHaveLength(3);
    expect(changes.blocks.some(block => block.title === "Changed files")).toBe(true);
    const plan = presentSessionTool(call("todo_write", {
      todos: [{ content: "Collect receipts", status: "completed" }, { content: "Review", status: "pending" }],
    }));
    expect(plan.blocks[0]).toMatchObject({ kind: "list", items: [{ status: "done" }, { status: "pending" }] });
  });

  it("retains structured connection results and request parameters in the same view", () => {
    const issue = { title: "Retry safety", id: "PAY-1", status: "Open" };
    const tool = presentSessionTool(call("mcp", { tool: "get_issue", arguments: { key: "PAY-1" } }),
      receipt({ content: [{ type: "text", text: JSON.stringify(issue) }], structuredContent: issue }));
    expect(JSON.stringify(tool.blocks)).toContain("Retry safety");
    expect(JSON.stringify(tool.blocks)).toContain("Parameters");
    expect(JSON.stringify(tool.blocks).match(/Retry safety/g)).toHaveLength(1);
  });

  it("keeps shell command and output in the terminal once and exposes extra receipt fields directly", () => {
    const input = call("bash", { command: "pnpm test", cwd: "/workspace" });
    const tool = presentSessionTool(input, receipt({ stdout: "Tests passed", trace_id: "run-42", exit_code: 0 }));
    expect(tool.shell).toMatchObject({ command: "pnpm test", output: "Tests passed", exitCode: 0 });
    expect(JSON.stringify(tool.blocks)).toContain("run-42");
    expect(JSON.stringify(tool.blocks)).not.toMatch(/pnpm test|Tests passed/);
    const routine = presentSessionTool(input, receipt({ stdout: "Tests passed", duration_ms: 1842, exit_code: 0 }));
    expect(routine.shell?.duration).toBe("1s");
    expect(routine.blocks).toHaveLength(0);
    const failed = presentSessionTool(input, receipt({ stdout: "partial output", exit_code: 1, error: "Missing config" }));
    expect(failed.blocks).toContainEqual({ kind: "text", title: "Error", text: "Missing config" });
    expect(failed.shell?.output).toBe("partial output");
  });

  it("puts the error first while retaining the proposed edit", () => {
    const tool = presentSessionTool(call("edit", { path: "retry.ts", old_string: "old()", new_string: "retry()" }),
      receipt("File changed on disk", true));
    expect(tool.blocks.slice(0, 2)).toEqual([
      { kind: "text", title: "Error", text: "File changed on disk" },
      { kind: "diff", title: "Proposed replacement", before: "old()", after: "retry()" },
    ]);
  });

  it("pages locally shortened text without offering a raw structured receipt", () => {
    const long = "Line of output\n".repeat(900);
    expect(presentSessionToolEvidence(call("read", { path: "test.log" }), receipt(long)).fullContent)
      .toEqual({ outputId: "receipt" });
    const structured = presentSessionToolEvidence(call("mcp", { tool: "get_issue" }), receipt({ result: long }));
    expect(structured.presentation.notice).toBeTruthy();
    expect(structured.fullContent).toBeUndefined();
  });
});
