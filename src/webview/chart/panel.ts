// The chart of a result set: the controls (type, which column is the axis, which are the values, how to add up, order, top N), the drawing in SVG with axes
// and a legend, a tooltip that follows the pointer (and the arrow keys), and the ways out (SVG, PNG, the data as text). The numbers come from
// src/chart/model.ts; this file is drawing and listening. Colours are classes, so the chart follows the DBX theme; an export writes them in.
import { buildChart, defaultConfig, describePoint, toTable, type ChartColumn, type ChartConfig, type ChartData, type ChartKind, type Point, type Series } from '../../chart/model.ts';
import { formatTick, formatTime, logTicks, niceTicks, timeTicks } from '../../chart/scale.ts';
import './chart.css';
import { el } from '../dom.ts';
import { t } from '../i18n.ts';
import { xmlSafe } from '../xml.ts';

const NS = 'http://www.w3.org/2000/svg';
const svg = <K extends keyof SVGElementTagNameMap>(tag: K, attrs: Record<string, string | number> = {}, className = ''): SVGElementTagNameMap[K] => {
  const node = document.createElementNS(NS, tag);
  for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, String(v));
  if (className) node.setAttribute('class', className);
  return node;
};

export interface ChartHost {
  /** Reads rows `start..start+count-1` of the result set (whole values). */
  rows(start: number, count: number): Promise<(string | null)[][]>;
  /** Hands a file to the host to save (an image or text). */
  save(file: { kind: 'svg' | 'png'; data: string; name: string }): void;
  copy(text: string, what: string): void;
  /** The chart settings are kept by the page between visits. */
  remember(config: ChartConfig): void;
}

const KINDS: [ChartKind, string][] = [
  ['bar', 'Bars'],
  ['hbar', 'Bars, sideways'],
  ['line', 'Line'],
  ['area', 'Area'],
  ['scatter', 'Scatter'],
  ['pie', 'Pie'],
];
const AGGS: [ChartConfig['agg'], string][] = [
  ['auto', 'Add up (auto)'],
  ['sum', 'Sum'],
  ['avg', 'Average'],
  ['count', 'Count rows'],
  ['min', 'Minimum'],
  ['max', 'Maximum'],
  ['none', 'Every row'],
];
const SORTS: [ChartConfig['sort'], string][] = [
  ['data', 'As the rows come'],
  ['x', 'By label'],
  ['x-desc', 'By label, reversed'],
  ['y-desc', 'Largest first'],
  ['y-asc', 'Smallest first'],
];

/** The most rows read for a chart: past this the first rows are drawn and the chart says so. */
export const MAX_CHART_ROWS = 50_000;
const BATCH = 5000;
const SERIES_CLASSES = 7;

export class ChartPanel {
  private readonly root = el('div', 'dbx-chart');
  private readonly controls = el('div', 'dbx-chart-controls');
  private readonly stage = el('div', 'dbx-chart-stage');
  private readonly notes = el('div', 'dbx-chart-notes');
  private readonly tooltip = el('div', 'dbx-chart-tip');
  private readonly live = el('div', 'dbx-chart-live');
  private readonly host: ChartHost;
  private columns: ChartColumn[] = [];
  private rows: (string | null)[][] = [];
  private total = 0;
  private config: ChartConfig | undefined;
  private data: ChartData | undefined;
  private canvas: SVGSVGElement | undefined;
  private hits: { x: number; y: number; r: number; s: number; i: number }[] = [];
  private focused = -1;
  private loading = 0;
  private resize: ResizeObserver | undefined;
  private redrawTimer = 0;
  private readonly chips = el('div', 'dbx-chart-chips');
  private readonly fields = new Map<string, HTMLElement>();

