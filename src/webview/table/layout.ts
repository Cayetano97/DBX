// Which columns of a table are shown and in what order: the person's choice, kept by column name so that it survives the table being
// opened again (and a column being added or dropped meanwhile). Pure.

export interface ColumnLayout {
  /** Every column, in the order they are shown. A hidden one keeps its place, so showing it again puts it back where it was. */
  order: string[];
  hidden: string[];
}

/** What is kept of a layout between visits (the page's saved state). */
export type SavedLayout = Partial<ColumnLayout>;

/** The layout for these columns, from what was saved: columns that are gone are forgotten, new ones come last and are shown. */
export function resolveLayout(names: readonly string[], saved?: SavedLayout): ColumnLayout {
  const known = new Set(names);
  const order = [...new Set((saved?.order ?? []).filter((name) => known.has(name)))];
  const placed = new Set(order);
  for (const name of names) if (!placed.has(name)) order.push(name);
  const hidden = [...new Set((saved?.hidden ?? []).filter((name) => known.has(name)))];
  // a table with nothing to show is not a layout
  return hidden.length >= order.length ? { order, hidden: [] } : { order, hidden };
}

export const shownNames = (layout: ColumnLayout): string[] => layout.order.filter((name) => !layout.hidden.includes(name));

/** The shown columns as their indexes among `names` (the columns as the table has them), in the order they are shown. */
export function shownIndexes(names: readonly string[], layout: ColumnLayout): number[] {
  const at = new Map(names.map((name, i) => [name, i]));
  return shownNames(layout).flatMap((name) => (at.has(name) ? [at.get(name)!] : []));
}

export const isHidden = (layout: ColumnLayout, name: string): boolean => layout.hidden.includes(name);

/** Hides a column; the last one that is shown cannot be hidden (the layout is returned as it was). */
export function hideColumn(layout: ColumnLayout, name: string): ColumnLayout {
  if (isHidden(layout, name) || !layout.order.includes(name) || shownNames(layout).length <= 1) return layout;
  return { order: layout.order, hidden: [...layout.hidden, name] };
}

export function showColumn(layout: ColumnLayout, name: string): ColumnLayout {
  return isHidden(layout, name) ? { order: layout.order, hidden: layout.hidden.filter((h) => h !== name) } : layout;
}

export const showAll = (layout: ColumnLayout): ColumnLayout => (layout.hidden.length === 0 ? layout : { order: layout.order, hidden: [] });

/**
 * Moves a shown column so that it is at place `to` among the shown ones (counted without it: `to` is how many shown columns come
 * before it afterwards). Hidden columns stay next to the same neighbours.
 */
export function moveColumn(layout: ColumnLayout, name: string, to: number): ColumnLayout {
  const shown = shownNames(layout);
  if (!shown.includes(name)) return layout;
  const rest = shown.filter((n) => n !== name);
  if (rest.length === 0) return layout;
  const target = Math.max(0, Math.min(rest.length, Math.floor(to)));
  if (shown.indexOf(name) === target) return layout;
  const others = layout.order.filter((n) => n !== name);
  // in front of the shown column that comes next, or right after the last shown one
  const at = target < rest.length ? others.indexOf(rest[target]) : others.indexOf(rest[rest.length - 1]) + 1;
  return { order: [...others.slice(0, at), name, ...others.slice(at)], hidden: layout.hidden };
}

/** One place to the left (`-1`) or right (`1`) among the shown columns. */
export function moveBy(layout: ColumnLayout, name: string, by: number): ColumnLayout {
  const place = shownNames(layout).indexOf(name);
  return place < 0 ? layout : moveColumn(layout, name, place + by);
}

export const sameLayout = (a: ColumnLayout, b: ColumnLayout): boolean =>
  a.order.length === b.order.length && a.order.every((name, i) => name === b.order[i]) && a.hidden.length === b.hidden.length && a.hidden.every((name) => b.hidden.includes(name));
