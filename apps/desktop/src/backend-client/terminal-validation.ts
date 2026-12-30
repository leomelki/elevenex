export function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("Invalid terminal object");
  return value as Record<string, unknown>;
}
export function text(value: unknown, max: number): string {
  if (typeof value !== "string" || value.length > max)
    throw new Error("Invalid terminal text");
  return value;
}
export function integer(
  value: unknown,
  min = 0,
  max = Number.MAX_SAFE_INTEGER,
): number {
  if (
    typeof value !== "number" ||
    !Number.isSafeInteger(value) ||
    value < min ||
    value > max
  )
    throw new Error("Invalid terminal number");
  return value;
}
export function generation(value: unknown): string {
  const id = text(value, 36);
  if (!/^[a-f\d-]{36}$/.test(id))
    throw new Error("Invalid terminal identity");
  return id;
}
export function keys(value: Record<string, unknown>, names: string[]): void {
  if (Object.keys(value).some((key) => !names.includes(key)))
    throw new Error("Unexpected terminal argument");
}
export function size(value: unknown): { cols: number; rows: number } {
  const size = object(value);
  keys(size, ['cols', 'rows']);
  return { cols: integer(size['cols'], 2, 500), rows: integer(size['rows'], 1, 300) };
}
export const terminalsPath = (task: number, terminal?: number): string =>
  `/api/desktop-workspace/tasks/${task}/terminals${terminal === undefined ? '' : '/' + terminal}`;
