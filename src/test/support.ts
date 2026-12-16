// What the integration tests share: recording checks, waiting for things, and driving a table viewer from the extension host.
import { readFileSync } from 'node:fs';
import * as path from 'node:path';
import * as vscode from 'vscode';
import type { ConnectionProfile } from '../core/profiles.ts';
import type { ExtensionApi } from '../extension.ts';
import type { Node } from '../explorer/model.ts';
import type { TableController } from '../table/controller.ts';

export interface Check {
  name: string;
  ok: boolean;
  detail?: string;
}

export const checks: Check[] = [];
export const metrics: Record<string, number> = {};
export const check = (name: string, ok: boolean, detail?: unknown): void => void checks.push({ name, ok, detail: ok ? undefined : typeof detail === 'string' ? detail : JSON.stringify(detail) });
export const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
export const round = (n: number) => Math.round(n * 10) / 10;

/** Scales the phase suites' timing budgets on slow or shared machines (CI sets DBX_BENCH_TIMEOUT_SCALE=3); 1 at home. */
export const timeoutScale = (): number => {
  const v = Number(process.env.DBX_BENCH_TIMEOUT_SCALE ?? '');
  return Number.isFinite(v) && v > 0 ? v : 1;
};

export async function until<T>(what: string, fn: () => T | undefined | false | Promise<T | undefined | false>, timeoutMs = 20_000, everyMs = 50): Promise<T> {
  const started = Date.now();
  for (;;) {
    const value = await fn();
    if (value) return value as T;
    if (Date.now() - started > timeoutMs) throw new Error(`timed out waiting for ${what}`);
    await sleep(everyMs);
  }
}

export function devEnv(root: string): Record<string, string> {
  const text = readFileSync(path.join(root, 'dev', '.env'), 'utf8');
  return Object.fromEntries(text.split(/\r?\n/).filter((l) => l.includes('=') && !l.startsWith('#')).map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]));
}

export interface Target {
  profile: ConnectionProfile;
  password: string;
  main: string;
}

/** What the page reports about itself (see Viewer.probe in src/webview/table/main.ts). */
export interface Probe {
  table: string | null;
  rowCount: { value: number; exact: boolean };
  /** The columns that are shown, in the order they are shown (`cells` are in that order too). */
  columns: string[];
  /** Every column, as the table has them. */
  allColumns: string[];
  view: { sort: { column: string; desc: boolean }[]; filter: string; pending: boolean; switching: string | null };
  /** What the last window that arrived said about random access: `ready`, `building` or `unavailable`. */
  positioning: string;
  /** What the page keeps for itself between visits (its saved state). */
  saved: { view?: unknown; layout?: { order: string[]; hidden: string[] }; filterOpen?: boolean; binary?: Record<string, string>; peekHeight?: number };
  layout: { order: string[]; hidden: string[] };
  /** The headers as drawn, left to right: `sort` is their aria-sort, `mark` the arrow and rank text. */
  headers: { name: string; sort: string | null; mark: string; index: string | null }[];
  filterBar: { open: boolean; text: string; error: string; pressed: string | null };
  menu: { open: boolean; items: { label: string; disabled: boolean }[] };
  columnsPanel: { open: boolean; rows: { name: string; shown: boolean }[] };
  widths: number[];
  topRow: number;
  visible: [number, number];
  loading: boolean;
  drawn: boolean;
  /** Window requests on the wire. */
  pending: number;
  /** Times the host has (re)opened the table in this page. */
  opens: number;
  active: { row: number; col: number } | null;
  selected: { from: number; to: number } | null;
  cells: string[][];
  edit: {
    editable: boolean;
    pending: number;
    inserts: number;
    editing: boolean;
    editorText: string | null;
    editGroupHidden: boolean;
    save: string | null;
    enabled: { add: boolean; delete: boolean; null: boolean; default: boolean; save: boolean };
  };
  /** Rows in view that have something pending or wrong; `edited` are column indexes. */
  overlays: { row: number; state?: 'deleted' | 'inserted'; edited: number[]; problem?: string }[];
  footer: { rows: string; view: string; position: string; pending: string; message: string; busy: boolean };
  overlay: string | null;
  overlayText: string | null;
  banner: string | null;
  title: string;
  peek: { open: boolean; title: string; note: string; body: string; height: number };
  goto: { open: boolean; invalid: boolean };
  a11y: { grids: number; headers: number; gridcells: number; rowcount: string | null; colcount: string | null; activedescendant: string | null };
  countDisabled: boolean;
  nodes: number;
  domCells: number;
  heapMB: number | null;
  renders: number;
  timing: { firstWindowMs: number; firstQueryMs: number };
}

