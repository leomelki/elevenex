import {
  ChangeDetectionStrategy,
  Component,
  input,
  output,
} from "@angular/core";
import type { TaskTerminalAction, TaskTerminalAgent } from "@elevenex/shared";
import { ButtonComponent, IconComponent } from "../ui";

@Component({
  selector: "ex-agent-terminal-controls",
  imports: [ButtonComponent, IconComponent],
  templateUrl: "./agent-terminal-controls.component.html",
  styleUrl: "./agent-terminal-controls.component.css",
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class AgentTerminalControlsComponent {
  readonly agent = input.required<TaskTerminalAgent>();
  readonly machine = input.required<string>();
  readonly disabled = input(false);
  readonly action = output<TaskTerminalAction["type"]>();
  readonly dismiss = output<void>();
}
