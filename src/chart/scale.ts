// The arithmetic of axes: "nice" tick values for numbers, tick dates for time (at the boundaries people expect: months, days, hours), logarithmic
// ticks, and short readable labels. Times are UTC milliseconds: the database's own date and time are drawn as they are, never moved to another zone. Pure.

export interface Ticks {
  /** Tick values, from `min` to `max` inclusive. */
  ticks: number[];
  /** The axis range, widened to the first and last tick. */
  min: number;
  max: number;
  step: number;
}

/** 1, 2, 5 times a power of ten: the step that gives about `count` ticks over the range. */
function niceStep(range: number, count: number): number {
  const raw = range / Math.max(1, count);
  const power = 10 ** Math.floor(Math.log10(raw));
  const f = raw / power;
  return (f <= 1 ? 1 : f <= 2 ? 2 : f <= 5 ? 5 : 10) * power;
}

/** Tick values for a linear axis over [min, max]. A flat range (min = max) gets a range of its own so that the axis is not a point. */
export function niceTicks(min: number, max: number, count = 6, zero = false): Ticks {
  let lo = zero ? Math.min(0, min) : min;
  let hi = zero ? Math.max(0, max) : max;
  if (!Number.isFinite(lo) || !Number.isFinite(hi)) return { ticks: [0, 1], min: 0, max: 1, step: 1 };
  if (lo === hi) {
    const pad = lo === 0 ? 1 : Math.abs(lo) * 0.1;
    lo -= pad;
    hi += pad;
  }
  const step = niceStep(hi - lo, count);
  const start = Math.floor(lo / step) * step;
  const end = Math.ceil(hi / step) * step;
  const ticks: number[] = [];
  // the step is multiplied, not added to, so that 0.1 + 0.2 does not leave dust in a label
  for (let i = 0; start + i * step <= end + step * 1e-9; i++) ticks.push(Number((start + i * step).toPrecision(12)));
  return { ticks, min: ticks[0], max: ticks[ticks.length - 1], step };
}

/** Powers of ten that cover [min, max] (both above zero). */
export function logTicks(min: number, max: number): Ticks {
  const lo = Math.floor(Math.log10(Math.max(min, Number.MIN_VALUE)));
  let hi = Math.ceil(Math.log10(Math.max(max, Number.MIN_VALUE)));
  if (hi === lo) hi = lo + 1;
  const ticks: number[] = [];
  for (let e = lo; e <= hi; e++) ticks.push(10 ** e);
  return { ticks, min: ticks[0], max: ticks[ticks.length - 1], step: 10 };
}

/** A number as a short label: 1.2k, 3.4M, 0.05, 1e-7. */
export function formatTick(v: number, step = 0): string {
  const a = Math.abs(v);
  if (a === 0) return '0';
  if (a >= 1e9) return `${trim(v / 1e9)}B`;
  if (a >= 1e6) return `${trim(v / 1e6)}M`;
  if (a >= 1e4) return `${trim(v / 1e3)}k`;
  if (a < 1e-4) return v.toExponential(0);
  const decimals = step > 0 ? Math.max(0, Math.min(8, -Math.floor(Math.log10(step)))) : a >= 100 ? 0 : a >= 1 ? 2 : 4;
  return trim(v, decimals);
}

function trim(v: number, decimals = 1): string {
  return Number(v.toFixed(decimals)).toLocaleString('en', { maximumFractionDigits: decimals });
}

/** A number in full, for a tooltip: digits grouped, up to 6 decimals, no trailing zeros. */
export const formatValue = (v: number): string => (Number.isInteger(v) ? v.toLocaleString('en') : Number(v.toFixed(6)).toLocaleString('en', { maximumFractionDigits: 6 }));

// ---- time ----

type Unit = 'second' | 'minute' | 'hour' | 'day' | 'month' | 'year';
interface Step {
  unit: Unit;
  every: number;
  /** About how long one step is, in ms, to choose by. */
  ms: number;
}

const SECOND = 1000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const STEPS: Step[] = [
  { unit: 'second', every: 1, ms: SECOND },
  { unit: 'second', every: 5, ms: 5 * SECOND },
  { unit: 'second', every: 15, ms: 15 * SECOND },
  { unit: 'minute', every: 1, ms: MINUTE },
  { unit: 'minute', every: 5, ms: 5 * MINUTE },
  { unit: 'minute', every: 15, ms: 15 * MINUTE },
  { unit: 'hour', every: 1, ms: HOUR },
  { unit: 'hour', every: 3, ms: 3 * HOUR },
  { unit: 'hour', every: 6, ms: 6 * HOUR },
  { unit: 'hour', every: 12, ms: 12 * HOUR },
  { unit: 'day', every: 1, ms: DAY },
  { unit: 'day', every: 7, ms: 7 * DAY },
  { unit: 'month', every: 1, ms: 30 * DAY },
  { unit: 'month', every: 3, ms: 91 * DAY },
  { unit: 'month', every: 6, ms: 182 * DAY },
  { unit: 'year', every: 1, ms: 365 * DAY },
  { unit: 'year', every: 2, ms: 2 * 365 * DAY },
  { unit: 'year', every: 5, ms: 5 * 365 * DAY },
  { unit: 'year', every: 10, ms: 10 * 365 * DAY },
  { unit: 'year', every: 25, ms: 25 * 365 * DAY },
  { unit: 'year', every: 100, ms: 100 * 365 * DAY },
];

