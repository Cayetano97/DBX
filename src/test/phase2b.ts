// Phase 2b integration test: sorting, filtering, hiding and moving columns, and writing the rows to a CSV file, in the table viewer
// inside a real VS Code, against both engines.
// Run by `npm run test:view` (bench/run-vscode.mjs suite=phase2b). Needs the dbx-spike containers with the 10M-row bench_rows table
// and the "edge" schema (dev/sql/*-edge-cases.sql); it rebuilds the `sandbox` schema for itself. Run `npm run build -- --production` first.
import { createReadStream, existsSync, mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { rawMssql, rawPg, type Raw } from '../../test/db/raw.ts';
import { dropSandbox, resetSandbox } from '../../test/db/sandbox.ts';
import type { WorkerClient } from '../core/workerClient.ts';
import type { ExtensionApi } from '../extension.ts';
import { moveBy, shownNames } from '../webview/table/layout.ts';
import { DEFAULT_CSV } from '../worker/csv.ts';
import type { EngineKind } from '../worker/protocol.ts';
import { cell, check, checks, clipboardWhen, closeViewers, devEnv, exact, median, metrics, node, openViewer, round, sleep, timeoutScale, until, type Probe, type Target, type View } from './support.ts';

interface Ctx {
  api: ExtensionApi;
  t: Target;
  engine: EngineKind;
  conn: string;
  raw: Raw;
  /** The same engine as the database tests call it. */
  name: 'postgres' | 'sql server';
  /** Where the files this run writes go. */
  folder: string;
}

const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);
const brief = (value: unknown): string => {
  const text = JSON.stringify(value) ?? 'undefined';
  return text.length > 300 ? `${text.slice(0, 300)}…` : text;
};

/** What a column shows in the rows that are in view (all of them, for a small table). */
const values = (p: Probe, column: string): (string | null)[] => {
  const at = p.columns.indexOf(column);
  return p.cells.map((row) => row[at]);
};
const header = (p: Probe, name: string) => p.headers.find((h) => h.name === name);
const labels = (p: Probe): string[] => p.menu.items.map((i) => i.label);

const open = async (ctx: Ctx, schema: string, table: string): Promise<View> => openViewer(ctx.api, ctx.conn, schema, table);

async function fresh(ctx: Ctx): Promise<void> {
  await resetSandbox({ name: ctx.name, password: ctx.t.password }, ctx.raw);
}

async function section(ctx: Ctx, name: string, body: () => Promise<void>): Promise<void> {
  try {
    await body();
  } catch (err) {
    check(`${ctx.engine}: ${name} ran to the end`, false, err instanceof Error ? (err.stack ?? err.message) : String(err));
  }
  await closeViewers(ctx.api).catch(() => undefined);
}

/** Does something that makes the host reopen the table (Refresh), then waits until the page shows it again. */
async function reloading(view: View, action: () => Promise<unknown>): Promise<Probe> {
  const before = (await view.probe()).opens;
  await action();
  await view.until('the table to be opened again', (p) => p.opens > before && p.overlay === null, 60_000, true);
  await view.wait();
  return view.until('the reopened table', (p) => p.overlay === null && !p.loading, 60_000, true);
}

/** Saves the way the user does (Ctrl+S). */
async function save(): Promise<void> {
  await Promise.resolve(vscode.commands.executeCommand('workbench.action.files.save')).catch(() => undefined);
}

/** Types a value into a cell the way a person does, and waits until the host has recorded it. */
async function change(view: View, row: number, column: string, text: string, pending: number): Promise<Probe> {
  const p = await view.probe();
  await view.goto(row, p.allColumns.indexOf(column));
  await view.key(text[0]);
  await view.editor({ text });
  await view.editor({ key: 'Enter' });
  return view.until(`${pending} pending row(s) after typing "${text}" in ${column}`, (q) => q.edit.pending === pending);
}

/** Stands in for the dialogs the export asks: which format, which file; and records what it says when it is done. */
function stubDialogs(): { choose: string; file: string | undefined; infos: string[]; errors: string[]; asked: string[]; restore(): void } {
  const w = vscode.window as unknown as Record<string, (...args: unknown[]) => unknown>;
  const real = { showQuickPick: w.showQuickPick, showSaveDialog: w.showSaveDialog, showInformationMessage: w.showInformationMessage, showErrorMessage: w.showErrorMessage };
  const stub = { choose: 'Comma-separated', file: undefined as string | undefined, infos: [] as string[], errors: [] as string[], asked: [] as string[], restore: () => void Object.assign(w, real) };
  w.showQuickPick = (items: unknown) => {
    stub.asked.push('format');
    return Promise.resolve((items as { label: string }[]).find((i) => i.label === stub.choose));
  };
  w.showSaveDialog = () => {
    stub.asked.push('file');
    return Promise.resolve(stub.file ? vscode.Uri.file(stub.file) : undefined);
  };
  w.showInformationMessage = (message: unknown) => {
    stub.infos.push(String(message));
    return Promise.resolve(undefined);
  };
  w.showErrorMessage = (message: unknown) => {
    stub.errors.push(String(message));
    return Promise.resolve(undefined);
  };
  return stub;
}

// ---- sorting ------------------------------------------------------------------------------------------------------------

