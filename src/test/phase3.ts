// Phase 3 integration test: editing table data inside a real VS Code, against both engines.
// Run by `npm run test:edit` (bench/run-vscode.mjs suite=phase3). Needs the dbx-spike containers and the "edge" schema
// (dev/sql/*-edge-cases.sql); it builds its own `sandbox` schema, so nothing else in the databases is changed. Run
// `npm run build -- --production` first.
import { writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { rawMssql, rawPg, type Raw } from '../../test/db/raw.ts';
import { dropSandbox, resetSandbox } from '../../test/db/sandbox.ts';
import type { WorkerClient } from '../core/workerClient.ts';
import type { ExtensionApi } from '../extension.ts';
import type { EngineKind } from '../worker/protocol.ts';
import { KEEP_ON, NEVER_AGAIN, TURN_OFF } from '../table/autoSave.ts';
import { rowId, textValue, type Entry } from '../table/changes.ts';
import { cell, check, checks, closeViewers, devEnv, metrics, node, openViewer, round, sleep, until, type Probe, type Target, type View } from './support.ts';

interface Ctx {
  api: ExtensionApi;
  t: Target;
  engine: EngineKind;
  conn: string;
  raw: Raw;
}

// What happened, in order: the tail of it explains a section that went wrong (and goes into the results file).
const trace: string[] = [];
const began = Date.now();
const note = (what: string): void => void trace.push(`+${Date.now() - began} ${what}`);
const brief = (value: unknown): string => {
  const text = JSON.stringify(value) ?? 'undefined';
  return text.length > 240 ? `${text.slice(0, 240)}…` : text;
};

type Loose = Record<string, (...args: unknown[]) => unknown>;

/** Logs what VS Code asks the provider to do with a document. */
function instrument(api: ExtensionApi): void {
  const provider = api.tables as unknown as Loose;
  for (const name of ['openCustomDocument', 'saveCustomDocument', 'revertCustomDocument', 'backupCustomDocument']) {
    const real = provider[name].bind(provider);
    provider[name] = async (...args: unknown[]) => {
      note(`provider.${name}`);
      try {
        const result = await real(...args);
        note(`provider.${name} done`);
        return result;
      } catch (err) {
        note(`provider.${name} failed: ${err instanceof Error ? err.message : String(err)}`);
        throw err;
      }
    };
  }
}

/** Logs what the page asks a viewer to do. */
function watch(view: View): View {
  const controller = view.controller as unknown as Loose & { watched?: boolean };
  if (controller.watched) return view;
  controller.watched = true;
  for (const name of ['onMessage', 'record', 'replay', 'revert', 'saveNow']) {
    const real = controller[name].bind(controller);
    controller[name] = (...args: unknown[]) => {
      note(`${view.controller.name}.${name} ${name === 'onMessage' || name === 'replay' ? brief(args[0]) : ''}`.trim());
      return real(...args);
    };
  }
  return view;
}

/** Opens a table and starts watching its viewer. */
const open = async (ctx: Ctx, schema: string, table: string, conn = ctx.conn): Promise<View> => watch(await openViewer(ctx.api, conn, schema, table));

/** Whether the tab in front has changes VS Code would ask about. */
const dirty = (): boolean => vscode.window.tabGroups.activeTabGroup.activeTab?.isDirty === true;

/** Waits for something to become true; says whether it did instead of throwing. */
async function holds(what: () => boolean | Promise<boolean>, timeoutMs = 8000): Promise<boolean> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (await what()) return true;
    await sleep(50);
  }
  return what();
}

/** Types into a cell the way a person does: a key opens the editor, the text goes in, Enter accepts it. */
async function type(view: View, row: number, column: string, text: string): Promise<void> {
  const p = await view.probe();
  await view.goto(row, p.columns.indexOf(column));
  await view.key(text.length > 0 ? text[0] : 'x');
  await view.editor({ text });
  await view.editor({ key: 'Enter' });
}

/** Types a value and waits until the host has recorded it (`pending` rows are then waiting to be saved). */
async function change(view: View, row: number, column: string, text: string, pending: number): Promise<Probe> {
  await type(view, row, column, text);
  return view.until(`${pending} pending row(s) after typing "${text}" in ${column}`, (p) => p.edit.pending === pending);
}

/** Does something that makes the host reopen the table (Refresh, Reconnect), then waits until the page shows it again. */
async function reloading(view: View, action: () => Promise<unknown>, done: (p: Probe) => boolean = () => true): Promise<Probe> {
  const before = (await view.probe()).opens;
  await action();
  await view.until('the table to be opened again', (p) => p.opens > before && p.overlay === null, 30_000, true);
  await view.wait();
  return view.until('the reopened table', (p) => p.overlay === null && !p.loading && done(p), 30_000, true);
}

/** Saves the way the user does (Ctrl+S, File > Save). A failed save rejects; what it left behind is what the tests look at. */
async function save(): Promise<void> {
  await Promise.resolve(vscode.commands.executeCommand('workbench.action.files.save')).catch(() => undefined);
}

/** Stands in for the warning dialogs: records what was asked and answers every one with `answer`. */
function stubWarnings(): { asked: string[]; answer: string | undefined; restore(): void } {
  const window = vscode.window as unknown as { showWarningMessage: (...args: unknown[]) => unknown };
  const real = window.showWarningMessage;
  const stub = {
    asked: [] as string[],
    answer: undefined as string | undefined,
    restore: () => void (window.showWarningMessage = real),
  };
  window.showWarningMessage = (message: unknown) => {
    stub.asked.push(String(message));
    return Promise.resolve(stub.answer);
  };
  return stub;
}

