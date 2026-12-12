import {
  ChangeDetectionStrategy,
  Component,
  computed,
  input,
  output,
} from "@angular/core";
import { IconComponent } from "../../ui";
import type { ChangedFile } from "../conversation.models";
import { changedFileLabel } from "./changed-file-label";

const statusWords = { M: "Modified", A: "Added", D: "Deleted" } as const;

/**
 * A changed file: name first, its leaf folders muted, then line counts.
 * `chip` sits inline among other metadata; `row` is one line of an aligned
 * list such as `OutcomeBar`, with the status letter in a fixed column.
 */
@Component({
  selector: "ex-file-chip",
  imports: [IconComponent],
  host: { "[attr.data-appearance]": "appearance()" },
  template: `<button
    type="button"
    [title]="file().path"
    [attr.aria-label]="accessibleName()"
    (click)="selected.emit(file().path)"
  >
    @if (appearance() === "row" && file().status; as status) {
      <span class="status" [attr.data-status]="status" aria-hidden="true">{{ status }}</span>
    } @else {
      <ex-icon class="status" [name]="file().status === 'A' ? 'plus' : 'file'" [size]="13" />
    }
    <span class="name">{{ name() }}</span>
    @if (folder()) {
      <span class="folder">{{ folder() }}</span>
    }
    @if (file().add || file().del) {
      <span class="counts">
        @if (file().add) {
          <span class="add">+{{ file().add }}</span>
        }
        @if (file().del) {
          <span class="del">−{{ file().del }}</span>
        }
      </span>
    }
  </button>`,
  styleUrl: "./file-chip.component.css",
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class FileChipComponent {
  readonly file = input.required<ChangedFile>();
  readonly appearance = input<"chip" | "row">("chip");
  readonly selected = output<string>();
  private readonly label = computed(() => changedFileLabel(this.file().path));
  readonly name = computed(() => this.label().name);
  readonly folder = computed(() => this.label().folder);
  protected readonly accessibleName = computed(() => {
    const { path, status, add, del } = this.file();
    const counts = [add ? add + " added" : "", del ? del + " removed" : ""].filter(Boolean).join(", ");
    return (status ? statusWords[status] + " " : "") + path + (counts ? ", " + counts : "");
  });
}
