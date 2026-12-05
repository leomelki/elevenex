import {
  ChangeDetectionStrategy,
  Component,
  input,
  output,
} from "@angular/core";
import { NgTemplateOutlet } from "@angular/common";
import type { MarkdownInline } from "./markdown-parser";
import { IconComponent } from '../../ui';
@Component({
  selector: "ex-markdown-inline",
  imports: [NgTemplateOutlet, IconComponent],
  templateUrl: "./markdown-inline.component.html",
  styleUrl: "./markdown-inline.component.css",
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class MarkdownInlineComponent {
  readonly nodes = input.required<readonly MarkdownInline[]>();
  readonly standaloneArtefact = input(false);
  readonly linksEnabled = input(true);
  readonly openFile = output<string>();
  readonly openLink = output<string>();
}
