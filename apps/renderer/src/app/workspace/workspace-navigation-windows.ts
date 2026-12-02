import { sameBackendData } from '../backend/same-backend-data';

/** Each visible task or parent has a bounded page. A backend revision may
 * change another task entirely. Keep equal windows out of sidebar rendering. */
export function sameNavigationWindows<T>(previous: ReadonlyMap<number, T>, next: ReadonlyMap<number, T>): boolean {
  if (previous === next) return true;
  if (previous.size !== next.size) return false;
  for (const [id, window] of previous) {
    if (!next.has(id) || !sameBackendData(window, next.get(id))) return false;
  }
  return true;
}
