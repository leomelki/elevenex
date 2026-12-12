import {
  ChangeDetectionStrategy,
  Component,
  inject,
  input,
  output,
} from "@angular/core";
import { NgTemplateOutlet } from "@angular/common";
import type { MarkdownInline } from "./markdown-parser";
import { IconComponent } from '../../ui';
import { TaskPeekDirective } from '../../tasks/navigation/task-peek.directive';
import { MARKDOWN_TASK_MENTIONS, TaskMentionsPipe } from './markdown-task-mentions';
@Component({
  selector: "ex-markdown-inline",
  imports: [NgTemplateOutlet, IconComponent, TaskPeekDirective, TaskMentionsPipe],
  templateUrl: "./markdown-inline.component.html",
  styleUrl: "./markdown-inline.component.css",
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class MarkdownInlineComponent {
  protected readonly mentions = inject(MARKDOWN_TASK_MENTIONS, { optional: true });
  readonly nodes = input.required<readonly MarkdownInline[]>();
  readonly standaloneArtefact = input(false);
  readonly linksEnabled = input(true);
  readonly openFile = output<string>();
  readonly openLink = output<string>();
}