async function sorting(ctx: Ctx): Promise<void> {
  const { engine, raw } = ctx;
  await fresh(ctx);
  const view = await open(ctx, 'sandbox', 'items');
  let p: Probe = await view.wait();
  const order = async (sql: string): Promise<(string | null)[]> => (await raw.rows(sql)).map((r) => r[0]);

  check(`${engine}: at first no column is sorted`, p.view.sort.length === 0 && p.headers.every((h) => h.sort === 'none') && p.footer.view === '', { sort: p.view.sort, headers: p.headers, footer: p.footer.view });

  p = await view.header('name');
  check(`${engine}: a click on a header sorts by that column, ascending`, same(values(p, 'name'), ['alpha', 'beta', 'delta', 'epsilon', 'gamma']) && header(p, 'name')?.sort === 'ascending', { names: values(p, 'name'), headers: p.headers.map((h) => h.sort) });
  check(`${engine}: the header and the footer say so`, header(p, 'name')?.mark === '' && p.footer.view === 'Sorted by name ▲', { mark: header(p, 'name')?.mark, footer: p.footer.view });
  check(`${engine}: the rows are the same, in another order`, p.rowCount.value === 5 && p.rowCount.exact, p.rowCount);

  p = await view.header('name');
  check(`${engine}: a second click turns it around`, same(values(p, 'name'), ['gamma', 'epsilon', 'delta', 'beta', 'alpha']) && header(p, 'name')?.sort === 'descending' && p.footer.view === 'Sorted by name ▼', { names: values(p, 'name'), footer: p.footer.view });
  p = await view.header('name');
  check(`${engine}: a third click takes the sort off`, same(values(p, 'name'), ['alpha', 'beta', 'gamma', 'delta', 'epsilon']) && p.view.sort.length === 0 && p.footer.view === '', { names: values(p, 'name'), sort: p.view.sort });

  // Several columns, with a column that has equal values (and NULL, which each engine puts where it puts it: the database is the oracle).
  await view.header('active');
  p = await view.header('name', { shift: true });
  p = await view.header('name', { shift: true });
  let expected = await order('SELECT name FROM sandbox.items ORDER BY active ASC, name DESC, id');
  check(`${engine}: Shift adds a column to the sort, and again turns it around`, same(values(p, 'name'), expected) && p.view.sort.length === 2 && header(p, 'active')?.mark === '1' && header(p, 'name')?.mark === '2', { names: values(p, 'name'), expected, headers: p.headers.filter((h) => h.sort !== 'none') });
  check(`${engine}: the footer lists the columns`, p.footer.view === 'Sorted by active ▲, name ▼', p.footer.view);

  p = await view.header('qty');
  expected = await order('SELECT name FROM sandbox.items ORDER BY qty ASC, id');
  check(`${engine}: a click without Shift replaces the whole sort`, same(values(p, 'name'), expected) && p.view.sort.length === 1 && header(p, 'active')?.sort === 'none', { names: values(p, 'name'), expected, sort: p.view.sort });

  // The keyboard: Alt+Down sorts by the column of the active cell, descending.
  await view.goto(0, p.allColumns.indexOf('price'));
  await view.key('ArrowDown', { alt: true });
  await view.until('the sort by price', (q) => q.view.sort[0]?.column === 'price' && !q.view.pending);
  p = await view.wait();
  expected = await order('SELECT name FROM sandbox.items ORDER BY price DESC, id');
  check(`${engine}: Alt+Down sorts by the active column, descending`, same(values(p, 'name'), expected) && p.view.sort[0].desc, { names: values(p, 'name'), expected });

  // The menu of a header.
  p = await view.header('qty', { menu: true });
  check(`${engine}: the right click on a header opens its menu`, p.menu.open && ['Sort ascending', 'Sort descending', 'Hide column'].every((l) => labels(p).includes(l)), p.menu);
  check(`${engine}: "Then by this" is offered while there is a sort`, p.menu.items.find((i) => i.label === 'Then by this, ascending')?.disabled === false, p.menu);
  p = await view.menuChoose('Sort descending');
  expected = await order('SELECT name FROM sandbox.items ORDER BY qty DESC, id');
  check(`${engine}: "Sort descending" in the menu does that`, same(values(p, 'name'), expected) && !p.menu.open, { names: values(p, 'name'), expected, menu: p.menu });
  p = await view.header('name', { menu: true });
  p = await view.menuChoose('Then by this, ascending');
  check(`${engine}: "Then by this" adds a column to the sort`, p.view.sort.length === 2 && p.view.sort[0].column === 'qty' && p.view.sort[1].column === 'name', p.view.sort);
  p = await view.header('qty', { menu: true });
  p = await view.menuChoose('Take out of the sort');
  check(`${engine}: "Take out of the sort" leaves the other columns`, p.view.sort.length === 1 && p.view.sort[0].column === 'name', p.view.sort);
  p = await view.header('name', { menu: true });
  p = await view.menuChoose('Clear the sort');
  check(`${engine}: "Clear the sort" goes back to the order of the key`, p.view.sort.length === 0 && same(values(p, 'name'), ['alpha', 'beta', 'gamma', 'delta', 'epsilon']), { sort: p.view.sort, names: values(p, 'name') });

  await closeViewers(ctx.api);

  // What the server cannot order by is not offered.
  const odd = engine === 'pg' ? 'j' : 't';
  await raw.run(engine === 'pg' ? 'CREATE TABLE sandbox.unsortable (id integer PRIMARY KEY, j json, p point)' : 'CREATE TABLE sandbox.unsortable (id int NOT NULL PRIMARY KEY, t text NULL, x xml NULL)');
  await raw.run(engine === 'pg' ? `INSERT INTO sandbox.unsortable VALUES (1, '{"a": 1}', '(1,2)'), (2, '{"b": 2}', '(3,4)')` : `INSERT INTO sandbox.unsortable VALUES (1, 'hello', '<a/>'), (2, 'world', '<b/>')`);
  const odds = await open(ctx, 'sandbox', 'unsortable');
  p = await odds.wait();
  p = await odds.header(odd);
  check(`${engine}: a column that cannot be sorted says so and changes nothing`, /cannot be sorted/.test(p.footer.message) && p.view.sort.length === 0, { message: p.footer.message, sort: p.view.sort });
  p = await odds.header(odd, { menu: true });
  check(`${engine}: its menu has the sort items greyed out`, p.menu.items.find((i) => i.label === 'Sort ascending')?.disabled === true && p.menu.items.find((i) => i.label === 'Sort descending')?.disabled === true, p.menu);
  p = await odds.menuChoose('Hide column');
  check(`${engine}: and the rest of the menu works`, !p.columns.includes(odd), p.columns);
  p = await odds.header('id');
  check(`${engine}: the table can still be sorted by the columns that can`, p.view.sort.length === 1 && p.view.sort[0].column === 'id', p.view.sort);
}

// ---- sorting and filtering bigger tables --------------------------------------------------------------------------------

