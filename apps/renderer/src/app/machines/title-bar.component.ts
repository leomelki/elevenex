import { ChangeDetectionStrategy, Component } from '@angular/core';

/** The window's drag strip. Electron draws the native window controls over its
 * end, so the strip never gets shorter than them, including when zoomed out. */
@Component({
  selector: 'ex-title-bar',
  template: '<ng-content select="[titleAction]" /><div class="island"><ng-content /></div>',
  styles: `
    /* Size containment creates a stacking context; keep its panel above the workspace. */
    :host { display: block; position: relative; z-index: 10; container-type: inline-size; height: max(var(--title-bar-height, 34px), env(titlebar-area-height, 0px)); -webkit-app-region: drag; }
    .island { position: absolute; left: 50%; top: 0; display: flex; align-items: center; width: max-content; height: 100%; transform: translateX(-50%); -webkit-app-region: no-drag; }
  `,
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class TitleBarComponent {}
