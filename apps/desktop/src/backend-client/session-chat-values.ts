import { BackendRequestError } from "./transport";
export const invalid = () =>
  new BackendRequestError({
    code: "invalid-response",
    message: "The machine returned incompatible conversation data.",
  });
export function chatObject(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    throw invalid();
  return value as Record<string, unknown>;
}
export function parseChatTextSource(value: unknown) {
  const raw = chatObject(value), revision = raw['revision'], total = raw['total'];
  if (typeof revision !== 'string' || !/^[a-f0-9]{64}$/.test(revision) ||
      typeof total !== 'number' || !Number.isSafeInteger(total) || total < 1) throw invalid();
  return { revision, total };
}
export function chatText(value: unknown, max = 1000): string {
  if (typeof value !== "string" || value.length > max) throw invalid();
  return value;
}
