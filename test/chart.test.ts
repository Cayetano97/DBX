import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildChart, defaultConfig, describePoint, toNumber, toTable, type ChartColumn, type ChartConfig } from '../src/chart/model.ts';
import { formatTick, formatTime, formatValue, logTicks, niceTicks, parseTime, timeTicks } from '../src/chart/scale.ts';

// ---- scales ----

test('nice ticks: steps of 1, 2 or 5 times a power of ten that cover the data, with no floating point dust', () => {
  assert.deepEqual(niceTicks(0, 97, 5).ticks, [0, 20, 40, 60, 80, 100]);
  assert.deepEqual(niceTicks(3, 8, 5).ticks, [3, 4, 5, 6, 7, 8]);
  assert.deepEqual(niceTicks(0.1, 0.5, 4).ticks, [0.1, 0.2, 0.3, 0.4, 0.5]);
  assert.deepEqual(niceTicks(-5, 12, 6).ticks, [-5, 0, 5, 10, 15]);
  const t = niceTicks(1234, 98765, 6);
  assert.ok(t.min <= 1234 && t.max >= 98765);
  assert.deepEqual(niceTicks(10, 90, 4, true).ticks[0], 0, 'zero is kept in a bar chart');
});

test('a flat range gets a range of its own, and nonsense does not break the axis', () => {
  const flat = niceTicks(5, 5);
  assert.ok(flat.min < 5 && flat.max > 5);
  assert.ok(niceTicks(0, 0).max > 0);
  assert.deepEqual(niceTicks(Number.NaN, 3).ticks, [0, 1]);
});

test('logarithmic ticks are the powers of ten around the data', () => {
  assert.deepEqual(logTicks(3, 4500).ticks, [1, 10, 100, 1000, 10000]);
  assert.deepEqual(logTicks(100, 100).ticks, [100, 1000]);
});

test('labels are short, and a tooltip value is in full', () => {
  assert.deepEqual([0, 5, 1500, 12000, 2_500_000, 3_000_000_000].map((v) => formatTick(v)), ['0', '5', '1,500', '12k', '2.5M', '3B']);
  assert.equal(formatTick(0.25, 0.05), '0.25');
  assert.equal(formatTick(20, 20), '20');
  assert.equal(formatTick(0.00001), '1e-5');
  assert.equal(formatValue(1234567.891), '1,234,567.891');
  assert.equal(formatValue(0.1 + 0.2), '0.3');
  assert.equal(formatValue(42), '42');
});

test('dates: parsed as they are written (no time zone is applied), and written back in full', () => {
  assert.equal(parseTime('2024-03-31'), Date.UTC(2024, 2, 31));
  assert.equal(parseTime('2024-03-31 12:30:45.5'), Date.UTC(2024, 2, 31, 12, 30, 45, 500));
  assert.equal(parseTime('2024-03-31T12:30:00+02:00'), Date.UTC(2024, 2, 31, 12, 30), 'the offset is not applied: the date is shown as the database says it');
  assert.ok(Number.isNaN(parseTime('31/03/2024')));
  assert.ok(Number.isNaN(parseTime('soon')));
  assert.equal(formatTime(Date.UTC(2024, 2, 31)), '2024-03-31');
  assert.equal(formatTime(Date.UTC(2024, 2, 31, 9, 5, 7)), '2024-03-31 09:05:07');
});

test('time ticks fall on the starts of years, months, days and hours, with labels that say what changes', () => {
  const years = timeTicks(Date.UTC(2015, 3, 1), Date.UTC(2024, 8, 1), 6);
  assert.ok(years.ticks.every((t) => new Date(t).getUTCMonth() === 0 && new Date(t).getUTCDate() === 1));
  assert.equal(years.format(Date.UTC(2020, 0, 1)), '2020');
  const months = timeTicks(Date.UTC(2024, 0, 10), Date.UTC(2024, 11, 20), 6);
  assert.ok(months.ticks.every((t) => new Date(t).getUTCDate() === 1));
  assert.match(months.format(Date.UTC(2024, 3, 1)), /^Apr/);
  assert.equal(months.format(Date.UTC(2024, 0, 1)), '2024');
  const days = timeTicks(Date.UTC(2024, 2, 1), Date.UTC(2024, 2, 10), 6);
  assert.equal(days.format(Date.UTC(2024, 2, 5)), '5 Mar');
  const hours = timeTicks(Date.UTC(2024, 2, 1, 8), Date.UTC(2024, 2, 1, 20), 6);
  assert.match(hours.format(Date.UTC(2024, 2, 1, 12)), /^12:00$/);
  for (const t of [years, months, days, hours]) assert.ok(t.ticks[0] <= t.min && t.max >= t.ticks[t.ticks.length - 1] - 1 && t.ticks.length >= 2);
  assert.ok(timeTicks(5, 5).ticks.length >= 2, 'a single instant still has an axis');
});

