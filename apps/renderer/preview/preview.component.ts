import { ChangeDetectionStrategy, Component, inject } from "@angular/core";
import { RouterLink, RouterLinkActive, RouterOutlet } from "@angular/router";
import { FocusNavigationService } from "../src/app/shell/focus-navigation.service";
import { TypingGuardService } from "../src/app/shell/typing-guard.service";
import { ThemeService } from "../src/app/shell/theme.service";

@Component({
  selector: "ex-root",
  imports: [RouterLink, RouterLinkActive, RouterOutlet],
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: "./preview.component.html",
  styleUrl: "./preview.component.css",
})
export class PreviewComponent {
  protected readonly theme = inject(ThemeService);
  private readonly focusNavigation = inject(FocusNavigationService);
  private readonly typingGuard = inject(TypingGuardService);
}
