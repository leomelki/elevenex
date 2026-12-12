import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  ElementRef,
  computed,
  inject,
  input,
  output,
  signal,
} from '@angular/core';
import type { TaskArtefactChart } from '@elevenex/shared';
import { chartPointPart, chartSeriesPart, readChartPart } from './artefact-model';

interface ChartPoint {
  readonly series: number;
  readonly label: number;
}

interface ChartTick {
  readonly y: number;
  readonly text: string;
  readonly zero: boolean;
}

interface ChartMark {
  readonly series: number;
  readonly label: number;
  readonly x: number;
  readonly y: number;
  /** Bar outline with rounded data ends; empty for line points. */
  readonly path: string;
}

interface ChartSeriesView {
  readonly index: number;
  readonly label: string;
  readonly color: string;
  readonly range: string;
  readonly line: string;
  readonly marks: readonly ChartMark[];
}

interface ChartGeometry {
  readonly width: number;
  readonly height: number;
  readonly left: number;
  readonly right: number;
  readonly top: number;
  readonly bottom: number;
  readonly band: number;
  readonly slot: number;
  readonly groupStart: number;
  readonly ticks: readonly ChartTick[];
  readonly labels: readonly { readonly x: number; readonly text: string }[];
  readonly series: readonly ChartSeriesView[];
  readonly y: (value: number) => number;
}

const plainNumber = new Intl.NumberFormat(undefined, { maximumFractionDigits: 2 });
const compactNumber = new Intl.NumberFormat(undefined, { notation: 'compact', maximumFractionDigits: 1 });

function niceStep(span: number, count: number): number {
  const raw = span / Math.max(1, count);
  const power = 10 ** Math.floor(Math.log10(raw));
  const scaled = raw / power;
  return (scaled <= 1 ? 1 : scaled <= 2 ? 2 : scaled <= 2.5 ? 2.5 : scaled <= 5 ? 5 : 10) * power;
}

function niceTicks(low: number, high: number): readonly number[] {
  const step = niceStep(high - low, 4);
  const start = Math.floor(low / step) * step;
  const end = Math.ceil(high / step) * step;
  const ticks: number[] = [];
  for (let value = start; value <= end + step / 2; value += step) ticks.push(Math.round(value / step) * step);
  return ticks;
}

function shorten(text: string, limit: number): string {
  return text.length > limit ? `${text.slice(0, limit - 1)}…` : text;
}

/** Bar with 4px rounded data ends, anchored square to its baseline. */
function barPath(x: number, width: number, base: number, end: number): string {
  const height = Math.abs(base - end);
  const radius = Math.min(4, width / 2, height);
  const up = end <= base;
  const tip = end;
  const inner = up ? tip + radius : tip - radius;
  return `M${x},${base}V${inner}Q${x},${tip} ${x + radius},${tip}H${x + width - radius}Q${x + width},${tip} ${x + width},${inner}V${base}Z`;
}

/**
 * Native, dependency-free bar/line chart. Owns only its hover, keyboard readout and
 * measured width; choosing a series or point emits a part for the owner to apply.
 */
