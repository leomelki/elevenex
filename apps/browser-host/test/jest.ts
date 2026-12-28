/** The little of Jest that these tests use, on Node's own runner. */
import { afterAll as after, afterEach, beforeAll as before, beforeEach, describe, it as nodeIt, mock } from './runner.js';
import { expect as base } from 'patchright/test';
import { isDeepStrictEqual } from 'node:util';

type Args = any[];
export interface Mock { (...args: Args): any; mock: { calls: Args[]; results: unknown[] };
  mockReturnValue(value: unknown): Mock; mockReturnValueOnce(value: unknown): Mock; mockResolvedValue(value?: unknown): Mock; mockResolvedValueOnce(value: unknown): Mock;
  mockRejectedValue(value: unknown): Mock; mockRejectedValueOnce(value: unknown): Mock; mockImplementation(work: (...args: any) => any): Mock; mockImplementationOnce(work: (...args: any) => any): Mock; mockClear(): Mock; mockReset(): Mock; mockRestore(): void; getMockImplementation(): ((...args: Args) => any) | undefined }

function fn<_Result = unknown, _Arguments = unknown>(work?: (...args: any[]) => unknown): Mock {
  let usual = work;
  const once: ((...args: Args) => unknown)[] = [];
  const self = function (this: unknown, ...args: Args) {
    self.mock.calls.push(args);
    const result = (once.shift() ?? usual)?.apply(this, args);
    self.mock.results.push(result);
    return result;
  } as unknown as Mock;
  self.mock = { calls: [], results: [] };
  self.mockImplementation = next => { usual = next; return self; };
  self.mockImplementationOnce = next => { once.push(next); return self; };
  self.mockReturnValue = value => self.mockImplementation(() => value);
  self.mockReturnValueOnce = value => self.mockImplementationOnce(() => value);
  self.mockResolvedValue = value => self.mockImplementation(() => Promise.resolve(value));
  self.mockResolvedValueOnce = value => self.mockImplementationOnce(() => Promise.resolve(value));
  self.mockRejectedValue = value => self.mockImplementation(() => Promise.reject(value));
  self.mockRejectedValueOnce = value => self.mockImplementationOnce(() => Promise.reject(value));
  self.mockClear = () => { self.mock.calls.length = 0; self.mock.results.length = 0; return self; };
  self.mockReset = () => { usual = undefined; once.length = 0; return self.mockClear(); };
  self.getMockImplementation = () => usual;
  self.mockRestore = () => undefined;
  return self;
}

const restores: (() => void)[] = [];
export const jest = {
  fn,
  spyOn(owner: any, name: string): Mock {
    const original = owner[name] as (...args: any[]) => unknown, spy = fn(function (this: unknown, ...args: Args) { return original.apply(this, args); });
    owner[name] = spy;
    const restore = () => { owner[name] = original; };
    spy.mockRestore = restore; restores.push(restore);
    return spy;
  },
  restoreAllMocks() { for (const restore of restores.splice(0)) restore(); },
  setTimeout(_limit: number) { /* The runner has one for all. */ },
  useFakeTimers(options?: { now?: number }) { mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: options?.now ?? Date.now() }); return jest; },
  useRealTimers() { mock.timers.reset(); return jest; },
  setSystemTime(now: number) { mock.timers.setTime(now); },
  advanceTimersByTime(milliseconds: number) { mock.timers.tick(milliseconds); },
  async advanceTimersByTimeAsync(milliseconds: number) {
    for (let index = 0; index < 20; index++) await Promise.resolve();
    // In steps, so that a timer set by another one is reached as well.
    for (let left = milliseconds; left > 0;) { const step = Math.min(left, 10); mock.timers.tick(step); left -= step; for (let index = 0; index < 20; index++) await Promise.resolve(); }
    if (!milliseconds) mock.timers.tick(0);
    for (let index = 0; index < 20; index++) await Promise.resolve();
  },
  async runOnlyPendingTimersAsync() { mock.timers.runAll(); for (let index = 0; index < 20; index++) await Promise.resolve(); },
};

const matches = (wanted: unknown, given: unknown): boolean => {
  if (isDeepStrictEqual(wanted, given)) return true;
  try { base(given).toEqual(wanted); return true; } catch { return false; }
};
const said = (mocked: Mock) => () => ('was called with ' + mocked.mock.calls.map(call => { try { return JSON.stringify(call); } catch { return '[…]'; } }).join('\n')).slice(0, 600);
const fits = (call: Args | undefined, wanted: Args) => !!call && call.length === wanted.length && wanted.every((value, index) => matches(value, call[index]));
export const expect: any = base.extend({
  toHaveBeenCalled: (mocked: Mock) => ({ pass: mocked.mock.calls.length > 0, message: said(mocked) }),
  toHaveBeenCalledTimes: (mocked: Mock, times: number) => ({ pass: mocked.mock.calls.length === times, message: said(mocked) }),
  toHaveBeenCalledWith: (mocked: Mock, ...wanted: Args) => ({ pass: mocked.mock.calls.some(call => fits(call, wanted)), message: said(mocked) }),
  toHaveBeenLastCalledWith: (mocked: Mock, ...wanted: Args) => ({ pass: fits(mocked.mock.calls.at(-1), wanted), message: said(mocked) }),
  toHaveBeenNthCalledWith: (mocked: Mock, nth: number, ...wanted: Args) => ({ pass: fits(mocked.mock.calls[nth - 1], wanted), message: said(mocked) }),
} as never);

type Body = (...args: any[]) => unknown;
export const it = Object.assign((name: string, body: Body, _limit?: number) => { nodeIt(name, async () => { await body(); }); }, {
  each: (cases: readonly unknown[]) => (name: string, body: Body, _limit?: number) => {
    for (const one of cases) nodeIt(name.replace(/%[sdij]|\$\w+/, String(Array.isArray(one) ? one[0] : one)), async () => { await (Array.isArray(one) ? body(...one) : body(one)); });
  },
});
export const test = it;
export { describe, beforeEach, afterEach, after as afterAll, before as beforeAll };