// ---- the model ----

const COLS: ChartColumn[] = [
  { name: 'month', kind: 'datetime' },
  { name: 'region', kind: 'text' },
  { name: 'sales', kind: 'number' },
  { name: 'cost', kind: 'number' },
  { name: 'id', kind: 'number' },
];
const ROWS: (string | null)[][] = [
  ['2024-01-01', 'north', '100', '60', '1'],
  ['2024-01-01', 'south', '80', '50', '2'],
  ['2024-02-01', 'north', '120', '70', '3'],
  ['2024-02-01', 'south', '90', '55', '4'],
  ['2024-03-01', 'north', '150', '80', '5'],
  ['2024-03-01', 'south', null, '60', '6'],
];

const config = (over: Partial<ChartConfig>): ChartConfig => ({ kind: 'bar', x: 'region', y: ['sales'], agg: 'auto', stacked: false, sort: 'data', top: 0, logY: false, title: '', ...over });

test('numbers as databases write them; nothing else is guessed at', () => {
  assert.deepEqual(['12', ' -3.5 ', '1e5', '.5', '+7'].map(toNumber), [12, -3.5, 100000, 0.5, 7]);
  for (const bad of ['', 'abc', '1,5', '1.2.3', '12px', null]) assert.ok(Number.isNaN(toNumber(bad)), String(bad));
});

test('a first guess: dates make a line, labels a bar, ids are not measures, numbers against numbers a scatter', () => {
  const a = defaultConfig(COLS, ROWS);
  assert.deepEqual([a.kind, a.x, a.y, a.group], ['line', 'month', ['sales'], 'region'], 'dates on the axis and a few regions: a line for each region');
  const noGroup = defaultConfig([COLS[0], COLS[2], COLS[3]], ROWS.map((r) => [r[0], r[2], r[3]]));
  assert.deepEqual([noGroup.kind, noGroup.y, noGroup.group], ['line', ['sales', 'cost'], undefined]);
  const summed = buildChart([COLS[0], COLS[2]], ROWS.map((r) => [r[0], r[2]]), config({ kind: 'line', x: 'month', y: ['sales'] }));
  assert.deepEqual(summed.series[0].points.map((p) => p.y), [180, 210, 150], 'rows of the same month are added up, not zigzagged');
  assert.ok(summed.notes.some((n) => /added up/.test(n)));
  assert.equal(buildChart([COLS[0], COLS[2]], ROWS.map((r) => [r[0], r[2]]), config({ kind: 'line', x: 'month', y: ['sales'], agg: 'none' })).series[0].points.length, 5, 'unless every row is asked for');
  const b = defaultConfig(COLS.filter((c) => c.name !== 'month'), ROWS.map((r) => r.slice(1)));
  assert.deepEqual([b.kind, b.x, b.y], ['bar', 'region', ['sales', 'cost']]);
  const c = defaultConfig([{ name: 'x', kind: 'number' }, { name: 'y', kind: 'number' }], [['1', '2']]);
  assert.deepEqual([c.kind, c.x, c.y], ['scatter', 'x', ['y']]);
  const many = Array.from({ length: 100 }, (_, i) => [`item ${i}`, String(i)]);
  assert.equal(defaultConfig([{ name: 'item', kind: 'text' }, { name: 'n', kind: 'number' }], many).kind, 'hbar', 'many categories read better sideways');
});

test('a bar chart adds up the rows of each category, in the order they come', () => {
  const d = buildChart(COLS, ROWS, config({}));
  assert.deepEqual(d.categories, ['north', 'south']);
  assert.deepEqual(d.series.map((s) => [s.name, s.points.map((p) => p.y)]), [['sales', [370, 170]]]);
  assert.equal(d.series[0].points[0].rows, 3);
  assert.equal(d.notes.some((n) => /1 values left out/.test(n)), true, 'the NULL is said');
});