async function bigger(ctx: Ctx): Promise<void> {
  const { engine } = ctx;
  // 100,000 rows with gaps in the key: past the first rows that are kept, so the order has to be worked out by the server
  let view = await open(ctx, 'edge', 'gappy');
  await view.wait();
  let p = await exact(view);
  await view.header('id');
  const began = performance.now();
  p = await view.header('id');
  check(`${engine}: gappy, sorted by id descending: the first row is the biggest`, cell(p, 0, 'id') === '700000' && cell(p, 1, 'id') === '699993', { first: p.cells.slice(0, 2), view: p.view.sort });
  metrics[`${engine}: gappy (100k rows) sort, first rows (ms)`] = round(performance.now() - began);
  const far = await view.goto(99_999);
  check(`${engine}: gappy, the last row of that order is the smallest id`, cell(far, 99_999, 'id') === '7', { active: far.active, cells: far.cells.slice(-2) });
  const mid = await view.goto(60_000);
  check(`${engine}: gappy, row 60,000 of that order is where the oracle says`, cell(mid, 60_000, 'id') === String((100_000 - 60_000) * 7), cell(mid, 60_000, 'id'));
  await view.header('v');
  p = await view.header('v', { menu: true });
  p = await view.menuChoose('Sort descending');
  check(`${engine}: gappy, sorting by a text column puts "v99999" first`, cell(p, 0, 'v') === 'v99999', p.cells.slice(0, 2));

  // A filter on it: the rows that meet it are counted, and the last of them is where it should be
  await view.filter('id % 14 = 0');
  p = await view.until('the rows the filter keeps to be counted', (s) => s.rowCount.exact, 60_000);
  check(`${engine}: gappy, a filter says how many rows it keeps`, p.rowCount.value === 50_000, p.rowCount);
  check(`${engine}: the footer says the rows are filtered and by what they are sorted`, p.footer.view === 'Sorted by v ▼ · Filtered', p.footer.view);
  p = await view.header('id');
  p = await view.header('id');
  const last = await view.goto(49_999);
  check(`${engine}: gappy, filtered and sorted by id descending, the last row is id 14`, cell(last, 49_999, 'id') === '14', cell(last, 49_999, 'id'));
  await closeViewers(ctx.api);

  // No key at all: rows are told apart by position, and a sort works all the same
  view = await open(ctx, 'edge', 'no_key');
  await view.wait();
  p = await exact(view);
  await view.header('a');
  p = await view.header('a');
  check(`${engine}: no_key, sorted descending by a: first row 50000`, cell(p, 0, 'a') === '50000', p.cells.slice(0, 2));
  const tail = await view.goto(49_999);
  check(`${engine}: no_key, and its last row is 1`, cell(tail, 49_999, 'a') === '1', cell(tail, 49_999, 'a'));
  check(`${engine}: no_key still warns about the missing key`, tail.banner !== null && /position/.test(tail.banner), tail.banner);
  p = await view.filter('a > 49990');
  check(`${engine}: no_key, a filter keeps ten rows`, p.rowCount.exact && p.rowCount.value === 10 && cell(p, 0, 'a') === '50000' && cell(p, 9, 'a') === '49991', { count: p.rowCount, rows: p.cells.slice(0, 10) });
  await closeViewers(ctx.api);

  // A key that is a unique index, not a primary key
  view = await open(ctx, 'edge', 'unique_only');
  await view.wait();
  await exact(view);
  await view.header('n');
  p = await view.header('n');
  const unique = await view.goto(29_999);
  check(`${engine}: unique_only, sorted by n descending: row 30,000 has n = 1`, cell(p, 0, 'n') === '30000' && cell(unique, 29_999, 'n') === '1', { first: cell(p, 0, 'n'), last: cell(unique, 29_999, 'n') });
}

// ---- filtering ----------------------------------------------------------------------------------------------------------

async function filtering(ctx: Ctx): Promise<void> {
  const { engine } = ctx;
  await fresh(ctx);
  const view = await open(ctx, 'sandbox', 'items');
  let p: Probe = await view.wait();
  const q = (name: string): string => (engine === 'pg' ? `"${name}"` : `[${name}]`);

  check(`${engine}: the filter box starts closed`, !p.filterBar.open && p.filterBar.pressed === 'false', p.filterBar);
  await vscode.commands.executeCommand('dbx.table.filter');
  p = await view.until('the filter box', (s) => s.filterBar.open, 10_000);
  check(`${engine}: the Filter command (Ctrl+F) opens the box`, p.filterBar.open && p.filterBar.pressed === 'true', p.filterBar);

  p = await view.filter('qty > 15');
  check(`${engine}: a condition keeps the rows that meet it`, same(values(p, 'name'), ['beta', 'delta', 'epsilon']) && p.rowCount.exact && p.rowCount.value === 3, { names: values(p, 'name'), count: p.rowCount });
  check(`${engine}: the footer and the button say the rows are filtered`, p.footer.view === 'Filtered' && p.footer.rows === '3 rows', { footer: p.footer, view: p.view });
  check(`${engine}: the box keeps the condition`, p.filterBar.text === 'qty > 15' && p.filterBar.error === '', p.filterBar);

  p = await view.filter('qty >');
  check(`${engine}: a condition the server does not accept is explained beside the box`, p.filterBar.error !== '' && p.view.filter === 'qty > 15' && same(values(p, 'name'), ['beta', 'delta', 'epsilon']), { error: p.filterBar.error, filter: p.view.filter, names: values(p, 'name') });
  p = await view.filter('nosuchcolumn = 1');
  check(`${engine}: so is a column that is not there, and the rows stay as they were`, /nosuchcolumn/i.test(p.filterBar.error) && same(values(p, 'name'), ['beta', 'delta', 'epsilon']), { error: p.filterBar.error, names: values(p, 'name') });
  p = await view.filter('qty > 1; DROP TABLE sandbox.items');
  check(`${engine}: a second statement is refused before anything is sent`, /";"/.test(p.filterBar.error) && p.view.filter === 'qty > 15', { error: p.filterBar.error, filter: p.view.filter });
  p = await view.filter('(qty > 1');
  check(`${engine}: so is a parenthesis that is never closed`, /never closed/.test(p.filterBar.error), p.filterBar.error);
  check(`${engine}: and nothing was dropped`, same(await ctx.raw.rows('SELECT count(*) FROM sandbox.items'), [['5']]));

  p = await view.filter('qty > 1000');
  check(`${engine}: a condition nothing meets shows an empty table that says why`, p.rowCount.exact && p.rowCount.value === 0 && p.overlay === 'empty' && /No row meets the filter/.test(p.overlayText ?? ''), { count: p.rowCount, overlay: p.overlay, text: p.overlayText });
  p = await view.filter('');
  check(`${engine}: an empty box takes the filter off`, p.rowCount.value === 5 && p.overlay === null && p.footer.view === '' && p.view.filter === '', { count: p.rowCount, overlay: p.overlay, footer: p.footer.view });

  // sorted and filtered
  await view.filter('qty > 15');
  p = await view.header('name');
  p = await view.header('name');
  check(`${engine}: a filter and a sort go together`, same(values(p, 'name'), ['epsilon', 'delta', 'beta']) && p.footer.view === 'Sorted by name ▼ · Filtered', { names: values(p, 'name'), footer: p.footer.view });
  p = await view.filter('');
  p = await view.header('name');

  // From a cell: "only this value" and "not this value", written as the condition they are
  await view.goto(1, p.allColumns.indexOf('name')); // beta
  p = (await view.key('ContextMenu')) as Probe;
  check(`${engine}: the menu key opens the menu of the active cell`, p.menu.open && labels(p).includes('Filter by this value') && labels(p).includes('Exclude this value'), p.menu);
  p = await view.menuChoose('Filter by this value');
  check(`${engine}: "Filter by this value" writes the condition and applies it`, p.filterBar.text === `${q('name')} = 'beta'` && same(values(p, 'name'), ['beta']), { text: p.filterBar.text, names: values(p, 'name') });
  await view.filter('');
  await view.goto(2, p.allColumns.indexOf('qty')); // gamma, qty NULL
  await view.key('ContextMenu');
  p = await view.menuChoose('Filter by this value');
  check(`${engine}: on a NULL it asks IS NULL`, p.filterBar.text === `${q('qty')} IS NULL` && same(values(p, 'name'), ['gamma']), { text: p.filterBar.text, names: values(p, 'name') });
  await view.filter('');
  await view.goto(0, p.allColumns.indexOf('name')); // alpha
  await view.key('ContextMenu');
  p = await view.menuChoose('Exclude this value');
  check(`${engine}: "Exclude this value" keeps the other rows`, p.filterBar.text === `${q('name')} <> 'alpha'` && same(values(p, 'name'), ['beta', 'gamma', 'delta', 'epsilon']), { text: p.filterBar.text, names: values(p, 'name') });
  await view.goto(0, p.allColumns.indexOf('qty')); // beta, qty 20
  await view.key('ContextMenu');
  p = await view.menuChoose('Exclude this value');
  check(`${engine}: a second one is added to the condition, and the NULLs stay`, p.filterBar.text === `(${q('name')} <> 'alpha') AND (${q('qty')} <> 20 OR ${q('qty')} IS NULL)` && same(values(p, 'name'), ['gamma', 'delta', 'epsilon']), { text: p.filterBar.text, names: values(p, 'name') });
  await view.filter('');

  // values that need care
  await view.goto(0, p.allColumns.indexOf('active'));
  await view.key('ContextMenu');
  p = await view.menuChoose('Filter by this value');
  const wanted = (await ctx.raw.rows(`SELECT name FROM sandbox.items WHERE ${engine === 'pg' ? 'active = TRUE' : 'active = 1'} ORDER BY id`)).map((r) => r[0]);
  check(`${engine}: a boolean is compared as a boolean`, same(values(p, 'name'), wanted), { text: p.filterBar.text, names: values(p, 'name'), wanted });
  await view.filter('');
  if (engine === 'pg') {
    await view.goto(0, p.allColumns.indexOf('doc'));
    p = (await view.key('ContextMenu')) as Probe;
    p = await view.menuChoose('Filter by this value');
    check(`${engine}: a json value cannot be filtered by, and the box says so`, /cannot be compared/.test(p.footer.message) && p.view.filter === '', { message: p.footer.message, filter: p.view.filter });
  }
}