  constructor(parent: HTMLElement, host: ChartHost) {
    this.host = host;
    this.root.hidden = true;
    this.stage.tabIndex = 0;
    this.stage.setAttribute('role', 'group');
    this.live.setAttribute('role', 'status');
    this.live.setAttribute('aria-live', 'polite');
    this.tooltip.hidden = true;
    this.tooltip.setAttribute('aria-hidden', 'true');
    const actions = el('div', 'dbx-chart-actions');
    const button = (label: string, title: string, run: () => void): HTMLButtonElement => {
      const b = el('button', 'dbx-tool', t(label));
      b.type = 'button';
      b.title = t(title);
      b.addEventListener('click', run);
      return b;
    };
    actions.append(
      button('Save SVG', 'Save the chart as an SVG image', () => this.saveSvg()),
      button('Save PNG', 'Save the chart as a PNG image', () => void this.savePng()),
      button('Copy data', 'Copy what is drawn as text for a spreadsheet', () => this.data && this.host.copy(toTable(this.data), 'The chart data')),
    );
    this.root.append(this.controls, this.stage, this.notes, actions, this.live);
    this.stage.append(this.tooltip);
    parent.append(this.root);
    this.stage.addEventListener('keydown', (e) => this.key(e));
    this.stage.addEventListener('pointermove', (e) => this.pointer(e));
    this.stage.addEventListener('pointerleave', () => this.hideTip());
    this.resize = new ResizeObserver(() => {
      window.clearTimeout(this.redrawTimer);
      this.redrawTimer = window.setTimeout(() => this.draw(), 80);
    });
    this.resize.observe(this.stage);
  }

  get visible(): boolean {
    return !this.root.hidden;
  }

  hide(): void {
    this.root.hidden = true;
  }

  /** Shows the chart of a result set: reads its rows (up to the limit) and draws it with the settings it had, or a first guess. */
  async show(columns: ChartColumn[], rowCount: number, done: boolean, saved?: ChartConfig, maxRows = MAX_CHART_ROWS): Promise<void> {
    this.root.hidden = false;
    this.columns = columns;
    this.total = rowCount;
    const token = ++this.loading;
    this.rows = [];
    this.setNotes(['Reading the rows…']);
    const wanted = Math.min(rowCount, maxRows);
    for (let start = 0; start < wanted; start += BATCH) {
      const batch = await this.host.rows(start, Math.min(BATCH, wanted - start));
      if (token !== this.loading) return;
      this.rows.push(...batch);
      if (batch.length === 0) break;
    }
    if (token !== this.loading) return;
    const valid = saved && columns.some((c) => c.name === saved.x) ? saved : undefined;
    this.config = valid ? { ...valid, y: valid.y.filter((y) => columns.some((c) => c.name === y)) } : defaultConfig(columns, this.rows);
    this.buildControls();
    this.draw(!done);
  }

  // ---- controls ----

  private select<T extends string>(name: string, label: string, options: readonly (readonly [T, string])[], value: T, change: (v: T) => void): HTMLElement {
    const wrap = el('label', 'dbx-chart-field');
    wrap.append(el('span', 'dbx-chart-label', t(label)));
    const s = el('select', 'dbx-chart-select');
    for (const [v, text] of options) {
      const o = el('option', '', t(text));
      o.value = v;
      s.append(o);
    }
    s.value = value;
    s.addEventListener('change', () => change(s.value as T));
    wrap.append(s);
    this.fields.set(name, wrap);
    return wrap;
  }

