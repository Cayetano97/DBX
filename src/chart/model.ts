// From the rows of a result set to what a chart draws: which column is the horizontal axis, which are the values, what to do when the axis has the same
// value in many rows (add them up, average them…), the series a "series by" column makes, the order, the top few, and a good first guess for all of it.
// Everything that can go wrong with the data (a value that is not a number, a negative in a pie) is counted and said, never silently drawn wrong. Pure.
import type { TypeKind } from '../worker/protocol.ts';
import { formatTime, formatValue, parseTime } from './scale.ts';

export type ChartKind = 'bar' | 'hbar' | 'line' | 'area' | 'scatter' | 'pie';
export type Aggregation = 'auto' | 'sum' | 'avg' | 'count' | 'min' | 'max' | 'none';
export type SortOrder = 'data' | 'x' | 'x-desc' | 'y-desc' | 'y-asc';

export interface ChartColumn {
  name: string;
  kind: TypeKind;
}

export interface ChartConfig {
  kind: ChartKind;
  /** Name of the column of the horizontal axis (the categories, the numbers or the dates). */
  x: string;
  /** Names of the columns of values. */
  y: string[];
  /** A column whose values each make a series of their own. Only with one column of values. */
  group?: string;
  agg: Aggregation;
  stacked: boolean;
  sort: SortOrder;
  /** Keep this many categories (the largest) and add the rest up as "Other"; 0 keeps all. */
  top: number;
  logY: boolean;
  title: string;
}

export type XType = 'category' | 'number' | 'time';

export interface Point {
  /** Position on the horizontal axis: the index of the category, or the number, or the time in ms. */
  x: number;
  y: number;
  /** For a stacked chart: where the segment starts. */
  base: number;
  /** The label of x, as the data says it. */
  label: string;
  /** How many rows went into it. */
  rows: number;
}

export interface Series {
  name: string;
  points: Point[];
}

export interface ChartData {
  kind: ChartKind;
  xType: XType;
  xLabel: string;
  yLabel: string;
  /** The categories, in the order they are drawn (for a category axis). */
  categories: string[];
  series: Series[];
  xMin: number;
  xMax: number;
  yMin: number;
  yMax: number;
  stacked: boolean;
  logY: boolean;
  /** Things the person should know before trusting the picture. */
  notes: string[];
  rowsUsed: number;
}

const MAX_SERIES = 20;

const isNumberKind = (k: TypeKind): boolean => k === 'number';

/** A cell as a number, or NaN. Accepts what databases write: 12, -3.5, 1e5, and numbers with a thousands comma are not guessed at. */
export function toNumber(cell: string | null): number {
  if (cell === null) return Number.NaN;
  const t = cell.trim();
  if (t === '' || !/^[+-]?(\d+(\.\d*)?|\.\d+)([eE][+-]?\d+)?$/.test(t)) return Number.NaN;
  return Number(t);
}

/** What to draw first for a result: dates on the axis make a line, a few categories a bar, numbers against numbers a scatter. */
export function defaultConfig(columns: readonly ChartColumn[], rows: readonly (string | null)[][]): ChartConfig {
  const numeric = columns.filter((c) => isNumberKind(c.kind));
  const time = columns.find((c) => c.kind === 'datetime');
  const label = columns.find((c) => !isNumberKind(c.kind) && c.kind !== 'datetime' && c.kind !== 'binary' && c.kind !== 'json');
  const x = (time ?? label ?? columns[0])?.name ?? '';
  // an id next to real measures is not one of them
  const measures = numeric.filter((c) => c.name !== x);
  const withoutIds = measures.filter((c) => !/(^|_)id$/i.test(c.name));
  const y = (withoutIds.length > 0 ? withoutIds : measures).slice(0, 3).map((c) => c.name);
  const xColumn = columns.find((c) => c.name === x);
  let kind: ChartKind = 'bar';
  if (xColumn?.kind === 'datetime') kind = 'line';
  else if (xColumn && isNumberKind(xColumn.kind)) kind = 'scatter';
  else {
    const idx = columns.findIndex((c) => c.name === x);
    const distinct = new Set(rows.slice(0, 2000).map((r) => r[idx])).size;
    if (distinct > 40) kind = 'hbar';
  }
  const values = y.length > 0 ? y : numeric.filter((c) => c.name !== x).slice(0, 1).map((c) => c.name);
  // dates or numbers along the axis and a column with a few different labels: a series for each label
  let group: string | undefined;
  if (xColumn && (xColumn.kind === 'datetime' || isNumberKind(xColumn.kind))) {
    const candidate = columns.find((c) => !isNumberKind(c.kind) && c.kind !== 'datetime' && c.kind !== 'binary' && c.kind !== 'json' && c.name !== x);
    if (candidate) {
      const ci = columns.indexOf(candidate);
      const distinct = new Set(rows.slice(0, 5000).map((r) => r[ci])).size;
      if (distinct >= 2 && distinct <= 12) group = candidate.name;
    }
  }
  return { kind, x, y: group ? values.slice(0, 1) : values, group, agg: 'auto', stacked: false, sort: 'data', top: 0, logY: false, title: '' };
}