@Component({
  selector: 'ex-artefact-chart',
  templateUrl: './artefact-chart.component.html',
  styleUrl: './artefact-chart.component.css',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class ArtefactChartComponent {
  readonly chart = input.required<TaskArtefactChart>();
  readonly title = input.required<string>();
  readonly zoom = input(1);
  /** The selected part, `series-<i>` or `point-<i>-<j>`. */
  readonly part = input<string | null>(null);
  readonly partSelected = output<string | null>();

  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef);
  private readonly available = signal(0);
  protected readonly hovered = signal<ChartPoint | null>(null);
  protected readonly cursor = signal<ChartPoint | null>(null);

  protected readonly selectedPart = computed(() => {
    const part = readChartPart(this.part());
    const chart = this.chart();
    if (!part || part.series >= chart.series.length) return null;
    return part.label !== null && part.label >= chart.labels.length ? null : part;
  });
  protected readonly emphasis = computed(() => this.selectedPart()?.series ?? null);
  protected readonly active = computed<ChartPoint | null>(() => {
    const selected = this.selectedPart();
    return this.hovered() ?? this.cursor() ??
      (selected && selected.label !== null ? { series: selected.series, label: selected.label } : null);
  });

  protected readonly unit = computed(() => this.chart().unit ?? '');
  protected readonly typeLabel = computed(() => this.chart().type === 'bar' ? 'Bar chart' : 'Line chart');

  protected readonly summary = computed(() => {
    const chart = this.chart();
    const names = chart.series.map(series => series.label);
    const labels = chart.labels;
    const span = labels.length > 1 ? ` (${labels[0]} to ${labels.at(-1)})` : '';
    const subject = names.length === 1 ? names[0] : names.length === 2 ? `${names[0]} and ${names[1]}` : `${names.length} series`;
    const facts = chart.series.slice(0, 3).map(series => {
      const values = series.values;
      const high = values.indexOf(Math.max(...values));
      return `${series.label} ranges ${this.value(Math.min(...values))} to ${this.value(Math.max(...values))}, highest at ${labels[high]}`;
    });
    const rest = chart.series.length > 3 ? `; ${chart.series.length - 3} more in the table` : '';
    return `${this.typeLabel()} of ${subject} across ${labels.length} ${labels.length === 1 ? 'point' : 'points'}${span}. ${facts.join('; ')}${rest}.`;
  });

  protected readonly geometry = computed<ChartGeometry>(() => {
    const chart = this.chart();
    const zoom = this.zoom();
    const available = Math.max(280, this.available() || 640);
    const width = Math.round(available * zoom);
    const height = Math.round(Math.min(360, Math.max(220, available * 0.5)) * Math.max(0.6, zoom));
    const values = chart.series.flatMap(series => series.values);
    let low = Math.min(...values);
    let high = Math.max(...values);
    if (chart.type === 'bar' || (low > 0 && low < high * 0.35)) low = Math.min(0, low);
    if (chart.type === 'bar') high = Math.max(0, high);
    if (low === high) {
      const pad = Math.abs(low) * 0.1 || 1;
      low -= pad;
      high += pad;
    }
    const tickValues = niceTicks(low, high);
    const min = tickValues[0]!;
    const max = tickValues.at(-1)!;
    const tickTexts = tickValues.map(value => compactNumber.format(value));
    const left = Math.max(...tickTexts.map(text => text.length)) * 7 + 14;
    const top = 12;
    const right = width - 12;
    const bottom = height - 26;
    const y = (value: number) => bottom - ((value - min) / (max - min)) * (bottom - top);
    const band = (right - left) / chart.labels.length;
    const group = band * (chart.series.length > 1 ? 0.78 : 0.62);
    const slot = group / chart.series.length;
    const groupStart = (band - group) / 2;
    const base = y(Math.min(Math.max(0, min), max));
    const every = Math.max(1, Math.ceil(chart.labels.length / Math.max(1, Math.floor((right - left) / 72))));
    const labelLimit = Math.max(4, Math.floor((band * every) / 7));
    const series = chart.series.map((row, index): ChartSeriesView => {
      const marks = row.values.map((value, label): ChartMark => {
        if (chart.type === 'line') return { series: index, label, x: left + band * (label + 0.5), y: y(value), path: '' };
        // A 2px surface gap separates adjacent bars in a group.
        const x = left + band * label + groupStart + slot * index + 1;
        const barWidth = Math.max(1, slot - 2);
        return { series: index, label, x: x + barWidth / 2, y: y(value), path: barPath(x, barWidth, base, y(value)) };
      });
      return {
        index,
        label: row.label,
        color: `var(--chart-series-${index + 1})`,
        range: `${this.value(Math.min(...row.values))} – ${this.value(Math.max(...row.values))}`,
        line: marks.map((mark, at) => `${at ? 'L' : 'M'}${mark.x.toFixed(1)},${mark.y.toFixed(1)}`).join(''),
        marks,
      };
    });
    return {
      width,
      height,
      left,
      right,
      top,
      bottom,
      band,
      slot,
      groupStart,
      y,
      ticks: tickValues.map((value, index) => ({ y: y(value), text: tickTexts[index]!, zero: value === 0 })),
      labels: chart.labels.flatMap((text, index) => index % every === 0
        ? [{ x: left + band * (index + 0.5), text: shorten(text, labelLimit) }] : []),
      series,
    };
  });

  protected readonly showMarkers = computed(() => this.chart().labels.length <= 30);

  protected readonly readout = computed(() => {
    const point = this.active();
    const chart = this.chart();
    if (!point) return null;
    return {
      label: chart.labels[point.label] ?? '',
      x: this.geometry().left + this.geometry().band * (point.label + 0.5),
      rows: chart.series.map((series, index) => ({
        index,
        label: series.label,
        value: this.value(series.values[point.label]),
        focused: index === point.series,
      })),
    };
  });

  protected readonly activeMark = computed(() => {
    const point = this.active();
    return point ? this.geometry().series[point.series]?.marks[point.label] ?? null : null;
  });

  constructor() {
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(entries => {
      const width = entries.at(-1)?.contentRect.width ?? 0;
      if (width > 0 && Math.abs(width - this.available()) >= 1) this.available.set(Math.floor(width));
    });
    observer.observe(this.host.nativeElement);
    inject(DestroyRef).onDestroy(() => observer.disconnect());
  }

  value(value: number | undefined): string {
    if (value === undefined || !Number.isFinite(value)) return '—';
    const unit = this.unit();
    return unit ? `${plainNumber.format(value)} ${unit}` : plainNumber.format(value);
  }

  protected pointAt(event: PointerEvent): ChartPoint | null {
    const svg = (event.currentTarget as HTMLElement).querySelector('svg');
    if (!svg) return null;
    const box = svg.getBoundingClientRect();
    const geometry = this.geometry();
    const scale = box.width ? geometry.width / box.width : 1;
    const x = (event.clientX - box.left) * scale;
    const y = (event.clientY - box.top) * (box.height ? geometry.height / box.height : 1);
    if (x < geometry.left || x > geometry.right) return null;
    const count = this.chart().labels.length;
    const label = Math.min(count - 1, Math.max(0, Math.floor((x - geometry.left) / geometry.band)));
    if (this.chart().type === 'bar') {
      const offset = x - geometry.left - geometry.band * label - geometry.groupStart;
      const series = Math.min(geometry.series.length - 1, Math.max(0, Math.floor(offset / geometry.slot)));
      return { series, label };
    }
    let nearest = 0;
    for (const series of geometry.series) {
      const distance = Math.abs((series.marks[label]?.y ?? Infinity) - y);
      if (distance < Math.abs((geometry.series[nearest]!.marks[label]?.y ?? Infinity) - y)) nearest = series.index;
    }
    return { series: nearest, label };
  }

  protected hover(event: PointerEvent): void {
    const point = this.pointAt(event);
    const current = this.hovered();
    if (point?.series !== current?.series || point?.label !== current?.label) this.hovered.set(point);
  }

  protected choose(event: MouseEvent): void {
    const point = this.pointAt(event as PointerEvent);
    if (point) this.selectPoint(point);
  }

  protected selectPoint(point: ChartPoint): void {
    const part = chartPointPart(point.series, point.label);
    this.partSelected.emit(part === this.part() ? null : part);
  }

  protected selectSeries(series: number): void {
    const part = chartSeriesPart(series);
    this.partSelected.emit(part === this.part() ? null : part);
  }

  protected focused(): void {
    if (!this.cursor()) this.cursor.set(this.active() ?? { series: this.emphasis() ?? 0, label: 0 });
  }

  protected keydown(event: KeyboardEvent): void {
    const chart = this.chart();
    const point = this.cursor() ?? { series: 0, label: 0 };
    const lastLabel = chart.labels.length - 1;
    const lastSeries = chart.series.length - 1;
    const moves: Record<string, ChartPoint> = {
      ArrowRight: { ...point, label: Math.min(lastLabel, point.label + 1) },
      ArrowLeft: { ...point, label: Math.max(0, point.label - 1) },
      ArrowDown: { ...point, series: Math.min(lastSeries, point.series + 1) },
      ArrowUp: { ...point, series: Math.max(0, point.series - 1) },
      Home: { ...point, label: 0 },
      End: { ...point, label: lastLabel },
    };
    const next = moves[event.key];
    if (next) {
      event.preventDefault();
      this.cursor.set(next);
    } else if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      this.selectPoint(point);
    } else if (event.key === 'Escape' && this.cursor()) {
      event.stopPropagation();
      this.cursor.set(null);
    }
  }
}
