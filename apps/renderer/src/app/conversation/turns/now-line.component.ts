import {
  ChangeDetectionStrategy,
  Component,
  computed,
  input,
} from "@angular/core";
import { StatusGlyphComponent } from "../../ui";
import type { WorkStep } from "../conversation.models";
import { formatDuration, stepIcon, stepVerb } from "./work-summary";
import { ToolStepComponent } from "./tool-step.component";
import { StreamTextComponent } from "./stream-text.component";

const REASONING_PREVIEW_CHARS = 4096;
const REASONING_PREVIEW_SHIFT_CHARS = 256;

@Component({
  selector: "ex-now-line",
  imports: [StatusGlyphComponent, StreamTextComponent, ToolStepComponent],
  templateUrl: "./now-line.component.html",
  styleUrl: "./now-line.component.css",
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class NowLineComponent {
  readonly step = input.required<WorkStep>();
  readonly streaming = input(true);
  protected readonly reasoningText = computed(() => {
    const step = this.step();
    const text = step.kind === "think" ? step.text?.trimEnd() ?? "" : "";
    const excess = text.length - REASONING_PREVIEW_CHARS;
    if (excess <= 0) return text;
    // The preview shows two lines. Keep layout bounded while retaining the
    // original step text for the settled tool's full disclosure. Rebase by
    // chunks so short appends still use StreamText's existing text nodes.
    const start = Math.ceil(excess / REASONING_PREVIEW_SHIFT_CHARS) * REASONING_PREVIEW_SHIFT_CHARS;
    const newline = text.indexOf("\n", start);
    if (newline >= 0 && newline - start < REASONING_PREVIEW_CHARS / 2)
      return text.slice(newline + 1);
    const lowSurrogate = /[\uDC00-\uDFFF]/.test(text[start]!);
    return text.slice(start + Number(lowSurrogate));
  });
  readonly verb = computed(() => stepVerb(this.step(), true));
  readonly icon = computed(() => stepIcon(this.step()));
  readonly time = computed(() => formatDuration(this.step().elapsed ?? 0));
  readonly progress = computed(() =>
    Math.max(0, Math.min(1, this.step().progress ?? 0)),
  );
}