const rows = (ctx: Ctx, sql: string) => ctx.raw.rows(sql);
const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);

async function fresh(ctx: Ctx): Promise<void> {
  await resetSandbox({ name: ctx.engine === 'pg' ? 'postgres' : 'sql server', password: ctx.t.password }, ctx.raw);
}

async function section(ctx: Ctx, name: string, body: () => Promise<void>): Promise<void> {
  try {
    await body();
  } catch (err) {
    check(`${ctx.engine}: ${name} ran to the end`, false, `${err instanceof Error ? (err.stack ?? err.message) : String(err)}\nlast events:\n${trace.slice(-30).join('\n')}`);
  }
  await closeViewers(ctx.api).catch(() => undefined);
}

// ---- who may edit what -----------------------------------------------------------------------------------------------

async function access(ctx: Ctx): Promise<void> {
  const { api, engine, t } = ctx;
  await fresh(ctx);

  const readOnly = async (conn: string, schema: string, table: string, why: RegExp, what: string): Promise<void> => {
    const view = await open(ctx, schema, table, conn);
    const p = await view.until(`${what} to open`, (q) => q.table !== null && q.overlay === null);
    check(`${engine}: ${what} is read-only, with the reason in the banner`, !p.edit.editable && why.test(p.banner ?? ''), { banner: p.banner, edit: p.edit });
    check(`${engine}: ${what} has no editing buttons`, p.edit.editGroupHidden, p.edit);
    await view.goto(0, 1);
    await view.key('5');
    await view.key('Delete');
    const q = await view.probe();
    check(`${engine}: ${what}: typing and Delete do nothing`, !q.edit.editing && q.edit.pending === 0 && !dirty(), q.edit);
    await closeViewers(api);
  };

  await readOnly(ctx.conn, 'edge', 'no_key', /no primary or unique key/, 'a table without a key');
  await readOnly(ctx.conn, 'edge', 'v_composite', /Views and foreign tables are read-only/, 'a view');

  const locked = { ...t.profile, id: `${ctx.conn}-locked`, name: `${t.profile.name} (read-only)`, readOnly: true };
  await api.store.add(locked, t.password);
  await readOnly(locked.id, 'sandbox', 'items', /connection is read-only/, 'a table of a read-only connection');
  await api.manager.disconnect(locked.id);
  await api.store.remove(locked.id);

  // dbx_ro may read sandbox.items and nothing else: the database says no, the viewer shows it.
  const limited = { ...t.profile, id: `${ctx.conn}-limited`, name: `${t.profile.name} (dbx_ro)`, user: 'dbx_ro' };
  await api.store.add(limited, t.password);
  await readOnly(limited.id, 'sandbox', 'items', /do not have permission/, 'a table the user may only read');
  await api.manager.disconnect(limited.id);
  await api.store.remove(limited.id);

  // A value that was cut off in the grid is not the value in the database: it is not offered for editing.
  const long = await open(ctx, 'edge', 'long_values');
  let p = await long.until('the table to open', (q) => q.table !== null && !q.loading && q.cells.length > 0);
  await long.goto(0, p.columns.indexOf('huge'));
  p = (await long.key('x')) as Probe;
  check(`${engine}: a cell whose value was cut off cannot be edited`, !p.edit.editing, p.edit);
  await long.key('Delete');
  p = await long.until('the refusal', (q) => /cannot be edited/.test(q.footer.message));
  check(`${engine}: and clearing it is refused too`, p.edit.pending === 0, { edit: p.edit, message: p.footer.message });
}

// ---- editing cells -----------------------------------------------------------------------------------------------------

