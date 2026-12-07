// Where the tables of a diagram go and how the lines between them run. Tables that point to each other form groups; in each group a table goes to the
// right of the tables it points to (parents on the left, children on the right), the order inside a column is worked on to cross fewer lines, and
// tables with no relation are set out in a grid below. Deterministic: the same model gives the same picture. Pure: sizes are estimated from the text.
import type { ErModel, ErRelation, ErTable } from './model.ts';
import { labels } from './model.ts';

export type ColumnsShown = 'all' | 'keys' | 'none';

export interface LayoutOptions {
  columns: ColumnsShown;
  /** Width of one character, the height of the header and of a row (the page's font). */
  charWidth?: number;
  headerHeight?: number;
  rowHeight?: number;
}

export interface Box {
  id: string;
  x: number;
  y: number;
  w: number;
  h: number;
  /** The columns that are drawn, in order. */
  rows: { name: string; type: string; pk: boolean; fk: boolean; nullable: boolean }[];
  label: string;
  external: boolean;
}

export interface Edge {
  id: string;
  relation: string;
  from: string;
  to: string;
  /** The line as an SVG path, and where it starts (at the child) and ends (at the parent), with the side of the box it meets. */
  d: string;
  start: { x: number; y: number; side: 'left' | 'right' };
  end: { x: number; y: number; side: 'left' | 'right' };
  optional: boolean;
  one: boolean;
  self: boolean;
}

export interface Layout {
  boxes: Box[];
  edges: Edge[];
  width: number;
  height: number;
}

const PAD = 10;
const H_GAP = 90;
const V_GAP = 26;
const BAND_GAP = 60;
const MIN_W = 150;
const MAX_W = 380;

/** Which columns of a table are drawn. */
function shownColumns(t: ErTable, mode: ColumnsShown): ErTable['columns'] {
  if (mode === 'none') return [];
  if (mode === 'keys') return t.columns.filter((c) => c.pk || c.fk);
  return t.columns;
}

export function layout(model: ErModel, options: LayoutOptions): Layout {
  const charW = options.charWidth ?? 7.3;
  const headH = options.headerHeight ?? 28;
  const rowH = options.rowHeight ?? 19;
  const names = labels(model);

  const boxes = new Map<string, Box>();
  for (const t of model.tables) {
    const rows = shownColumns(t, options.columns).map((c) => ({ name: c.name, type: c.type, pk: c.pk, fk: c.fk, nullable: c.nullable }));
    const label = names.get(t.id) ?? t.name;
    const widest = Math.max(label.length + 2, ...rows.map((r) => 5 + r.name.length + 2 + Math.min(r.type.length, 22)));
    const w = Math.round(Math.min(MAX_W, Math.max(MIN_W, widest * charW + PAD * 2)));
    boxes.set(t.id, { id: t.id, x: 0, y: 0, w, h: headH + rows.length * rowH + (rows.length > 0 ? 6 : 0), rows, label, external: t.external === true });
  }

  // child → parent, without a table's reference to itself
  const parents = new Map<string, Set<string>>();
  const children = new Map<string, Set<string>>();
  for (const t of model.tables) {
    parents.set(t.id, new Set());
    children.set(t.id, new Set());
  }
  for (const r of model.relations) {
    if (r.from === r.to) continue;
    parents.get(r.from)?.add(r.to);
    children.get(r.to)?.add(r.from);
  }

  const ids = model.tables.map((t) => t.id).sort((a, b) => (names.get(a) ?? '').localeCompare(names.get(b) ?? '') || a.localeCompare(b));

  // groups of tables that are connected (either way)
  const seen = new Set<string>();
  const groups: string[][] = [];
  const loners: string[] = [];
  for (const id of ids) {
    if (seen.has(id)) continue;
    const group: string[] = [];
    const stack = [id];
    seen.add(id);
    while (stack.length > 0) {
      const n = stack.pop() as string;
      group.push(n);
      for (const m of [...(parents.get(n) ?? []), ...(children.get(n) ?? [])]) {
        if (!seen.has(m)) {
          seen.add(m);
          stack.push(m);
        }
      }
    }
    if (group.length === 1 && (parents.get(id)?.size ?? 0) === 0 && (children.get(id)?.size ?? 0) === 0) loners.push(id);
    else groups.push(group.sort((a, b) => ids.indexOf(a) - ids.indexOf(b)));
  }
  groups.sort((a, b) => b.length - a.length || ids.indexOf(a[0]) - ids.indexOf(b[0]));

  let top = 0;
  let maxRight = 0;
  for (const group of groups) {
    const band = placeGroup(group, parents, children, boxes, top, charW);
    top = band.bottom + BAND_GAP;
    maxRight = Math.max(maxRight, band.right);
  }

  // tables with no relation: a grid, as wide as the groups above (or about square)
  if (loners.length > 0) {
    const target = Math.max(maxRight, 900);
    let x = 0;
    let y = top;
    let rowHeight = 0;
    for (const id of loners) {
      const b = boxes.get(id) as Box;
      if (x > 0 && x + b.w > target) {
        x = 0;
        y += rowHeight + V_GAP;
        rowHeight = 0;
      }
      b.x = x;
      b.y = y;
      x += b.w + 40;
      rowHeight = Math.max(rowHeight, b.h);
      maxRight = Math.max(maxRight, b.x + b.w);
    }
    top = y + rowHeight;
  } else top = Math.max(0, top - BAND_GAP);

  const edges = model.relations.map((r) => route(r, boxes, headH, rowH, model));
  return { boxes: [...boxes.values()], edges, width: Math.ceil(maxRight), height: Math.ceil(top) };
}

