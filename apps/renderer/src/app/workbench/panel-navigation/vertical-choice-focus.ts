/** Move focus within one toolbar. Enter or Space commits the focused choice. */
export function focusVerticalChoice(event: KeyboardEvent): void {
  if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || event.defaultPrevented) return;
  if (!['ArrowUp', 'ArrowDown', 'Home', 'End'].includes(event.key)) return;
  const toolbar = event.currentTarget instanceof HTMLElement ? event.currentTarget.closest('[role="toolbar"]') : null;
  const target = event.target;
  if (!(toolbar instanceof HTMLElement) || !(target instanceof HTMLElement)) return;
  const buttons = Array.from(toolbar.querySelectorAll<HTMLButtonElement>('button:not(:disabled)'));
  const current = buttons.findIndex(button => button.contains(target));
  if (current < 0) return;
  let next: number;
  switch (event.key) {
    case 'Home': next = 0; break;
    case 'End': next = buttons.length - 1; break;
    case 'ArrowUp': next = (current + buttons.length - 1) % buttons.length; break;
    default: next = (current + 1) % buttons.length;
  }
  event.preventDefault();
  event.stopPropagation();
  buttons[next]?.focus();
}