  private buildControls(): void {
    const c = this.config as ChartConfig;
    this.controls.replaceChildren();
    const update = (): void => {
      this.host.remember(c);
      this.buildControls();
      this.draw();
    };
    const cols = this.columns.map((col) => [col.name, col.name] as const);
    this.controls.append(
      this.select('kind', 'Chart', KINDS, c.kind, (v) => ((c.kind = v), (c.stacked = c.stacked && v !== 'line' && v !== 'scatter' && v !== 'pie'), update())),
      this.select('x', c.kind === 'pie' ? 'Slices' : 'Axis', cols, c.x, (v) => ((c.x = v), update())),
    );
    // the values: a chip for each numeric column (or every column when none is), pressed when it is drawn
    this.chips.replaceChildren();
    const numeric = this.columns.filter((col) => col.kind === 'number' && col.name !== c.x);
    for (const col of numeric.length > 0 ? numeric : this.columns.filter((x) => x.name !== c.x)) {
      const chip = el('button', 'dbx-chart-chip', col.name);
      chip.type = 'button';
      chip.setAttribute('aria-pressed', String(c.y.includes(col.name)));
      chip.title = t('Draw {0}', col.name);
      chip.addEventListener('click', () => {
        c.y = c.y.includes(col.name) ? c.y.filter((y) => y !== col.name) : [...c.y, col.name];
        update();
      });
      this.chips.append(chip);
    }
    const values = el('div', 'dbx-chart-field');
    values.append(el('span', 'dbx-chart-label', t('Values')), this.chips);
    this.controls.append(
      values,
      this.select('group', 'Series by', [['', '(none)'] as const, ...cols], c.group ?? '', (v) => ((c.group = v === '' ? undefined : v), update())),
      this.select('agg', 'Rows with the same label', AGGS, c.agg, (v) => ((c.agg = v), update())),
      this.select('sort', 'Order', SORTS, c.sort, (v) => ((c.sort = v), update())),
    );
    const top = el('label', 'dbx-chart-field');
    const topInput = el('input', 'dbx-chart-number');
    topInput.type = 'number';
    topInput.min = '0';
    topInput.max = '200';
    topInput.value = c.top === 0 ? '' : String(c.top);
    topInput.placeholder = t('all');
    topInput.addEventListener('change', () => {
      c.top = Math.max(0, Math.min(200, Math.floor(Number(topInput.value) || 0)));
      update();
    });
    top.append(el('span', 'dbx-chart-label', t('Largest N')), topInput);
    const check = (label: string, on: boolean, set: (v: boolean) => void): HTMLElement => {
      const wrap = el('label', 'dbx-chart-check');
      const box = el('input');
      box.type = 'checkbox';
      box.checked = on;
      box.addEventListener('change', () => (set(box.checked), update()));
      wrap.append(box, el('span', '', t(label)));
      return wrap;
    };
    const title = el('label', 'dbx-chart-field');
    const titleInput = el('input', 'dbx-chart-text');
    titleInput.type = 'text';
    titleInput.placeholder = t('Title');
    titleInput.value = c.title;
    titleInput.addEventListener('change', () => ((c.title = titleInput.value), update()));
    title.append(el('span', 'dbx-chart-label', t('Title')), titleInput);
    this.controls.append(top, check('Stacked', c.stacked, (v) => (c.stacked = v)), check('Log scale', c.logY, (v) => (c.logY = v)), title);
  }

  private setNotes(lines: string[]): void {
    this.notes.replaceChildren(...lines.map((l) => el('div', 'dbx-chart-note', t(l))));
  }

  // ---- drawing ----

  private draw(partial = false): void {
    const config = this.config;
    if (!config || this.root.hidden) return;
    const data = buildChart(this.columns, this.rows, config);
    this.data = data;
    const notes = [...data.notes];
    if (this.total > this.rows.length) notes.unshift(`Drawing the first ${this.rows.length.toLocaleString('en')} of ${this.total.toLocaleString('en')} rows: add up in the query (GROUP BY) to chart all of them.`);
    if (partial) notes.unshift('The query is still running: this is what has arrived.');
    this.setNotes(notes);
    this.stage.querySelector('svg')?.remove();
    this.hits = [];
    this.focused = -1;
    const rect = this.stage.getBoundingClientRect();
    const width = Math.max(320, Math.floor(rect.width));
    const height = Math.max(220, Math.floor(rect.height));
    const canvas = svg('svg', { width, height, viewBox: `0 0 ${width} ${height}`, role: 'img', 'aria-label': this.summary(data) }, 'dbx-chart-svg');
    this.canvas = canvas;
    this.stage.prepend(canvas);
    if (data.series.every((s) => s.points.length === 0)) {
      const t = svg('text', { x: width / 2, y: height / 2, 'text-anchor': 'middle' }, 'dbx-c-empty');
      t.textContent = data.notes[0] ?? 'Nothing to draw.';
      canvas.append(t);
      return;
    }
    if (data.kind === 'pie') this.drawPie(canvas, data, width, height);
    else this.drawAxes(canvas, data, width, height);
    if (config.title) {
      const t = svg('text', { x: width / 2, y: 18, 'text-anchor': 'middle' }, 'dbx-c-title');
      t.textContent = config.title;
      canvas.append(t);
    }
  }

  private summary(d: ChartData): string {
    const kind = KINDS.find(([k]) => k === d.kind)?.[1] ?? d.kind;
    const points = d.series.reduce((s, x) => s + x.points.length, 0);
    return `${this.config?.title ? `${this.config.title}. ` : ''}${kind} chart of ${d.yLabel || 'values'} by ${d.xLabel}: ${d.series.length} series, ${points} points. Arrow keys read the points one by one.`;
  }