// ---- hiding and moving columns ------------------------------------------------------------------------------------------

async function columns(ctx: Ctx): Promise<void> {
  const { engine } = ctx;
  await fresh(ctx);
  const view = await open(ctx, 'sandbox', 'items');
  let p: Probe = await view.wait();
  const all = p.allColumns;
  check(`${engine}: every column is shown at first`, same(p.columns, all) && p.layout.hidden.length === 0 && p.headers.length === all.length, { columns: p.columns, headers: p.headers.length });

  p = await view.header('note', { menu: true });
  check(`${engine}: the menu of a header offers to hide it`, p.menu.items.find((i) => i.label === 'Hide column')?.disabled === false && p.menu.items.find((i) => i.label === 'Show all columns')?.disabled === true, p.menu);
  p = await view.menuChoose('Hide column');
  check(`${engine}: a hidden column is gone from the grid, the headers and the count`, !p.columns.includes('note') && p.headers.length === all.length - 1 && p.layout.hidden.join() === 'note' && p.a11y.colcount === String(all.length - 1) && p.a11y.headers === all.length - 1, { columns: p.columns, headers: p.headers.length, layout: p.layout, a11y: p.a11y });
  check(`${engine}: the others are where they were, and their places are counted again`, same(p.columns, all.filter((c) => c !== 'note')) && same(p.headers.map((h) => h.index), p.columns.map((_, i) => String(i + 1))), { columns: p.columns, indexes: p.headers.map((h) => h.index) });

  // copying takes the columns that are shown, in the order they are shown
  await view.goto(0, 0);
  await view.key('ArrowDown', { shift: true });
  const text = await clipboardWhen(`${engine} the copied rows`, () => view.key('c', { ctrl: true }), (s) => s.split('\n').length === 2);
  check(`${engine}: copy leaves the hidden column out`, text.split('\n').every((line) => line.split('\t').length === p.columns.length), { text: text.slice(0, 200), shown: p.columns.length });
  const named = await clipboardWhen(`${engine} the copied rows with names`, () => view.key('c', { ctrl: true, shift: true }), (s) => s.split('\n').length === 3);
  check(`${engine}: and the names are the ones that are shown`, named.split('\n')[0] === p.columns.join('\t'), { first: named.split('\n')[0], columns: p.columns });
  await view.key('Escape');

  // the list of columns
  await view.click('columns');
  p = await view.until('the columns panel', (s) => s.columnsPanel.open);
  check(`${engine}: the Columns button opens a list of every column, with the hidden one unchecked`, p.columnsPanel.rows.length === all.length && p.columnsPanel.rows.find((r) => r.name === 'note')?.shown === false && p.columnsPanel.rows.filter((r) => r.shown).length === all.length - 1, p.columnsPanel.rows);
  await view.goto(0, all.indexOf('qty'));
  await view.columnCheck('qty');
  p = await view.until('qty to go', (s) => s.layout.hidden.includes('qty'));
  check(`${engine}: unchecking a column hides it`, !p.columns.includes('qty') && p.active !== null && all[p.active.col] !== 'qty', { columns: p.columns, active: p.active });
  const before = p.layout;
  await view.columnMove('price', -1);
  p = await view.until('price to move', (s) => !same(s.layout.order, before.order));
  const after = moveBy(before, 'price', -1);
  check(`${engine}: the arrows move a column one place among the ones that are shown`, same(p.layout.order, after.order) && same(p.columns, shownNames(after)), { layout: p.layout, expected: after, columns: p.columns });
  check(`${engine}: the rows follow the new order`, cell(p, 0, 'price') === '1.50' && cell(p, 0, 'name') === 'alpha' && p.cells[0].length === p.columns.length, p.cells[0]);
  await view.columnMove('price', 1);
  p = await view.until('price to go back', (s) => same(s.layout.order, before.order));
  p = await view.header('id', { menu: true });
  p = await view.menuChoose('Show all columns');
  check(`${engine}: "Show all columns" brings them all back, where they were`, same(p.columns, all) && p.layout.hidden.length === 0, { columns: p.columns, layout: p.layout });

  // one column is always left
  p = await view.probe();
  for (const name of all) if (name !== 'id') await view.columnCheck(name);
  p = await view.until('only the key to be left', (s) => s.columns.length === 1);
  await view.columnCheck('id');
  p = await view.probe();
  check(`${engine}: the last column cannot be hidden`, same(p.columns, ['id']) && p.columnsPanel.rows.find((r) => r.name === 'id')?.shown === true, { columns: p.columns, rows: p.columnsPanel.rows });
  await view.click('columns-all');
  p = await view.until('every column', (s) => s.columns.length === all.length);
  check(`${engine}: "Show all" in the list does it too`, same(p.columns, all), p.columns);
  await view.click('columns');
  p = await view.until('the panel to close', (s) => !s.columnsPanel.open);
  check(`${engine}: the Columns button closes the list`, !p.columnsPanel.open);
}

