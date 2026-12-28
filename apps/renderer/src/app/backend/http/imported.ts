import type { ImportedData } from '@elevenex/shared';
import { invalidResponse } from './transport';

const count = (value: unknown): value is number => Number.isSafeInteger(value) && Number(value) >= 0;
const text = (value: unknown, most: number): value is string => typeof value === 'string' && value.length <= most;

/** `Report` of the engine's `import` crate. Delete both together. */
export function readImported(value: unknown): ImportedData {
  if (!value || typeof value !== 'object') throw invalidResponse();
  const { from, at, failed, projects, openTasks, closedTasks, conversations, left } = value as Record<string, unknown>;
  if (!text(from, 4096) || !count(at) || !(failed === undefined || text(failed, 2048)) || !count(projects) ||
      !count(openTasks) || !count(closedTasks) || !count(conversations) || !Array.isArray(left) || left.length > 32)
    throw invalidResponse();
  return {
    from, at, ...(failed === undefined ? {} : { failed }), projects, openTasks, closedTasks, conversations,
    left: left.map((item: unknown) => {
      if (!item || typeof item !== 'object' || !('what' in item) || !('count' in item) || !text(item.what, 200) || !count(item.count))
        throw invalidResponse();
      return { what: item.what, count: item.count };
    }),
  };
}