  private seriesClass(i: number): string {
    return `dbx-c-s${i % SERIES_CLASSES}${i >= SERIES_CLASSES ? ' dbx-c-alt' : ''}`;
  }

  private legend(canvas: SVGSVGElement, d: ChartData, width: number, top: number): void {
    if (d.series.length < 2) return;
    let x = 56;
    let y = top;
    d.series.forEach((s, i) => {
      const label = s.name === '(empty)' ? t('(empty)') : s.name.length > 22 ? `${s.name.slice(0, 21)}…` : s.name;
      const w = 22 + label.length * 6.6 + 14;
      if (x + w > width - 10) {
        x = 56;
        y += 16;
      }
      const g = svg('g', { transform: `translate(${x} ${y})` }, `dbx-c-legend ${this.seriesClass(i)}`);
      g.append(svg('rect', { x: 0, y: -8, width: 12, height: 10, rx: 2 }, 'dbx-c-swatch'));
      const text = svg('text', { x: 17, y: 1 }, 'dbx-c-legend-text');
      text.textContent = label;
      g.append(text);
      canvas.append(g);
      x += w;
    });
  }

  private drawAxes(canvas: SVGSVGElement, d: ChartData, width: number, height: number): void {
    const sideways = d.kind === 'hbar';
    const stackedTop = d.series.length > 1 ? Math.ceil((d.series.length * 100) / Math.max(200, width - 80)) * 16 : 0;
    const top = (this.config?.title ? 30 : 14) + (d.series.length > 1 ? 8 + stackedTop : 0);
    const catLabels = d.xType === 'category' ? d.categories : [];
    const longest = Math.max(0, ...catLabels.map((c) => Math.min(c.length, 28)));
    const left = sideways ? Math.min(220, 20 + longest * 6.8) : 60;
    const bottom = sideways ? 44 : d.xType === 'category' && catLabels.length * (longest * 6.5 + 10) > width - left ? 20 + Math.min(120, longest * 5) : 44;
    const right = 16;
    const plot = { x: left, y: top, w: Math.max(40, width - left - right), h: Math.max(40, height - top - bottom) };
    this.legend(canvas, d, width, 18 + (this.config?.title ? 14 : 0));

    // the value axis
    const bar = d.kind === 'bar' || d.kind === 'hbar' || (d.kind === 'area');
    const lo = d.logY ? Math.max(Number.MIN_VALUE, d.yMin) : d.yMin;
    const yt = d.logY ? logTicks(lo, d.yMax) : niceTicks(lo, d.yMax, sideways ? Math.max(3, Math.floor(plot.w / 80)) : Math.max(3, Math.floor(plot.h / 44)), bar);
    const vScale = (v: number): number => {
      const t = d.logY ? (Math.log10(Math.max(v, yt.min)) - Math.log10(yt.min)) / (Math.log10(yt.max) - Math.log10(yt.min)) : (v - yt.min) / (yt.max - yt.min);
      return sideways ? plot.x + t * plot.w : plot.y + plot.h - t * plot.h;
    };

    // the label axis
    let xt: { ticks: number[]; min: number; max: number; format: (v: number) => string } | undefined;
    if (d.xType === 'time') xt = timeTicks(d.xMin, d.xMax, Math.max(3, Math.floor(plot.w / 90)));
    else if (d.xType === 'number') {
      const n = niceTicks(d.xMin, d.xMax, Math.max(3, Math.floor(plot.w / 80)));
      xt = { ...n, format: (v) => formatTick(v, n.step) };
    }
    const bands = Math.max(1, d.categories.length);
    const xScale = (v: number): number => {
      if (d.xType === 'category') return sideways ? plot.y + ((v + 0.5) * plot.h) / bands : plot.x + ((v + 0.5) * plot.w) / bands;
      const t = ((xt as NonNullable<typeof xt>).max === (xt as NonNullable<typeof xt>).min ? 0.5 : (v - (xt as NonNullable<typeof xt>).min) / ((xt as NonNullable<typeof xt>).max - (xt as NonNullable<typeof xt>).min));
      return plot.x + t * plot.w;
    };

    // grid lines and tick labels of the value axis
    const grid = svg('g', {}, 'dbx-c-grid');
    for (const v of yt.ticks) {
      const p = vScale(v);
      if (sideways) {
        grid.append(svg('line', { x1: p, x2: p, y1: plot.y, y2: plot.y + plot.h }));
        const t = svg('text', { x: p, y: plot.y + plot.h + 16, 'text-anchor': 'middle' }, 'dbx-c-tick');
        t.textContent = formatTick(v, yt.step);
        grid.append(t);
      } else {
        grid.append(svg('line', { x1: plot.x, x2: plot.x + plot.w, y1: p, y2: p }));
        const t = svg('text', { x: plot.x - 8, y: p + 4, 'text-anchor': 'end' }, 'dbx-c-tick');
        t.textContent = formatTick(v, yt.step);
        grid.append(t);
      }
    }
    canvas.append(grid);
    // the zero line, when the values go through it
    if (!d.logY && yt.min < 0 && yt.max > 0) {
      const z = vScale(0);
      canvas.append(sideways ? svg('line', { x1: z, x2: z, y1: plot.y, y2: plot.y + plot.h }, 'dbx-c-zero') : svg('line', { x1: plot.x, x2: plot.x + plot.w, y1: z, y2: z }, 'dbx-c-zero'));
    }
    // the label axis
    const axis = svg('g', {}, 'dbx-c-axis');
    if (d.xType === 'category') {
      const every = Math.max(1, Math.ceil(bands / Math.max(1, Math.floor((sideways ? plot.h / 16 : plot.w / (longest * 6.5 + 10))))));
      const rotate = !sideways && catLabels.length * (longest * 6.5 + 10) > plot.w;
      catLabels.forEach((label, i) => {
        if (i % every !== 0) return;
        const p = xScale(i);
        const text = label.length > 28 ? `${label.slice(0, 27)}…` : label;
        if (sideways) {
          const t = svg('text', { x: plot.x - 8, y: p + 4, 'text-anchor': 'end' }, 'dbx-c-tick');
          t.textContent = text;
          axis.append(t);
        } else {
          const t = svg('text', rotate ? { x: p, y: plot.y + plot.h + 12, 'text-anchor': 'end', transform: `rotate(-35 ${p} ${plot.y + plot.h + 12})` } : { x: p, y: plot.y + plot.h + 16, 'text-anchor': 'middle' }, 'dbx-c-tick');
          t.textContent = text;
          axis.append(t);
        }
      });
    } else if (xt) {
      for (const v of xt.ticks) {
        const p = xScale(v);
        if (p < plot.x - 1 || p > plot.x + plot.w + 1) continue;
        axis.append(svg('line', { x1: p, x2: p, y1: plot.y + plot.h, y2: plot.y + plot.h + 4 }));
        const t = svg('text', { x: p, y: plot.y + plot.h + 18, 'text-anchor': 'middle' }, 'dbx-c-tick');
        t.textContent = xt.format(v);
        axis.append(t);
      }
    }
    axis.append(svg('line', { x1: plot.x, x2: plot.x, y1: plot.y, y2: plot.y + plot.h }), svg('line', { x1: plot.x, x2: plot.x + plot.w, y1: plot.y + plot.h, y2: plot.y + plot.h }));
    canvas.append(axis);
    // titles of the axes
    const xl = svg('text', { x: plot.x + plot.w / 2, y: height - 6, 'text-anchor': 'middle' }, 'dbx-c-axis-title');
    xl.textContent = sideways ? d.yLabel : d.xLabel;
    const yl = svg('text', { x: 14, y: plot.y + plot.h / 2, 'text-anchor': 'middle', transform: `rotate(-90 14 ${plot.y + plot.h / 2})` }, 'dbx-c-axis-title');
    yl.textContent = sideways ? d.xLabel : d.yLabel;
    canvas.append(xl, yl);

    const marks = svg('g', {}, 'dbx-c-marks');
    const base = vScale(d.logY ? yt.min : Math.max(0, yt.min));
    const nSeries = d.series.length;
    const band = (sideways ? plot.h : plot.w) / bands;
    const slot = d.stacked ? band * 0.7 : (band * 0.8) / nSeries;
    d.series.forEach((s, si) => {
      const cls = this.seriesClass(si);
      if (d.kind === 'bar' || d.kind === 'hbar') {
        for (const p of s.points) {
          const c = xScale(p.x);
          const offset = d.stacked ? -slot / 2 : -(band * 0.8) / 2 + si * slot;
          const v0 = vScale(p.base);
          const v1 = vScale(p.base + p.y);
          const from = d.stacked ? v0 : base;
          const rect = sideways
            ? svg('rect', { x: Math.min(from, v1), y: c + offset, width: Math.max(1, Math.abs(v1 - from)), height: Math.max(1, slot - 1) }, `dbx-c-bar ${cls}`)
            : svg('rect', { x: c + offset, y: Math.min(from, v1), width: Math.max(1, slot - 1), height: Math.max(1, Math.abs(v1 - from)) }, `dbx-c-bar ${cls}`);
          this.hit(rect, d, s, p, si);
          marks.append(rect);
          this.hits.push({ x: sideways ? v1 : c + offset + slot / 2, y: sideways ? c + offset + slot / 2 : v1, r: 12, s: si, i: s.points.indexOf(p) });
        }
      } else if (d.kind === 'line' || d.kind === 'area') {
        const pts = s.points.map((p) => [xScale(p.x), vScale(p.base + p.y)] as const);
        const line = pts.map(([x, y], i) => `${i === 0 ? 'M' : 'L'} ${x.toFixed(1)} ${y.toFixed(1)}`).join(' ');
        if (d.kind === 'area' && pts.length > 0) {
          const lower = s.points.map((p) => [xScale(p.x), vScale(p.base)] as const).reverse();
          marks.append(svg('path', { d: `${line} ${lower.map(([x, y]) => `L ${x.toFixed(1)} ${(d.stacked ? y : base).toFixed(1)}`).join(' ')} Z` }, `dbx-c-area ${cls}`));
        }
        marks.append(svg('path', { d: line }, `dbx-c-line ${cls}`));
        if (pts.length <= 80) for (const [x, y] of pts) marks.append(svg('circle', { cx: x, cy: y, r: 3 }, `dbx-c-dot ${cls}`));
        pts.forEach(([x, y], i) => this.hits.push({ x, y, r: 40, s: si, i }));
      } else {
        // scatter
        s.points.forEach((p, i) => {
          const x = xScale(p.x);
          const y = vScale(p.y);
          marks.append(svg('circle', { cx: x, cy: y, r: 3.6 }, `dbx-c-point ${cls}`));
          this.hits.push({ x, y, r: 16, s: si, i });
        });
      }
    });
    canvas.append(marks);
    // the focus ring of the keyboard
    canvas.append(svg('circle', { r: 8, cx: -20, cy: -20 }, 'dbx-c-ring'));
  }

