import { describe, expect, it } from "vitest";
import type { SessionChatItem } from "@elevenex/shared";
import {
  presentSessionTool,
  sessionToolKind,
} from "./session-chat-tools";
import { sessionToolHeading } from "./session-tool-heading";

function tool(
  kind: string,
  input: unknown,
  extra: Partial<SessionChatItem> = {},
): SessionChatItem {
  return {
    id: "call",
    kind: "tool_use",
    text: "",
    timestamp: "2026-10-28T12:00:00Z",
    toolId: "tool",
    toolName: kind,
    toolKind: kind,
    input: typeof input === "string" ? input : JSON.stringify(input),
    error: false,
    truncated: false,
    ...extra,
  };
}
function result(
  text: unknown,
  extra: Partial<SessionChatItem> = {},
): SessionChatItem {
  return tool(
    "",
    {},
    {
      id: "result",
      kind: "tool_result",
      text: typeof text === "string" ? text : JSON.stringify(text),
      ...extra,
    },
  );
}

describe("session tool presentation", () => {
  it('links a recorded Elevenex launch to its exact terminal without trusting output links', () => {
    const terminal = '79899b23-e16c-435d-9a57-22b0c5b407ce';
    const receipt = result({ structuredContent: { data: { terminal, state: 'exited', exitCode: 7, output: 'failed' } } });
    const call = tool('mcp', { server: 'elevenex', tool: 'run_terminal', arguments: { command: 'pnpm test' } });
    expect(presentSessionTool(call, receipt)).toMatchObject({ meta: 'Exit 7', blocks: [
      { kind: 'code', text: 'pnpm test' }, { kind: 'code', text: 'failed' },
      { kind: 'markdown', text: '[Open terminal](elevenex-terminal:' + terminal + ')' },
    ] });
  });
  it("shows the complete read and search sequence of a compound shell invocation", () => {
    const call = tool("read", {
      file_path: "docs/client.md",
      command: "nl -ba docs/client.md; nl -ba src/frame.ts; rg frame src",
      commandActions: [
        { type: "read", path: "docs/client.md" },
        { type: "read", path: "src/frame.ts" },
        { type: "search", path: "src", query: "frame" },
      ],
    });
    const detail = presentSessionTool(call, result("lines from both files", { execution: { exitCode: 0 } }));
    expect(detail.summary).toBe("docs/client.md +1 more");
    expect(detail.blocks.find(block => block.title === "Command steps")).toMatchObject({ kind: "list", items: [
      { label: "Read · docs/client.md" }, { label: "Read · src/frame.ts" }, { label: "Search · src" },
    ] });
    expect(detail.blocks.find(block => block.kind === "code")).toMatchObject({ title: "Command output", text: "lines from both files" });
    expect(presentSessionTool(call, result("search failed", { error: true, execution: { exitCode: 2 } })).meta).toBe("Exit 2");
  });
  it("renders native Codex whole-file additions and deletions as before/after diffs", () => {
    const content =
      "Hello! This text file was created to test my file-writing capability.\n";
    for (const kind of ["add", "delete"] as const) {
      for (const nativeKind of [kind, { type: kind }]) {
        const presentation = presentSessionTool(
          tool("file_changes", {
            changes: [
              {
                path: "/workspace/skill-test.txt",
                kind: nativeKind,
                diff: content,
              },
            ],
          }),
          result("Applied"),
        );
        expect(presentation.blocks).toContainEqual({
          kind: "diff",
          title: "/workspace/skill-test.txt",
          before: kind === "delete" ? content : "",
          after: kind === "add" ? content : "",
          badge: kind === "add" ? "New file" : "Deleted",
        });
        expect(presentation.blocks[0]).toMatchObject({
          kind: "diff",
          title: "/workspace/skill-test.txt",
          before: kind === "delete" ? content : "",
          after: kind === "add" ? content : "",
        });
      }
    }
  });

  it("preserves literal file content and actual unified patch semantics", () => {
    const patch = "@@ -0,0 +1,2 @@\n+++counter\n+--comment\n";
    const unified = presentSessionTool(
      tool("file_changes", {
        changes: [{ path: "literal.ts", kind: { type: "add" }, diff: patch }],
      }),
      result("Applied"),
    );
    expect(
      unified.blocks.find((block) => block.kind === "patch"),
    ).toMatchObject({ text: patch });
    const wholeFile = presentSessionTool(
      tool("file_changes", {
        changes: [
          {
            path: "example.patch",
            kind: "add",
            diff: patch,
            diffFormat: "content",
          },
        ],
      }),
      result("Applied"),
    );
    expect(
      wholeFile.blocks.find((block) => block.kind === "diff"),
    ).toMatchObject({ before: "", after: patch });
    const literal = "++counter\r\n--comment\r\n  keep spaces  \r\n\r\n";
    const created = presentSessionTool(
      tool("file_changes", {
        changes: [{ path: "literal.ts", kind: "add", content: literal }],
      }),
      result("Applied"),
    );
    expect(created.blocks.find((block) => block.kind === "diff")).toMatchObject(
      { before: "", after: literal },
    );
    expect(created.blocks[0]).toMatchObject({
      kind: "diff",
      after: literal,
    });
  });

  it("distinguishes an empty new file from a receipt without inline content", () => {
    const empty = presentSessionTool(
      tool("file_changes", {
        changes: [{ path: "empty.txt", kind: { type: "add" }, diff: "" }],
      }),
      result("Applied"),
    );
    expect(empty.blocks[0]).toMatchObject({
      kind: "files",
      items: [{ path: "empty.txt", detail: "Empty file" }],
    });
    const absent = presentSessionTool(
      tool("file_changes", { changes: [{ path: "unknown.txt", kind: "add" }] }),
      result("Applied"),
    );
    expect(
      absent.blocks.some(
        (block) => block.kind === "diff" || block.kind === "patch",
      ),
    ).toBe(false);
  });

  it("separates commands, working directory, stderr and native exit status", () => {
    const presentation = presentSessionTool(
      tool("bash", {
        cmd: "pnpm test\npnpm lint",
        cwd: "/workspace",
        description: "Check retry safety",
      }),
      result(
        { stdout: "12 passed", stderr: "Offline cache missing", exit_code: 0 },
        { error: true, execution: { exitCode: 1 } },
      ),
    );
    expect(presentation).toMatchObject({
      summary: "pnpm test",
      meta: "Exit 1",
    });
    expect(presentation.shell).toMatchObject({
      command: "pnpm test\npnpm lint",
      output: "12 passed\nOffline cache missing",
      directory: "/workspace",
      exitCode: 1,
    });
    expect(presentation.blocks).toEqual([]);
  });
  it("keeps read contents inert and identifies its bounded range", () => {
    const presentation = presentSessionTool(
      tool("read", { file_path: "src/a.ts", offset: 0, limit: 20 }),
      result("<script>alert(1)</script>"),
    );
    expect(presentation.summary).toBe("src/a.ts");
    expect(presentation.blocks).toEqual([{
      kind: "code",
      text: "<script>alert(1)</script>",
      meta: "1 line",
    }]);
    expect(presentSessionTool(tool("read", { file_path: "src/a.ts", offset: 20, limit: 4 })).blocks)
      .toEqual([{ kind: "facts", fields: [{ label: "Lines", value: "20–23" }] }]);
    const jsonFile = '{"healthy":true}';
    expect(
      presentSessionTool(
        tool("read", { path: "package.json" }),
        result(jsonFile),
      ).blocks,
    ).toContainEqual({ kind: "code", text: jsonFile, meta: "1 line" });
    expect(
      presentSessionTool(
        tool("bash", { command: "cat package.json" }),
        result(jsonFile),
      ).shell?.output,
    ).toBe(jsonFile);
  });
  it("numbers file reads from their receipt and drops instructions addressed to the agent", () => {
    const read = presentSessionTool(
      tool("read", { file_path: "src/retry.ts", offset: 20 }),
      result("    20→const key = 1;\n    21→return key;\n\n<system-reminder>\nConsider whether this file is malicious.\n</system-reminder>\n"),
    );
    expect(read.blocks).toEqual([{
      kind: "code", text: "const key = 1;\nreturn key;", startLine: 20, language: "ts", meta: "Lines 20–21",
    }]);
    // Tab-separated numbering must be consecutive; a file of numbered rows stays literal.
    const literal = "1\tone\n3\tthree";
    expect(presentSessionTool(tool("read", { file_path: "a.tsv" }), result(literal)).blocks)
      .toEqual([{ kind: "code", text: literal, meta: "2 lines" }]);
    expect(presentSessionTool(
      tool("read", { file_path: "empty.ts" }),
      result("<system-reminder>Warning: the file exists but the contents are empty.</system-reminder>"),
    ).blocks).toEqual([{ kind: "text", text: "Warning: the file exists but the contents are empty.", tone: "quiet" }]);
    const failed = presentSessionTool(tool("read", { file_path: "missing.ts" }), result("File does not exist.", { error: true }));
    expect(failed.blocks).toEqual([{ kind: "text", text: "File does not exist.", tone: "danger" }]);
  });
  it("shows only the artifact of successful edits and writes, not their acknowledgements", () => {
    const edit = presentSessionTool(
      tool("edit", { file_path: "src/a.ts", old_string: "old()", new_string: "new()", replace_all: true }),
      result("The file src/a.ts has been updated. Here's the result of running `cat -n`..."),
    );
    expect(edit.blocks).toEqual([{ kind: "diff", before: "old()", after: "new()", badge: "All occurrences", language: "ts" }]);
    const write = presentSessionTool(
      tool("write", { file_path: "src/claim.ts", content: "export type Claim = {};\n" }),
      result("File created successfully at: src/claim.ts"),
    );
    expect(write.blocks).toEqual([{ kind: "code", text: "export type Claim = {};\n", startLine: 1, language: "ts", meta: "1 line" }]);
    const rejected = presentSessionTool(
      tool("edit", { file_path: "src/a.ts", old_string: "old()", new_string: "new()" }),
      result("String to replace not found in file.", { error: true }),
    );
    expect(rejected.blocks).toEqual([
      { kind: "text", title: "Error", text: "String to replace not found in file.", tone: "danger" },
      { kind: "diff", before: "old()", after: "new()", badge: "Proposed", language: "ts" },
    ]);
    const plan = presentSessionTool(
      tool("todo_write", { todos: [{ content: "Test", status: "pending" }] }),
      result("Todos have been modified successfully. Ensure that you continue to use the todo list."),
    );
    expect(plan.blocks).toEqual([{ kind: "list", items: [{ label: "Test", status: "pending", detail: undefined }] }]);
  });
  it("groups search hits by file and recognizes file-list, count and empty receipts", () => {
    const content = presentSessionTool(
      tool("grep", { pattern: "claim", path: "/repo", output_mode: "content" }),
      result("/repo/src/a.ts:4:claim()\n/repo/src/a.ts-5-next()\n/repo/src/a.ts:9:claim(2)\n--\n/repo/test/a.spec.ts:2:claim()"),
    );
    expect(content.blocks).toEqual([
      {
        kind: "matches",
        title: "/repo/",
        meta: "3 matches in 2 files",
        groups: [
          { path: "src/a.ts", lines: [{ line: 4, text: "claim()" }, { line: 5, text: "next()", context: true }, { line: 9, text: "claim(2)" }] },
          { path: "test/a.spec.ts", lines: [{ line: 2, text: "claim()" }] },
        ],
      },
      { kind: "facts", fields: [{ label: "In", value: "/repo" }] },
    ]);
    expect(presentSessionTool(tool("grep", { pattern: "claim" }), result("Found 2 files\nsrc/a.ts\nsrc/b.ts")).blocks)
      .toEqual([{ kind: "files", meta: "2 files", items: [{ path: "src/a.ts" }, { path: "src/b.ts" }] }]);
    expect(presentSessionTool(tool("grep", { pattern: "claim", output_mode: "count" }), result("src/a.ts:3\nsrc/b.ts:1\n\nFound 4 total occurrences across 2 files.")).blocks)
      .toEqual([{ kind: "files", meta: "4 matches", items: [{ path: "src/a.ts", detail: "3 matches" }, { path: "src/b.ts", detail: "1 match" }] }]);
    expect(presentSessionTool(tool("grep", { pattern: "claim" }), result("No files found")).blocks)
      .toEqual([{ kind: "text", text: "No matches", tone: "quiet" }]);
    // Unrecognized output keeps its original text.
    expect(presentSessionTool(tool("grep", { pattern: "claim" }), result("claim() without a path")).blocks)
      .toEqual([{ kind: "code", text: "claim() without a path", meta: "1 line" }]);
  });
  it("lists web sources, keeps the search summary and records chosen answers", () => {
    const web = presentSessionTool(
      tool("web_search", { query: "retry docs" }),
      result('Web search results for query: "retry docs"\n\nLinks: [{"title":"Retry guide","url":"https://example.com/retry"}]\n\nKeys last **24 hours**.\n\nREMINDER: You MUST include the sources above in your response.'),
    );
    expect(web.blocks).toEqual([
      { kind: "sources", items: [{ title: "Retry guide", url: "https://example.com/retry" }] },
      { kind: "markdown", text: "Keys last **24 hours**." },
    ]);
    const question = presentSessionTool(
      tool("ask_user_question", { questions: [
        { header: "Window", question: "How long?", options: [{ label: "24 hours", description: "Provider default" }, { label: "7 days" }] },
        { question: "Anything else?", options: [{ label: "No" }] },
      ] }),
      result('User has answered your questions: "How long?"="24 hours", "Anything else?"="Log retries". You can now continue.'),
    );
    expect(question.blocks).toEqual([{ kind: "questions", items: [
      { header: "Window", question: "How long?", options: [{ label: "24 hours", detail: "Provider default" }, { label: "7 days", detail: undefined }], answers: ["24 hours"] },
      { question: "Anything else?", options: [{ label: "No", detail: undefined }], answers: ["Log retries"] },
    ] }]);
  });
  it("renders replacements, multiple edits, notebook cells and actual patch envelopes", () => {
    const edits = presentSessionTool(
      tool("edit", {
        path: "a.ts",
        edits: [
          { old_string: "old", new_string: "new" },
          { old_string: "before", new_string: "after" },
        ],
      }),
    );
    expect(edits.blocks.filter((block) => block.kind === "diff")).toHaveLength(
      2,
    );
    const patch = presentSessionTool(
      tool("edit", {
        file_path: "a.ts",
        new_string:
          "*** Begin Patch\n*** Update File: a.ts\n-old\n+new\n*** End Patch",
      }),
    );
    expect(patch.blocks.find((block) => block.kind === "patch")).toMatchObject({
      badge: "Proposed",
    });
    expect(patch.blocks.some((block) => block.kind === "diff")).toBe(false);
    const notebook = presentSessionTool(
      tool("notebook_edit", {
        notebook_path: "a.ipynb",
        cell_id: "b",
        new_source: "print(1)",
      }),
    );
    expect(notebook.summary).toBe("a.ipynb");
    expect(notebook.blocks).toEqual([
      { kind: "code", title: "Proposed cell", text: "print(1)", meta: "1 line" },
      { kind: "facts", fields: [{ label: "Cell", value: "b" }] },
    ]);
  });
  it("chooses queries, filters, paths, sources and web page actions", () => {
    const search = presentSessionTool(
      tool("grep", { pattern: "retry", path: "src", glob: "*.ts" }),
      result("src/a.ts:4:retry()"),
    );
    expect(search.summary).toBe("retry");
    expect(search.blocks).toEqual([
      { kind: "matches", meta: "1 match in 1 file", groups: [{ path: "src/a.ts", lines: [{ line: 4, text: "retry()" }] }] },
      { kind: "facts", fields: [{ label: "In", value: "src" }, { label: "Files", value: "*.ts" }] },
    ]);
    const glob = presentSessionTool(
      tool("glob", { pattern: "*.ts" }),
      result(["a.ts", "b.ts"]),
    );
    expect(glob.blocks).toEqual([
      { kind: "files", meta: "2 files", items: [{ path: "a.ts" }, { path: "b.ts" }] },
    ]);
    const absolute = presentSessionTool(
      tool("glob", { pattern: "**/*.ts" }),
      result("/repo/src/a.ts\n/repo/src/lib/b.ts\n(Results are truncated. Consider using a more specific path or pattern.)"),
    );
    expect(absolute.blocks).toEqual([
      { kind: "files", title: "/repo/src/", meta: "2+ files", items: [{ path: "a.ts" }, { path: "lib/b.ts" }] },
    ]);
    const web = presentSessionTool(
      tool("web_search", { query: "retry docs" }),
      result({
        results: [
          {
            title: "Retry guide",
            url: "https://example.com/retry",
            snippet: "Use the same key",
          },
        ],
      }),
    );
    expect(web.blocks).toEqual([{
      kind: "sources",
      items: [{ title: "Retry guide", url: "https://example.com/retry", snippet: "Use the same key" }],
    }]);
    expect(
      presentSessionTool(
        tool("web_search", {
          action: {
            type: "findInPage",
            url: "https://example.com",
            pattern: "retry",
          },
        }),
      ).summary,
    ).toBe("https://example.com");
    expect(
      presentSessionTool(tool("web_search", { query: "retry" }), result(""))
        .blocks,
    ).toContainEqual({
      kind: "text",
      text: "No results",
      tone: "quiet",
    });
  });
  it("shows actionable plan progress and agent instructions with outcomes", () => {
    const todo = presentSessionTool(
      tool("todo_write", {
        todos: [
          { content: "Read", status: "completed" },
          { content: "Edit", status: "in_progress" },
          { content: "Test", status: "pending" },
        ],
      }),
    );
    expect(todo.summary).toBe("1 of 3 complete");
    expect(todo.blocks).toContainEqual({
      kind: "list",
      items: [
        { label: "Read", status: "done", detail: undefined },
        { label: "Edit", status: "running", detail: undefined },
        { label: "Test", status: "pending", detail: undefined },
      ],
    });
    const agent = presentSessionTool(
      tool("agent_collaboration", {
        task_name: "review",
        prompt: "Review retry safety",
      }),
      result({
        agent_id: "a",
        agentsStates: { a: { status: "completed", message: "Safe" } },
      }),
    );
    expect(agent.summary).toBe("review");
    expect(agent.blocks).toContainEqual({
      kind: "text",
      title: "Prompt",
      text: "Review retry safety",
      tone: "quiet",
    });
    expect(agent.blocks.find((block) => block.kind === "list")).toMatchObject({
      items: [{ label: "a", detail: "Safe", status: "done" }],
    });
    // A subagent's report reads as prose without its resume handle or token usage.
    const delegated = presentSessionTool(
      tool("task_agent", { description: "Review", subagent_type: "reviewer", prompt: "Check retries" }),
      result([{ type: "text", text: "## Findings\nNo duplicates." }, { type: "text", text: "agentId: a1b2 (for resuming)\n<usage>total_tokens: 12</usage>" }]),
    );
    expect(delegated.blocks).toEqual([
      { kind: "markdown", text: "## Findings\nNo duplicates." },
      { kind: "text", title: "Prompt", text: "Check retries", tone: "quiet" },
      { kind: "facts", fields: [{ label: "Agent", value: "reviewer" }] },
    ]);
  });
  it("unwraps MCP text and nested data instead of printing JSON or binary payloads", () => {
    const presentation = presentSessionTool(
      tool("mcp", {
        server: "issues",
        tool: "get_issue",
        arguments: { issue_id: "A-1" },
      }),
      result({
        content: [
          { type: "text", text: '{"title":"Retry safety","status":"done"}' },
          { type: "image", mimeType: "image/png", data: "secret-base64" },
        ],
        structuredContent: { data: { owner: "Payments" } },
      }),
    );
    expect(presentation).toMatchObject({
      summary: "Get issue",
      meta: "issues",
    });
    const view = JSON.stringify(presentation);
    expect(view).toContain("Retry safety");
    expect(view).toContain("Payments");
    expect(view).toContain("image/png");
    expect(view).not.toContain("secret-base64");
    expect(view).not.toContain('\\"title\\"');
  });
  it("prefers structured MCP data over duplicate JSON text while retaining prose", () => {
    const presentation = presentSessionTool(
      tool("mcp", { server: "issues", tool: "get_issue" }),
      result({
        content: [
          { type: "text", text: '{"title":"Retry safety"}' },
          { type: "text", text: "Fetched the issue." },
        ],
        structuredContent: { issue: { title: "Retry safety" } },
      }),
    );
    expect(
      JSON.stringify(presentation.blocks).match(/Retry safety/g),
    ).toHaveLength(1);
    expect(JSON.stringify(presentation)).toContain("Fetched the issue.");
  });
  it("keeps useful new/unknown tool parameters and malformed input inspectable", () => {
    const unknown = presentSessionTool(
      tool("unknown", {
        environment: "staging",
        options: { dry_run: true },
        regions: ["eu", "us"],
      }),
      result({ healthy: true, checks: [{ name: "API", latency_ms: 42 }] }),
    );
    expect(JSON.stringify(unknown)).toContain("Dry run");
    expect(JSON.stringify(unknown)).toContain("API");
    const malformed = presentSessionTool(
      tool("unknown", '{"incomplete":'),
      result("plain output"),
    );
    expect(malformed.blocks).toContainEqual({
      kind: "text", title: "Parameters", text: expect.stringContaining("incomplete structured content"),
    });
    expect(malformed.blocks).toContainEqual({
      kind: "text",
      text: "plain output",
    });
  });
  it("bounds huge results and reports local and upstream truncation", () => {
    const presentation = presentSessionTool(
      tool("glob", { pattern: "**/*" }),
      result(Array.from({ length: 5000 }, (_, i) => `src/file-${i}.ts`)),
    );
    const paths = presentation.blocks.find((block) => block.kind === "files");
    expect(paths?.items).toHaveLength(40);
    expect(presentation.notice).toContain("shortened");
    const long = presentSessionTool(
      tool("read", { path: "huge.txt" }),
      result("x".repeat(50000)),
    );
    expect(JSON.stringify(long).length).toBeLessThan(18000);
    expect(long.notice).toContain("shortened");
    expect(
      presentSessionTool(tool("read", {}, { truncated: true })).notice,
    ).toContain("shortened");
  });
  it("gives every canonical family a semantic verb and keeps plans visible", () => {
    const families = [
      "read",
      "write",
      "edit",
      "file_changes",
      "notebook_edit",
      "bash",
      "grep",
      "glob",
      "web_fetch",
      "web_search",
      "task_agent",
      "agent_collaboration",
      "todo_write",
      "ask_user_question",
      "enter_plan_mode",
      "exit_plan_mode",
      "worktree",
      "lsp",
      "skill",
      "mcp",
      "unknown",
    ];
    for (const kind of families) {
      const call = tool(kind, {});
      expect(sessionToolHeading(call).verb).toBeTruthy();
      expect(() => presentSessionTool(call, result({}))).not.toThrow();
    }
    expect(sessionToolKind(tool("todo_write", {}))).toBe("tool");
    expect(sessionToolKind(tool("constructor", {}))).toBe("tool");
    expect(sessionToolHeading(tool("bash", {}), "pnpm test")).toEqual({
      verb: "Run command", detail: "pnpm test",
    });
    expect(sessionToolHeading(tool("constructor", {}, { toolName: null })).verb).toBe("Tool call");
    expect(sessionToolHeading(tool("unknown", {}, { toolName: "inspectDeployment" }), "staging")).toEqual({
      verb: "Inspect deployment", detail: "staging",
    });
    expect(sessionToolHeading(tool("mcp", {}, { toolName: "mcp__issue_tracker__get_issue" }))).toEqual({
      verb: "Get issue", detail: "",
    });
    expect(
      presentSessionTool(
        tool("bash", { command: "pnpm test" }),
        result("", { execution: { exitCode: 0, interrupted: true } }),
      ).meta,
    ).toBe("Interrupted");
  });
  it("keeps nested members of generic arrays and describes binary attachments", () => {
    const presentation = presentSessionTool(
      tool("unknown", {}),
      result([
        {
          task: { name: "Review retries" },
          result: { text: "Cancellation failed" },
        },
        { type: "image", data: "secret-base64", mimeType: "image/png" },
      ]),
    );
    const rendered = JSON.stringify(presentation);
    expect(rendered).toContain("Review retries");
    expect(rendered).toContain("Cancellation failed");
    expect(rendered).toContain("Image attachment");
    expect(rendered).toContain("image/png");
    expect(rendered).not.toContain("secret-base64");
    const deep = presentSessionTool(
      tool("unknown", {}),
      result([
        { task: { level1: { level2: { level3: { message: "deep" } } } } },
      ]),
    );
    expect(deep.notice).toContain("shortened");
  });
  it("retains useful siblings alongside web sources and agent states", () => {
    const web = presentSessionTool(
      tool("web_search", { query: "retry" }),
      result(
        {
          results: [{ title: "Cached guide" }],
          error: { message: "Search quota exhausted" },
          status: "partial",
          message: "Showing cached sources",
        },
        { error: true },
      ),
    );
    const renderedWeb = JSON.stringify(web);
    expect(renderedWeb).toContain("Cached guide");
    expect(renderedWeb).toContain("Search quota exhausted");
    expect(renderedWeb).toContain("Showing cached sources");
    expect(renderedWeb).toContain("partial");
    const agent = presentSessionTool(
      tool("agent_collaboration", {}),
      result(
        {
          agentsStates: { reviewer: { status: "failed" } },
          final: "Review incomplete",
          error: { message: "Agent disconnected" },
        },
        { error: true },
      ),
    );
    expect(JSON.stringify(agent)).toContain("Review incomplete");
    expect(JSON.stringify(agent)).toContain("Agent disconnected");
    expect(JSON.stringify(agent.blocks).match(/reviewer/g)).toHaveLength(1);
  });
  it("reserves result space so large proposed changes cannot obscure failures", () => {
    const crowded = presentSessionTool(
      tool("mcp", {}),
      result(
        {
          content: [{ type: "text", text: "x".repeat(16000) }],
          ...Object.fromEntries(
            Array.from({ length: 30 }, (_, index) => [
              "field" + index,
              "z".repeat(1000),
            ]),
          ),
          error: { message: "The operation was rejected." },
        },
        { error: true },
      ),
    );
    expect(JSON.stringify(crowded)).toContain("The operation was rejected.");
    const changes = [
      { path: "one.ts", diff: "+x".repeat(5000) },
      { path: "two.ts", diff: "+y".repeat(5000) },
    ];
    const presentation = presentSessionTool(
      tool("file_changes", { changes }),
      result(
        { error: { message: "Patch rejected: workspace is read-only" } },
        { error: true },
      ),
    );
    expect(JSON.stringify(presentation)).toContain(
      "Patch rejected: workspace is read-only",
    );
    expect(presentation.notice).toContain("shortened");
    const web = presentSessionTool(
      tool("web_search", { query: "retry" }),
      result(
        {
          results: Array.from({ length: 40 }, () => ({
            title: "Source".repeat(200),
          })),
          error: { message: "Only cached results available" },
        },
        { error: true },
      ),
    );
    expect(JSON.stringify(web)).toContain("Only cached results available");
  });
  it("parses nested shell output instead of treating non-string output as empty", () => {
    const presentation = presentSessionTool(
      tool("bash", { command: "inspect" }),
      result(
        {
          output: {
            summary: "Service unavailable",
            details: { retry_after: 30 },
          },
          stderr: { message: "Connection refused" },
          exit_code: 1,
        },
        { error: true },
      ),
    );
    expect(JSON.stringify(presentation)).toContain("Service unavailable");
    expect(JSON.stringify(presentation)).toContain("Connection refused");
    expect(JSON.stringify(presentation)).toContain("Retry after");
  });
  it("labels end lines accurately and distinguishes proposed changes from receipts", () => {
    const read = presentSessionTool(
      tool("read", { path: "a.ts", start_line: 4, end_line: 8 }),
    );
    expect(read.blocks).toEqual([
      { kind: "facts", fields: [{ label: "Lines", value: "4–8" }] },
    ]);
    const call = tool("edit", {
      path: "a.ts",
      old_string: "a",
      new_string: "b",
    });
    const diffBadge = (presentation: ReturnType<typeof presentSessionTool>) => {
      const diff = presentation.blocks.find((block) => block.kind === "diff");
      return diff?.kind === "diff" ? diff.badge : undefined;
    };
    expect(diffBadge(presentSessionTool(call))).toBe("Proposed");
    expect(diffBadge(presentSessionTool(call, result("Permission denied", { error: true })))).toBe("Proposed");
    expect(diffBadge(presentSessionTool(call, result("Updated")))).toBeUndefined();
    const write = presentSessionTool(
      tool("write", { path: "a.ts", content: "a" }),
      result("Denied", { error: true }),
    );
    expect(write.blocks.find((block) => block.kind === "code")?.title).toBe(
      "Proposed content",
    );
    const files = presentSessionTool(
      tool("file_changes", {
        changes: [
          { path: "old.ts", kind: { type: "update", move_path: "new.ts" } },
          { path: "created.ts", kind: { type: "add" } },
        ],
      }),
    );
    expect(files.blocks).toEqual([{
      kind: "files",
      items: [
        { path: "old.ts → new.ts", detail: "Renamed" },
        { path: "created.ts", detail: "Added" },
      ],
    }]);
  });
});
