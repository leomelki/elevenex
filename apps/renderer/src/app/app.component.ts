import { ChangeDetectionStrategy, Component, inject } from "@angular/core";
import { RouterOutlet } from "@angular/router";
import { ThemeService } from "./shell/theme.service";
import { WindowVisibilityService } from "./shell/window-visibility.service";
@Component({
  selector: "ex-root",
  imports: [RouterOutlet],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { "[class.ex-window-hidden]": "visibility.nativeHidden()" },
  template: `<router-outlet />`,
})
export class AppComponent {
  private readonly theme = inject(ThemeService);
  protected readonly visibility = inject(WindowVisibilityService);
}
