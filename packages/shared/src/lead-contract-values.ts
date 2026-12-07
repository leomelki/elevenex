/** Bounded JSON shapes used on both sides of the Leads transport. Parsers copy
 * known fields so newer engines can extend a response without leaking extra data. */
export type Reader<T> = (raw: unknown) => T;
export type Value<R extends Reader<unknown>> = ReturnType<R>;

function invalid(): never {
  throw new TypeError('Invalid Leads payload.');
}
export function string(max: number, min = 0): Reader<string> {
  return (raw) =>
    typeof raw === 'string' && raw.length <= max && raw.trim().length >= min
      ? raw
      : invalid();
}
export function integer(
  min: number,
  max = Number.MAX_SAFE_INTEGER,
): Reader<number> {
  return (raw) =>
    typeof raw === 'number' &&
    Number.isSafeInteger(raw) &&
    raw >= min &&
    raw <= max
      ? raw
      : invalid();
}
export const money: Reader<number> = (raw) =>
  typeof raw === 'number' && Number.isFinite(raw) && raw >= 0 && raw <= 1e9
    ? raw
    : invalid();
export const bool: Reader<boolean> = (raw) =>
  typeof raw === 'boolean' ? raw : invalid();
export function choice<const T extends readonly string[]>(
  ...values: T
): Reader<T[number]> {
  return (raw) =>
    typeof raw === 'string' && values.includes(raw) ? raw : invalid();
}
export function optional<T>(read: Reader<T>): Reader<T | undefined> {
  return (raw) => (raw === undefined ? undefined : read(raw));
}
export function nullable<T>(read: Reader<T>): Reader<T | null> {
  return (raw) => (raw === null ? null : read(raw));
}
export function list<T>(read: Reader<T>, max: number): Reader<readonly T[]> {
  return (raw) =>
    Array.isArray(raw) && raw.length <= max ? raw.map(read) : invalid();
}
type Shape = Record<string, Reader<unknown>>;
type Fields<S extends Shape> = {
  readonly [K in keyof S as undefined extends Value<S[K]> ? never : K]: Value<
    S[K]
  >;
} & {
  readonly [K in keyof S as undefined extends Value<S[K]>
    ? K
    : never]?: Exclude<Value<S[K]>, undefined>;
};
export function record<S extends Shape>(fields: S): Reader<Fields<S>> {
  return (raw) => {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return invalid();
    const result: Record<string, unknown> = {};
    for (const [key, read] of Object.entries(fields)) {
      const field = read(
        Object.hasOwn(raw, key) ? Reflect.get(raw, key) : undefined,
      );
      if (field !== undefined) result[key] = field;
    }
    // Every declared key has been read and only optional values were omitted.
    return result as Fields<S>;
  };
}