export type Timed = Probe & { ms: number };

export interface BenchResult {
  jumpMs: number[];
  scroll: { frames: number; fps: number; frameP50Ms: number; frameP95Ms: number; frameMaxMs: number; blankFrames: number; rowsScrolled: number };
  after: Probe;
}

export interface SidewaysResult {
  width: number;
  travelled: number;
  rows: number;
  cells: number;
  /** Changes made to the page (texts, attributes, elements moved) while scrolling across and back. */
  writes: number;
  writesPer100Px: number;
  fps: number;
  frameP95Ms: number;
  frameMaxMs: number;
  places: number;
  /** Places where what was drawn is not what drawing it all again gives. */
  mismatches: number;
  /** Places where the cells of a row were not in the order of the columns. */
  unordered: number;
  first: string;
}

export const median = (xs: number[]): number => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)] ?? 0;

export const summary = (p: Probe) => ({
  table: p.table, rows: p.rowCount, top: p.topRow, visible: p.visible, loading: p.loading, active: p.active, overlay: p.overlay, message: p.footer.message,
  pending: p.edit.pending, editing: p.edit.editing, overlays: p.overlays,
});

export type EditorKeys = { key?: string; shift?: boolean; alt?: boolean };

export class View {
  readonly controller: TableController;

  constructor(controller: TableController) {
    this.controller = controller;
  }

  private run<T = Probe>(op: string, args?: Record<string, unknown>, timeoutMs?: number): Promise<T> {
    return this.controller.test(op, args, timeoutMs) as Promise<T>;
  }

  probe = () => this.run('probe');
  wait = () => this.diagnosed(this.run<Timed>('wait'));
  goto = (row: number, col?: number) => this.diagnosed(this.run<Timed>('goto', { row, col }));
  jump = (row: number) => this.diagnosed(this.run<Timed>('jump', { row }));

  /** A page that never settles is much easier to understand with its state in the error. */
  private async diagnosed<T>(pending: Promise<T>): Promise<T> {
    try {
      return await pending;
    } catch (err) {
      const page = await this.run<Probe>('probe', undefined, 5000).then(
        (p) => JSON.stringify({ ...summary(p), drawn: p.drawn, inFlight: p.pending, text: p.overlayText }),
        () => 'the page does not answer',
      );
      throw new Error(`${err instanceof Error ? err.message : String(err)}; page: ${page}`);
    }
  }
  key = (key: string, mods: { ctrl?: boolean; shift?: boolean; alt?: boolean } = {}) => this.run('key', { key, ...mods });
  click = (target: string) => this.run('click', { target });
  peek = (open = true) => this.run('peek', { open });
  peekResize = (args: { dy?: number; key?: string }) => this.run('peekResize', args);
  count = () => this.run('count', undefined, 180_000);
  gotoSubmit = (text: string) => this.run<Timed>('gotoSubmit', { text });
  resize = (col: number, width: number) => this.run('resize', { col, width });
  bench = (args: { jumps: number[]; scrollMs: number; pxPerFrame: number }) => this.run<BenchResult>('bench', args, 300_000);
  sideways = (args: { pxPerFrame?: number } = {}) => this.run<SidewaysResult>('sideways', args, 120_000);
  /** Types into the open cell editor and/or presses a key in it. */
  editor = (args: { text?: string } & EditorKeys) => this.run('editor', args);
  paste = (text: string) => this.run('paste', { text });
  /** Clicks a column's header (Shift adds it to the sort), or opens its menu; answers once the rows have settled. */
  header = (name: string, mods: { shift?: boolean; menu?: boolean } = {}) => this.diagnosed(this.run<Timed>('header', { name, ...mods }, 240_000));
  /** Types a condition in the filter box and applies it (or only types it). */
  filter = (text: string, apply = true) => this.diagnosed(this.run<Timed>('filter', { text, apply }, 240_000));
  /** Chooses an item of the menu that is open. */
  menuChoose = (label: string) => this.diagnosed(this.run<Timed>('menuChoose', { label }, 240_000));
  columnCheck = (name: string) => this.run('columnCheck', { name });
  columnMove = (name: string, by: number) => this.run('columnMove', { name, by });