/** Lays one group of connected tables in columns by how far each is from the tables nothing above it points to. Returns where it ended. */
function placeGroup(group: string[], parents: Map<string, Set<string>>, children: Map<string, Set<string>>, boxes: Map<string, Box>, top: number, charW: number): { bottom: number; right: number } {
  void charW;
  const inGroup = new Set(group);
  // layers: a table is one to the right of its furthest parent; a reference that goes back (a cycle) is not counted
  const layer = new Map<string, number>();
  const state = new Map<string, 0 | 1 | 2>();
  const back = new Set<string>();
  const depth = (n: string): number => {
    if (layer.has(n)) return layer.get(n) as number;
    state.set(n, 1);
    let l = 0;
    for (const p of [...(parents.get(n) ?? [])].sort()) {
      if (!inGroup.has(p)) continue;
      if (state.get(p) === 1) {
        back.add(`${n}\u0001${p}`);
        continue;
      }
      l = Math.max(l, depth(p) + 1);
    }
    state.set(n, 2);
    layer.set(n, l);
    return l;
  };
  for (const n of group) depth(n);
  const count = Math.max(...layer.values()) + 1;
  const columns: string[][] = Array.from({ length: count }, () => []);
  for (const n of group) columns[layer.get(n) as number].push(n);

  // neighbours in the adjacent columns, for ordering
  const near = (n: string): string[] => [...(parents.get(n) ?? []), ...(children.get(n) ?? [])].filter((m) => inGroup.has(m));
  const index = new Map<string, number>();
  const reindex = (): void => columns.forEach((c) => c.forEach((n, i) => index.set(n, i)));
  reindex();
  const sweep = (order: number[]): void => {
    for (const l of order) {
      const here = columns[l];
      const score = new Map<string, number>();
      for (const n of here) {
        const ns = near(n).filter((m) => Math.abs((layer.get(m) as number) - l) === 1);
        score.set(n, ns.length === 0 ? (index.get(n) as number) : ns.reduce((s, m) => s + (index.get(m) as number), 0) / ns.length);
      }
      here.sort((a, b) => (score.get(a) as number) - (score.get(b) as number) || (index.get(a) as number) - (index.get(b) as number));
      here.forEach((n, i) => index.set(n, i));
    }
  };
  const forward = columns.map((_, i) => i);
  for (let pass = 0; pass < 4; pass++) {
    sweep(forward.slice(1));
    sweep(forward.slice(0, -1).reverse());
  }

  // positions: each column as wide as its widest table, columns centred on the tallest
  const heights = columns.map((c) => c.reduce((s, n) => s + (boxes.get(n) as Box).h, 0) + Math.max(0, c.length - 1) * V_GAP);
  const tallest = Math.max(...heights);
  let x = 0;
  for (let l = 0; l < count; l++) {
    const widest = Math.max(...columns[l].map((n) => (boxes.get(n) as Box).w));
    let y = top + (tallest - heights[l]) / 2;
    for (const n of columns[l]) {
      const b = boxes.get(n) as Box;
      b.x = x + (widest - b.w) / 2;
      b.y = y;
      y += b.h + V_GAP;
    }
    x += widest + H_GAP;
  }
  return { bottom: top + tallest, right: x - H_GAP };
}