async function cells(ctx: Ctx): Promise<void> {
  const { api, engine, conn } = ctx;
  await fresh(ctx);
  const view = await open(ctx, 'sandbox', 'items');
  let p: Probe = await view.wait();
  const col = (name: string) => p.columns.indexOf(name);
  check(`${engine}: a table with a key can be edited`, p.edit.editable && !p.edit.editGroupHidden && p.banner === null, { edit: p.edit, banner: p.banner });
  check(`${engine}: at first nothing is pending, Save is off and the tab is clean`, p.edit.pending === 0 && !p.edit.enabled.save && p.edit.save === 'Save' && !dirty(), p.edit);

  await view.goto(0, col('qty'));
  p = (await view.key('9')) as Probe;
  check(`${engine}: typing on a cell opens the editor with that key`, p.edit.editing && p.edit.editorText === '9', p.edit);
  p = (await view.editor({ text: '999', key: 'Escape' })) as Probe;
  check(`${engine}: Escape closes the editor and changes nothing`, !p.edit.editing && p.edit.pending === 0 && cell(p, 0, 'qty') === '10', { edit: p.edit, qty: cell(p, 0, 'qty') });

  p = await change(view, 0, 'qty', '77', 1);
  check(`${engine}: an accepted edit shows in the cell, marked as pending`, cell(p, 0, 'qty') === '77' && p.overlays.some((o) => o.row === 0 && o.edited.includes(col('qty'))), { qty: cell(p, 0, 'qty'), overlays: p.overlays });
  check(`${engine}: the footer and the Save button count it`, p.footer.pending.startsWith('1 pending') && p.edit.save === 'Save (1)' && p.edit.enabled.save, { footer: p.footer.pending, edit: p.edit });
  check(`${engine}: the tab turns dirty`, await holds(dirty), 'the tab stayed clean');
  check(`${engine}: nothing reached the database yet`, same(await rows(ctx, 'SELECT qty FROM sandbox.items WHERE id = 1'), [['10']]));

  await vscode.commands.executeCommand('undo');
  p = await view.until('Undo to take effect', (q) => q.edit.pending === 0);
  check(`${engine}: Undo takes the edit back`, cell(p, 0, 'qty') === '10' && p.overlays.length === 0, { qty: cell(p, 0, 'qty'), overlays: p.overlays });
  check(`${engine}: and the tab is clean again`, await holds(() => !dirty()), 'the tab stayed dirty');
  await vscode.commands.executeCommand('redo');
  p = await view.until('Redo to take effect', (q) => q.edit.pending === 1);
  check(`${engine}: Redo puts it back`, cell(p, 0, 'qty') === '77' && await holds(dirty), { qty: cell(p, 0, 'qty') });

  p = await change(view, 0, 'qty', '10', 0);
  check(`${engine}: typing the original value back leaves nothing pending`, cell(p, 0, 'qty') === '10' && p.overlays.length === 0, { qty: cell(p, 0, 'qty'), overlays: p.overlays });
  await save();
  check(`${engine}: saving with nothing pending just clears the tab`, await holds(() => !dirty()), 'the tab stayed dirty');

  await view.goto(0, col('qty'));
  await view.click('set-null');
  p = await view.until('NULL to be pending', (q) => q.edit.pending === 1);
  check(`${engine}: the NULL button sets the cell to NULL`, cell(p, 0, 'qty') === 'NULL', cell(p, 0, 'qty'));
  await view.goto(0, col('name'));
  await view.click('set-default');
  p = await view.until('DEFAULT to be pending', (q) => cell(q, 0, 'name') === 'DEFAULT');
  check(`${engine}: the DEFAULT button asks the database for the default`, p.overlays.some((o) => o.row === 0 && o.edited.includes(col('name'))), p.overlays);
  await view.goto(1, col('price'));
  await view.click('set-default');
  p = await view.until('the refusal', (q) => /no default/.test(q.footer.message));
  check(`${engine}: DEFAULT on a column without one is refused`, p.edit.pending === 1, { edit: p.edit, message: p.footer.message });

  await view.goto(2, col('note'));
  await view.paste('pasted');
  p = await view.until('the pasted text', (q) => cell(q, 2, 'note') === 'pasted');
  check(`${engine}: pasting text sets the active cell`, p.edit.pending === 2, p.edit);
  await view.goto(1, col('qty'));
  await view.paste('abc');
  p = await view.until('the paste to be refused', (q) => /whole number/.test(q.footer.message));
  check(`${engine}: pasting what the column cannot hold is refused`, p.edit.pending === 2 && cell(p, 1, 'qty') === '20', { edit: p.edit, qty: cell(p, 1, 'qty') });

  p = await change(view, 1, 'price', '3.25', 3);
  check(`${engine}: three rows are pending`, p.footer.pending.startsWith('3 pending'), p.footer.pending);

  await save();
  p = await view.until('the saved table', (q) => q.edit.pending === 0 && !q.loading && cell(q, 0, 'name') === 'unnamed', 30_000, true);
  const saved = await rows(ctx, 'SELECT id, name, qty, CAST(price AS varchar(20)), note FROM sandbox.items WHERE id <= 3 ORDER BY id');
  check(`${engine}: Save wrote the pending changes`, same(saved, [['1', 'unnamed', null, '1.50', 'n1'], ['2', 'beta', '20', '3.25', 'n2'], ['3', 'gamma', null, null, 'pasted']]), saved);
  check(`${engine}: the tab is clean after saving`, await holds(() => !dirty()), 'the tab stayed dirty');
  check(`${engine}: the page shows what the database now holds`, cell(p, 0, 'qty') === 'NULL' && cell(p, 2, 'note') === 'pasted' && p.footer.pending === '', { qty: cell(p, 0, 'qty'), note: cell(p, 2, 'note'), footer: p.footer });

  // Typing a boolean the way it already is is not a change.
  await type(view, 1, 'active', 'FALSE');
  await sleep(400);
  p = await view.probe();
  check(`${engine}: typing a boolean the way it already is changes nothing`, p.edit.pending === 0, p.edit);

  // What was saved cannot be undone from the tab: the database has moved on.
  await vscode.commands.executeCommand('undo');
  p = await view.until('the notice about saved changes', (q) => /already saved/.test(q.footer.message), 10_000);
  check(`${engine}: Undo after a save does not touch the database`, same(await rows(ctx, 'SELECT note FROM sandbox.items WHERE id = 3'), [['pasted']]) && p.edit.pending === 0, { edit: p.edit, message: p.footer.message });
  await save();
  await holds(() => !dirty());

  // Types other than text.
  await fresh(ctx);
  await view.click('refresh');
  await view.until('the table to reload', (q) => q.overlay === null && !q.loading && cell(q, 0, 'name') === 'alpha', 30_000, true);
  await change(view, 0, 'active', 'false', 1);
  await change(view, 0, 'born', '2025-03-04', 1);
  await change(view, 0, 'doc', '{"z": 1}', 1);
  p = await change(view, 0, 'blob', engine === 'pg' ? '\\xDEAD' : '0xDEAD', 1);
  check(`${engine}: boolean, date, JSON and binary values can be typed`, cell(p, 0, 'active') === 'false' && cell(p, 0, 'born') === '2025-03-04' && cell(p, 0, 'doc') === '{"z": 1}', { active: cell(p, 0, 'active'), born: cell(p, 0, 'born'), doc: cell(p, 0, 'doc') });
  await view.goto(0, col('note'));
  await view.key('a');
  p = (await view.editor({ text: 'abcdefghijkl', key: 'Enter' })) as Probe;
  check(`${engine}: text longer than the column is refused and the editor stays open`, p.edit.editing && /at most 10/.test(p.footer.message), { edit: p.edit, message: p.footer.message });
  p = (await view.editor({ key: 'Escape' })) as Probe;
  if (engine === 'pg') {
    // (In SQL Server a JSON document is plain text, so anything goes.)
    await view.goto(0, col('doc'));
    await view.key('{');
    p = (await view.editor({ text: '{oops', key: 'Enter' })) as Probe;
    check(`${engine}: JSON that does not parse is refused`, p.edit.editing && /valid JSON/.test(p.footer.message), { edit: p.edit, message: p.footer.message });
    await view.editor({ key: 'Escape' });
  }
  await save();
  await view.until('the saved table', (q) => q.edit.pending === 0 && !q.loading, 30_000, true);
  const typed = await rows(
    ctx,
    engine === 'pg'
      ? "SELECT active::text, born::text, doc::text, encode(blob, 'hex') FROM sandbox.items WHERE id = 1"
      : 'SELECT CAST(active AS varchar(5)), CONVERT(varchar(10), born, 23), doc, CONVERT(varchar(max), blob, 2) FROM sandbox.items WHERE id = 1',
  );
  const expected = engine === 'pg' ? [['false', '2025-03-04', '{"z": 1}', 'dead']] : [['0', '2025-03-04', '{"z": 1}', 'DEAD']];
  check(`${engine}: those values reached the database as typed`, same(typed, expected), typed);
}