  private drawPie(canvas: SVGSVGElement, d: ChartData, width: number, height: number): void {
    const s = d.series[0];
    const total = s.points.reduce((a, p) => a + p.y, 0);
    const radius = Math.max(40, Math.min((width * 0.55) / 2, (height - (this.config?.title ? 50 : 30)) / 2) - 8);
    const cx = Math.min(width * 0.38, radius + 24);
    const cy = (this.config?.title ? 26 : 8) + (height - (this.config?.title ? 26 : 8)) / 2;
    let angle = -Math.PI / 2;
    s.points.forEach((p, i) => {
      const slice = (p.y / total) * Math.PI * 2;
      const a0 = angle;
      const a1 = angle + slice;
      angle = a1;
      const large = slice > Math.PI ? 1 : 0;
      const path =
        s.points.length === 1
          ? `M ${cx} ${cy - radius} A ${radius} ${radius} 0 1 1 ${cx - 0.01} ${cy - radius} Z`
          : `M ${cx} ${cy} L ${cx + radius * Math.cos(a0)} ${cy + radius * Math.sin(a0)} A ${radius} ${radius} 0 ${large} 1 ${cx + radius * Math.cos(a1)} ${cy + radius * Math.sin(a1)} Z`;
      const el1 = svg('path', { d: path }, `dbx-c-slice ${this.seriesClass(i)}`);
      this.hit(el1, d, s, p, 0, `${((p.y / total) * 100).toFixed(1)}%`);
      canvas.append(el1);
      const mid = (a0 + a1) / 2;
      this.hits.push({ x: cx + radius * 0.6 * Math.cos(mid), y: cy + radius * 0.6 * Math.sin(mid), r: 20, s: 0, i });
      if (slice > 0.22) {
        const t = svg('text', { x: cx + radius * 0.65 * Math.cos(mid), y: cy + radius * 0.65 * Math.sin(mid) + 4, 'text-anchor': 'middle' }, 'dbx-c-slice-label');
        t.textContent = `${Math.round((p.y / total) * 100)}%`;
        canvas.append(t);
      }
    });
    // the legend: the slices, with their values
    const lx = cx + radius + 32;
    s.points.slice(0, Math.floor((height - 20) / 18)).forEach((p, i) => {
      const g = svg('g', { transform: `translate(${lx} ${18 + i * 18})` }, this.seriesClass(i));
      g.append(svg('rect', { x: 0, y: -9, width: 12, height: 12, rx: 2 }, 'dbx-c-swatch'));
      const t = svg('text', { x: 18, y: 1 }, 'dbx-c-legend-text');
      const name = p.label.length > 26 ? `${p.label.slice(0, 25)}…` : p.label;
      t.textContent = `${name}  ${p.y.toLocaleString('en', { maximumFractionDigits: 2 })}`;
      g.append(t);
      canvas.append(g);
    });
    canvas.append(svg('circle', { r: 8, cx: -20, cy: -20 }, 'dbx-c-ring'));
  }

