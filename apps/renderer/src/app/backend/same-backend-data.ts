function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** Validated backend DTOs are acyclic plain records, arrays and scalars. Compare
 * their values without serializing image data, message text or tool output. */
export function sameBackendData(previous: unknown, next: unknown): boolean {
  if (previous === next) return true;
  if (Array.isArray(previous))
    return Array.isArray(next) && previous.length === next.length &&
      previous.every((item, index) => sameBackendData(item, next[index]));
  if (!isRecord(previous) || !isRecord(next)) return false;
  const keys = Object.keys(previous);
  return keys.length === Object.keys(next).length &&
    keys.every(key => Object.hasOwn(next, key) && sameBackendData(previous[key], next[key]));
}
