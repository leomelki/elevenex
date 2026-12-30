import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import { webUrl } from './network.js';

const savedTabs = z.object({
  active: z.number().int().min(0).max(11),
  tabs: z.array(z.object({
    url: z.string().max(2048).refine(url => { try { webUrl(url); return true; } catch { return false; } }),
    width: z.enum(['full', 'phone']),
    by: z.enum(['you', 'agent']),
    agentSessionId: z.number().int().positive().safe().nullable(),
  })).max(12),
});
export type SavedTabs = z.infer<typeof savedTabs>;

/** The tabs of a task, beside its profile. They open again with the browser. */
export class TabsFile {
  private readonly path: string;
  private written?: string;
  private wanted?: string;
  private writing: Promise<void> = Promise.resolve();
  constructor(private readonly folder: string) {
    this.path = join(folder, 'tabs.json');
  }

  /** A file that cannot be read is like none: the tabs are lost, the browser is not. */
  async read(): Promise<SavedTabs | undefined> {
    const text = await readFile(this.path, 'utf8').catch(() => undefined);
    if (text === undefined) return undefined;
    this.written = text;
    try { return savedTabs.parse(JSON.parse(text)); } catch { return undefined; }
  }

  /** Resolves when the latest tabs are on disk, or cannot be. */
  save(tabs: SavedTabs): Promise<void> {
    const text = JSON.stringify(tabs);
    if (text === (this.wanted ?? this.written)) return this.writing;
    this.wanted = text;
    this.writing = this.writing.then(async () => {
      if (this.wanted !== text) return;
      const draft = this.path + '.new';
      try {
        await mkdir(this.folder, { recursive: true, mode: 0o700 });
        await writeFile(draft, text, { mode: 0o600 });
        await rename(draft, this.path);
        this.written = text;
      } catch {
        await rm(draft, { force: true }).catch(() => undefined);
        console.error('the tabs of a browser could not be saved');
      } finally {
        if (this.wanted === text) this.wanted = undefined;
      }
    });
    return this.writing;
  }
}