  // ---- tooltip, pointer and keyboard ----

  private hit(node: SVGElement, d: ChartData, s: Series, p: Point, si: number, extra = ''): void {
    node.setAttribute('data-s', String(si));
    node.addEventListener('pointerenter', (e) => this.showTip(e as PointerEvent, `${describePoint(d, s, p)}${extra ? ` (${extra})` : ''}`));
    node.addEventListener('pointermove', (e) => this.showTip(e as PointerEvent, `${describePoint(d, s, p)}${extra ? ` (${extra})` : ''}`));
    node.addEventListener('pointerleave', () => this.hideTip());
  }

  private showTip(e: PointerEvent, text: string): void {
    const rect = this.stage.getBoundingClientRect();
    this.tooltip.hidden = false;
    this.tooltip.textContent = text;
    const x = Math.min(e.clientX - rect.left + 14, rect.width - this.tooltip.offsetWidth - 6);
    this.tooltip.style.left = `${Math.max(4, x)}px`;
    this.tooltip.style.top = `${Math.max(4, e.clientY - rect.top - 34)}px`;
  }

  private hideTip(): void {
    this.tooltip.hidden = true;
  }

  /** For lines and scatters: the point nearest to the pointer, when the pointer is not over a mark itself. */
  private pointer(e: PointerEvent): void {
    const d = this.data;
    if (!d || d.kind === 'bar' || d.kind === 'hbar' || d.kind === 'pie' || this.hits.length === 0) return;
    const rect = this.stage.getBoundingClientRect();
    const px = e.clientX - rect.left;
    const py = e.clientY - rect.top;
    let best = -1;
    let bestD = Infinity;
    this.hits.forEach((h, i) => {
      const dist = d.kind === 'scatter' ? Math.hypot(h.x - px, h.y - py) : Math.abs(h.x - px) + Math.abs(h.y - py) * 0.25;
      if (dist < bestD) {
        bestD = dist;
        best = i;
      }
    });
    const h = this.hits[best];
    if (!h || bestD > h.r) return void this.hideTip();
    this.focus(best, false);
    this.showTip(e, this.describeHit(h));
  }

