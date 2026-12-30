import { computed, DestroyRef, inject, Injectable, signal } from '@angular/core';
import type { BackendResult, TaskTerminal, TaskTerminalCreate, TaskTerminalList, TaskTerminalOperation, TaskTerminalTarget } from '@elevenex/shared';
import { BackendClientService, ELEVENEX_BRIDGE } from '../backend/backend-client.service';
import { sameBackendData } from '../backend/same-backend-data';

export interface TerminalSelection {
  readonly scopeId: string;
  readonly taskId: number;
}
interface Remembered { readonly list: TaskTerminalList; readonly active: number | null }
/** Tasks whose tabs are there at once when somebody comes back to them. */
const REMEMBERED = 4;
const UNSURE = 'Nobody knows whether this was done. Look at the terminals before you try again.';

/**
 * The terminals of the selected task. They belong to the engine and are read
 * when the task is shown and whenever the engine says that they changed. What
 * they print never comes here.
 */
@Injectable()
export class TaskTerminalStore {
  private readonly bridge = inject(ELEVENEX_BRIDGE);
  private readonly backend = inject(BackendClientService);
  readonly selection = signal<TerminalSelection | null>(null);
  readonly snapshot = signal<TaskTerminalList | null>(null, { equal: sameBackendData });
  readonly active = signal<number | null>(null);
  readonly error = signal('');
  /** Something is being opened or changed. */
  readonly busy = signal(false);
  readonly loading = signal(false);
  readonly current = computed(() => this.snapshot()?.terminals.find(row => row.id === this.active()) ?? null);
  readonly connected = computed(() => !!this.selection() && this.backend.state().scope?.id === this.selection()?.scopeId);

  private readonly remembered = new Map<number, Remembered>();
  /** Being closed: gone for the person, although the program may take a while to end. */
  private readonly closing = new Set<number>();
  /** Counts selections. An answer for an earlier one is dropped. */
  private epoch = 0;
  private reading?: Promise<boolean>;
  private outdated = false;
  private readError = false;

  constructor() { inject(DestroyRef).onDestroy(() => { this.epoch++; }); }

  /** Another machine: task numbers mean something else there. */
  reset(): void {
    this.select(null);
    this.remembered.clear();
    this.closing.clear();
  }

  select(selection: TerminalSelection | null): void {
    const previous = this.selection(), list = this.snapshot();
    if (previous?.scopeId === selection?.scopeId && previous?.taskId === selection?.taskId) return;
    if (previous && list) {
      this.remembered.delete(previous.taskId);
      this.remembered.set(previous.taskId, { list, active: this.active() });
      if (this.remembered.size > REMEMBERED) this.remembered.delete(this.remembered.keys().next().value!);
    }
    this.epoch++;
    this.reading = undefined;
    const known = selection ? this.remembered.get(selection.taskId) : undefined;
    this.selection.set(selection);
    this.snapshot.set(known?.list ?? null);
    this.active.set(known?.active ?? null);
    this.busy.set(false);
    this.loading.set(false);
    this.error.set('');
    this.readError = false;
  }

  /** Resolves when the list is at least as new as this call. False if it could not be read. */
  refresh(): Promise<boolean> {
    this.outdated = true;
    const { epoch } = this;
    return this.reading ??= this.read(epoch).finally(() => { if (epoch === this.epoch) this.reading = undefined; });
  }

  private async read(epoch: number): Promise<boolean> {
    // Whoever asks in the same moment is answered together.
    await Promise.resolve();
    let done = false;
    while (this.outdated && epoch === this.epoch) {
      this.outdated = false;
      const target = this.selection();
      if (!target || !this.connected()) return false;
      this.loading.set(!this.snapshot());
      const reply = await this.attempt(() => this.bridge.taskTerminalList(target.scopeId, target.taskId), 'The terminals could not be read. Reconnect to try again.');
      if (epoch !== this.epoch) return false;
      this.loading.set(false);
      done = reply.ok;
      if (reply.ok) {
        if (this.readError) this.error.set('');
        this.readError = false;
        this.show(reply.value);
      } else {
        this.error.set(reply.error.message);
        this.readError = true;
      }
    }
    return done;
  }

