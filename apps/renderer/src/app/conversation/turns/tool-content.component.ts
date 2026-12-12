import { ChangeDetectionStrategy, Component, input, output } from "@angular/core";
import { ButtonComponent } from "../../ui";
import type { ToolContentRequest, ToolContentSource, ToolPresentation } from "../tool-presentation";
import { ShellToolComponent } from "./shell-tool.component";
import { ToolBlockComponent } from "./tool-block.component";

@Component({
  selector: "ex-tool-content",
  imports: [ToolBlockComponent, ShellToolComponent, ButtonComponent],
  templateUrl: "./tool-content.component.html",
  styleUrl: "./tool-content.component.css",
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class ToolContentComponent {
  readonly presentation = input.required<ToolPresentation>();
  readonly status = input<"running" | "done" | "failed" | "unknown">("done");
  readonly fullContent = input<ToolContentSource>();
  readonly contentRequested = output<ToolContentRequest>();
  readonly copiedCode = input<string | null>(null);
  readonly copyCode = output<string>();
  readonly openLink = output<string>();
  readonly openFile = output<string>();
}