/** The line of a relation: from the foreign key column of the child to the key column of the parent, on the sides that face each other. */
function route(r: ErRelation, boxes: Map<string, Box>, headH: number, rowH: number, model: ErModel): Edge {
  void model;
  const a = boxes.get(r.from) as Box;
  const b = boxes.get(r.to) as Box;
  const yAt = (box: Box, columns: string[]): number => {
    const i = box.rows.findIndex((row) => columns.includes(row.name));
    return box.y + (i < 0 ? headH / 2 : headH + 3 + i * rowH + rowH / 2);
  };
  const ya = yAt(a, r.fromColumns);
  const yb = yAt(b, r.toColumns);
  let start: Edge['start'];
  let end: Edge['end'];
  let d: string;
  const self = r.from === r.to;
  if (self) {
    start = { x: a.x + a.w, y: ya, side: 'right' };
    end = { x: a.x + a.w, y: Math.min(a.y + a.h - 6, ya + 22), side: 'right' };
    d = `M ${start.x} ${start.y} C ${start.x + 46} ${start.y - 4}, ${end.x + 46} ${end.y + 4}, ${end.x} ${end.y}`;
  } else if (b.x + b.w + 20 <= a.x) {
    // the parent is to the left (the usual way): child's left side to parent's right side
    start = { x: a.x, y: ya, side: 'left' };
    end = { x: b.x + b.w, y: yb, side: 'right' };
    const dx = Math.max(30, (start.x - end.x) / 2);
    d = `M ${start.x} ${start.y} C ${start.x - dx} ${start.y}, ${end.x + dx} ${end.y}, ${end.x} ${end.y}`;
  } else if (a.x + a.w + 20 <= b.x) {
    // the parent is to the right (a reference that goes back)
    start = { x: a.x + a.w, y: ya, side: 'right' };
    end = { x: b.x, y: yb, side: 'left' };
    const dx = Math.max(30, (end.x - start.x) / 2);
    d = `M ${start.x} ${start.y} C ${start.x + dx} ${start.y}, ${end.x - dx} ${end.y}, ${end.x} ${end.y}`;
  } else {
    // in the same column: both on the right, round the outside
    start = { x: a.x + a.w, y: ya, side: 'right' };
    end = { x: b.x + b.w, y: yb, side: 'right' };
    const out = Math.max(a.x + a.w, b.x + b.w) + 40 + Math.min(40, Math.abs(ya - yb) / 8);
    d = `M ${start.x} ${start.y} C ${out} ${start.y}, ${out} ${end.y}, ${end.x} ${end.y}`;
  }
  return { id: r.id, relation: r.name, from: r.from, to: r.to, d, start, end, optional: r.optional, one: r.one, self };
}