const floorTo = (t: number, s: Step): number => {
  const d = new Date(t);
  switch (s.unit) {
    case 'second':
      return Math.floor(t / (s.every * SECOND)) * s.every * SECOND;
    case 'minute':
      return Math.floor(t / (s.every * MINUTE)) * s.every * MINUTE;
    case 'hour':
      return Math.floor(t / (s.every * HOUR)) * s.every * HOUR;
    case 'day':
      // weeks start on Monday: 1970-01-05 was one
      return s.every === 7 ? Math.floor((t - 4 * DAY) / (7 * DAY)) * 7 * DAY + 4 * DAY : Math.floor(t / DAY) * DAY;
    case 'month':
      return Date.UTC(d.getUTCFullYear(), Math.floor(d.getUTCMonth() / s.every) * s.every, 1);
    case 'year':
      return Date.UTC(Math.floor(d.getUTCFullYear() / s.every) * s.every, 0, 1);
  }
};

const advance = (t: number, s: Step): number => {
  const d = new Date(t);
  switch (s.unit) {
    case 'month':
      return Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + s.every, 1);
    case 'year':
      return Date.UTC(d.getUTCFullYear() + s.every, 0, 1);
    default:
      return t + s.ms;
  }
};

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const p2 = (n: number): string => String(n).padStart(2, '0');

export interface TimeTicks extends Ticks {
  format(t: number): string;
}

/** Tick dates over [min, max] (UTC ms): at the starts of months, days, hours… with labels that say only what changes. */
export function timeTicks(min: number, max: number, count = 6): TimeTicks {
  let lo = min;
  let hi = max;
  if (lo === hi) {
    lo -= HOUR;
    hi += HOUR;
  }
  const want = (hi - lo) / Math.max(1, count);
  const step = STEPS.find((s) => s.ms >= want) ?? STEPS[STEPS.length - 1];
  const ticks: number[] = [];
  for (let t = floorTo(lo, step); t <= hi + step.ms; t = advance(t, step)) {
    if (t >= lo - 1) ticks.push(t);
    if (ticks.length > 200) break;
  }
  if (ticks.length === 0 || ticks[0] > lo) ticks.unshift(floorTo(lo, step));
  if (ticks[ticks.length - 1] < hi) ticks.push(advance(ticks[ticks.length - 1], step));
  const format = (t: number): string => {
    const d = new Date(t);
    switch (step.unit) {
      case 'year':
        return String(d.getUTCFullYear());
      case 'month':
        return d.getUTCMonth() === 0 ? String(d.getUTCFullYear()) : `${MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear() % 100 === 0 ? d.getUTCFullYear() : `'${p2(d.getUTCFullYear() % 100)}`}`;
      case 'day':
        return `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]}`;
      case 'hour':
        return d.getUTCHours() === 0 ? `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]}` : `${p2(d.getUTCHours())}:00`;
      case 'minute':
        return `${p2(d.getUTCHours())}:${p2(d.getUTCMinutes())}`;
      case 'second':
        return `${p2(d.getUTCMinutes())}:${p2(d.getUTCSeconds())}`;
    }
  };
  return { ticks, min: ticks[0], max: ticks[ticks.length - 1], step: step.ms, format };
}

/** A date and time in full, for a tooltip. */
export function formatTime(t: number): string {
  const d = new Date(t);
  const date = `${d.getUTCFullYear()}-${p2(d.getUTCMonth() + 1)}-${p2(d.getUTCDate())}`;
  const ms = d.getUTCMilliseconds();
  return d.getUTCHours() + d.getUTCMinutes() + d.getUTCSeconds() + ms === 0 ? date : `${date} ${p2(d.getUTCHours())}:${p2(d.getUTCMinutes())}:${p2(d.getUTCSeconds())}${ms ? `.${String(ms).padStart(3, '0')}` : ''}`;
}

/** The text a database gives for a date or a date with a time, as UTC milliseconds; NaN when it is not one. */
export function parseTime(text: string): number {
  const t = text.trim();
  const m = /^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?)?\s*(?:Z|[+-]\d{2}(?::?\d{2})?)?$/.exec(t);
  if (!m) return Number.NaN;
  const ms = m[7] ? Number(`0.${m[7]}`) * 1000 : 0;
  return Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4] ?? 0), Number(m[5] ?? 0), Number(m[6] ?? 0), Math.round(ms));
}