// ---- what lasts ---------------------------------------------------------------------------------------------------------

async function lasting(ctx: Ctx): Promise<void> {
  const { engine, raw, conn } = ctx;
  await fresh(ctx);
  let view = await open(ctx, 'sandbox', 'items');
  let p: Probe = await view.wait();
  const order = async (sql: string): Promise<(string | null)[]> => (await raw.rows(sql)).map((r) => r[0]);

  await view.header('name');
  await view.header('name');
  await view.filter('qty > 15');
  p = await view.header('note', { menu: true });
  p = await view.menuChoose('Hide column');
  const before = p;
  check(`${engine}: a sort, a filter and a hidden column are on`, same(values(p, 'name'), ['epsilon', 'delta', 'beta']) && p.layout.hidden.join() === 'note', { names: values(p, 'name'), layout: p.layout });

  // Refresh opens the table again: the person's view comes back with it
  p = await reloading(view, () => view.click('refresh'));
  check(`${engine}: Refresh keeps the sort and the filter`, same(p.view.sort, before.view.sort) && p.view.filter === 'qty > 15' && same(values(p, 'name'), ['epsilon', 'delta', 'beta']), { view: p.view, names: values(p, 'name') });
  check(`${engine}: and the hidden column`, p.layout.hidden.join() === 'note' && !p.columns.includes('note'), p.layout);
  check(`${engine}: and the box shows the condition`, p.filterBar.open && p.filterBar.text === 'qty > 15', p.filterBar);
  check(`${engine}: the host has the same view (it comes back when the session does)`, same(view.controller.snapshot().view, { sort: [{ column: 'name', desc: true }], filter: 'qty > 15' }), view.controller.snapshot().view);

  p = await view.probe();
  check(`${engine}: the page keeps the layout for itself, to have it back when it is rebuilt`, same(p.saved.layout?.hidden, ['note']) && same((p.saved.view as { filter?: string } | undefined)?.filter, 'qty > 15'), p.saved);

  // The page is thrown away when its tab is hidden: the layout comes back from its saved state, the view from the host
  const other = await vscode.workspace.openTextDocument({ language: 'plaintext' });
  await vscode.window.showTextDocument(other, { viewColumn: vscode.ViewColumn.One, preview: false });
  await sleep(800);
  await vscode.commands.executeCommand('dbx.table.open', node(conn, 'sandbox', 'items'));
  await until('the table tab to be active again', () => vscode.window.tabGroups.activeTabGroup.activeTab?.label === 'items', 10_000);
  p = await view.until('the page to come back', (s) => s.table === 'sandbox.items' && !s.loading && s.cells.length > 0, 30_000, true);
  check(`${engine}: a page that was thrown away and rebuilt has the same sort, filter and columns`, p.view.filter === 'qty > 15' && p.view.sort[0]?.column === 'name' && p.layout.hidden.join() === 'note' && same(values(p, 'name'), ['epsilon', 'delta', 'beta']), { view: p.view, layout: p.layout, names: values(p, 'name'), saved: p.saved });

  // An edit in a sorted view: the row stays where it is until the change is saved, then it goes where the sort puts it
  await view.filter('');
  await view.header('name');
  p = await view.header('qty');
  const row = values(p, 'name').indexOf('beta');
  const oldOrder = values(p, 'name');
  p = await change(view, row, 'qty', '5', 1);
  check(`${engine}: an edit does not move its row while it is pending`, same(values(p, 'name'), oldOrder) && cell(p, row, 'qty') === '5', { names: values(p, 'name'), qty: cell(p, row, 'qty') });
  await save();
  const expected = await order('SELECT name FROM sandbox.items ORDER BY qty ASC, id');
  p = await view.until('the rows to be put where the sort says', (s) => s.edit.pending === 0 && same(values(s, 'name'), expected) && !s.loading, 30_000, true);
  check(`${engine}: once saved, it goes where the sort puts it`, same(values(p, 'name'), expected) && p.view.sort[0]?.column === 'qty', { names: values(p, 'name'), expected });
  check(`${engine}: and the sort is still on`, p.footer.view === 'Sorted by qty ▲', p.footer.view);
  await view.header('qty'); // descending, then
  await view.header('qty'); // off
  // a new row is added after the rows the view shows
  p = await view.filter('qty >= 20');
  const kept = p.rowCount.value;
  await view.click('add-row');
  p = await view.until('the new row', (s) => s.edit.inserts === 1 && s.overlays.some((o) => o.state === 'inserted'), 30_000);
  check(`${engine}: a new row goes after the ones the filter keeps`, kept >= 1 && p.rowCount.value === kept && p.overlays.find((o) => o.state === 'inserted')?.row === kept, { kept, count: p.rowCount, overlays: p.overlays });
  view.controller.revert();
  await view.until('the pending rows to go', (s) => s.edit.pending === 0);
}

// ---- export -------------------------------------------------------------------------------------------------------------

const EXPECTED_ITEMS = ['id,name,qty', '1,alpha,10', '2,beta,20', '3,gamma,', '4,delta,40', '5,epsilon,50'].join('\r\n') + '\r\n';