  private describeHit(h: { s: number; i: number }): string {
    const d = this.data as ChartData;
    const s = d.series[h.s];
    return describePoint(d, s, s.points[h.i]);
  }

  private focus(i: number, announce: boolean): void {
    this.focused = i;
    const h = this.hits[i];
    const ring = this.canvas?.querySelector('.dbx-c-ring');
    if (h && ring) {
      ring.setAttribute('cx', String(h.x));
      ring.setAttribute('cy', String(h.y));
    }
    if (h && announce) this.live.textContent = this.describeHit(h);
  }

  private key(e: KeyboardEvent): void {
    if (this.hits.length === 0) return;
    const step = e.key === 'ArrowRight' || e.key === 'ArrowDown' ? 1 : e.key === 'ArrowLeft' || e.key === 'ArrowUp' ? -1 : 0;
    if (step === 0 && e.key !== 'Home' && e.key !== 'End' && e.key !== 'Escape') return;
    e.preventDefault();
    if (e.key === 'Escape') {
      this.hideTip();
      return;
    }
    const next = e.key === 'Home' ? 0 : e.key === 'End' ? this.hits.length - 1 : Math.max(0, Math.min(this.hits.length - 1, this.focused + step));
    this.focus(next, true);
    const h = this.hits[next];
    const rect = this.stage.getBoundingClientRect();
    this.tooltip.hidden = false;
    this.tooltip.textContent = this.describeHit(h);
    this.tooltip.style.left = `${Math.min(h.x + 14, rect.width - this.tooltip.offsetWidth - 6)}px`;
    this.tooltip.style.top = `${Math.max(4, h.y - 34)}px`;
  }

