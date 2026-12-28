import {
  ChangeDetectionStrategy,
  Component,
  computed,
  input,
  output,
} from "@angular/core";
import { ButtonComponent, IconComponent } from "../../ui";
import type { ChangedFile } from "../conversation.models";
import { FileChipComponent } from "./file-chip.component";

/**
 * What a finished turn changed: one quiet card with the file count, line
 * totals and the next action, then the first `max` files as aligned rows.
 * Overflow opens the review, which owns the complete list.
 */
@Component({
  selector: "ex-outcome-bar",
  imports: [ButtonComponent, IconComponent, FileChipComponent],
  templateUrl: "./outcome-bar.component.html",
  styleUrl: "./outcome-bar.component.css",
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class OutcomeBarComponent {
  readonly files = input<readonly ChangedFile[]>([]);
  readonly filesTotal = input<number>();
  /** Line totals for the full list when `files` is a bounded window. */
  readonly diff = input<{ readonly add: number; readonly del: number }>();
  /** Why the list is not all there is, or not only from this turn. */
  readonly note = input<string>();
  readonly max = input(3);
  readonly action = input("Review");
  readonly actionIcon = input("changes");
  readonly openFile = output<string>();
  readonly review = output<void>();
  readonly visible = computed(() =>
    this.files().slice(0, Math.max(0, this.max())),
  );
  protected readonly total = computed(() =>
    Math.max(this.filesTotal() ?? 0, this.files().length),
  );
  readonly remaining = computed(() => this.total() - this.visible().length);
  protected readonly title = computed(() =>
    !this.total() ? "Changes not known" : this.total() + (this.total() === 1 ? " file changed" : " files changed"),
  );
  /** Partial windows only show totals the owner supplied, never a partial sum. */
  protected readonly totals = computed(() => {
    const supplied = this.diff();
    if (supplied) return supplied;
    if (this.total() > this.files().length) return undefined;
    return this.files().reduce(
      (sum, file) => ({ add: sum.add + (file.add ?? 0), del: sum.del + (file.del ?? 0) }),
      { add: 0, del: 0 },
    );
  });
}