async function exporting(ctx: Ctx): Promise<void> {
  const { engine, folder } = ctx;
  await fresh(ctx);
  const dialogs = stubDialogs();
  try {
    const view = await open(ctx, 'sandbox', 'items');
    let p: Probe = await view.wait();
    let n = 0;
    const target = (): string => path.join(folder, `${engine}-${++n}.csv`);

    // the table as it is
    dialogs.file = target();
    const outcome = await view.controller.exportCsv(['id', 'name', 'qty']);
    check(`${engine}: the export asks which format, then which file`, same(dialogs.asked, ['format', 'file']), dialogs.asked);
    check(`${engine}: the file has the header and every row, NULL as nothing`, outcome !== undefined && readFileSync(dialogs.file, 'utf8') === EXPECTED_ITEMS, outcome && readFileSync(dialogs.file, 'utf8'));
    check(`${engine}: the result says how many rows and bytes`, outcome?.result.rows === 5 && outcome.result.bytes === Buffer.byteLength(EXPECTED_ITEMS) && !outcome.result.cancelled, outcome?.result);
    check(`${engine}: a message says where the file is`, dialogs.infos.some((m) => m.includes('Exported 5 rows') && m.includes(vscode.Uri.file(dialogs.file ?? '?').fsPath)), dialogs.infos);
    check(`${engine}: nothing is left beside the file`, readdirSync(folder).every((f) => !f.endsWith('.dbx-part')), readdirSync(folder));

    // what the person gave up on
    dialogs.asked.length = 0;
    dialogs.file = undefined;
    const filesBefore = readdirSync(folder).length;
    const given = await view.controller.exportCsv(['id']);
    check(`${engine}: giving up at the file dialog writes nothing`, given === undefined && dialogs.asked.includes('file') && readdirSync(folder).length === filesBefore, { given, asked: dialogs.asked });
    dialogs.file = path.join(folder, 'no', 'such', 'folder', 'x.csv');
    const failed = await view.controller.exportCsv(['id']).then(() => undefined, (err: unknown) => (err instanceof Error ? err.message : String(err)));
    check(`${engine}: a file that cannot be made is an error, said once`, /ENOENT/.test(failed ?? '') && dialogs.errors.some((m) => /ENOENT/.test(m)), { failed, errors: dialogs.errors });
    const none = await view.controller.exportCsv(['nope']).then(() => undefined, (err: unknown) => (err instanceof Error ? err.message : String(err)));
    check(`${engine}: columns the table does not have are refused`, /no columns/i.test(none ?? ''), none);

    // the format
    dialogs.choose = 'Semicolon-separated, for Excel';
    dialogs.file = target();
    await view.controller.exportCsv(['id', 'name', 'qty']);
    const excel = readFileSync(dialogs.file);
    check(`${engine}: the Excel format has a byte order mark and semicolons`, excel[0] === 0xef && excel[1] === 0xbb && excel[2] === 0xbf && excel.subarray(3).toString('utf8').startsWith('id;name;qty\r\n1;alpha;10\r\n'), excel.subarray(0, 40).toString('latin1'));
    dialogs.choose = 'Tab-separated';
    dialogs.file = target();
    await view.controller.exportCsv(['id', 'name']);
    check(`${engine}: the tab format separates with tabs`, readFileSync(dialogs.file, 'utf8').startsWith('id\tname\r\n1\talpha\r\n'), readFileSync(dialogs.file, 'utf8').slice(0, 40));
    dialogs.choose = 'Comma-separated';

    // the settings
    const config = vscode.workspace.getConfiguration('dbx');
    await config.update('export.nullText', 'NULL', vscode.ConfigurationTarget.Global);
    await config.update('export.newline', 'lf', vscode.ConfigurationTarget.Global);
    await config.update('export.header', false, vscode.ConfigurationTarget.Global);
    try {
      dialogs.file = target();
      await view.controller.exportCsv(['id', 'name', 'qty']);
      check(`${engine}: the settings decide the header, the end of line and what NULL is written as`, readFileSync(dialogs.file, 'utf8') === '1,alpha,10\n2,beta,20\n3,gamma,NULL\n4,delta,40\n5,epsilon,50\n', readFileSync(dialogs.file, 'utf8'));
    } finally {
      await config.update('export.nullText', undefined, vscode.ConfigurationTarget.Global);
      await config.update('export.newline', undefined, vscode.ConfigurationTarget.Global);
      await config.update('export.header', undefined, vscode.ConfigurationTarget.Global);
    }

    // what is on screen is what is written: the command asks the page, which says which columns are shown and in what order
    await view.header('name');
    await view.header('name');
    await view.filter('qty > 15');
    for (const name of p.allColumns) if (!['id', 'name', 'qty'].includes(name)) await view.header(name, { menu: true }).then(() => view.menuChoose('Hide column'));
    await view.click('columns');
    await view.until('the columns panel', (s) => s.columnsPanel.open);
    await view.columnMove('qty', -1);
    await view.until('qty to move', (s) => s.columns.join() === 'id,qty,name');
    await view.click('columns');
    dialogs.file = target();
    const file = dialogs.file;
    await vscode.commands.executeCommand('dbx.table.exportCsv');
    await until('the file the command asked for', () => existsSync(file) && dialogs.infos.some((m) => m.includes(vscode.Uri.file(file).fsPath)), 30_000);
    check(`${engine}: the command writes what is on screen: its columns in their order, its rows in their order, only the ones the filter keeps`, readFileSync(file, 'utf8') === 'id,qty,name\r\n5,50,epsilon\r\n4,40,delta\r\n2,20,beta\r\n', readFileSync(file, 'utf8'));

    // pending changes are not in the file, and the message says so
    p = await view.probe();
    await view.filter('');
    await change(view, 0, 'qty', '77', 1);
    dialogs.file = target();
    const mark = dialogs.infos.length;
    const pending = await view.controller.exportCsv(['id', 'qty']);
    check(`${engine}: with changes pending the file has what the database has, and the message says so`, pending !== undefined && !readFileSync(dialogs.file, 'utf8').includes('77') && dialogs.infos.slice(mark).some((m) => /pending change is not in it/.test(m)), { infos: dialogs.infos.slice(mark) });
    view.controller.revert();
    await view.until('the pending row to go', (s) => s.edit.pending === 0);
  } finally {
    dialogs.restore();
  }
}

// ---- the 10M-row table --------------------------------------------------------------------------------------------------

async function untilReady(view: View, label: string): Promise<number> {
  const started = performance.now();
  for (let i = 0; i < 400 * timeoutScale(); i++) {
    // a window that is not in the first rows, and a different one each time, so that each is asked of the server
    const p = await view.goto(10_000 + i * 600);
    if (p.positioning === 'ready') return performance.now() - started;
    await sleep(500);
  }
  throw new Error(`${label}: the order was not ready in time`);
}

async function lines(file: string): Promise<number> {
  let count = 0;
  for await (const chunk of createReadStream(file)) for (const byte of chunk as Buffer) if (byte === 0x0a) count++;
  return count;
}

