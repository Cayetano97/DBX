import { tr } from '../../shared/translate.ts';
// What clicking and choosing do to the sort of a table: which columns the rows are sorted by, and which way. Pure.
import { MAX_SORT_COLUMNS } from '../../shared/view.ts';
import type { SortKey } from '../../worker/protocol.ts';

/** How a header shows its column is sorted: `rank` is its place among the sort columns. */
export interface Mark {
  desc: boolean;
  rank: number;
}

const copy = (sort: readonly SortKey[]): SortKey[] => sort.map((s) => ({ ...s }));

/**
 * A click on a header. A plain click sorts by that column alone: ascending, then descending, then not at all. With Shift the other
 * sort columns stay, and the column is added, turned around, or (after descending) taken out.
 */
export function clickSort(sort: readonly SortKey[], column: string, extend: boolean): SortKey[] {
  const at = sort.findIndex((s) => s.column === column);
  if (!extend) {
    if (sort.length === 1 && at === 0) return sort[0].desc ? [] : [{ column, desc: true }];
    return [{ column, desc: false }];
  }
  if (at < 0) return sort.length >= MAX_SORT_COLUMNS ? copy(sort) : [...copy(sort), { column, desc: false }];
  if (!sort[at].desc) return sort.map((s, i) => (i === at ? { column, desc: true } : { ...s }));
  return copy(sort.filter((_, i) => i !== at));
}

/** Sorts by a column the way that was asked for (the menu, Alt+Up and Alt+Down): alone, or with Shift added to the other sort columns. */
export function sortBy(sort: readonly SortKey[], column: string, desc: boolean, extend: boolean): SortKey[] {
  if (!extend) return [{ column, desc }];
  const at = sort.findIndex((s) => s.column === column);
  if (at >= 0) return sort.map((s, i) => (i === at ? { column, desc } : { ...s }));
  return sort.length >= MAX_SORT_COLUMNS ? copy(sort) : [...copy(sort), { column, desc }];
}

export const removeSort = (sort: readonly SortKey[], column: string): SortKey[] => copy(sort.filter((s) => s.column !== column));

/** The marks for the headers, by the index of each column (`indexOf` says -1 for one that is not there). */
export function sortMarks(sort: readonly SortKey[], indexOf: (column: string) => number): Map<number, Mark> {
  const marks = new Map<number, Mark>();
  sort.forEach((s, i) => {
    const col = indexOf(s.column);
    if (col >= 0) marks.set(col, { desc: s.desc, rank: i + 1 });
  });
  return marks;
}

export const sortSummary = (sort: readonly SortKey[]): string => sort.length === 0 ? tr('not sorted') : tr('sorted by {0}', sort.map((s) => `${s.column} ${tr(s.desc ? 'descending' : 'ascending')}`).join(', '));
