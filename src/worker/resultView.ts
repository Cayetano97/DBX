// Looking at a finished result set another way, without asking the server again: only the rows that contain a text, and sorted by
// some columns. What comes out is the list of row numbers to show, in order; the rows stay where they are in the spool. Pure.
import type { Cell } from '../shared/codec.ts';
import { MAX_SORT_COLUMNS } from '../shared/view.ts';
import type { TypeKind } from './protocol.ts';
import type { ResultSpool } from './results.ts';

export interface ResultViewSpec {
  /** Columns by their position in the result (names can repeat), the first one the strongest. */
  sort: { col: number; desc: boolean }[];
  /** Keeps the rows that have this text in any cell, whatever its case; empty keeps all. */
  find: string;
}

const collator = new Intl.Collator(undefined, { sensitivity: 'base' });

/** Whether a spec changes anything. */
export const isShaped = (spec: ResultViewSpec): boolean => spec.sort.length > 0 || spec.find.trim() !== '';

/** The rows to show, as row numbers of the spool. Nulls go last, whichever way the sort runs. */
export function buildView(spool: ResultSpool, kinds: readonly TypeKind[], spec: ResultViewSpec): Uint32Array {
  const find = spec.find.trim().toLowerCase();
  const sort = spec.sort.filter((s) => s.col >= 0 && s.col < spool.cols).slice(0, MAX_SORT_COLUMNS);
  const rows: number[] = [];
  const keys: Cell[][] = sort.map(() => []);
  spool.scan((row, index) => {
    if (find !== '' && !row.some((value) => value !== null && value.toLowerCase().includes(find))) return;
    rows.push(index);
    for (let s = 0; s < sort.length; s++) keys[s].push(row[sort[s].col]);
  });
  if (sort.length === 0) return Uint32Array.from(rows);
  // A numeric column is compared as numbers: parsed once, not on every comparison.
  const numbers = sort.map((s, i) => (kinds[s.col] === 'number' ? Float64Array.from(keys[i], (v) => (v === null ? Number.NaN : Number.parseFloat(v))) : undefined));
  const order = new Uint32Array(rows.length);
  for (let i = 0; i < order.length; i++) order[i] = i;
  order.sort((a, b) => {
    for (let s = 0; s < sort.length; s++) {
      const n = numbers[s];
      const x = n ? (Number.isNaN(n[a]) ? null : n[a]) : keys[s][a];
      const y = n ? (Number.isNaN(n[b]) ? null : n[b]) : keys[s][b];
      if (x === null || y === null) {
        if (x === y) continue;
        return x === null ? 1 : -1;
      }
      const diff = typeof x === 'number' ? x - (y as number) : collator.compare(x, y as string);
      if (diff !== 0) return sort[s].desc ? -diff : diff;
    }
    return a - b; // equal rows stay in the order they came
  });
  return Uint32Array.from(order, (i) => rows[i]);
}