test('aggregations: average, count, min and max', () => {
  const val = (agg: ChartConfig['agg']) => buildChart(COLS, ROWS, config({ agg })).series[0].points.map((p) => p.y);
  assert.deepEqual(val('avg'), [370 / 3, 85]);
  assert.deepEqual(val('count'), [3, 3], 'rows are counted even where the value is empty');
  assert.deepEqual(val('min'), [100, 80]);
  assert.deepEqual(val('max'), [150, 90]);
});

test('sorting by the value, by the label and top N with the rest as "Other"', () => {
  const rows = [['a', '5'], ['b', '30'], ['c', '10'], ['d', '1'], ['e', '2']];
  const cols: ChartColumn[] = [{ name: 'k', kind: 'text' }, { name: 'v', kind: 'number' }];
  const cfg = (over: Partial<ChartConfig>): ChartConfig => config({ x: 'k', y: ['v'], ...over });
  assert.deepEqual(buildChart(cols, rows, cfg({ sort: 'y-desc' })).categories, ['b', 'c', 'a', 'e', 'd']);
  assert.deepEqual(buildChart(cols, rows, cfg({ sort: 'y-asc' })).categories, ['d', 'e', 'a', 'c', 'b']);
  assert.deepEqual(buildChart(cols, rows, cfg({ sort: 'x-desc' })).categories, ['e', 'd', 'c', 'b', 'a']);
  const top = buildChart(cols, rows, cfg({ sort: 'y-desc', top: 2 }));
  assert.deepEqual(top.categories, ['b', 'c', 'Other']);
  assert.deepEqual(top.series[0].points.map((p) => p.y), [30, 10, 8], 'a, d and e are added up');
  const avg = buildChart(cols, rows, cfg({ agg: 'avg', top: 2 }));
  assert.equal(avg.categories.length, 2);
  assert.ok(avg.notes.some((n) => /cannot be added up/.test(n)));
});

test('a line over dates places the rows by time and keeps one point for each row', () => {
  const d = buildChart(COLS, ROWS, config({ kind: 'line', x: 'month', y: ['sales'], group: 'region' }));
  assert.equal(d.xType, 'time');
  assert.deepEqual(d.series.map((s) => s.name), ['north', 'south']);
  assert.deepEqual(d.series[0].points.map((p) => p.y), [100, 120, 150]);
  assert.deepEqual(d.series[0].points.map((p) => p.x), [Date.UTC(2024, 0, 1), Date.UTC(2024, 1, 1), Date.UTC(2024, 2, 1)]);
  assert.equal(d.series[1].points.length, 2, 'the NULL month of south is not a point');
  assert.equal(d.xMin, Date.UTC(2024, 0, 1));
});

test('with several columns of values each is a series; with "series by" only the first is used, and it says so', () => {
  const two = buildChart(COLS, ROWS, config({ y: ['sales', 'cost'] }));
  assert.deepEqual(two.series.map((s) => s.name), ['sales', 'cost']);
  const grouped = buildChart(COLS, ROWS, config({ y: ['sales', 'cost'], group: 'region', kind: 'bar', x: 'month' }));
  assert.deepEqual(grouped.series.map((s) => s.name), ['north', 'south']);
  assert.ok(grouped.notes.some((n) => /one column of values/.test(n)));
});

test('stacking puts the series on top of each other, and is refused for negatives and for one series', () => {
  const d = buildChart(COLS, ROWS, config({ kind: 'bar', x: 'month', y: ['sales', 'cost'], stacked: true }));
  assert.equal(d.stacked, true);
  const feb = (name: string) => d.series.find((s) => s.name === name)!.points.find((p) => p.label === '2024-02-01')!;
  assert.deepEqual([feb('sales').base, feb('cost').base], [0, 210], 'cost starts where the sales of February (both regions) end');
  assert.equal(d.yMax, 335, 'the axis goes to the top of the tallest stack (210 + 125)');
  const neg = buildChart([{ name: 'k', kind: 'text' }, { name: 'a', kind: 'number' }, { name: 'b', kind: 'number' }], [['x', '5', '-3']], config({ x: 'k', y: ['a', 'b'], stacked: true }));
  assert.equal(neg.stacked, false);
  assert.ok(neg.notes.some((n) => /negative/.test(n)));
  assert.ok(buildChart(COLS, ROWS, config({ stacked: true })).notes.some((n) => /more than one series/.test(n)));
});

