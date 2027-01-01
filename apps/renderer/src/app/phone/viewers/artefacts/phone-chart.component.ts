import { ChangeDetectionStrategy, Component, computed, input, output } from '@angular/core';
import type { TaskArtefactChart } from '@elevenex/shared';
import { chartPointPart, readChartPart } from '../../../artefacts';
import { IconComponent } from '../../../ui';

const colors = ['--accent', '--review', '--diff-add', '--code-keyword', '--code-string', '--code-function'];
const number = new Intl.NumberFormat(undefined, { maximumSignificantDigits: 8 });

/** A single touch target across the plot, with full-size steps and one row per series on a phone. */
@Component({
  selector: 'ex-phone-chart',
  imports: [IconComponent],
  templateUrl: './phone-chart.component.html',
  styleUrl: './phone-chart.component.css',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class PhoneChartComponent {
  readonly chart = input.required<TaskArtefactChart>();
  readonly part = input<string | null>(null);
  readonly selected = output<string>();
  protected readonly active = computed(() => {
    const current = readChartPart(this.part()), chart = this.chart();
    return {
      series: current && chart.series[current.series] ? current.series : 0,
      index: current?.label != null && current.label < chart.labels.length ? current.label : 0,
    };
  });
  protected readonly plot = computed(() => {
    const chart = this.chart(), values = chart.series.flatMap(series => series.values);
    const low = Math.min(0, ...values), high = Math.max(0, ...values);
    const span = high - low || 1, step = 288 / chart.labels.length, slot = step * .8 / chart.series.length;
    const y = (value: number) => 144 - (value - low) / span * 136;
    const x = (n: number) => 6 + step * (n + .5);
    const rows = chart.series.map((series, i) => {
      const points = series.values.map((value, j) => ({
        x: x(j), y: y(value), left: x(j) - step * .4 + i * slot, top: Math.min(y(value), y(0)),
        height: Math.abs(y(value) - y(0)),
      }));
      return {
        label: series.label, values: series.values, points, color: 'var(' + colors[i] + ')',
        path: points.map(point => point.x + ',' + point.y).join(' '),
      };
    });
    return { rows, low, high, width: slot * .9, step, zero: y(0), x };
  });

  protected value(value: number | undefined): string {
    return value === undefined ? '—' : number.format(value) + (this.chart().unit ? ' ' + this.chart().unit : '');
  }

  protected select(index: number, series = this.active().series): void {
    this.selected.emit(chartPointPart(series, Math.max(0, Math.min(this.chart().labels.length - 1, index))));
  }

  protected choose(event: MouseEvent, plot: HTMLElement): void {
    if (!event.detail) { this.select((this.active().index + 1) % this.chart().labels.length); return; }
    const box = plot.getBoundingClientRect();
    const x = (event.clientX - box.left) * 300 / box.width;
    this.select(Math.floor((x - 6) / this.plot().step));
  }
}