// ---- saves that fail ---------------------------------------------------------------------------------------------------

async function failures(ctx: Ctx): Promise<void> {
  const { api, engine, conn } = ctx;
  await fresh(ctx);

  // Someone else changed the row after it was read: saving must not overwrite their value.
  let view = await open(ctx, 'sandbox', 'items');
  await view.wait();
  await change(view, 1, 'qty', '88', 1);
  await ctx.raw.run('UPDATE sandbox.items SET qty = 21 WHERE id = 2');
  await save();
  let p = await view.until('the conflict to be reported', (q) => q.overlays.some((o) => o.row === 1 && o.problem !== undefined));
  const conflict = p.overlays.find((o) => o.row === 1)?.problem ?? '';
  check(`${engine}: a row changed by someone else is not overwritten`, same(await rows(ctx, 'SELECT qty FROM sandbox.items WHERE id = 2'), [['21']]), await rows(ctx, 'SELECT qty FROM sandbox.items WHERE id = 2'));
  check(`${engine}: the row says what happened`, /changed or removed/.test(conflict), conflict);
  check(`${engine}: the change is still pending and the tab still dirty`, p.edit.pending === 1 && dirty(), { edit: p.edit, dirty: dirty() });
  await view.click('discard');
  p = await view.until('the change to be discarded', (q) => q.edit.pending === 0 && q.overlays.length === 0);
  check(`${engine}: Discard throws the pending changes away and clears the tab`, await holds(() => !dirty()) && cell(p, 1, 'qty') === '20', { qty: cell(p, 1, 'qty') });
  await view.click('refresh');
  p = await view.until('the table to be read again', (q) => q.overlay === null && !q.loading && cell(q, 1, 'qty') === '21', 30_000, true);
  check(`${engine}: and Refresh shows what the other user wrote`, cell(p, 1, 'qty') === '21', cell(p, 1, 'qty'));
  await closeViewers(api);

  // One row of the save fails: none of it may stay.
  await fresh(ctx);
  view = await open(ctx, 'sandbox', 'checks');
  await view.wait();
  await change(view, 0, 'name', 'uno', 1);
  await change(view, 1, 'qty', '-5', 2);
  await save();
  p = await view.until('the failing row to be marked', (q) => q.overlays.some((o) => o.row === 1 && o.problem !== undefined));
  const left = await rows(ctx, 'SELECT id, name, qty FROM sandbox.checks ORDER BY id');
  check(`${engine}: when one row fails, the rows before it are rolled back`, same(left, [['1', 'one', '1'], ['2', 'two', '2']]), left);
  const failed = p.overlays.find((o) => o.row === 1)?.problem ?? '';
  check(`${engine}: the failing row carries the database's message, the other none`, /check/i.test(failed) && !p.overlays.some((o) => o.row === 0 && o.problem), { problems: p.overlays });
  check(`${engine}: both changes are still pending`, p.edit.pending === 2 && dirty(), p.edit);
  await type(view, 1, 'qty', '5');
  p = await view.until('the problem to clear when the row is edited again', (q) => !q.overlays.some((o) => o.row === 1 && o.problem !== undefined));
  await save();
  p = await view.until('the saved table', (q) => q.edit.pending === 0 && !q.loading, 30_000, true);
  check(`${engine}: after fixing the row, the save goes through`, same(await rows(ctx, 'SELECT id, name, qty FROM sandbox.checks ORDER BY id'), [['1', 'uno', '1'], ['2', 'two', '5']]), await rows(ctx, 'SELECT id, name, qty FROM sandbox.checks ORDER BY id'));

  // A value the database refuses for a reason the page cannot know (a duplicate in a unique column).
  await change(view, 1, 'name', 'uno', 1);
  await save();
  p = await view.until('the duplicate to be reported', (q) => q.overlays.some((o) => o.row === 1 && o.problem !== undefined));
  check(`${engine}: a unique violation is reported on its row and changes nothing`, same(await rows(ctx, 'SELECT name FROM sandbox.checks WHERE id = 2'), [['two']]) && p.edit.pending === 1, { overlays: p.overlays });
  await closeViewers(api);

  // The connection goes away with changes pending: they wait, and are saved once it is back.
  await fresh(ctx);
  view = await open(ctx, 'sandbox', 'items');
  await view.wait();
  await change(view, 0, 'qty', '77', 1);
  p = await reloading(view, () => view.click('refresh'), (q) => q.edit.pending === 1);
  check(`${engine}: Refresh keeps what is pending`, p.overlays.some((o) => o.row === 0), p.overlays);
  await api.manager.disconnect(conn);
  await view.until('the closed overlay', (q) => q.overlay === 'closed');
  await save();
  check(`${engine}: saving on a closed connection fails and changes nothing`, same(await rows(ctx, 'SELECT qty FROM sandbox.items WHERE id = 1'), [['10']]) && dirty(), { dirty: dirty() });
  p = await reloading(view, () => view.click('overlay'), (q) => q.edit.pending === 1);
  check(`${engine}: after reconnecting the changes are still pending`, cell(p, 0, 'qty') === '77' && p.overlays.some((o) => o.row === 0), { qty: cell(p, 0, 'qty'), overlays: p.overlays });
  await save();
  await view.until('the saved table', (q) => q.edit.pending === 0 && !q.loading, 30_000, true);
  check(`${engine}: and they save`, same(await rows(ctx, 'SELECT qty FROM sandbox.items WHERE id = 1'), [['77']]), await rows(ctx, 'SELECT qty FROM sandbox.items WHERE id = 1'));
}