test('a pie has positive parts only; a log axis has positive values only: the rest is counted and said', () => {
  const cols: ChartColumn[] = [{ name: 'k', kind: 'text' }, { name: 'v', kind: 'number' }];
  const rows = [['a', '5'], ['b', '-2'], ['c', '0'], ['d', '7']];
  const pie = buildChart(cols, rows, config({ kind: 'pie', x: 'k', y: ['v'] }));
  assert.deepEqual(pie.series[0].points.map((p) => p.label), ['a', 'd']);
  assert.ok(pie.notes.some((n) => /2 parts left out/.test(n)));
  const log = buildChart(cols, rows, config({ x: 'k', y: ['v'], logY: true }));
  assert.equal(log.series[0].points.length, 2);
  assert.ok(log.notes.some((n) => /logarithmic/.test(n)));
  assert.equal(log.logY, true);
});

test('a scatter plots every row as it is; a number axis needs numbers and says how many rows it left out', () => {
  const cols: ChartColumn[] = [{ name: 'x', kind: 'number' }, { name: 'y', kind: 'number' }];
  const d = buildChart(cols, [['1', '2'], ['1', '3'], ['abc', '4'], ['5', '6']], config({ kind: 'scatter', x: 'x', y: ['y'] }));
  assert.equal(d.xType, 'number');
  assert.equal(d.series[0].points.length, 3, 'two points at x = 1, both kept');
  assert.ok(d.notes.some((n) => /1 rows left out/.test(n)));
});

test('more than 20 series: the largest are drawn and the rest are said', () => {
  const rows = Array.from({ length: 30 }, (_, i) => ['g' + i, 'x', String(i + 1)]);
  const cols: ChartColumn[] = [{ name: 'g', kind: 'text' }, { name: 'x', kind: 'text' }, { name: 'v', kind: 'number' }];
  const d = buildChart(cols, rows, config({ x: 'x', y: ['v'], group: 'g' }));
  assert.equal(d.series.length, 20);
  assert.ok(d.notes.some((n) => /30 series/.test(n)));
  assert.ok(d.series.some((s) => s.name === 'g29') && !d.series.some((s) => s.name === 'g0'));
});

test('without a horizontal axis or values the chart says what to choose; counting needs no values', () => {
  assert.match(buildChart(COLS, ROWS, config({ x: 'nope' })).notes[0], /horizontal axis/);
  assert.match(buildChart(COLS, ROWS, config({ y: [] })).notes[0], /column of values/);
  const count = buildChart(COLS, ROWS, config({ y: [], agg: 'count' }));
  assert.deepEqual(count.series[0].points.map((p) => p.y), [3, 3]);
  assert.equal(count.yLabel, 'count');
});

test('a point is described in words, and the data can be copied as a table', () => {
  const d = buildChart(COLS, ROWS, config({}));
  assert.equal(describePoint(d, d.series[0], d.series[0].points[0]), 'north: 370 (3 rows)');
  const g = buildChart(COLS, ROWS, config({ kind: 'line', x: 'month', group: 'region' }));
  assert.match(describePoint(g, g.series[0], g.series[0].points[1]), /^north, 2024-02-01: 120$/);
  assert.equal(toTable(d), 'region\tsales\nnorth\t370\nsouth\t170');
});

test('a big result is aggregated quickly', () => {
  const rows = Array.from({ length: 200_000 }, (_, i) => [`k${i % 500}`, String(i % 97)]);
  const started = performance.now();
  const d = buildChart([{ name: 'k', kind: 'text' }, { name: 'v', kind: 'number' }], rows, config({ x: 'k', y: ['v'], sort: 'y-desc', top: 20 }));
  assert.ok(performance.now() - started < 1500, `${Math.round(performance.now() - started)} ms`);
  assert.equal(d.categories.length, 21);
  assert.equal(d.rowsUsed, 200_000);
});
