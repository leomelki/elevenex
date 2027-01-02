import type { ElevenexBridge, EnvironmentSelection, SessionChatPreset, StartWriting } from '@elevenex/shared';

/** What the first frame can show before the machine answers. */
export interface StartGlimpse {
  /** This machine had goals, so its Desk is what opens. */
  readonly goals: boolean;
  readonly presets: readonly SessionChatPreset[];
  readonly defaultPreset: string | null;
}

const text = (value: unknown, most: number): value is string => typeof value === 'string' && value.length <= most;
function preset(value: unknown): readonly SessionChatPreset[] {
  if (!value || typeof value !== 'object') return [];
  const { id, name, provider, providerLabel, model, modelLabel, reasoning, fast } = value as Record<string, unknown>;
  const words = (item: unknown) => item === null || text(item, 1000);
  return text(id, 200) && text(name, 200) && text(provider, 200) && text(providerLabel, 200) && text(modelLabel, 1000) && words(model) && words(reasoning)
    ? [{ id, name, provider, providerLabel, modelLabel, model: model as string | null, reasoning: reasoning as string | null, fast: fast === true }] : [];
}

/** What is written for new work on one machine. The main process keeps it, so that it outlives the window, and gives it
 * to one window at a time. What the next first frame shows stays in this browser, and losing that costs nothing else. */
export class StartMemory {
  private readonly selection: EnvironmentSelection;
  private identity: string | null = null;
  private saved = '';
  constructor(private readonly machine: string, private readonly bridge: Pick<ElevenexBridge, 'startWritingRead' | 'startWritingSave'> | null) {
    this.selection = machine === 'local' ? { kind: 'local' } : { kind: 'remote', hostId: machine };
  }

  glimpse(): StartGlimpse {
    const row = this.look();
    const presets = Array.isArray(row?.['presets']) ? row['presets'].slice(0, 24).flatMap(preset) : [];
    return { goals: row?.['goals'] === true, presets, defaultPreset: text(row?.['defaultPreset'], 200) ? row['defaultPreset'] : null };
  }
  remember(patch: Partial<StartGlimpse>): void {
    try { globalThis.localStorage?.setItem(this.key, JSON.stringify({ ...this.glimpse(), ...patch })); } catch { /* A full or blocked storage only costs the next first frame. */ }
  }
  private look(): Record<string, unknown> | null {
    try {
      const value: unknown = JSON.parse(globalThis.localStorage?.getItem(this.key) ?? 'null');
      return value && typeof value === 'object' ? value as Record<string, unknown> : null;
    } catch { return null; }
  }
  private get key(): string { return 'elevenex.start.look.v1:' + this.machine; }

  /** What waits on this machine and is in no other window. Without a main process, as in a preview, nothing does. */
  async open(): Promise<StartWriting | null> {
    if (typeof this.bridge?.startWritingRead !== 'function') return null;
    const { identity, ...writing } = await this.bridge.startWritingRead(this.selection);
    this.identity = identity; this.saved = JSON.stringify(writing);
    return writing;
  }
  /** Leaves this window at once. Answers when it is on the disk, or that it could not be kept. */
  async keep(writing: StartWriting): Promise<boolean> {
    if (this.identity === null) return typeof this.bridge?.startWritingSave !== 'function';
    const next = JSON.stringify(writing);
    if (next === this.saved) return this.last;
    this.saved = next;
    return this.last = this.bridge!.startWritingSave(this.selection, this.identity, writing).then(() => true, () => {
      // The same again is another try.
      if (this.saved === next) this.saved = '';
      return false;
    });
  }
  private last = Promise.resolve(true);
}