/** The aggregation that "auto" means for this chart. */
export function resolveAgg(config: ChartConfig, xType: XType): Exclude<Aggregation, 'auto'> {
  if (config.agg !== 'auto') return config.agg;
  if (config.kind === 'scatter') return 'none';
  if ((config.kind === 'line' || config.kind === 'area') && xType !== 'category') return 'none';
  return 'sum';
}

const naturalCompare = (a: string, b: string): number => a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' });

export function buildChart(columns: readonly ChartColumn[], rows: readonly (string | null)[][], config: ChartConfig): ChartData {
  const notes: string[] = [];
  const index = (name: string): number => columns.findIndex((c) => c.name === name);
  const xi = index(config.x);
  const yis = config.y.map(index).filter((i) => i >= 0);
  const gi = config.group ? index(config.group) : -1;
  const xKind = columns[xi]?.kind;
  const empty: ChartData = { kind: config.kind, xType: 'category', xLabel: config.x, yLabel: '', categories: [], series: [], xMin: 0, xMax: 1, yMin: 0, yMax: 1, stacked: false, logY: false, notes, rowsUsed: 0 };
  if (xi < 0) return { ...empty, notes: ['Choose the column of the horizontal axis.'] };
  if (yis.length === 0 && resolveAgg(config, 'category') !== 'count') return { ...empty, notes: ['Choose at least one column of values (or count the rows).'] };

  // the horizontal axis: dates and numbers are placed by value in a line, an area and a scatter; everywhere else the values are categories
  let xType: XType = 'category';
  if (config.kind === 'line' || config.kind === 'area' || config.kind === 'scatter') {
    if (xKind === 'datetime' && rows.every((r) => r[xi] === null || !Number.isNaN(parseTime(r[xi] as string)))) xType = 'time';
    else if (xKind === 'number') xType = 'number';
  }
  let agg = resolveAgg(config, xType);
  // a line or an area over dates or numbers with the same value in several rows would zigzag: those rows are added up
  if (config.agg === 'auto' && agg === 'none' && config.kind !== 'scatter') {
    const seenKeys = new Set<string>();
    let repeated = false;
    for (const row of rows) {
      const key = `${gi >= 0 ? (row[gi] ?? '') : ''}${row[xi] ?? ''}`;
      if (seenKeys.has(key)) {
        repeated = true;
        break;
      }
      seenKeys.add(key);
    }
    if (repeated) {
      agg = 'sum';
      notes.push('Rows with the same value on the axis were added up (choose "Every row" to draw each one).');
    }
  }
  const valueColumns = agg === 'count' && yis.length === 0 ? [xi] : yis;
  if (gi >= 0 && valueColumns.length > 1) notes.push('"Series by" works with one column of values: only the first is drawn.');
  const values = gi >= 0 ? valueColumns.slice(0, 1) : valueColumns;

  let skipped = 0;
  let dropped = 0;
  const xKey = (cell: string | null): { key: string; pos: number; label: string } | undefined => {
    if (cell === null) return { key: '\u0000null', pos: Number.NaN, label: '(empty)' };
    if (xType === 'time') {
      const t = parseTime(cell);
      return { key: String(t), pos: t, label: formatTime(t) };
    }
    if (xType === 'number') {
      const n = toNumber(cell);
      return Number.isNaN(n) ? undefined : { key: String(n), pos: n, label: cell.trim() };
    }
    return { key: cell, pos: Number.NaN, label: cell === '' ? '(empty)' : cell };
  };

  // series name -> x key -> accumulator
  interface Acc {
    pos: number;
    label: string;
    sum: number;
    min: number;
    max: number;
    count: number;
    rows: number;
    order: number;
  }
  const seriesNames: string[] = [];
  const cells = new Map<string, Map<string, Acc>>();
  let order = 0;
  let used = 0;
  for (const row of rows) {
    const x = xKey(row[xi] ?? null);
    if (!x) {
      skipped++;
      continue;
    }
    used++;
    const groupName = gi >= 0 ? (row[gi] ?? '(empty)') : undefined;
    values.forEach((vi) => {
      const name = groupName ?? columns[vi].name;
      let series = cells.get(name);
      if (!series) {
        series = new Map();
        cells.set(name, series);
        seriesNames.push(name);
      }
      const isCount = agg === 'count';
      const n = isCount ? 1 : toNumber(row[vi] ?? null);
      if (!isCount && Number.isNaN(n)) {
        dropped++;
        return;
      }
      // without aggregation every row is a point of its own
      const key = agg === 'none' ? `${x.key}\u0001${order}` : x.key;
      let acc = series.get(key);
      if (!acc) {
        acc = { pos: x.pos, label: x.label, sum: 0, min: Infinity, max: -Infinity, count: 0, rows: 0, order: order++ };
        series.set(key, acc);
      }
      acc.sum += n;
      acc.min = Math.min(acc.min, n);
      acc.max = Math.max(acc.max, n);
      acc.count++;
      acc.rows++;
    });
  }
  if (skipped > 0) notes.push(`${skipped.toLocaleString('en')} rows left out: the value on the horizontal axis is not a number.`);
  if (dropped > 0) notes.push(`${dropped.toLocaleString('en')} values left out: they are not numbers or are empty.`);

  const value = (a: Acc): number => (agg === 'avg' ? a.sum / a.count : agg === 'min' ? a.min : agg === 'max' ? a.max : a.sum);

  // the categories, in the order they come, then sorted
  let categories: string[] = [];
  const total = new Map<string, number>();
  if (xType === 'category') {
    const firstSeen = new Map<string, number>();
    for (const name of seriesNames) for (const a of cells.get(name)?.values() ?? []) {
      firstSeen.set(a.label, Math.min(firstSeen.get(a.label) ?? Infinity, a.order));
      total.set(a.label, (total.get(a.label) ?? 0) + value(a));
    }
    categories = [...firstSeen.keys()].sort((a, b) => (firstSeen.get(a) as number) - (firstSeen.get(b) as number));
    if (config.sort === 'x') categories.sort(naturalCompare);
    else if (config.sort === 'x-desc') categories.sort((a, b) => naturalCompare(b, a));
    else if (config.sort === 'y-desc') categories.sort((a, b) => (total.get(b) ?? 0) - (total.get(a) ?? 0));
    else if (config.sort === 'y-asc') categories.sort((a, b) => (total.get(a) ?? 0) - (total.get(b) ?? 0));
  }

  // the largest few, the rest added up
  let other: string | undefined;
  if (xType === 'category' && config.top > 0 && categories.length > config.top) {
    const ranked = [...categories].sort((a, b) => Math.abs(total.get(b) ?? 0) - Math.abs(total.get(a) ?? 0));
    const keep = new Set(ranked.slice(0, config.top));
    const mergeable = agg === 'sum' || agg === 'count';
    if (mergeable) {
      other = 'Other';
      for (const name of seriesNames) {
        const series = cells.get(name) as Map<string, Acc>;
        let rest: Acc | undefined;
        for (const [key, a] of [...series]) {
          if (keep.has(a.label)) continue;
          series.delete(key);
          if (!rest) rest = { pos: Number.NaN, label: other, sum: 0, min: Infinity, max: -Infinity, count: 0, rows: 0, order: Number.MAX_SAFE_INTEGER };
          rest.sum += a.sum;
          rest.count += a.count;
          rest.rows += a.rows;
          rest.min = Math.min(rest.min, a.min);
          rest.max = Math.max(rest.max, a.max);
        }
        if (rest) series.set('\u0002other', rest);
      }
      categories = [...categories.filter((c) => keep.has(c)), other];
    } else {
      notes.push(`Only the ${config.top} largest are kept: "${agg}" cannot be added up into "Other".`);
      categories = categories.filter((c) => keep.has(c));
    }
  }
  const catIndex = new Map(categories.map((c, i) => [c, i]));

  let names = seriesNames;
  if (names.length > MAX_SERIES) {
    const weight = new Map(names.map((n) => [n, [...(cells.get(n)?.values() ?? [])].reduce((s, a) => s + Math.abs(value(a)), 0)]));
    names = [...names].sort((a, b) => (weight.get(b) as number) - (weight.get(a) as number)).slice(0, MAX_SERIES);
    notes.push(`There are ${seriesNames.length} series: the ${MAX_SERIES} largest are drawn.`);
  }

  const series: Series[] = names.map((name) => {
    const points: Point[] = [];
    for (const a of (cells.get(name) as Map<string, Acc>).values()) {
      const x = xType === 'category' ? catIndex.get(a.label) : a.pos;
      if (x === undefined) continue;
      points.push({ x, y: value(a), base: 0, label: a.label, rows: a.rows });
    }
    points.sort((p, q) => p.x - q.x);
    return { name, points };
  });

  // a pie is made of positive parts
  if (config.kind === 'pie') {
    let negative = 0;
    for (const s of series) {
      const before = s.points.length;
      s.points = s.points.filter((p) => p.y > 0);
      negative += before - s.points.length;
    }
    if (negative > 0) notes.push(`${negative} parts left out: a pie has only positive parts.`);
    if (series.length > 1) notes.push('A pie shows one series: the first is drawn.');
  }

  let logY = config.logY && config.kind !== 'pie';
  if (logY) {
    let bad = 0;
    for (const s of series) {
      const before = s.points.length;
      s.points = s.points.filter((p) => p.y > 0);
      bad += before - s.points.length;
    }
    if (bad > 0) notes.push(`${bad} values left out: a logarithmic axis has only positive values.`);
  }

  // stacking: positives on top of each other, per x
  let stacked = config.stacked && (config.kind === 'bar' || config.kind === 'hbar' || config.kind === 'area') && series.length > 1;
  if (stacked && (logY || series.some((s) => s.points.some((p) => p.y < 0)))) {
    stacked = false;
    notes.push(logY ? 'Stacking is not drawn on a logarithmic axis.' : 'Stacking is not drawn when some values are negative.');
  }
  if (config.stacked && !stacked && series.length <= 1 && config.kind !== 'pie') notes.push('Stacking needs more than one series.');
  if (stacked) {
    const top = new Map<number, number>();
    for (const s of series) for (const p of s.points) {
      p.base = top.get(p.x) ?? 0;
      top.set(p.x, p.base + p.y);
    }
  }

  const all = series.flatMap((s) => s.points);
  const ys = all.map((p) => p.y + (stacked ? p.base : 0));
  const yMax = ys.length > 0 ? Math.max(...ys) : 1;
  const yMin = ys.length > 0 ? Math.min(...(stacked ? [0, ...ys] : ys)) : 0;
  const xs = all.map((p) => p.x);
  if (logY && all.length === 0) logY = false;
  if (all.length === 0 && notes.length === 0) notes.push('There is nothing to draw with these choices.');
  return {
    kind: config.kind,
    xType,
    xLabel: config.x,
    yLabel: gi >= 0 ? (columns[values[0]]?.name ?? '') : agg === 'count' ? 'count' : names.length === 1 ? names[0] : '',
    categories,
    series,
    xMin: xs.length > 0 ? Math.min(...xs) : 0,
    xMax: xs.length > 0 ? Math.max(...xs) : 1,
    yMin,
    yMax,
    stacked,
    logY,
    notes,
    rowsUsed: used,
  };
}

/** One point as a line of text, for a tooltip and a screen reader. */
export function describePoint(data: ChartData, series: Series, p: Point): string {
  const x = p.label;
  const y = formatValue(p.y);
  return `${data.series.length > 1 || data.kind === 'pie' ? `${series.name}, ` : ''}${x}: ${y}${p.rows > 1 ? ` (${p.rows.toLocaleString('en')} rows)` : ''}`;
}

/** The drawn data as tab-separated text (category, then a column for each series), for copying into a spreadsheet. */
export function toTable(data: ChartData): string {
  const rows: string[][] = [[data.xLabel, ...data.series.map((s) => s.name)]];
  const keys = new Map<number, string>();
  for (const s of data.series) for (const p of s.points) keys.set(p.x, p.label);
  const xs = [...keys.keys()].sort((a, b) => a - b);
  for (const x of xs) rows.push([keys.get(x) as string, ...data.series.map((s) => String(s.points.filter((p) => p.x === x).map((p) => p.y).join(' | ')))]);
  return rows.map((r) => r.join('\t')).join('\n');
}