// ---- adding and deleting rows ------------------------------------------------------------------------------------------

async function rowsAddDelete(ctx: Ctx): Promise<void> {
  const { api, engine, conn } = ctx;
  await fresh(ctx);
  const view = await open(ctx, 'sandbox', 'items');
  let p: Probe = await view.wait();
  const col = (name: string) => p.columns.indexOf(name);

  await view.click('add-row');
  p = await view.until('a new row to appear', (q) => q.edit.inserts === 1 && q.edit.editing);
  check(`${engine}: Add row puts a new row after the last one and opens its first cell`, p.active?.row === 5 && p.rowCount.value === 5 && p.edit.pending === 1 && p.a11y.rowcount === '7', { active: p.active, rows: p.rowCount, edit: p.edit, a11y: p.a11y });
  p = (await view.editor({ text: 'zeta', key: 'Enter' })) as Probe;
  p = await view.until('the new row', (q) => cell(q, 5, 'name') === 'zeta');
  check(`${engine}: the new row is marked, shows DEFAULT where the database fills in and NULL where it will not`, p.overlays.some((o) => o.row === 5 && o.state === 'inserted') && cell(p, 5, 'active') === 'DEFAULT' && cell(p, 5, 'qty') === 'NULL', { cells: p.cells.at(-1), overlays: p.overlays });
  p = await change(view, 5, 'qty', '33', 1);
  check(`${engine}: typing in a new row changes that row, not a second one`, p.edit.inserts === 1 && cell(p, 5, 'qty') === '33', { edit: p.edit, qty: cell(p, 5, 'qty') });

  await view.goto(4, col('name'));
  await view.click('delete-row');
  p = await view.until('the row to be marked deleted', (q) => q.overlays.some((o) => o.row === 4 && o.state === 'deleted'));
  check(`${engine}: Delete marks the row; it is still on screen`, cell(p, 4, 'name') === 'epsilon' && p.edit.pending === 2, { name: cell(p, 4, 'name'), edit: p.edit });

  await save();
  p = await view.until('the saved table', (q) => q.edit.pending === 0 && q.rowCount.value === 5 && !q.loading && cell(q, 4, 'name') === 'zeta', 30_000, true);
  const stored = await rows(ctx, 'SELECT name, qty FROM sandbox.items ORDER BY id');
  check(`${engine}: Save inserted the new row and deleted the marked one`, same(stored, [['alpha', '10'], ['beta', '20'], ['gamma', null], ['delta', '40'], ['zeta', '33']]), stored);
  const filled = await rows(ctx, "SELECT CAST(active AS varchar(5)), name FROM sandbox.items WHERE name = 'zeta'");
  check(`${engine}: columns left to the database got their defaults`, same(filled, [[engine === 'pg' ? 'true' : '1', 'zeta']]), filled);
  check(`${engine}: the page was read again, in the same place`, p.rowCount.exact && p.rowCount.value === 5 && p.footer.pending === '', { rows: p.rowCount, footer: p.footer });

  // A row added and then deleted before saving never exists.
  await view.click('add-row');
  await view.until('a new row to appear', (q) => q.edit.inserts === 1 && q.edit.editing);
  await view.editor({ key: 'Escape' });
  await view.click('delete-row');
  p = await view.until('the new row to be dropped', (q) => q.edit.pending === 0);
  check(`${engine}: deleting a row that was never saved just drops it`, p.rowCount.value === 5 && p.edit.inserts === 0, { rows: p.rowCount, edit: p.edit });

  // Several rows at once, with the keyboard.
  await view.goto(0);
  await view.key('ArrowDown', { shift: true });
  await view.key('Delete');
  p = await view.until('both rows to be marked deleted', (q) => q.edit.pending === 2);
  check(`${engine}: Delete on a row selection marks every selected row`, [0, 1].every((r) => p.overlays.some((o) => o.row === r && o.state === 'deleted')), p.overlays);
  await view.click('discard');
  p = await view.until('the marks to go', (q) => q.edit.pending === 0 && q.overlays.length === 0);
  check(`${engine}: Discard brings the marked rows back`, same(await rows(ctx, 'SELECT count(*) FROM sandbox.items'), [['5']]) && p.rowCount.value === 5, p.rowCount);
}

// ---- keys ---------------------------------------------------------------------------------------------------------------

