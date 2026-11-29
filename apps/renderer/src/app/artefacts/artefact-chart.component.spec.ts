import { TestBed } from '@angular/core/testing';
import type { TaskArtefactChart } from '@elevenex/shared';
import { ArtefactChartComponent } from './artefact-chart.component';

const latency: TaskArtefactChart = {
  type: 'bar',
  labels: ['Mon', 'Tue', 'Wed'],
  series: [{ label: 'p95', values: [320, 412, 280] }, { label: 'p50', values: [120, 140, -10] }],
  unit: 'ms',
};

function render(chart = latency, part: string | null = null) {
  const fixture = TestBed.createComponent(ArtefactChartComponent);
  fixture.componentRef.setInput('chart', chart);
  fixture.componentRef.setInput('title', 'Latency');
  fixture.componentRef.setInput('part', part);
  fixture.detectChanges();
  return { fixture, root: fixture.nativeElement as HTMLElement };
}

describe('Artefact chart', () => {
  it('summarises the data and provides a full table', () => {
    const { root } = render();
    expect(root.querySelector('.summary')!.textContent).toContain('Bar chart of p95 and p50 across 3 points (Mon to Wed)');
    expect(root.querySelector('.summary')!.textContent).toContain('highest at Tue');
    const rows = [...root.querySelectorAll('tbody tr')].map(row => [...row.children].map(cell => cell.textContent!.trim()));
    expect(rows).toEqual([['Mon', '320 ms', '120 ms'], ['Tue', '412 ms', '140 ms'], ['Wed', '280 ms', '-10 ms']]);
    expect(root.querySelectorAll('.bar').length).toBe(6);
  });

  it('reads values with the keyboard and references a point', () => {
    const { fixture, root } = render();
    const parts = vi.fn();
    fixture.componentInstance.partSelected.subscribe(parts);
    const plot = root.querySelector<HTMLElement>('.plot')!;
    plot.dispatchEvent(new FocusEvent('focus'));
    plot.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight' }));
    plot.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown' }));
    fixture.detectChanges();
    expect(root.querySelector('.readout-label')!.textContent!.trim()).toBe('Tue');
    const focused = root.querySelector('.readout-row.focused')!;
    expect(focused.querySelector('.readout-name')!.textContent!.trim()).toBe('p50');
    expect(focused.querySelector('.readout-value')!.textContent!.trim()).toBe('140 ms');
    plot.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }));
    expect(parts).toHaveBeenCalledWith('point-1-1');
  });

  it('emphasises a selected series and clears it when chosen again', () => {
    const { fixture, root } = render(latency, 'series-0');
    const parts = vi.fn();
    fixture.componentInstance.partSelected.subscribe(parts);
    const groups = root.querySelectorAll('.series-marks');
    expect(groups[0]!.classList.contains('muted')).toBe(false);
    expect(groups[1]!.classList.contains('muted')).toBe(true);
    root.querySelector<HTMLButtonElement>('.series[data-part="series-0"]')!.click();
    expect(parts).toHaveBeenCalledWith(null);
  });

  it('pins a selected point in the readout and ignores parts outside the data', () => {
    const { fixture, root } = render({ ...latency, type: 'line' }, 'point-0-2');
    expect(root.querySelector('.readout')!.textContent).toContain('Wed');
    expect(root.querySelector('.active-mark')).not.toBeNull();
    fixture.componentRef.setInput('part', 'point-5-0');
    fixture.detectChanges();
    expect(root.querySelector('.active-mark')).toBeNull();
  });

  it('names a single series without a legend', () => {
    const { root } = render({ type: 'line', labels: ['Q1', 'Q2'], series: [{ label: 'Revenue', values: [4, 4] }] });
    expect(root.querySelector('.legend')).toBeNull();
    expect(root.querySelector('.summary')!.textContent).toContain('Line chart of Revenue');
  });
});