async function big(ctx: Ctx): Promise<void> {
  const { api, engine, raw, t, folder } = ctx;
  const dialogs = stubDialogs();
  try {
    const view = await open(ctx, t.main, 'bench_rows');
    let p: Probe = await view.wait();
    const session = (view.controller as unknown as { session: number }).session;
    const timed = async <T>(what: string, fn: () => Promise<T>): Promise<T> => {
      const started = performance.now();
      const result = await fn();
      metrics[`${engine}: ${what} (ms)`] = round(performance.now() - started);
      return result;
    };

    // by the key, backwards: the index answers at once
    await view.header('id');
    let started = performance.now();
    p = await timed('10M rows, sorted by the key descending, first rows on screen', () => view.header('id'));
    check(`${engine}: 10M rows by id descending: the first rows are the last ids, within a second`, cell(p, 0, 'id') === '10000000' && cell(p, 1, 'id') === '9999999' && performance.now() - started < 1000, p.cells.slice(0, 2));

    // by a column nothing indexes: the server sorts every row (order_no happens to be in the order of id, so the answer is known)
    p = await view.header('order_no', { menu: true });
    started = performance.now();
    p = await timed('10M rows, sorted by a column with no index, first rows on screen', () => view.menuChoose('Sort descending'));
    const firstRows = performance.now() - started;
    // The budgets scale on slow or shared machines (DBX_BENCH_TIMEOUT_SCALE, set in CI): a just-seeded server sorts from a cold page cache there.
    check(`${engine}: sorted by order_no descending, the first rows are the last ids (the server sorts all 10M rows: within ${30 * timeoutScale()} s)`, cell(p, 0, 'id') === '10000000' && cell(p, 1, 'id') === '9999999' && firstRows < 30_000 * timeoutScale(), { first: p.cells.slice(0, 2), ms: firstRows });
    const written = await untilReady(view, 'order_no');
    metrics[`${engine}: that sort, the rest of the order written down (ms)`] = round(written);
    check(`${engine}: and the rest of the order is written down within ${2 * timeoutScale()} minutes`, written < 120_000 * timeoutScale(), written);
    const deep = await timed('that sort, first jump to row 5,000,000', () => view.goto(5_000_000));
    check(`${engine}: row 5,000,000 of that order is id 5,000,000`, cell(deep, 5_000_000, 'id') === '5000000', cell(deep, 5_000_000, 'id'));
    await exact(view);
    const tail = await view.goto(9_999_999);
    check(`${engine}: and the last row is id 1`, cell(tail, 9_999_999, 'id') === '1', { active: tail.active, count: tail.rowCount, last: tail.cells.slice(-1) });
    const perf = await view.bench({ jumps: [1_000_000, 2_500_000, 7_500_000, 9_900_000, 100, 6_000_000], scrollMs: 2000, pxPerFrame: 40 });
    metrics[`${engine}: sorted, warm jump, rows on screen, median (ms)`] = round(median(perf.jumpMs));
    metrics[`${engine}: sorted, sustained scroll, frames per second`] = round(perf.scroll.fps);
    metrics[`${engine}: sorted, sustained scroll, frame time p95 (ms)`] = round(perf.scroll.frameP95Ms);
    check(`${engine}: with the order written down, warm jumps put rows on screen within 250 ms (median)`, median(perf.jumpMs) <= 250, perf.jumpMs);
    check(`${engine}: and scrolling holds 55+ fps with 95% of frames under 20 ms`, perf.scroll.fps >= 55 && perf.scroll.frameP95Ms <= 20, perf.scroll);
    check(`${engine}: the page stays under 30 MB of heap`, perf.after.heapMB === null || perf.after.heapMB < 30, perf.after.heapMB);
    await view.goto(0);

    // a filter that keeps few rows, found by reading the table
    const few = (await raw.rows('SELECT count(*), max(id) FROM bench_rows WHERE customer_id = 12345'))[0];
    started = performance.now();
    p = await timed('a filter that keeps about 100 of 10M rows, until its rows are on screen', () => view.filter('customer_id = 12345'));
    check(`${engine}: that filter keeps the rows the database says it does, and shows them within ${10 * timeoutScale()} s`, performance.now() - started < 10_000 * timeoutScale() &&  p.rowCount.exact && String(p.rowCount.value) === few[0] && cell(p, 0, 'id') === few[1], { count: p.rowCount, expected: few, first: cell(p, 0, 'id') });
    // and one that keeps most of them: with the order of the key, where the index hands the rows over, and then with the sort that has none
    const active = engine === 'pg' ? 'is_active = true' : 'is_active = 1';
    const newest = (await raw.rows(`SELECT max(id) FROM bench_rows WHERE ${active}`))[0][0];
    await view.header('id', { menu: true });
    await view.menuChoose('Sort descending');
    started = performance.now();
    p = await timed('a filter that keeps most of 10M rows, sorted by the key, until its rows are on screen', () => view.filter(active));
    check(`${engine}: a filter that keeps most rows, sorted by the key, shows them within 2 s, the biggest id first`, cell(p, 0, 'id') === newest && performance.now() - started < 2000, { first: cell(p, 0, 'id'), expected: newest, ms: performance.now() - started });
    const rows = (await raw.rows(`SELECT count(*) FROM bench_rows WHERE ${active}`))[0][0];
    await timed('counting what that filter keeps', async () => {
      await view.count();
      p = await view.until('the exact count', (s) => s.rowCount.exact, 180_000);
    });
    check(`${engine}: the exact count of the rows it keeps is the database's`, String(p.rowCount.value) === rows, { count: p.rowCount, expected: rows });
    await view.header('order_no', { menu: true });
    started = performance.now();
    p = await timed('that filter and a sort with no index, first rows on screen', () => view.menuChoose('Sort descending'));
    check(`${engine}: the same filter sorted by a column with no index: the server sorts what the filter keeps, within ${30 * timeoutScale()} s`, cell(p, 0, 'id') === newest && performance.now() - started < 30_000 * timeoutScale(), { first: cell(p, 0, 'id'), expected: newest, ms: performance.now() - started });
    await view.filter('');

    // two million rows to a file, in the order of the key
    p = await view.header('id', { menu: true });
    await view.menuChoose('Sort ascending');
    await view.filter('id <= 2000000');
    dialogs.file = path.join(folder, `${engine}-2m.csv`);
    const rss = process.memoryUsage().rss;
    const outcome = await view.controller.exportCsv(['id', 'customer_id', 'order_no', 'status', 'amount', 'name']);
    const grown = (process.memoryUsage().rss - rss) / 1048576;
    const result = outcome?.result;
    metrics[`${engine}: export 2M rows (ms)`] = round(result?.ms ?? -1);
    metrics[`${engine}: export 2M rows, thousand rows a second`] = round((result?.rows ?? 0) / (result?.ms ?? 1));
    metrics[`${engine}: export 2M rows, megabytes written`] = round((result?.bytes ?? 0) / 1048576);
    metrics[`${engine}: extension host memory growth during that export (MB)`] = round(grown);
    check(`${engine}: 2M rows are written at 100,000 rows a second or more`, (result?.rows ?? 0) / ((result?.ms ?? 1) / 1000) >= 100_000, { rows: result?.rows, ms: result?.ms });
    check(`${engine}: 2,000,000 rows were written, and the size on disk is the one reported`, result?.rows === 2_000_000 && statSync(dialogs.file).size === result.bytes && !result.cancelled, result);
    check(`${engine}: the file has a line for each row and one for the header`, (await lines(dialogs.file)) === 2_000_001);
    const head = readFileSync(dialogs.file, 'utf8').slice(0, 200).split('\r\n');
    check(`${engine}: it starts with the header and the first rows in key order`, head[0] === 'id,customer_id,order_no,status,amount,name' && head[1].startsWith('1,') && head[2].startsWith('2,'), head.slice(0, 3));
    check(`${engine}: writing 2M rows does not make the extension host grow by more than 150 MB`, grown < 150, grown);
    // and a second time the memory is the same one again: nothing is kept from an export that is over
    dialogs.file = path.join(folder, `${engine}-2m-again.csv`);
    const again = process.memoryUsage().rss;
    await view.controller.exportCsv(['id', 'customer_id', 'order_no', 'status', 'amount', 'name']);
    const grownAgain = (process.memoryUsage().rss - again) / 1048576;
    metrics[`${engine}: extension host memory growth during a second export of the same rows (MB)`] = round(grownAgain);
    check(`${engine}: a second export of the same rows needs no more memory (growth under 60 MB)`, grownAgain < 60, grownAgain);
    await view.filter('');

    // stopping an export that is still waiting for the server to sort: it stops, and leaves no file
    const sortedBy = await view.header('order_no', { menu: true }).then(() => view.menuChoose('Sort descending'));
    void sortedBy;
    const job = { path: path.join(folder, `${engine}-cancelled.csv`), columns: ['id', 'order_no'], options: DEFAULT_CSV };
    const stopAt = performance.now() + 900;
    setTimeout(() => void api.manager.cancelExport(session, 9001), 900);
    const stopped = await api.manager.exportCsv(session, 9001, job);
    const took = performance.now() - stopAt;
    metrics[`${engine}: an export of 10M sorted rows, stopped: time from Cancel to the end (ms)`] = round(took);
    check(`${engine}: a cancelled export says so, writes nothing and stops within 3 s of being told`, stopped.cancelled && !existsSync(job.path) && !existsSync(`${job.path}.dbx-part`) && took < 3000, { stopped, took });
    p = await view.goto(0);
    check(`${engine}: the viewer goes on working after that`, p.cells.length > 0, summaryOf(p));
  } finally {
    dialogs.restore();
  }
  await closeViewers(api);
}

