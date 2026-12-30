import { onLinux } from './engine.js';
import type { BrowserHumanRequest } from '@elevenex/shared';
import { BrowserProfiles } from '../src/chrome/profiles.js';
import { TaskBrowser } from '../src/chrome/task-browser.js';

export const profiles = (data = process.env['ELEVENEX_DATA_ROOT']!) => new BrowserProfiles({ data, ownPorts: [], ...onLinux });

/** With what tests ask for directly and the engine by messages. */
export class TestTask extends TaskBrowser {
  constructor(task: number, pool: BrowserProfiles, authorize: (session: number) => Promise<void> = () => Promise.resolve()) {
    super(task, pool, authorize);
  }
  code(session: number, { code, timeoutMs, reset }: { kind?: string; api?: number; code: string; timeoutMs: number; reset?: boolean }, signal: AbortSignal) {
    return reset ? this.reset(session, signal) : this.run(session, code, timeoutMs, signal);
  }
  userRequest(id: string): BrowserHumanRequest {
    // With what a person picked but did not confirm yet.
    return (this as unknown as { interactions: { get(id: string): BrowserHumanRequest } }).interactions.get(id);
  }
}
