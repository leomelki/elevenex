import { ChangeDetectionStrategy, Component, inject } from "@angular/core";
import { RouterOutlet } from "@angular/router";
import { FocusNavigationService } from "./shell/focus-navigation.service";
import { ThemeService } from "./shell/theme.service";
import { WindowVisibilityService } from "./shell/window-visibility.service";
@Component({
  selector: "ex-root",
  imports: [RouterOutlet],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `<router-outlet />`,
})
export class AppComponent {
  private readonly theme = inject(ThemeService);
  private readonly visibility = inject(WindowVisibilityService);
  private readonly focusNavigation = inject(FocusNavigationService);
}