const summaryOf = (p: Probe) => ({ table: p.table, rows: p.rowCount, view: p.view, message: p.footer.message });

// ---- run ----------------------------------------------------------------------------------------------------------------

const SECTIONS = ['sorting', 'bigger', 'filtering', 'columns', 'lasting', 'export', 'big'];

export async function run(): Promise<void> {
  const out = process.env.DBX_BENCH_OUT;
  if (!out) throw new Error('DBX_BENCH_OUT is not set');
  let fatal: string | undefined;
  try {
    const extension = vscode.extensions.getExtension<ExtensionApi>('CayetanoLopez.dbx');
    if (!extension) throw new Error('extension CayetanoLopez.dbx not found');
    const api = await extension.activate();
    const env = devEnv(extension.extensionPath);
    const { store, manager } = api;

    const commands = await vscode.commands.getCommands(true);
    for (const id of ['dbx.table.filter', 'dbx.table.exportCsv']) check(`command registered: ${id}`, commands.includes(id));
    const config = vscode.workspace.getConfiguration('dbx');
    check('export settings contributed with their defaults', config.get('export.header') === true && config.get('export.nullText') === '' && config.get('export.newline') === 'crlf', { header: config.get('export.header'), nullText: config.get('export.nullText'), newline: config.get('export.newline') });

    // Every table session that is opened has to be closed again.
    const worker = (manager as unknown as { worker: WorkerClient }).worker;
    const realCall = worker.call.bind(worker);
    const sessions = { opened: 0, closed: 0 };
    worker.call = (async (type, params) => {
      if (type === 'closeSession') sessions.closed++;
      const result = await realCall(type, params);
      if (type === 'openTable') sessions.opened++;
      return result;
    }) as typeof worker.call;

    const targets: Target[] = [
      { profile: { id: 'it-pg', name: 'IT Postgres', engine: 'pg', host: '127.0.0.1', port: 55432, database: 'dbx', user: 'dbx', ssl: 'disable' }, password: env.DBX_PG_PASSWORD, main: 'public' },
      { profile: { id: 'it-sql', name: 'IT SQL Server', engine: 'mssql', host: '127.0.0.1', port: 41433, database: 'dbx', user: 'sa', encrypt: true, trustServerCertificate: true }, password: env.DBX_MSSQL_PASSWORD, main: 'dbo' },
    ];
    // `only=pg,sorting` (bench/run-vscode.mjs) narrows the run to engines (pg, mssql) and sections (sorting, bigger, filtering,
    // columns, lasting, export, big); a kind that is not named is not narrowed.
    const only = (process.env.DBX_BENCH_ONLY ?? '').split(',').filter(Boolean);
    const narrowed = (names: string[]) => only.some((name) => names.includes(name));
    const wants = (name: string) => only.includes(name) || !narrowed(['pg', 'mssql'].includes(name) ? ['pg', 'mssql'] : SECTIONS);
    const engines = targets.filter((t) => wants(t.profile.engine));
    for (const t of targets) await store.add(t.profile, t.password);
    const folder = mkdtempSync(path.join(tmpdir(), 'dbx-view-'));

    for (const t of engines) {
      const config2 = { engine: t.profile.engine, host: '127.0.0.1', port: t.profile.port!, user: t.profile.user, password: t.password, database: 'dbx', trustServerCertificate: true } as const;
      const raw = await (t.profile.engine === 'pg' ? rawPg(config2) : rawMssql(config2));
      const ctx: Ctx = { api, t, engine: t.profile.engine, conn: t.profile.id, raw, name: t.profile.engine === 'pg' ? 'postgres' : 'sql server', folder };
      try {
        if (wants('sorting')) await section(ctx, 'sorting', () => sorting(ctx));
        if (wants('bigger')) await section(ctx, 'sorting and filtering bigger tables', () => bigger(ctx));
        if (wants('filtering')) await section(ctx, 'filtering', () => filtering(ctx));
        if (wants('columns')) await section(ctx, 'hiding and moving columns', () => columns(ctx));
        if (wants('lasting')) await section(ctx, 'what lasts', () => lasting(ctx));
        if (wants('export')) await section(ctx, 'exporting', () => exporting(ctx));
        if (wants('big')) await section(ctx, 'the 10M-row table', () => big(ctx));
      } finally {
        await dropSandbox({ name: ctx.name, password: t.password }, raw).catch(() => undefined);
        await raw.close();
      }
    }

    await sleep(500);
    check('every table session that was opened was closed', sessions.opened > (only.length === 0 ? 20 : 0) && sessions.opened === sessions.closed, sessions);
    check('no export left a half-written file behind', readdirSync(folder).every((f) => !f.endsWith('.dbx-part')), readdirSync(folder));
    worker.call = realCall;
    for (const t of targets) {
      await manager.disconnect(t.profile.id);
      await store.remove(t.profile.id);
    }
    metrics['extension host rss (MB)'] = Math.round(process.memoryUsage().rss / 1048576);
  } catch (err) {
    fatal = err instanceof Error ? err.stack : String(err);
  }
  const failed = checks.filter((c) => !c.ok);
  writeFileSync(out, JSON.stringify({ passed: checks.length - failed.length, failed: failed.length, fatal, failures: failed, metrics, checks: checks.map((c) => c.name) }, null, 2));
  if (fatal || failed.length > 0) throw new Error(fatal ?? `${failed.length} checks failed: ${failed.map((c) => `${c.name} (${c.detail ?? ''})`).join('; ')}`);
}
