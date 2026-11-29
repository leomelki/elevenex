import type { SessionChatItem } from "@elevenex/shared";

type ToolIdentity = Pick<SessionChatItem, "toolKind" | "toolName">;

const actions: Readonly<Record<string, string>> = {
  read: "Read file",
  image_view: "View image",
  write: "Write file",
  edit: "Edit file",
  file_changes: "Apply changes",
  notebook_edit: "Edit notebook",
  bash: "Run command",
  grep: "Search files",
  glob: "List files",
  web_fetch: "Fetch page",
  web_search: "Search the web",
  todo_write: "Update plan",
  task_agent: "Delegate task",
  agent_collaboration: "Coordinate agents",
  ask_user_question: "Ask question",
  enter_plan_mode: "Enter plan mode",
  exit_plan_mode: "Review plan",
  worktree: "Prepare workspace",
  lsp: "Check code",
  skill: "Load skill",
};

function operationName(value: string): string {
  const name = value.trim().replace(/^mcp__.*?__/i, "");
  const words = /\s/.test(name) ? name : name
    .replace(/([a-z\d])([A-Z])(?=[A-Z]|$)/g, "$1 $2")
    .replace(/([A-Za-z\d])([A-Z])(?=[a-z])/g, (_match, previous: string, initial: string) => `${previous} ${initial.toLowerCase()}`)
    .replace(/[_.-]+/g, " ");
  return words.trim().replace(/\s+/g, " ").replace(/^./, first => first.toUpperCase());
}

/** Format both the bounded history heading and the inline preview without reading evidence. */
export function sessionToolHeading(item: ToolIdentity, summary = ""): { verb: string; detail: string } {
  const kind = item.toolKind ?? "";
  const name = operationName(item.toolName ?? "");
  const target = summary.trim();
  const action = Object.hasOwn(actions, kind) ? actions[kind]! : undefined;
  if (action) {
    const duplicate = target === item.toolName || target === "Tool" || target.toLowerCase() === action.toLowerCase();
    return { verb: action, detail: duplicate ? "" : target };
  }
  if (kind === "mcp") {
    const operation = operationName(target || name);
    return { verb: /^(?:mcp|connected tool)?$/i.test(operation) ? "Connected tool" : operation, detail: "" };
  }
  return {
    verb: name || "Tool call",
    detail: target === item.toolName || target === "Tool" ? "" : target,
  };
}

export function sessionToolResultHeading(item: SessionChatItem): { verb: string; detail: string } {
  const invocation = item.invocation;
  const identity = { toolKind: invocation?.toolKind ?? item.toolKind, toolName: item.toolName };
  const { verb, detail } = sessionToolHeading(identity, invocation?.toolDetails.summary);
  return { verb: "Result", detail: detail || (verb === "Tool call" ? "" : verb) };
}