  private show(list: TaskTerminalList): void {
    const terminals = list.terminals.filter(row => !this.closing.has(row.id));
    this.snapshot.set({ ...list, terminals });
    if (!terminals.some(row => row.id === this.active())) this.active.set(terminals[0]?.id ?? null);
  }

  /** The view of a terminal knows first how it is. */
  accept(row: TaskTerminal): void {
    if (this.selection()?.taskId !== row.taskId) return;
    this.snapshot.update(list => list && { ...list, terminals: list.terminals.map(old => old.id === row.id ? row : old) });
  }

  async create(input: Omit<TaskTerminalCreate, 'taskId'>): Promise<boolean> {
    const target = this.selection(), { epoch } = this;
    if (!target || !this.connected() || this.busy()) return false;
    const reply = await this.change(() => this.bridge.taskTerminalCreate(target.scopeId, { taskId: target.taskId, ...input }));
    if (epoch !== this.epoch || !reply?.ok) return false;
    const list = this.snapshot();
    if (list && !list.terminals.some(row => row.id === reply.value.id)) this.snapshot.set({ ...list, terminals: [...list.terminals, reply.value] });
    this.active.set(reply.value.id);
    if (!list) await this.refresh();
    return true;
  }

  async act(row: TaskTerminal, operation: TaskTerminalOperation): Promise<boolean> {
    const target = this.selection();
    if (!target || !this.connected() || this.busy()) return false;
    const { taskId, id: terminalId, generation } = row;
    const reply = await this.change(() => this.bridge.taskTerminalAction(target.scopeId, { taskId, terminalId, generation, ...operation }));
    if (reply) await this.refresh();
    return reply?.ok === true;
  }

  /** The tab goes at once and its neighbour takes over. */
  async close(id: number): Promise<void> {
    const target = this.selection(), list = this.snapshot(), { epoch } = this;
    const index = list?.terminals.findIndex(row => row.id === id) ?? -1;
    if (!target || !list || index < 0 || !this.connected() || this.closing.has(id)) return;
    this.closing.add(id);
    const terminals = list.terminals.filter(row => row.id !== id);
    this.snapshot.set({ ...list, terminals });
    if (this.active() === id) this.active.set(terminals[Math.min(index, terminals.length - 1)]?.id ?? null);
    this.error.set('');
    const input: TaskTerminalTarget = { taskId: target.taskId, terminalId: id };
    const reply = await this.attempt(() => this.bridge.taskTerminalClose(target.scopeId, input), UNSURE);
    this.closing.delete(id);
    // One that did not close is there again.
    if (epoch !== this.epoch) return;
    await this.refresh();
    if (!reply.ok && epoch === this.epoch) this.error.set(reply.error.code === 'outcome-unknown' ? UNSURE : reply.error.message);
  }

  /** One change at a time. Undefined if another task is shown by now. */
  private async change<T>(work: () => Promise<BackendResult<T>>): Promise<BackendResult<T> | undefined> {
    const { epoch } = this;
    this.busy.set(true);
    this.error.set('');
    const reply = await this.attempt(work, UNSURE);
    if (epoch !== this.epoch) return undefined;
    this.busy.set(false);
    if (!reply.ok) {
      this.error.set(reply.error.code === 'outcome-unknown' ? UNSURE : reply.error.message);
      this.readError = false;
      void this.refresh();
    }
    return reply;
  }

  private async attempt<T>(work: () => Promise<BackendResult<T>>, otherwise: string): Promise<BackendResult<T>> {
    try { return await work(); }
    catch { return { ok: false, error: { code: 'transport', message: otherwise } }; }
  }
}
