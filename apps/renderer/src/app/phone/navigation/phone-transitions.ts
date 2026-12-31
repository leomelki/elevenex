import type { ViewTransitionInfo } from '@angular/router';

/** History within the phone already has interruptible page motion. A second
 * document snapshot briefly covers the stationary tab bar on popstate. */
export function phoneTransitions({ from, to, transition }: ViewTransitionInfo): void {
  if (!from.root.firstChild?.routeConfig?.data?.['phone'] && !to.root.firstChild?.routeConfig?.data?.['phone']) return;
  // Wait for the snapshot before skipping its animation. Skipping during
  // setup rejects ready, which Angular reports as a failed navigation.
  void transition.ready.then(() => transition.skipTransition(), () => undefined);
}
