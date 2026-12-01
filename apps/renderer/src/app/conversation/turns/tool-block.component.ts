import {
  ChangeDetectionStrategy,
  Component,
  computed,
  input,
  output,
} from "@angular/core";
import { IconButtonComponent, IconComponent, StatusGlyphComponent } from "../../ui";
import { codeTokens, type CodeToken } from "../markdown/code-tokens";
import { MarkdownComponent } from "../markdown/markdown.component";
import type { ToolBlock } from "../tool-presentation";
import { toolDiffLines } from "./tool-diff-lines";

export interface ToolPathParts {
  readonly directory: string;
  readonly name: string;
}

/** Keep the filename whole; the directory may truncate. */
export function toolPathParts(path: string): ToolPathParts {
  const trimmed = path.replace(/[\\/]+$/, "");
  const split = Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\")) + 1;
  return { directory: trimmed.slice(0, split), name: trimmed.slice(split) || path };
}

function sourceLines(text: string, language: string): readonly (readonly CodeToken[])[] {
  const lines = text.split(/\r?\n/);
  if (lines.length > 1 && lines.at(-1) === "") lines.pop();
  return lines.map(line => codeTokens(line || " ", language));
}

function hostname(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./, "");
  } catch {
    return "";
  }
}

/** Shared inert renderer for parsed tool evidence. Links and copies are owner intents. */
@Component({
  selector: "ex-tool-block",
  imports: [IconButtonComponent, IconComponent, MarkdownComponent, StatusGlyphComponent],
  templateUrl: "./tool-block.component.html",
  styleUrl: "./tool-block.component.css",
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { "[class.compact]": "compact()" },
})
export class ToolBlockComponent {
  readonly block = input.required<ToolBlock>();
  readonly compact = input(false);
  readonly copiedCode = input<string | null>(null);
  readonly copyCode = output<string>();
  readonly openLink = output<string>();
  readonly openFile = output<string>();
  readonly view = computed(() => {
    const block = this.block();
    switch (block.kind) {
      case "diff":
      case "patch": {
        const lines = toolDiffLines(block);
        return {
          ...block,
          lines,
          added: lines.filter(line => line.tone === "added" && !line.metadata).length,
          removed: lines.filter(line => line.tone === "removed" && !line.metadata).length,
        };
      }
      case "code":
        return { ...block, lines: sourceLines(block.text, block.language ?? "") };
      case "files":
        return { ...block, paths: block.items.map(item => ({ ...item, ...toolPathParts(item.path) })) };
      case "matches":
        return { ...block, files: block.groups.map(group => ({ ...group, ...toolPathParts(group.path) })) };
      case "sources":
        return { ...block, links: block.items.map(item => ({ ...item, host: item.url ? hostname(item.url) : "" })) };
      case "questions":
        return { ...block, items: block.items.map(question => ({
          ...question,
          replies: question.answers.filter(answer => !question.options.some(option => option.label === answer)),
        })) };
      default:
        return block;
    }
  });
}
