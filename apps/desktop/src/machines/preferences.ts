import { mkdir, open, rename, rm } from 'node:fs/promises';
import { dirname } from 'node:path';
import { randomUUID } from 'node:crypto';
import type { EnvironmentSelection, MachineAppearance } from '@elevenex/shared';
import { selection } from '../remote/validation';
import { editInput } from './validation';

const same = (one: EnvironmentSelection | null, other: EnvironmentSelection) =>
  one?.kind === other.kind && (one.kind === 'local' || other.kind === 'remote' && one.hostId === other.hostId);

/** Application-owned: a monotonic first-run flag, and the machine that was open last. A failed write can be retried. */
export class MachinePreferences {
  private opened = false;
  private last: EnvironmentSelection | null = null;
  private loadError = false;
  private appearance?: MachineAppearance;
  private writes = Promise.resolve();
  constructor(private readonly path: string) {}

  get hasOpenedMachine(): boolean { return this.opened; }
  get lastMachine(): EnvironmentSelection | null { return this.last; }
  get localAppearance(): MachineAppearance | undefined { return this.appearance; }
  get error(): string | null { return this.loadError ? 'Machine preferences could not be read. Your saved settings have been preserved.' : null; }
  flush(): Promise<void> { return this.writes; }

  async load(): Promise<void> {
    try {
      const file = await open(this.path, 'r');
      try {
        if ((await file.stat()).size > 4096) throw new Error('Preferences exceed their limit');
        const value: unknown = JSON.parse(await file.readFile('utf8'));
        if (!value || typeof value !== 'object' || !('version' in value) || value.version !== 1
          || !('hasOpenedMachine' in value) || typeof value.hasOpenedMachine !== 'boolean') throw new Error('Invalid preferences');
        this.opened = value.hasOpenedMachine;
        if ('localAppearance' in value) this.appearance = editInput(value.localAppearance, false);
        if ('lastMachine' in value && value.lastMachine) this.last = selection(value.lastMachine);
      } finally { await file.close(); }
    } catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) this.loadError = true;
    }
  }

  /** This machine was reached. */
  markOpened(machine: EnvironmentSelection): Promise<void> { return this.open(machine, true); }
  /** Somebody chose this machine. */
  use(machine: EnvironmentSelection): Promise<void> { return this.open(machine, false); }
  private open(machine: EnvironmentSelection, reached: boolean): Promise<void> {
    if (this.loadError) return Promise.reject(new Error(this.error ?? 'Preferences unavailable'));
    return this.enqueue(async () => {
      const opened = this.opened || reached;
      if (this.opened === opened && same(this.last, machine)) return;
      await this.write(opened, this.appearance, machine);
      this.opened = opened; this.last = machine;
    });
  }

  saveAppearance(appearance: MachineAppearance): Promise<void> {
    if (this.loadError) return Promise.reject(new Error(this.error ?? 'Preferences unavailable'));
    const validated = editInput(appearance, false);
    return this.enqueue(async () => { await this.write(this.opened, validated, this.last); this.appearance = validated; });
  }

  private enqueue(write: () => Promise<void>): Promise<void> {
    const job = this.writes.then(write);
    this.writes = job.catch(() => undefined);
    return job;
  }

  private async write(hasOpenedMachine: boolean, localAppearance: MachineAppearance | undefined, lastMachine: EnvironmentSelection | null): Promise<void> {
    const temporary = `${this.path}.${randomUUID()}.tmp`;
    try {
      await mkdir(dirname(this.path), { recursive: true, mode: 0o700 });
      const file = await open(temporary, 'wx', 0o600);
      try { await file.writeFile(JSON.stringify({ version: 1, hasOpenedMachine, localAppearance, ...(lastMachine ? { lastMachine } : {}) })); await file.sync(); }
      finally { await file.close(); }
      await rename(temporary, this.path);
    } finally { await rm(temporary, { force: true }).catch(() => undefined); }
  }
}