async function keys(ctx: Ctx): Promise<void> {
  const { api, engine, conn } = ctx;
  await fresh(ctx);
  const warnings = stubWarnings();
  const { asked } = warnings;
  try {
    const view = await open(ctx, 'sandbox', 'codes');
    let p: Probe = await view.wait();
    await type(view, 0, 'code', 'A9');
    await until('the question about changing a key', () => asked.length === 1);
    p = await view.probe();
    check(`${engine}: changing a key column asks first, naming the column`, /"code"/.test(asked[0]), asked);
    check(`${engine}: and nothing is recorded when the answer is no`, p.edit.pending === 0 && cell(p, 0, 'code') === 'A1', { edit: p.edit, code: cell(p, 0, 'code') });
    warnings.answer = 'Change';
    p = await change(view, 0, 'code', 'A9', 1);
    check(`${engine}: with a yes the new key is pending`, asked.length === 2 && cell(p, 0, 'code') === 'A9', { asked: asked.length, code: cell(p, 0, 'code') });
    await save();
    p = await view.until('the saved table', (q) => q.edit.pending === 0 && !q.loading && cell(q, 0, 'code') === 'A9', 30_000, true);
    check(`${engine}: the key was changed in the database`, same(await rows(ctx, 'SELECT code, n FROM sandbox.codes ORDER BY code'), [['A9', '1'], ['B2', '2']]), await rows(ctx, 'SELECT code, n FROM sandbox.codes ORDER BY code'));
    await closeViewers(api);

    const pairs = await open(ctx, 'sandbox', 'pairs');
    await pairs.wait();
    const before = asked.length;
    await change(pairs, 1, 'val', 'ONE-Y', 1);
    check(`${engine}: a column that is not part of the key is changed without asking`, asked.length === before, asked);
    await save();
    await pairs.until('the saved table', (q) => q.edit.pending === 0 && !q.loading && cell(q, 1, 'val') === 'ONE-Y', 30_000, true);
    const stored = await rows(ctx, 'SELECT a, b, val FROM sandbox.pairs ORDER BY a, b');
    check(`${engine}: with a composite key only the right row changes`, same(stored, [['1', 'x', 'one-x'], ['1', 'y', 'ONE-Y'], ['2', 'x', 'two-x']]), stored);
  } finally {
    warnings.restore();
  }
}

// ---- columns the database fills in -------------------------------------------------------------------------------------

async function generated(ctx: Ctx): Promise<void> {
  const { api, engine, conn } = ctx;
  await fresh(ctx);
  const view = await open(ctx, 'sandbox', 'gen');
  let p: Probe = await view.wait();
  const col = (name: string) => p.columns.indexOf(name);
  for (const name of ['total', 'ident']) {
    await view.goto(0, col(name));
    p = (await view.key('5')) as Probe;
    check(`${engine}: the ${name === 'total' ? 'generated' : 'identity'} column ${name} cannot be edited`, !p.edit.editing, p.edit);
  }
  await view.goto(0, col('a'));
  await view.key('Delete');
  p = await view.until('the change to a', (q) => q.edit.pending === 1);
  await view.click('discard');
  await view.until('the change to go', (q) => q.edit.pending === 0);
  await change(view, 0, 'a', '10', 1);
  await save();
  await view.until('the saved table', (q) => q.edit.pending === 0 && !q.loading, 30_000, true);
  const stored = await rows(ctx, 'SELECT a, b, total FROM sandbox.gen');
  check(`${engine}: a column the generated one depends on can be edited, and the database recomputes it`, same(stored, [['10', '2', '12']]), stored);
}

// ---- the document's life: hiding the tab, previews, backups, reverting, autosave -------------------------------------

async function lifecycle(ctx: Ctx): Promise<void> {
  const { api, engine, conn } = ctx;
  await fresh(ctx);
  const view = await open(ctx, 'sandbox', 'items');
  await view.wait();
  await change(view, 0, 'name', 'shown-again', 1);

  // The page is thrown away when its tab is hidden; what is pending lives in the document and comes back with it.
  const other = await vscode.workspace.openTextDocument({ language: 'plaintext' });
  await vscode.window.showTextDocument(other, { viewColumn: vscode.ViewColumn.One, preview: false });
  await sleep(800);
  await vscode.commands.executeCommand('dbx.table.open', node(conn, 'sandbox', 'items'));
  check(`${engine}: the tab is labelled with the table name`, await holds(() => vscode.window.tabGroups.activeTabGroup.activeTab?.label === 'items'), vscode.window.tabGroups.all.flatMap((g) => g.tabs.map((t) => t.label)));
  await until('the table tab to be active again', () => vscode.window.tabGroups.activeTabGroup.activeTab?.input instanceof vscode.TabInputCustom, 10_000);
  let p = await view.until('the page to come back with its pending change', (q) => q.table === 'sandbox.items' && !q.loading && q.edit.pending === 1 && cell(q, 0, 'name') === 'shown-again', 30_000, true);
  check(`${engine}: hiding and showing the tab keeps the pending changes`, p.overlays.some((o) => o.row === 0) && dirty(), { overlays: p.overlays, dirty: dirty() });

  // The SQL that saving would run, without running it.
  await vscode.commands.executeCommand('dbx.table.previewSql');
  const sql = await until('the SQL preview', () => vscode.window.visibleTextEditors.find((e) => e.document.languageId === 'sql' && /UPDATE/i.test(e.document.getText())), 10_000);
  const text = sql.document.getText();
  check(`${engine}: Preview SQL shows the transaction that Save would run`, /BEGIN/i.test(text) && /UPDATE/i.test(text) && /shown-again/.test(text) && /COMMIT/i.test(text), text);
  check(`${engine}: and has not run it`, same(await rows(ctx, 'SELECT name FROM sandbox.items WHERE id = 1'), [['alpha']]));

  // Hot exit: what VS Code asks the provider to back up, restored into a new document.
  const doc = view.controller.document;
  const destination = vscode.Uri.file(path.join(tmpdir(), `dbx-backup-${engine}.json`));
  const backup = await api.tables.backupCustomDocument(doc, { destination });
  const restored = await api.tables.openCustomDocument(doc.uri, { backupId: backup.id, untitledDocumentData: undefined });
  check(`${engine}: a backup restores the pending changes into a new document`, restored.changes.size === 1 && same(restored.changes.all(), doc.changes.all()), { restored: restored.changes.all(), original: doc.changes.all() });
  backup.delete();

  // Reverting.
  await vscode.commands.executeCommand('workbench.action.files.revert');
  p = await view.until('the revert', (q) => q.edit.pending === 0 && q.overlays.length === 0);
  check(`${engine}: Revert throws the pending changes away and the tab is clean`, cell(p, 0, 'name') === 'alpha' && await holds(() => !dirty()), { name: cell(p, 0, 'name'), dirty: dirty() });
}

