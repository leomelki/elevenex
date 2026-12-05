import type { ToolBlock } from "../conversation";

/** Chips are secondary request context, so they close the view whatever produced them. */
function factsLast(blocks: readonly ToolBlock[]): readonly ToolBlock[] {
  return [...blocks.filter(block => block.kind !== "facts"), ...blocks.filter(block => block.kind === "facts")];
}

/** Put the result or the artifact being acted on first, using each block once. */
export function sessionToolEvidenceLayout(
  kind: string | null,
  input: readonly ToolBlock[],
  output: readonly ToolBlock[],
  failed: boolean,
): readonly ToolBlock[] {
  const isFileContent = (block: ToolBlock): boolean =>
    block.kind === "diff" || block.kind === "patch" || block.kind === "text";
  const hasFileContent = kind === "file_changes" && input.some(isFileContent);
  const artifact = (block: ToolBlock): boolean => {
    switch (kind) {
      case "edit":
        return block.kind === "diff" || block.kind === "patch";
      case "file_changes":
        return hasFileContent ? isFileContent(block) : block.kind === "files";
      case "write":
      case "notebook_edit":
        return block.kind === "code";
      case "todo_write":
        return block.kind === "list";
      case "ask_user_question":
        return block.kind === "questions";
      case "exit_plan_mode":
        return block.kind === "markdown";
      default:
        return false;
    }
  };
  const artifacts = input.filter(artifact);
  // A call without a receipt still has its request to show.
  if (!output.length && !artifacts.length && !failed) return factsLast(input);
  const receipt: readonly ToolBlock[] = output.length || !failed
    ? output
    : [{ kind: "text", title: "Error", text: "The tool failed without an error message.", tone: "danger" }];
  const primary = failed ? [...receipt, ...artifacts] : [...artifacts, ...receipt];
  const extra = input.filter(block => !artifacts.includes(block));
  return factsLast([...primary, ...extra]);
}