  /** Probes until `done` holds. `tolerant` swallows probes lost while the page is reloading. */
  async until(what: string, done: (p: Probe) => boolean, timeoutMs = 30_000, tolerant = false): Promise<Probe> {
    const started = Date.now();
    let last: Probe | undefined;
    for (;;) {
      try {
        last = await this.run<Probe>('probe', undefined, tolerant ? 2500 : undefined);
        if (done(last)) return last;
      } catch (err) {
        if (!tolerant) throw err;
      }
      if (Date.now() - started > timeoutMs) throw new Error(`timed out waiting for ${what}; last probe: ${JSON.stringify(last ? summary(last) : null)}`);
      await sleep(100);
    }
  }
}

export const node = (conn: string, schema: string, name: string): Node => ({ kind: 'object', conn, schema, name, objectKind: 'table', estimatedRows: null });

export async function openViewer(api: ExtensionApi, conn: string, schema: string, table: string): Promise<View> {
  await vscode.commands.executeCommand('dbx.table.open', node(conn, schema, table));
  const controller = await until(`the viewer of ${schema}.${table}`, () => api.tables.find({ conn, schema, table }));
  return new View(controller);
}

/** Closes every editor. A tab with pending changes asks what to do with them: here the answer is always "throw them away". */
export async function closeViewers(api: ExtensionApi): Promise<void> {
  for (let guard = 0; guard < 20; guard++) {
    const tabs = vscode.window.tabGroups.all.flatMap((group) => group.tabs);
    if (tabs.length === 0) break;
    const dirty = tabs.find((tab) => tab.isDirty);
    if (!dirty) {
      await vscode.commands.executeCommand('workbench.action.closeAllEditors');
      break;
    }
    // Bring it to the front, then revert and close it.
    if (dirty.input instanceof vscode.TabInputCustom) await vscode.commands.executeCommand('vscode.openWith', dirty.input.uri, dirty.input.viewType);
    else if (dirty.input instanceof vscode.TabInputText) await vscode.window.showTextDocument(dirty.input.uri, { viewColumn: dirty.group.viewColumn });
    await vscode.commands.executeCommand('workbench.action.revertAndCloseActiveEditor');
  }
  await until('all viewers to close', () => api.tables.controllers.size === 0, 10_000);
  // The viewer gives a table back as it was left (sort, filter, widths…): what a section leaves behind is not what the next one starts from.
  for (const conn of api.tableStates.connections()) api.tableStates.forget(conn);
}

export const rowCells = (p: Probe, row: number): string[] | undefined => {
  const index = row - p.visible[0];
  return index >= 0 && index < p.cells.length ? p.cells[index] : undefined;
};
export const cell = (p: Probe, row: number, column: string): string | undefined => rowCells(p, row)?.[p.columns.indexOf(column)];

export async function clipboardWhen(what: string, action: () => Promise<unknown>, accept: (text: string) => boolean): Promise<string> {
  await vscode.env.clipboard.writeText('');
  await action();
  return until(what, async () => {
    const text = await vscode.env.clipboard.readText();
    return accept(text) ? text : false;
  }, 20_000, 100);
}

/** Makes the count exact: tables with a trusted estimate are only counted on request. */
export async function exact(view: View): Promise<Probe> {
  let p = await view.probe();
  if (!p.rowCount.exact) {
    await view.count();
    p = await view.until('an exact row count', (q) => q.rowCount.exact, 120_000);
  }
  return p;
}

/**
 * A viewer nobody touches must stay still: a layout that corrects itself on every frame would burn CPU and flicker (that
 * is about 40 redraws in this window; the workbench settling its own layout may still cause one or two).
 */
export async function idle(view: View): Promise<boolean> {
  const before = await view.probe();
  await sleep(700);
  const after = await view.probe();
  return after.renders - before.renders <= 3;
}
