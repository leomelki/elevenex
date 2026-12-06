import { CdkMenuTrigger } from "@angular/cdk/menu";
import { ChangeDetectionStrategy, Component, computed, input, output } from "@angular/core";
import type { TaskTerminalAgent } from "@elevenex/shared";
import { DropdownItemComponent, DropdownMenuComponent, DropdownRadioComponent, IconComponent, TooltipDirective } from "../ui";

export type TerminalShareAction = "share-read" | "share-input" | "unshare";
export type TerminalShareMode = "read" | "input";

/**
 * Tab-strip entry point for granting the selected conversation access to a
 * private terminal. The owner performs the typed platform operation.
 */
@Component({
  selector: "ex-terminal-share-menu",
  imports: [CdkMenuTrigger, DropdownMenuComponent, DropdownItemComponent, DropdownRadioComponent, IconComponent, TooltipDirective],
  templateUrl: "./terminal-share-menu.component.html",
  styleUrl: "./terminal-share-menu.component.css",
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class TerminalShareMenuComponent {
  /** The terminal's current share handle, if any. */
  readonly agent = input<TaskTerminalAgent | undefined>(undefined);
  readonly sessionId = input.required<number>();
  readonly sessionTitle = input("");
  readonly disabled = input(false);
  readonly action = output<TerminalShareAction>();

  readonly shared = computed(() => this.agent()?.shared === true);
  /** Shared with a conversation other than the selected one. */
  readonly sharedElsewhere = computed(() => this.shared() && this.agent()?.sessionId !== this.sessionId());
  readonly mode = computed<TerminalShareMode | null>(() => {
    const agent = this.agent();
    if (!agent?.shared || this.sharedElsewhere()) return null;
    return agent.control === "agent" ? "input" : agent.control === "command" ? "read" : null;
  });
  readonly conversation = computed(() => this.sessionTitle().trim() || `Conversation #${this.sessionId()}`);
  readonly label = computed(() => {
    const agent = this.agent();
    if (!agent?.shared) return "Share with agent";
    const target = this.sharedElsewhere() ? `conversation #${agent.sessionId}` : "agent";
    return agent.control === "agent" ?`Agent can type · shared with ${target}` : `Shared with ${target}`;
  });

  choose(mode: TerminalShareMode): void {
    // Re-granting the current mode would replace the agent's handle for no change.
    if (mode === this.mode()) return;
    this.action.emit(mode === "input" ? "share-input" : "share-read");
  }
}