  // ---- export ----

  /** The chart as a standalone SVG: the colours the page shows are written into it, since a file has no style sheet. */
  private standalone(): string | undefined {
    const canvas = this.canvas;
    if (!canvas) return undefined;
    const clone = canvas.cloneNode(true) as SVGSVGElement;
    const originals = canvas.querySelectorAll<SVGElement>('*');
    const copies = clone.querySelectorAll<SVGElement>('*');
    originals.forEach((node, i) => {
      const style = getComputedStyle(node);
      const copy = copies[i];
      if (!copy) return;
      for (const prop of ['fill', 'stroke', 'stroke-width', 'stroke-dasharray', 'fill-opacity', 'stroke-opacity', 'opacity', 'font-family', 'font-size', 'font-weight']) {
        const v = style.getPropertyValue(prop);
        if (v) copy.setAttribute(prop, v);
      }
      copy.removeAttribute('class');
    });
    clone.querySelector('[r="8"]')?.remove();
    const background = getComputedStyle(this.stage).backgroundColor;
    clone.insertBefore(svg('rect', { width: '100%', height: '100%', fill: background }), clone.firstChild);
    clone.setAttribute('xmlns', NS);
    // serialized as XML, with the characters XML 1.0 cannot carry dropped: a category or series name can hold one
    return xmlSafe(`<?xml version="1.0" encoding="UTF-8"?>\n${new XMLSerializer().serializeToString(clone)}\n`);
  }

  private fileName(): string {
    const base = (this.config?.title || `${this.config?.kind ?? 'chart'}-${this.config?.x ?? ''}`).replace(/[^\p{L}\p{N}_-]+/gu, '_').replace(/^_+|_+$/g, '');
    return base || 'chart';
  }

  private saveSvg(): void {
    const text = this.standalone();
    if (text) this.host.save({ kind: 'svg', data: text, name: `${this.fileName()}.svg` });
  }

  private async savePng(): Promise<void> {
    const text = this.standalone();
    const canvas = this.canvas;
    if (!text || !canvas) return;
    const scale = 2;
    const w = Number(canvas.getAttribute('width'));
    const h = Number(canvas.getAttribute('height'));
    const url = URL.createObjectURL(new Blob([text], { type: 'image/svg+xml' }));
    try {
      const image = new Image();
      await new Promise<void>((resolve, reject) => {
        image.onload = () => resolve();
        image.onerror = () => reject(new Error('The chart could not be drawn as an image.'));
        image.src = url;
      });
      const surface = document.createElement('canvas');
      surface.width = w * scale;
      surface.height = h * scale;
      const ctx = surface.getContext('2d');
      if (!ctx) throw new Error('No canvas.');
      ctx.scale(scale, scale);
      ctx.drawImage(image, 0, 0, w, h);
      this.host.save({ kind: 'png', data: surface.toDataURL('image/png').replace(/^data:image\/png;base64,/, ''), name: `${this.fileName()}.png` });
    } catch (err) {
      this.live.textContent = err instanceof Error ? err.message : String(err);
    } finally {
      URL.revokeObjectURL(url);
    }
  }
}

void formatTime;