async function autosave(ctx: Ctx): Promise<void> {
  const { api, engine, conn } = ctx;
  await fresh(ctx);
  // Configuration objects are snapshots: ask again to see a change.
  const files = () => vscode.workspace.getConfiguration('files');
  const dbx = () => vscode.workspace.getConfiguration('dbx.table');
  const autoAsked = () => warnings.asked.filter((text) => /auto save/i.test(text)).length;
  const warnings = stubWarnings();
  try {
    await files().update('autoSave', 'afterDelay', vscode.ConfigurationTarget.Global);
    await files().update('autoSaveDelay', 500, vscode.ConfigurationTarget.Global);

    // VS Code's own saves reach the database, so the first edit says so; the user keeps auto save on.
    warnings.answer = KEEP_ON;
    api.tables.autoSaveWarning.reset();
    const view = await open(ctx, 'sandbox', 'items');
    await view.wait();
    await change(view, 3, 'qty', '41', 1);
    await sleep(3500);
    const written = same(await rows(ctx, 'SELECT qty FROM sandbox.items WHERE id = 4'), [['41']]);
    metrics[`${engine}: auto save (afterDelay 500 ms) wrote a pending edit to the database (1 = yes)`] = written ? 1 : 0;
    check(`${engine}: with auto save on, VS Code's own save writes the pending edit`, written, await rows(ctx, 'SELECT qty FROM sandbox.items WHERE id = 4'));
    check(`${engine}: the first edit warned about it`, autoAsked() === 1, warnings.asked);
    await change(view, 3, 'qty', '42', 1);
    await sleep(1500);
    check(`${engine}: and only once per session`, autoAsked() === 1 && files().get('autoSave') === 'afterDelay', { asked: warnings.asked, setting: files().get('autoSave') });

    // "Turn Off Auto Save": the setting goes off and nothing is written behind the user's back any more.
    warnings.answer = TURN_OFF;
    api.tables.autoSaveWarning.reset();
    await change(view, 4, 'qty', '51', 1);
    check(`${engine}: "${TURN_OFF}" turns the setting off`, await holds(() => files().get('autoSave') === 'off'), files().get('autoSave'));
    await sleep(2500);
    const kept = await view.probe();
    check(`${engine}: after that the pending edit waits for Save`, kept.edit.pending === 1 && same(await rows(ctx, 'SELECT qty FROM sandbox.items WHERE id = 5'), [['50']]), { edit: kept.edit });
    await save();
    await view.until('the saved table', (q) => q.edit.pending === 0, 30_000, true);

    // "Don't Warn Again" is remembered.
    await files().update('autoSave', 'afterDelay', vscode.ConfigurationTarget.Global);
    warnings.answer = NEVER_AGAIN;
    api.tables.autoSaveWarning.reset();
    const asked = autoAsked();
    await change(view, 2, 'qty', '31', 1);
    check(`${engine}: "${NEVER_AGAIN}" is stored in the settings`, await holds(() => dbx().get('warnAutoSave') === false), dbx().get('warnAutoSave'));
    await sleep(1500);
    api.tables.autoSaveWarning.reset();
    await change(view, 2, 'qty', '32', 1);
    await sleep(1000);
    check(`${engine}: and then the warning stays away`, autoAsked() === asked + 1, warnings.asked);
  } finally {
    warnings.restore();
    await files().update('autoSave', undefined, vscode.ConfigurationTarget.Global);
    await files().update('autoSaveDelay', undefined, vscode.ConfigurationTarget.Global);
    await dbx().update('warnAutoSave', undefined, vscode.ConfigurationTarget.Global);
  }
}

// ---- the grid with a lot pending -----------------------------------------------------------------------------------------

