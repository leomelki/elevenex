import { OverlayContainer } from '@angular/cdk/overlay';
import { TestBed } from '@angular/core/testing';
import type { TaskTerminal } from '@elevenex/shared';
import { ELEVENEX_BRIDGE } from '../backend/backend-client.service';
import { ProjectLintComponent } from './project-lint.component';

it('discovers project lint on demand and shows the exit code and plain-text output only after Run lint', async () => {
  vi.stubGlobal('matchMedia', () => ({ matches: true, addEventListener: vi.fn(), removeEventListener: vi.fn(), addListener: vi.fn(), removeListener: vi.fn() }));
  const run: TaskTerminal = { id: 8, taskId: 7, title: 'lint', cwd: '/task', branch: 'main', generation: 'run',
    sequence: 0, alive: true, status: 'running', command: 'pnpm run lint', exitCode: null, port: null, canRerun: false };
  const fixtureBridge = {
    taskTerminalList: vi.fn(async () => ({ ok: true, value: { taskId: 7, scripts: [
      { id: 'lint', name: 'lint', cmd: 'pnpm run lint' }, { id: 'lint:fix', name: 'lint:fix', cmd: 'pnpm run lint:fix' },
    ], terminals: [], limit: 16 } })),
    taskTerminalCreate: vi.fn(async () => ({ ok: true, value: run })),
    taskTerminalRead: vi.fn(async () => ({ ok: true, value: { terminal: { ...run, alive: false, status: 'failed', exitCode: 2 },
      from: 0, next: 1, generation: 'run', more: false, gap: false, data: 'src/test.ts:3  <script>plain</script>\r\n' } })),
  };
  TestBed.configureTestingModule({ providers: [{ provide: ELEVENEX_BRIDGE, useValue: fixtureBridge }] });
  try {
    const fixture = TestBed.createComponent(ProjectLintComponent);
    fixture.componentRef.setInput('target', { scopeId: 'scope', taskId: 7 });
    fixture.detectChanges();
    expect(fixtureBridge.taskTerminalList).not.toHaveBeenCalled();
    const host: HTMLElement = fixture.nativeElement;
    host.querySelector('button')!.click();
    const overlay = TestBed.inject(OverlayContainer).getContainerElement();
    await vi.waitFor(() => { fixture.detectChanges(); expect(overlay.querySelector('.launch button[exButton]')).toBeTruthy(); });
    expect(fixtureBridge.taskTerminalCreate).not.toHaveBeenCalled();
    overlay.querySelector<HTMLButtonElement>('.launch button[exButton]')!.click();
    await vi.waitFor(() => { fixture.detectChanges(); expect(overlay.querySelector('pre')?.textContent).toContain('<script>plain</script>'); });
    expect(overlay.querySelector('script')).toBeNull();
    expect(overlay.querySelector('[role=status]')?.textContent).toContain('exit 2');
    expect(fixtureBridge.taskTerminalCreate).toHaveBeenCalledExactlyOnceWith('scope', { taskId: 7, scriptId: 'lint' });
    expect(fixtureBridge.taskTerminalRead).toHaveBeenCalledTimes(1);
    fixture.destroy();
  } finally { TestBed.resetTestingModule(); vi.unstubAllGlobals(); }
});
