import {
  ChangeDetectionStrategy,
  Component,
  computed,
  input,
  output,
} from "@angular/core";
import { BROWSER_ELEMENT_MARKERS, splitArtefactReferences } from "@elevenex/shared";
import type { ConversationAttachment } from "../conversation.models";
import { ElementChipComponent } from "./element-chip.component";
import type { MarkdownAssetResolver, MarkdownInline } from "../markdown/markdown-parser";
import { MarkdownInlineComponent } from '../markdown/markdown-inline.component';

type ProsePart =
  | { readonly text: string }
  | { readonly file: ConversationAttachment }
  | { readonly link: readonly MarkdownInline[] };

/**
 * Sent prose with named, inspectable element mentions. Markers without a
 * matching element stay as the plain character the person wrote.
 */
@Component({
  selector: "ex-element-prose",
  imports: [ElementChipComponent, MarkdownInlineComponent],
  template: `
    @for (part of parts(); track $index) {
      @if ("file" in part) {
        <ex-element-chip [file]="part.file" [resolve]="resolve()" [inline]="true" />
      } @else if ("link" in part) {
        <ex-markdown-inline [nodes]="part.link" (openLink)="openLink.emit($event)" />
      } @else {<ng-container>{{ part.text }}</ng-container>}
    }
  `,
  styles: `
    :host { display: inline; }
  `,
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class ElementProseComponent {
  readonly text = input("");
  readonly attachments = input<readonly ConversationAttachment[]>([]);
  readonly resolve = input<MarkdownAssetResolver>();
  readonly openLink = output<string>();
  readonly parts = computed<readonly ProsePart[]>(() => {
    const labels = new Map(
      this.attachments().flatMap((file) =>
        file.element && file.marker ? [[file.marker, file] as const] : [],
      ),
    );
    const parts: ProsePart[] = [];
    for (const part of splitArtefactReferences(this.text())) {
      if ('target' in part) {
        parts.push({ link: [{ kind: 'link', artefact: true, external: false, target: part.target, children: [{ kind: 'text', text: part.label }] }] });
        continue;
      }
      if (!labels.size) { parts.push(part); continue; }
      let run = "";
      for (const char of part.text) {
        const marker = (BROWSER_ELEMENT_MARKERS as readonly string[]).indexOf(char) + 1;
        const file = labels.get(marker);
        if (file === undefined) { run += char; continue; }
        if (run) parts.push({ text: run });
        run = "";
        parts.push({ file });
      }
      if (run) parts.push({ text: run });
    }
    return parts;
  });
}