/** Every row on screen has its pending changes looked up and drawn: scrolling must stay as smooth as it is without any. */
async function scrolling(ctx: Ctx): Promise<void> {
  const { engine, t } = ctx;
  const view = await open(ctx, t.main, 'bench_rows');
  await view.wait();
  const scroll = { jumps: [], scrollMs: 3000, pxPerFrame: 80 }; // about 9,000 rows in 3 s, all of them pending below
  const bare = await view.bench(scroll);
  await view.goto(0);
  const rowsPending = 12_000;
  const entries: Entry[] = Array.from({ length: rowsPending }, (_, i) => ({
    kind: 'update',
    id: rowId([String(i + 1)]),
    value: { key: [String(i + 1)], cells: { qty: { original: '0', value: textValue(String(i)) } } },
  }));
  view.controller.document.changes.set(entries);
  view.controller.sendChanges(entries);
  await view.until('the pending rows to be known', (p) => p.edit.pending === rowsPending);
  await view.goto(0);
  const busy = await view.bench(scroll);
  metrics[`${engine}: scrolling 80 px a frame, nothing pending, frames per second`] = round(bare.scroll.fps);
  metrics[`${engine}: scrolling 80 px a frame, nothing pending, frame time p95 (ms)`] = round(bare.scroll.frameP95Ms);
  metrics[`${engine}: scrolling 80 px a frame, ${rowsPending} rows pending, frames per second`] = round(busy.scroll.fps);
  metrics[`${engine}: scrolling 80 px a frame, ${rowsPending} rows pending, frame time p95 (ms)`] = round(busy.scroll.frameP95Ms);
  metrics[`${engine}: scrolling 80 px a frame, ${rowsPending} rows pending, longest frame (ms)`] = round(busy.scroll.frameMaxMs);
  check(`${engine}: scrolling over ${rowsPending} pending rows holds 55+ fps with 95% of frames under 20 ms`, busy.scroll.fps >= 55 && busy.scroll.frameP95Ms <= 20, busy.scroll);
  check(`${engine}: the rows that went by were drawn as pending`, busy.scroll.rowsScrolled > 1000 && busy.after.overlays.length > 0, { scrolled: busy.scroll.rowsScrolled, overlays: busy.after.overlays.length });
  check(`${engine}: the page stays under 30 MB of heap with ${rowsPending} rows pending`, busy.after.heapMB === null || busy.after.heapMB < 30, busy.after.heapMB);
  view.controller.revert();
  await view.until('the pending rows to go', (p) => p.edit.pending === 0);
}

// ---- run ----------------------------------------------------------------------------------------------------------------

const SECTIONS = ['access', 'cells', 'failures', 'rows', 'keys', 'generated', 'lifecycle', 'autosave', 'scrolling'];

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
    check('command registered: dbx.table.previewSql', commands.includes('dbx.table.previewSql'));

    // Every table session that is opened has to be closed again.
    const worker = (manager as unknown as { worker: WorkerClient }).worker;
    const realCall = worker.call.bind(worker);
    const sessions = { opened: 0, closed: 0 };
    worker.call = (async (type, params) => {
      if (type === 'closeSession') sessions.closed++;
      const result = await realCall(type, params);
      if (type === 'openTable') sessions.opened++;
      if (type === 'apply') note(`worker.apply ${brief((params as { ops: unknown }).ops)} -> ${brief(result)}`);
      return result;
    }) as typeof worker.call;
    instrument(api);

    const targets: Target[] = [
      { profile: { id: 'it-pg', name: 'IT Postgres', engine: 'pg', host: '127.0.0.1', port: 55432, database: 'dbx', user: 'dbx', ssl: 'disable' }, password: env.DBX_PG_PASSWORD, main: 'public' },
      { profile: { id: 'it-sql', name: 'IT SQL Server', engine: 'mssql', host: '127.0.0.1', port: 41433, database: 'dbx', user: 'sa', encrypt: true, trustServerCertificate: true }, password: env.DBX_MSSQL_PASSWORD, main: 'dbo' },
    ];
    // `only=pg,rows` (bench/run-vscode.mjs) narrows the run to engines (pg, mssql) and sections (access, cells, failures,
    // rows, keys, generated, lifecycle, autosave, scrolling); a kind that is not named is not narrowed.
    const only = (process.env.DBX_BENCH_ONLY ?? '').split(',').filter(Boolean);
    const narrowed = (names: string[]) => only.some((name) => names.includes(name));
    const wants = (name: string) => only.includes(name) || !narrowed(['pg', 'mssql'].includes(name) ? ['pg', 'mssql'] : SECTIONS);
    const engines = targets.filter((t) => wants(t.profile.engine));
    for (const t of targets) await store.add(t.profile, t.password);

    for (const t of engines) {
      const config = { engine: t.profile.engine, host: '127.0.0.1', port: t.profile.port!, user: t.profile.user, password: t.password, database: 'dbx', trustServerCertificate: true } as const;
      const raw = await (t.profile.engine === 'pg' ? rawPg(config) : rawMssql(config));
      const ctx: Ctx = { api, t, engine: t.profile.engine, conn: t.profile.id, raw };
      try {
        if (wants('access')) await section(ctx, 'access', () => access(ctx));
        if (wants('cells')) await section(ctx, 'cell editing', () => cells(ctx));
        if (wants('failures')) await section(ctx, 'failed saves', () => failures(ctx));
        if (wants('rows')) await section(ctx, 'adding and deleting rows', () => rowsAddDelete(ctx));
        if (wants('keys')) await section(ctx, 'keys', () => keys(ctx));
        if (wants('generated')) await section(ctx, 'generated columns', () => generated(ctx));
        if (wants('lifecycle')) await section(ctx, 'lifecycle', () => lifecycle(ctx));
        if (wants('autosave')) await section(ctx, 'autosave', () => autosave(ctx));
        if (wants('scrolling')) await section(ctx, 'scrolling with many pending rows', () => scrolling(ctx));
      } finally {
        await dropSandbox({ name: ctx.engine === 'pg' ? 'postgres' : 'sql server', password: t.password }, raw).catch(() => undefined);
        await raw.close();
      }
    }

    await sleep(500);
    check('every table session that was opened was closed', sessions.opened > (only.length === 0 ? 20 : 0) && sessions.opened === sessions.closed, sessions);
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
  writeFileSync(out, JSON.stringify({ passed: checks.length - failed.length, failed: failed.length, fatal, failures: failed, metrics, checks: checks.map((c) => c.name), trace }, null, 2));
  if (fatal || failed.length > 0) throw new Error(fatal ?? `${failed.length} checks failed: ${failed.map((c) => `${c.name} (${c.detail ?? ''})`).join('; ')}`);
}
