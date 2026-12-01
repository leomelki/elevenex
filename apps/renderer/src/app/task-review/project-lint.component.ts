import { ChangeDetectionStrategy, Component, DestroyRef, computed, effect, inject, input, signal, untracked } from '@angular/core';
import type { CodeTarget, TaskTerminal, TaskTerminalScript } from '@elevenex/shared';
import { ELEVENEX_BRIDGE } from '../backend/backend-client.service';
import { parseTerminalOutput } from '../conversation';
import { ButtonComponent, DropdownComponent, IconComponent, ModalLayerComponent } from '../ui';

@Component({
  selector: 'ex-project-lint', imports: [ButtonComponent, DropdownComponent, IconComponent, ModalLayerComponent],
  templateUrl: './project-lint.component.html', styleUrl: './project-lint.component.css', changeDetection: ChangeDetectionStrategy.OnPush,
})
export class ProjectLintComponent {
  readonly target = input.required<CodeTarget>();
  readonly disabled = input(false);
  protected readonly open = signal(false);
  protected readonly scripts = signal<readonly TaskTerminalScript[]>([]);
  protected readonly options = computed(() => this.scripts().map(({ id, cmd }) => ({ id, label: cmd })));
  protected readonly choice = signal('');
  protected readonly loading = signal(false);
  protected readonly starting = signal(false);
  protected readonly terminal = signal<TaskTerminal | null>(null);
  protected readonly output = signal('');
  protected readonly reading = signal(false);
  protected readonly error = signal('');
  protected readonly uncertain = signal(false);
  protected readonly status = computed(() => {
    const run = this.terminal();
    if (this.starting()) return 'Starting lint…';
    if (!run) return '';
    if (run.alive) return 'Running…';
    if (run.exitCode === 0) return 'Passed';
    return run.exitCode === null ? 'Output unavailable' : 'Failed · exit ' + run.exitCode;
  });
  private readonly bridge = inject(ELEVENEX_BRIDGE);
  private readonly destroy = inject(DestroyRef);
  private runScript = '';
  private generation = 0;
  private readGeneration = 0;
  private discovery = 0;
  private cursor = 0;
  private raw = '';
  private timer?: ReturnType<typeof setTimeout>;
  private scope = '';

  constructor() {
    effect(() => {
      const target = this.target(), disabled = this.disabled();
      const scope = JSON.stringify([target.scopeId, target.taskId]);
      untracked(() => {
        if (scope !== this.scope || disabled) {
          this.scope = scope;
          this.generation++;
          this.dismiss();
          this.terminal.set(null);
          this.starting.set(false);
          this.uncertain.set(false);
          this.cursor = 0;
          this.raw = '';
          this.output.set('');
        }
      });
    });
    this.destroy.onDestroy(() => { this.generation++; this.discovery++; this.stopReading(); });
  }

  protected async inspect(): Promise<void> {
    if (this.disabled() || this.open()) return;
    this.open.set(true);
    this.loading.set(true);
    if (!this.uncertain()) this.error.set('');
    this.scripts.set([]);
    const generation = ++this.discovery, target = this.target();
    try {
      const result = await this.bridge.taskTerminalList(target.scopeId, target.taskId);
      if (generation !== this.discovery || !this.open()) return;
      if (!result.ok) { this.error.set(result.error.message); return; }
      const scripts = result.value.scripts.filter(script => script.id.split(':').includes('lint') && !script.id.split(':').includes('fix'));
      this.scripts.set(scripts);
      if (!scripts.some(script => script.id === this.choice())) this.choice.set((scripts.find(script => script.id === 'lint') ?? scripts[0])?.id ?? '');
      const previous = this.terminal();
      if (previous) {
        const run = result.value.terminals.find(row => row.id === previous.id);
        this.terminal.set(run ?? null);
        if (run) this.observe(run);
      }
    } catch { if (generation === this.discovery) this.error.set('Could not read the task’s lint scripts.'); }
    finally { if (generation === this.discovery) this.loading.set(false); }
  }

  protected async run(): Promise<void> {
    const target = this.target(), id = this.choice(), previous = this.terminal();
    if (!this.open() || this.disabled() || this.starting() || this.loading() || this.uncertain() || previous?.alive ||
        !this.scripts().some(script => script.id === id)) return;
    const generation = this.generation;
    this.stopReading();
    this.starting.set(true);
    this.error.set('');
    try {
      let run: TaskTerminal;
      if (previous?.canRerun && previous.generation && id === this.runScript) {
        const result = await this.bridge.taskTerminalAction(target.scopeId, { taskId: target.taskId, terminalId: previous.id,
          generation: previous.generation, type: 'rerun' });
        if (generation !== this.generation) return;
        if (!result.ok) { this.failure(result.error.message, result.error.code === 'outcome-unknown'); return; }
        run = { ...previous, generation: null, alive: true, exitCode: null };
      } else {
        const result = await this.bridge.taskTerminalCreate(target.scopeId, { taskId: target.taskId, scriptId: id });
        if (generation !== this.generation) return;
        if (!result.ok) { this.failure(result.error.message, result.error.code === 'outcome-unknown'); return; }
        run = result.value;
      }
      this.cursor = 0;
      this.raw = '';
      this.output.set('');
      this.runScript = id;
      this.terminal.set(run);
      if (this.open()) this.observe(run);
    } catch { if (generation === this.generation) this.failure('', true); }
    finally { if (generation === this.generation) this.starting.set(false); }
  }

  private failure(message: string, unknown: boolean): void {
    this.uncertain.set(unknown);
    this.error.set(unknown ? 'Lint may have started. Check the task’s Terminal before launching it again.' : message);
  }

  private observe(run: TaskTerminal): void {
    this.stopReading();
    const generation = this.readGeneration, target = this.target();
    this.reading.set(true);
    const read = async (version: string | null): Promise<void> => {
      try {
        const result = await this.bridge.taskTerminalRead(target.scopeId, { taskId: target.taskId,
          terminalId: run.id, generation: version, after: this.cursor });
        if (generation !== this.readGeneration) return;
        if (!result.ok) { this.error.set(result.error.message); this.reading.set(false); return; }
        const page = result.value;
        this.terminal.set(page.terminal);
        if (page.gap || page.data) {
          this.raw = ((page.gap ? '' : this.raw) + page.data).slice(-16000);
          this.output.set(parseTerminalOutput(this.raw).slice(-80).map(line => line.map(span => span.text).join('')).join('\n').trimEnd());
        }
        this.cursor = page.next;
        if (page.more || page.terminal.alive) this.timer = setTimeout(() => void read(page.generation), page.more ? 50 : 1000);
        else this.reading.set(false);
      } catch {
        if (generation === this.readGeneration) { this.error.set('Could not read lint output. Reopen Project lint to reconnect.'); this.reading.set(false); }
      }
    };
    void read(run.generation);
  }

  protected acknowledge(): void { this.uncertain.set(false); this.error.set(''); }
  protected dismiss(): void { this.discovery++; this.open.set(false); this.stopReading(); }
  private stopReading(): void { this.readGeneration++; clearTimeout(this.timer); this.reading.set(false); }
}
