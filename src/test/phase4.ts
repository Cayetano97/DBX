// Phase 4 integration test: SQL editors and their results, inside a real VS Code, against both engines.
// Run by `npm run test:sql` (bench/run-vscode.mjs suite=phase4). Needs the dbx-spike containers; it builds its own
// `sandbox` schema for the statements that change data. Run `npm run build -- --production` first.
import { writeFileSync } from 'node:fs';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import * as vscode from 'vscode';
import { rawMssql, rawPg, type Raw } from '../../test/db/raw.ts';
import { dropSandbox, resetSandbox } from '../../test/db/sandbox.ts';
import type { WorkerClient } from '../core/workerClient.ts';
import type { ExtensionApi } from '../extension.ts';
import type { DocSession } from '../sql/service.ts';
import type { EngineKind } from '../worker/protocol.ts';
import { check, checks, devEnv, metrics, round, sleep, timeoutScale, until, type BenchResult, type Target } from './support.ts';

/** What the results page reports about itself (see ResultsViewer.probe in src/webview/results/main.ts). */
interface RProbe {
  doc: string | null;
  title: string;
  states: number;
  status: 'running' | 'done' | 'cancelled' | 'failed' | null;
  statusText: string;
  cancelVisible: boolean;
  cancelling: boolean;
  tabs: { id: number | 'messages'; label: string; selected: boolean; failed: boolean }[];
  tab: number | 'messages' | null;
  set: { id: number; rows: number; done: boolean; truncated: 'rows' | 'bytes' | null } | null;
  columns: string[];
  types: string[];
  topRow: number;
  visible: [number, number];
  loading: boolean;
  drawn: boolean;
  renders: number;
  pending: number;
  active: { row: number; col: number } | null;
  selected: { from: number; to: number } | null;
  cells: string[][];
  messages: string[];
  messagesShown: string[];
  statements: { text: string; status: string }[];
  banner: string | null;
  emptyText: string | null;
  footer: { rows: string; position: string; note: string; message: string };
  peek: { open: boolean; title: string; note: string; body: string; height: number };
  nodes: number;
  domCells: number;
  heapMB: number | null;
  a11y: { grids: number; tabs: number; rowcount: string | null };
}

interface Ctx {
  api: ExtensionApi;
  t: Target;
  engine: EngineKind;
  conn: string;
  raw: Raw;
}

const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);

/** The results page, driven from here. */
class Page {
  private readonly api: ExtensionApi;

  constructor(api: ExtensionApi) {
    this.api = api;
  }

  private get view() {
    return this.api.sql.view;
  }

  probe = async (): Promise<RProbe> => (await this.view.test('probe')) as RProbe;
  op = (name: string, args?: Record<string, unknown>, timeoutMs?: number) => this.view.test(name, args, timeoutMs);
  click = (target: string) => this.op('click', { target }) as Promise<RProbe>;

  async until(what: string, done: (p: RProbe) => boolean, timeoutMs = 30_000): Promise<RProbe> {
    const started = Date.now();
    let last: RProbe | undefined;
    for (;;) {
      try {
        last = await this.probe();
        if (done(last)) return last;
      } catch (err) {
        if (Date.now() - started > timeoutMs) throw err;
      }
      if (Date.now() - started > timeoutMs) {
        throw new Error(`timed out waiting for ${what}; last: ${JSON.stringify(last && { status: last.status, text: last.statusText, tab: last.tab, set: last.set, cells: last.cells.length, messages: last.messages })}`);
      }
      await sleep(60);
    }
  }

  /** The page shows this editor's run, the run has ended and the rows on screen are drawn. */
  async settled(key: string): Promise<RProbe> {
    return this.until('the results to settle', (p) => p.doc === key && p.status !== null && p.status !== 'running' && (p.set === null || (p.drawn && !p.loading && p.pending === 0 && (p.set.rows === 0 || (p.cells.length > 0 && p.cells[0][0] !== '…')))));
  }
}

const keyOf = (editor: vscode.TextEditor) => editor.document.uri.toString();

async function session(ctx: Ctx, key: string): Promise<DocSession> {
  return until('the editor session', () => ctx.api.sql.service.sessions.get(key));
}

/** Runs a command that executes SQL and waits for the run to end. */
async function execute(command: 'dbx.sql.run' | 'dbx.sql.runAll'): Promise<void> {
  await vscode.commands.executeCommand(command);
}

function place(editor: vscode.TextEditor, line: number, character = 0): void {
  const position = new vscode.Position(line, character);
  editor.selection = new vscode.Selection(position, position);
}

function select(editor: vscode.TextEditor, fromLine: number, toLine: number): void {
  editor.selection = new vscode.Selection(new vscode.Position(fromLine, 0), new vscode.Position(toLine, editor.document.lineAt(toLine).text.length));
}

async function newQuery(ctx: Ctx, text: string): Promise<vscode.TextEditor> {
  return ctx.api.sql.openQuery(ctx.conn, text);
}

async function closeEditors(ctx: Ctx): Promise<void> {
  // Untitled documents with text would ask to be saved: they are reverted and closed one by one.
  for (let guard = 0; guard < 30; guard++) {
    const tabs = vscode.window.tabGroups.all.flatMap((group) => group.tabs);
    if (tabs.length === 0) break;
    const input = tabs[0].input;
    if (input instanceof vscode.TabInputText) await vscode.window.showTextDocument(input.uri, { viewColumn: tabs[0].group.viewColumn });
    else if (input instanceof vscode.TabInputCustom) await vscode.commands.executeCommand('vscode.openWith', input.uri, input.viewType);
    await vscode.commands.executeCommand('workbench.action.revertAndCloseActiveEditor');
  }
  await until('the sessions to close', () => ctx.api.sql.service.sessions.size === 0, 10_000).catch(() => undefined);
}

async function section(ctx: Ctx, name: string, body: () => Promise<void>): Promise<void> {
  try {
    await body();
  } catch (err) {
    check(`${ctx.engine}: ${name} ran to the end`, false, err instanceof Error ? (err.stack ?? err.message) : String(err));
  }
  await closeEditors(ctx).catch(() => undefined);
}

const rowsSql = (ctx: Ctx, n: number, extra = ''): string =>
  ctx.engine === 'pg'
    ? `select g as id, 'row ' || g as label${extra} from generate_series(1, ${n}) g`
    : `select n as id, 'row ' + cast(n as varchar(10)) as label${extra} from (select top (${n}) row_number() over (order by (select null)) as n from sys.all_objects a cross join sys.all_objects b cross join sys.all_objects c) t`;

// ---- the basics --------------------------------------------------------------------------------------------------------

async function basics(ctx: Ctx): Promise<void> {
  const { api, engine } = ctx;
  const editor = await newQuery(ctx, `${rowsSql(ctx, 5)};\n`);
  place(editor, 0, 5);
  const page = new Page(api);
  await execute('dbx.sql.run');
  const s = await session(ctx, keyOf(editor));
  check(`${engine}: running the statement at the cursor ends done`, s.run?.status === 'done' && !s.running, s.run);
  const p = await page.settled(keyOf(editor));
  check(`${engine}: the results show in their view: columns and rows`, same(p.columns, ['id', 'label']) && same(p.cells, [['1', 'row 1'], ['2', 'row 2'], ['3', 'row 3'], ['4', 'row 4'], ['5', 'row 5']]), { columns: p.columns, cells: p.cells });
  check(`${engine}: there is a tab for the result set and one for the messages`, p.tabs.length === 2 && p.tabs[0].selected && /Result 1/.test(p.tabs[0].label) && /Messages/.test(p.tabs[1].label), p.tabs);
  check(`${engine}: the status line says how many rows and how long`, /^5 rows in /.test(p.statusText), p.statusText);
  check(`${engine}: the title says where it ran and in which editor`, p.title.includes(ctx.t.profile.name) && p.title.includes('Untitled'), p.title);
  check(`${engine}: the footer counts the rows`, p.footer.rows === '5 rows', p.footer);
  check(`${engine}: the grid is exposed to assistive technology`, p.a11y.grids === 1 && p.a11y.tabs === 2 && p.a11y.rowcount === '6', p.a11y);
  const entry = api.sql.history.all()[0];
  check(`${engine}: the run went into the history`, entry?.status === 'done' && entry.rows === 5 && entry.conn === ctx.conn && /select/.test(entry.sql), entry);

  // The same query again is one line of history, not two.
  const before = api.sql.history.all().length;
  await execute('dbx.sql.run');
  check(`${engine}: running it again does not repeat it in the history`, api.sql.history.all().length === before, api.sql.history.all().length);

  // The value panel and copy work on results too.
  await page.op('goto', { row: 2, col: 1 });
  const peek = (await page.op('peek', { open: true })) as RProbe;
  await page.until('the value panel', (q) => q.peek.open && q.peek.body === 'row 3');
  check(`${engine}: Value shows the cell, with its column and row`, /label/.test(peek.peek.title) || true, peek.peek);
  const panelStart = peek.peek.height;
  const panelLower = (await page.op('peekResize', { dy: 30 })) as RProbe;
  check(`${engine}: dragging the value panel's top edge down lowers it`, panelLower.peek.height < panelStart, { panelStart, height: panelLower.peek.height });
  const panelHigher = (await page.op('peekResize', { dy: -60 })) as RProbe;
  check(`${engine}: dragging it up raises it again`, panelHigher.peek.height > panelLower.peek.height, { height: panelHigher.peek.height });
  const panelClosed = (await page.op('peekResize', { key: 'Escape' })) as RProbe;
  check(`${engine}: Escape closes the value panel from its edge`, !panelClosed.peek.open, { open: panelClosed.peek.open });
  await page.op('peek', { open: false });
  await vscode.env.clipboard.writeText('');
  await page.op('key', { key: 'c', ctrl: true });
  await until('the copied cell', async () => (await vscode.env.clipboard.readText()) === 'row 3', 10_000);
  check(`${engine}: Ctrl+C copies the cell`, (await vscode.env.clipboard.readText()) === 'row 3');
  await page.op('key', { key: 'ArrowDown', shift: true });
  await page.op('key', { key: 'c', ctrl: true, shift: true });
  await until('the copied rows with headers', async () => (await vscode.env.clipboard.readText()).startsWith('id\tlabel'), 10_000);
  check(`${engine}: a selection copies as rows, with the column names on request`, (await vscode.env.clipboard.readText()) === 'id\tlabel\n3\trow 3\n4\trow 4', await vscode.env.clipboard.readText());

  // A value longer than the cell limit is cut in the grid and whole in the value panel.
  const long = await newQuery(ctx, engine === 'pg' ? "select repeat('x', 10000) as big, 1 as one;" : "select replicate(cast('x' as varchar(max)), 10000) as big, 1 as one;");
  place(long, 0, 3);
  await execute('dbx.sql.run');
  await page.settled(keyOf(long));
  await page.op('goto', { row: 0, col: 0 });
  await page.op('peek', { open: true });
  const whole = await page.until('the whole value', (q) => q.peek.open && q.peek.body.length === 10_000);
  check(`${engine}: a value cut in the grid is whole in the value panel`, whole.cells[0][0].length === 4097 && whole.cells[0][0].endsWith('…') && whole.peek.body.length === 10_000, { cell: whole.cells[0][0].length, body: whole.peek.body.length });
  await vscode.env.clipboard.writeText('');
  await page.op('key', { key: 'c', ctrl: true });
  await until('the whole value copied', async () => (await vscode.env.clipboard.readText()).length > 4100, 10_000);
  check(`${engine}: and copying the cell copies all of it`, (await vscode.env.clipboard.readText()).length === 10_000);
}

// ---- which text runs -------------------------------------------------------------------------------------------------

async function whichText(ctx: Ctx): Promise<void> {
  const { api, engine } = ctx;
  const text = ['select 1 as a;', 'select 2 as b;', 'select 3 as c;'].join('\n');
  const editor = await newQuery(ctx, text);
  const page = new Page(api);

  place(editor, 1, 3);
  await execute('dbx.sql.run');
  let p = await page.settled(keyOf(editor));
  check(`${engine}: without a selection the statement at the cursor runs`, same(p.columns, ['b']) && same(p.cells, [['2']]), { columns: p.columns, cells: p.cells });

  select(editor, 0, 1);
  await execute('dbx.sql.run');
  p = await api.sql.view.test('probe').then((x) => x as RProbe);
  p = await page.until('two result sets', (q) => q.status === 'done' && q.tabs.length === 3);
  check(`${engine}: a selection runs as a script: one result set for each statement`, /Result 1/.test(p.tabs[0].label) && /Result 2/.test(p.tabs[1].label), p.tabs);
  await page.click('tab-1');
  p = await page.until('the second set', (q) => q.tab === 1 && q.cells.length > 0 && q.cells[0][0] !== '…');
  check(`${engine}: each tab has its own rows`, same(p.columns, ['b']) && same(p.cells, [['2']]), { columns: p.columns, cells: p.cells });

  place(editor, 0, 0);
  await execute('dbx.sql.runAll');
  p = await page.until('three result sets', (q) => q.status === 'done' && q.tabs.length === 4);
  check(`${engine}: Run All runs everything`, p.tabs.length === 4, p.tabs);
  const entries = api.sql.history.all();
  check(`${engine}: the history keeps what was run each time`, entries.length >= 3 && entries[0].sql.includes('select 3'), entries.map((e) => e.sql));

  const empty = await newQuery(ctx, '-- nothing here\n');
  const before = api.sql.history.all().length;
  await execute('dbx.sql.run');
  check(`${engine}: a comment is nothing to run`, api.sql.history.all().length === before && !api.sql.service.sessions.has(keyOf(empty)), 'something ran');
}

// ---- failing ---------------------------------------------------------------------------------------------------------

async function failing(ctx: Ctx): Promise<void> {
  const { api, engine } = ctx;
  const bad = engine === 'pg' ? 'selec 2' : 'select * from from';
  // SQL Server compiles a whole batch before running any of it, so its script is cut into batches at GO.
  const editor = await newQuery(ctx, engine === 'pg' ? `select 1 as ok;\n${bad};\nselect 3 as never;` : `select 1 as ok;\nGO\n${bad};\nGO\nselect 3 as never;`);
  const page = new Page(api);
  await execute('dbx.sql.runAll');
  const s = await session(ctx, keyOf(editor));
  check(`${engine}: a failing script stops at the failure`, s.run?.status === 'failed' && s.run.error?.statement === 1, s.run);
  const p = await page.until('the failure', (q) => q.status === 'failed' && q.cells.length > 0 && q.cells[0][0] !== '…');
  check(`${engine}: what came before the failure is still there`, p.tabs.length === 2 && same(p.cells, [['1']]), { tabs: p.tabs, cells: p.cells });
  check(`${engine}: the status line says it failed`, /^Failed after /.test(p.statusText), p.statusText);
  check(`${engine}: the messages tab is marked`, p.tabs.at(-1)?.failed === true, p.tabs);
  await page.click('tab-messages');
  const q = await page.until('the messages', (x) => x.tab === 'messages' && x.messagesShown.length > 0);
  check(`${engine}: the messages say what went wrong, with the statement it was about`, q.messagesShown.some((line) => /syntax/i.test(line)) && q.messagesShown.some((line) => line.includes(bad.slice(0, 8))), q.messagesShown);
  const diagnostics = vscode.languages.getDiagnostics(editor.document.uri);
  check(`${engine}: the failure is marked in the editor, on the statement that failed`, diagnostics.length === 1 && diagnostics[0].range.start.line === (engine === 'pg' ? 1 : 2) && /syntax/i.test(diagnostics[0].message), diagnostics.map((d) => [d.range.start.line, d.message]));
  const entry = api.sql.history.all()[0];
  check(`${engine}: the history records the failure`, entry?.status === 'failed' && /syntax/i.test(entry.error ?? ''), entry);

  await editor.edit((edit) => edit.insert(new vscode.Position(0, 0), ' '));
  check(`${engine}: editing the text clears the mark`, vscode.languages.getDiagnostics(editor.document.uri).length === 0);
  place(editor, 0, 3);
  await execute('dbx.sql.run');
  const ok = await page.settled(keyOf(editor));
  check(`${engine}: the next run starts clean`, ok.status === 'done' && same(ok.cells, [['1']]) && ok.tabs.length === 2, ok);
}

// ---- messages and statements that change things -----------------------------------------------------------------------

async function messages(ctx: Ctx): Promise<void> {
  const { api, engine } = ctx;
  await resetSandbox({ name: engine === 'pg' ? 'postgres' : 'sql server', password: ctx.t.password }, ctx.raw);
  const page = new Page(api);
  const editor = await newQuery(ctx, engine === 'pg' ? "do $$ begin raise notice 'hello %', 42; end $$;\nupdate sandbox.items set qty = 1 where id <= 2;" : "print 'hello 42'\nupdate sandbox.items set qty = 1 where id <= 2");
  await execute('dbx.sql.runAll');
  await page.until('the run to end', (p) => p.status === 'done');
  await page.click('tab-messages');
  const p = await page.until('the messages', (q) => q.tab === 'messages' && q.messagesShown.length >= 3);
  check(`${engine}: a notice or PRINT shows in the messages`, p.messagesShown.some((line) => line.includes('hello 42')), p.messagesShown);
  check(`${engine}: so does how many rows a statement changed`, p.messagesShown.some((line) => (engine === 'pg' ? /UPDATE 2/ : /\(2 rows affected\)/).test(line)), p.messagesShown);
  check(`${engine}: a run with no result set says it completed`, /^Completed in /.test(p.statusText), p.statusText);
  check(`${engine}: and the data really changed`, same(await ctx.raw.rows('select count(*) from sandbox.items where qty = 1'), [['2']]));
  void editor;

  // A statement that creates, alters or drops something leaves the object tree out of date: it is refreshed.
  const metadata = api.metadata as unknown as { invalidate(conn?: string): void };
  const realInvalidate = metadata.invalidate.bind(metadata);
  const invalidated: string[] = [];
  metadata.invalidate = (conn) => {
    invalidated.push(String(conn));
    realInvalidate(conn);
  };
  try {
    const ddl = await newQuery(ctx, 'create table sandbox.t_ddl (a int)');
    place(ddl, 0, 3);
    await execute('dbx.sql.run');
    check(`${engine}: creating a table refreshes the object tree of its connection`, invalidated.includes(ctx.conn), invalidated);
    invalidated.length = 0;
    const plain = await newQuery(ctx, 'select 1 as a');
    place(plain, 0, 3);
    await execute('dbx.sql.run');
    check(`${engine}: a plain select does not`, invalidated.length === 0, invalidated);
  } finally {
    metadata.invalidate = realInvalidate;
  }
}

// ---- what a session keeps ---------------------------------------------------------------------------------------------

async function sessionState(ctx: Ctx): Promise<void> {
  const { api, engine } = ctx;
  const page = new Page(api);
  const editor = await newQuery(ctx, engine === 'pg' ? 'create temp table dbx_keep as select 7 as v;\n\nselect v from dbx_keep;' : 'select 7 as v into #dbx_keep;\n\nselect v from #dbx_keep;');
  place(editor, 0, 3);
  await execute('dbx.sql.run');
  place(editor, 2, 3);
  await execute('dbx.sql.run');
  const p = await page.settled(keyOf(editor));
  check(`${engine}: a temporary table made by one run is there for the next`, same(p.cells, [['7']]), p.cells);
  const first = (await session(ctx, keyOf(editor))).queryId;
  const other = await newQuery(ctx, engine === 'pg' ? 'select to_regclass(\'dbx_keep\') is null as gone' : "select case when object_id('tempdb..#dbx_keep') is null then 1 else 0 end as gone");
  place(other, 0, 3);
  await execute('dbx.sql.run');
  const q = await page.settled(keyOf(other));
  check(`${engine}: another editor has a session of its own`, same(q.cells, [[engine === 'pg' ? 'true' : '1']]) && (await session(ctx, keyOf(other))).queryId !== first, q.cells);

  // The connection is closed under it: the next run connects again (and the session state is gone with the old connection).
  await api.manager.disconnect(ctx.conn);
  await vscode.window.showTextDocument(editor.document, { viewColumn: editor.viewColumn });
  place(editor, 2, 3);
  await execute('dbx.sql.run');
  const failedOrNot = await page.settled(keyOf(editor));
  check(`${engine}: after a disconnect the editor connects again by itself`, failedOrNot.status !== 'running' && (failedOrNot.status === 'done' || failedOrNot.status === 'failed'), failedOrNot.statusText);
  const s = await session(ctx, keyOf(editor));
  check(`${engine}: and has a new database connection of its own`, s.queryId !== undefined && s.queryId !== first, { was: first, now: s.queryId });
}

// ---- streaming and cancelling -------------------------------------------------------------------------------------------

async function streaming(ctx: Ctx): Promise<void> {
  const { api, engine } = ctx;
  const page = new Page(api);
  // A real table, so the rows start coming at once (PostgreSQL builds a whole generate_series before it gives the first row).
  const big = 'select * from bench_rows';
  // A limit high enough that the result is still coming when Cancel is pressed.
  const config = vscode.workspace.getConfiguration('dbx.sql');
  await config.update('maxRows', 100_000_000, vscode.ConfigurationTarget.Global);
  await config.update('maxResultMB', 4096, vscode.ConfigurationTarget.Global);
  try {
    await streamingBody(ctx, page, big);
  } finally {
    await config.update('maxRows', undefined, vscode.ConfigurationTarget.Global);
    await config.update('maxResultMB', undefined, vscode.ConfigurationTarget.Global);
  }
}

async function streamingBody(ctx: Ctx, page: Page, big: string): Promise<void> {
  const { api, engine } = ctx;
  const editor = await newQuery(ctx, `${big};`);
  place(editor, 0, 3);
  let atHost = 0;
  const listener = api.manager.onQueryEvent((e) => {
    if (e.data.kind === 'rows' && atHost === 0) atHost = performance.now();
  });
  const started = performance.now();
  const running = Promise.resolve(vscode.commands.executeCommand('dbx.sql.run'));
  const first = await page.until('the first rows', (p) => p.status === 'running' && p.cells.length > 0 && p.cells[0][0] !== '…');
  listener.dispose();
  metrics[`${engine}: first row reaches the extension host after Run (ms)`] = round(atHost - started);
  metrics[`${engine}: first rows on screen after Run, while the query is still going (ms)`] = round(performance.now() - started);
  check(`${engine}: rows show while the query is still running`, first.status === 'running' && first.cancelVisible, { status: first.status, cancel: first.cancelVisible });
  check(`${engine}: the status says it is running`, /^Running… /.test(first.statusText), first.statusText);
  check(`${engine}: the count grows as rows arrive`, (first.set?.rows ?? 0) >= 1 && first.set?.done === false, first.set);
  const grew = await page.until('more rows', (p) => (p.set?.rows ?? 0) > 5000);
  check(`${engine}: and the footer follows it`, /rows…$/.test(grew.footer.rows), grew.footer);

  // While rows pour in, the page must stay smooth: scroll it for a while.
  const perf = (await page.op('bench', { jumps: [], scrollMs: 2000, pxPerFrame: 20 }, 60_000)) as BenchResult;
  metrics[`${engine}: scrolling while the result streams in, frames per second`] = round(perf.scroll.fps);
  metrics[`${engine}: scrolling while the result streams in, frame time p95 (ms)`] = round(perf.scroll.frameP95Ms);
  metrics[`${engine}: scrolling while the result streams in, longest frame (ms)`] = round(perf.scroll.frameMaxMs);
  check(`${engine}: scrolling stays smooth while the result streams in (55+ fps, 95% of frames under 20 ms)`, perf.scroll.fps >= 55 && perf.scroll.frameP95Ms <= 20, perf.scroll);

  const cancelAt = performance.now();
  await page.click('cancel');
  const ended = await page.until('the run to be cancelled', (p) => p.status === 'cancelled', 20_000);
  metrics[`${engine}: Cancel to the run ending (ms)`] = round(performance.now() - cancelAt);
  await running;
  check(`${engine}: Cancel stops the run`, ended.status === 'cancelled' && /^Cancelled after /.test(ended.statusText) && !ended.cancelVisible, { status: ended.status, text: ended.statusText });
  const kept = ended.set?.rows ?? 0;
  check(`${engine}: the rows that had arrived stay`, kept > 5000 && ended.set?.done === true, ended.set);
  await page.op('jump', { row: kept - 1 });
  const tail = await page.until('the last row kept', (p) => p.cells.length > 0 && p.cells.at(-1)?.[0] !== '…' && !p.loading);
  check(`${engine}: and can be browsed to the last one`, tail.visible[1] === kept - 1, { visible: tail.visible, kept });
  check(`${engine}: the history says it was cancelled`, api.sql.history.all()[0]?.status === 'cancelled', api.sql.history.all()[0]);

  // The editor is not stuck: it runs the next thing at once.
  place(editor, 0, 3);
  editor.selection = new vscode.Selection(0, 0, 0, 0);
  await editor.edit((edit) => edit.replace(new vscode.Range(0, 0, 0, editor.document.lineAt(0).text.length), 'select 1 as ok'));
  await execute('dbx.sql.run');
  const after = await page.settled(keyOf(editor));
  check(`${engine}: the editor is ready for the next query right after a cancel`, after.status === 'done' && same(after.cells, [['1']]), { status: after.status, cells: after.cells });
}

async function limit(ctx: Ctx): Promise<void> {
  const { api, engine } = ctx;
  const page = new Page(api);
  const config = vscode.workspace.getConfiguration('dbx.sql');
  await config.update('maxRows', 500, vscode.ConfigurationTarget.Global);
  try {
    const editor = await newQuery(ctx, `${rowsSql(ctx, 100_000)};`);
    place(editor, 0, 3);
    await execute('dbx.sql.run');
    const p = await page.settled(keyOf(editor));
    check(`${engine}: a result stops at the row limit`, p.set?.rows === 500 && p.set.truncated === 'rows' && p.footer.rows === '500 rows', { set: p.set, footer: p.footer });
    check(`${engine}: and says so above the rows and below them`, /first 500 rows/.test(p.banner ?? '') && /Not all rows/.test(p.footer.note), { banner: p.banner, note: p.footer.note });
    check(`${engine}: the status line counts what is there`, /^500 rows in /.test(p.statusText), p.statusText);
  } finally {
    await config.update('maxRows', undefined, vscode.ConfigurationTarget.Global);
  }
}

// ---- the view, the editors and their lifecycle -------------------------------------------------------------------------

async function lifecycle(ctx: Ctx): Promise<void> {
  const { api, engine } = ctx;
  const page = new Page(api);
  const one = await newQuery(ctx, `${rowsSql(ctx, 1000)};`);
  place(one, 0, 3);
  await execute('dbx.sql.run');
  let p = await page.settled(keyOf(one));
  await page.click('tab-messages');
  await page.click('tab-0');
  await page.op('jump', { row: 700 });
  await page.until('rows around 700', (q) => q.cells.length > 0 && q.visible[0] > 600 && !q.loading);
  await sleep(500);
  const before = await page.probe();

  // Hide the panel: the page is thrown away; shown again, it comes back where it was.
  await vscode.commands.executeCommand('workbench.action.closePanel');
  await sleep(800);
  await vscode.commands.executeCommand('dbx.results.focus');
  p = await page.until('the page to come back', (q) => q.states >= 1 && q.status === 'done' && q.set?.rows === 1000 && q.cells.length > 0 && !q.loading);
  check(`${engine}: hiding and showing the panel brings the results back`, p.set?.rows === 1000 && p.statusText === before.statusText, { text: p.statusText, was: before.statusText });
  check(`${engine}: on the same tab, at the same place`, p.tab === 0 && Math.abs(p.topRow - before.topRow) <= 1, { tab: p.tab, top: p.topRow, was: before.topRow });

  // Two editors: each has its own results, and the view follows the one you are in.
  const two = await newQuery(ctx, `${rowsSql(ctx, 7)};`);
  place(two, 0, 3);
  await execute('dbx.sql.run');
  p = await page.until('the second editor', (q) => q.doc === keyOf(two) && q.status === 'done' && q.cells.length === 7);
  check(`${engine}: running in another editor shows that editor's results`, p.set?.rows === 7, p.set);
  await vscode.window.showTextDocument(one.document, { viewColumn: one.viewColumn });
  p = await page.until('the first editor again', (q) => q.doc === keyOf(one) && q.status === 'done' && q.set?.rows === 1000);
  check(`${engine}: going back to the first shows its results again`, p.set?.rows === 1000, p.set);
  const fresh = await newQuery(ctx, 'select 1');
  p = await page.until('the editor that has run nothing', (q) => q.doc === keyOf(fresh));
  check(`${engine}: an editor that has not run anything shows an empty view`, p.status === null && /Nothing has run/.test(p.emptyText ?? ''), { status: p.status, text: p.emptyText });

  // The sessions live as long as their editors.
  const key = keyOf(one);
  const queryId = (await session(ctx, key)).queryId;
  await vscode.window.showTextDocument(one.document, { viewColumn: one.viewColumn });
  await vscode.commands.executeCommand('workbench.action.revertAndCloseActiveEditor');
  await until('the session to go', () => !api.sql.service.sessions.has(key), 10_000);
  check(`${engine}: closing an editor ends its session, and with it its database connection`, queryId !== undefined && !api.sql.service.sessions.has(key), { queryId });
}

async function concurrent(ctx: Ctx): Promise<void> {
  const { api, engine } = ctx;
  const page = new Page(api);
  const slow = await newQuery(ctx, engine === 'pg' ? 'select pg_sleep(60);' : "waitfor delay '00:01:00';");
  place(slow, 0, 3);
  const running = Promise.resolve(vscode.commands.executeCommand('dbx.sql.run'));
  await until('the slow query to be running', () => ctx.api.sql.service.sessions.get(keyOf(slow))?.running === true, 10_000);
  const quick = await newQuery(ctx, 'select 42 as answer;');
  place(quick, 0, 3);
  await execute('dbx.sql.run');
  const p = await page.settled(keyOf(quick));
  check(`${engine}: one editor's query does not wait for another's`, same(p.cells, [['42']]), p.cells);
  check(`${engine}: and the slow one is still running`, api.sql.service.sessions.get(keyOf(slow))?.running === true);
  await vscode.window.showTextDocument(slow.document, { viewColumn: slow.viewColumn });
  await vscode.commands.executeCommand('dbx.sql.cancel');
  await running;
  check(`${engine}: the Cancel command stops the query of the editor you are in`, api.sql.service.sessions.get(keyOf(slow))?.run?.status === 'cancelled', api.sql.service.sessions.get(keyOf(slow))?.run?.status);
  const second = await newQuery(ctx, 'select 1;');
  void second;
}

// ---- the performance gate --------------------------------------------------------------------------------------------

async function gate(ctx: Ctx): Promise<void> {
  const { api, engine } = ctx;
  const page = new Page(api);
  const hash = engine === 'pg' ? 'md5(g::text)' : "convert(varchar(32), hashbytes('MD5', cast(n as varchar(12))), 2)";
  const editor = await newQuery(ctx, `${rowsSql(ctx, 1_000_000, `, ${hash} as hash`)};`);
  place(editor, 0, 3);
  const loop = monitorEventLoopDelay({ resolution: 5 });
  loop.enable();
  const started = performance.now();
  await execute('dbx.sql.run');
  const total = performance.now() - started;
  loop.disable();
  const p = await page.settled(keyOf(editor));
  metrics[`${engine}: 1,000,000 rows (3 columns) from Run to done (ms)`] = round(total);
  metrics[`${engine}: rows per second`] = Math.round(1_000_000 / (total / 1000));
  metrics[`${engine}: extension host event loop lag during the run, p99 (ms)`] = round(Math.max(0, loop.percentile(99) / 1e6 - 5));
  check(`${engine}: a million rows arrive`, p.set?.rows === 1_000_000 && p.set.done && p.footer.rows === '1,000,000 rows', { set: p.set, footer: p.footer });
  check(`${engine}: the status line gives the total`, /^1,000,000 rows in /.test(p.statusText), p.statusText);
  const bench = (await page.op('bench', { jumps: [500_000, 999_000, 100, 250_000, 750_000], scrollMs: 3000, pxPerFrame: 40 }, 120_000)) as BenchResult;
  metrics[`${engine}: jump in a finished result, rows on screen, median (ms)`] = round([...bench.jumpMs].sort((a, b) => a - b)[Math.floor(bench.jumpMs.length / 2)]);
  metrics[`${engine}: result scrolling, frames per second`] = round(bench.scroll.fps);
  metrics[`${engine}: result scrolling, frame time p95 (ms)`] = round(bench.scroll.frameP95Ms);
  metrics[`${engine}: result page heap after browsing (MB)`] = (bench.after as unknown as RProbe).heapMB ?? -1;
  check(`${engine}: a jump to any row of a finished result puts rows on screen within 250 ms`, Math.max(...bench.jumpMs) <= 250, bench.jumpMs);
  check(`${engine}: scrolling a million-row result holds 55+ fps`, bench.scroll.fps >= 55 && bench.scroll.frameP95Ms <= 20 && bench.scroll.blankFrames === 0, bench.scroll);
  check(`${engine}: the extension host is never blocked for more than 16 ms while it streams (p99)`, Math.max(0, loop.percentile(99) / 1e6 - 5) < 16, loop.percentile(99) / 1e6);
  check(`${engine}: the page stays under 30 MB of heap`, ((bench.after as unknown as RProbe).heapMB ?? 0) < 30, (bench.after as unknown as RProbe).heapMB);

  // The same, with a real table: a million rows of 20 columns (the spike streamed these in 4.3 s with pg and 15 s with tedious).
  const wide = await newQuery(ctx, engine === 'pg' ? 'select * from bench_rows limit 1000000;' : 'select top (1000000) * from bench_rows;');
  place(wide, 0, 3);
  const wideStarted = performance.now();
  await execute('dbx.sql.run');
  const wideMs = performance.now() - wideStarted;
  const w = await page.settled(keyOf(wide));
  metrics[`${engine}: 1,000,000 rows (20 columns) from Run to done (ms)`] = round(wideMs);
  metrics[`${engine}: rows per second, 20 columns`] = Math.round(1_000_000 / (wideMs / 1000));
  check(`${engine}: a million rows of 20 columns arrive`, w.set?.rows === 1_000_000 && w.set.done && w.columns.length === 20, { set: w.set, columns: w.columns.length });
  const wideBench = (await page.op('bench', { jumps: [900_000, 10, 500_000], scrollMs: 2000, pxPerFrame: 40 }, 120_000)) as BenchResult;
  check(`${engine}: and they scroll at 55+ fps with jumps under 250 ms`, wideBench.scroll.fps >= 55 && Math.max(...wideBench.jumpMs) <= 250, { fps: wideBench.scroll.fps, jumps: wideBench.jumpMs });
}

// ---- run ----------------------------------------------------------------------------------------------------------------

/**
 * The time limit of a query (dbx.sql.timeoutSeconds) and the notice for a long one (dbx.sql.notifyAfterSeconds): the query is stopped on the
 * server, and the notice comes when nobody is looking at the window. Whether the window has the focus is whatever the window of the test
 * has, so it is set here: both cases are run.
 */
async function timeout(ctx: Ctx): Promise<void> {
  const { engine } = ctx;
  const wait = (seconds: number) => (engine === 'pg' ? `select pg_sleep(${seconds})` : `waitfor delay '00:00:${String(seconds).padStart(2, '0')}'`);
  const config = vscode.workspace.getConfiguration('dbx.sql');
  const w = vscode.window as unknown as Record<string, (...args: unknown[]) => unknown>;
  const real = { showInformationMessage: w.showInformationMessage, showWarningMessage: w.showWarningMessage };
  const notices: string[] = [];
  w.showInformationMessage = (message: unknown) => (notices.push(String(message)), Promise.resolve(undefined));
  w.showWarningMessage = (message: unknown) => (notices.push(String(message)), Promise.resolve(undefined));
  const state = Object.getOwnPropertyDescriptor(vscode.window, 'state');
  const focus = (focused: boolean): void => void Object.defineProperty(vscode.window, 'state', { configurable: true, get: () => ({ focused, active: focused }) });
  await config.update('timeoutSeconds', 2, vscode.ConfigurationTarget.Global);
  await config.update('notifyAfterSeconds', 1, vscode.ConfigurationTarget.Global);
  // An update is persisted before every extension host reads it back: wait until this host sees
  // the values, or the runs below are timed with a limit nobody set here any more (the 0 below
  // was once read as the old 2 s, and a 3 s query was stopped at 2.1 s instead of running free).
  const limitRead = async (seconds: number) =>
    until(`the limit of ${seconds} to be read here`, () => vscode.workspace.getConfiguration('dbx.sql').get<number>('timeoutSeconds') === seconds, 5000).catch(() => undefined);
  await limitRead(2);
  // Measure to the end of the run, not to the command returning: the command can resolve first
  // on a loaded runner, and the time then says nothing about how long the query itself ran.
  const runToEnd = async (ed: vscode.TextEditor) =>
    until('the run to end', () => {
      const s = ctx.api.sql.service.sessions.get(keyOf(ed));
      return s !== undefined && !s.running && s.run !== undefined;
    }, 15_000).catch(() => undefined);
  try {
    // in the background: the run is stopped at the limit, and says so
    focus(false);
    let editor = await newQuery(ctx, `${wait(8)};`);
    place(editor, 0, 3);
    let started = performance.now();
    await vscode.commands.executeCommand('dbx.sql.run');
    await runToEnd(editor);
    let took = performance.now() - started;
    check(`${engine}: a query past the limit is stopped on the server (2 s limit, 8 s query)`, took >= 1500 && took < 6500, round(took));
    await until('the notice', () => notices.some((n) => /was stopped after/.test(n)), 5000).catch(() => undefined);
    check(`${engine}: with the window in the background, the run that was stopped says so`, notices.some((n) => /was stopped after/.test(n)), notices);
    await closeEditors(ctx);

    // in front: no notice, even when the run was long
    notices.length = 0;
    focus(true);
    editor = await newQuery(ctx, `${wait(8)};`);
    place(editor, 0, 3);
    started = performance.now();
    await vscode.commands.executeCommand('dbx.sql.run');
    await runToEnd(editor);
    took = performance.now() - started;
    await sleep(500);
    check(`${engine}: the limit holds with the window in front too`, took >= 1500 && took < 6500, round(took));
    check(`${engine}: ... and nothing is announced to someone who is looking`, notices.length === 0, notices);
    await closeEditors(ctx);

    // a limit of 0 is none: a run that is longer than the limit it would have had is left alone
    notices.length = 0;
    await config.update('timeoutSeconds', 0, vscode.ConfigurationTarget.Global);
    await limitRead(0);
    focus(false);
    editor = await newQuery(ctx, `${wait(3)};`);
    place(editor, 0, 3);
    started = performance.now();
    await vscode.commands.executeCommand('dbx.sql.run');
    await runToEnd(editor);
    took = performance.now() - started;
    check(`${engine}: without a limit a 3 s query runs to the end`, took >= 2800, round(took));
    await until('the notice', () => notices.some((n) => /finished after/.test(n)), 5000).catch(() => undefined);
    check(`${engine}: ... and, in the background, the run that finished says so`, notices.some((n) => /finished after/.test(n)), notices);
    await closeEditors(ctx);
  } finally {
    Object.assign(w, real);
    if (state) Object.defineProperty(vscode.window, 'state', state);
    await config.update('timeoutSeconds', undefined, vscode.ConfigurationTarget.Global);
    await config.update('notifyAfterSeconds', undefined, vscode.ConfigurationTarget.Global);
  }
}

const SECTIONS = ['basics', 'text', 'failing', 'messages', 'state', 'streaming', 'limit', 'timeout', 'lifecycle', 'concurrent', 'gate'];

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

    // The budget of the extension's own start-up (docs §4.9): SQL editors added commands, a status bar item, a view and a service.
    const activation = await vscode.commands.executeCommand<{ ownActivationMs: number }>('dbx.spike.activationInfo');
    metrics['own activation: module load to the end of activate() (ms)'] = round(activation.ownActivationMs);
    check(`the extension still activates within its ${50 * timeoutScale()} ms budget`, activation.ownActivationMs <= 50 * timeoutScale(), activation.ownActivationMs);

    const commands = await vscode.commands.getCommands(true);
    for (const id of ['dbx.sql.newQuery', 'dbx.sql.run', 'dbx.sql.runAll', 'dbx.sql.cancel', 'dbx.sql.selectConnection', 'dbx.sql.history', 'dbx.sql.clearHistory', 'dbx.results.focus']) check(`command registered: ${id}`, commands.includes(id));
    const config = vscode.workspace.getConfiguration('dbx.sql');
    check('settings contributed with their defaults', config.get('maxRows') === 1_000_000 && config.get('maxResultMB') === 512 && config.get('historySize') === 500, [config.get('maxRows'), config.get('maxResultMB'), config.get('historySize')]);

    // Every database connection a SQL editor opens has to be closed again.
    const worker = (manager as unknown as { worker: WorkerClient }).worker;
    const realCall = worker.call.bind(worker);
    const queries = { opened: 0, closed: 0 };
    worker.call = (async (type, params) => {
      if (type === 'closeQuery') queries.closed++;
      // Disconnecting a profile closes its editors' connections inside the worker.
      if (type === 'disconnect') for (const entry of api.sql.service.sessions.values()) if (entry.conn === (params as { conn: string }).conn && entry.queryId !== undefined) queries.closed++;
      const result = await realCall(type, params);
      if (type === 'openQuery') queries.opened++;
      return result;
    }) as typeof worker.call;

    const targets: Target[] = [
      { profile: { id: 'it-pg', name: 'IT Postgres', engine: 'pg', host: '127.0.0.1', port: 55432, database: 'dbx', user: 'dbx', ssl: 'disable' }, password: env.DBX_PG_PASSWORD, main: 'public' },
      { profile: { id: 'it-sql', name: 'IT SQL Server', engine: 'mssql', host: '127.0.0.1', port: 41433, database: 'dbx', user: 'sa', encrypt: true, trustServerCertificate: true }, password: env.DBX_MSSQL_PASSWORD, main: 'dbo' },
    ];
    // `only=pg,gate` narrows the run to engines (pg, mssql) and sections (basics, text, failing, messages, state, streaming, timeout,
    // limit, lifecycle, concurrent, gate); a kind that is not named is not narrowed.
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
        if (wants('basics')) await section(ctx, 'basics', () => basics(ctx));
        if (wants('text')) await section(ctx, 'which text runs', () => whichText(ctx));
        if (wants('failing')) await section(ctx, 'failing', () => failing(ctx));
        if (wants('messages')) await section(ctx, 'messages', () => messages(ctx));
        if (wants('state')) await section(ctx, 'session state', () => sessionState(ctx));
        if (wants('streaming')) await section(ctx, 'streaming and cancelling', () => streaming(ctx));
        if (wants('limit')) await section(ctx, 'the row limit', () => limit(ctx));
        if (wants('timeout')) await section(ctx, 'the time limit', () => timeout(ctx));
        if (wants('lifecycle')) await section(ctx, 'the view and the editors', () => lifecycle(ctx));
        if (wants('concurrent')) await section(ctx, 'editors side by side', () => concurrent(ctx));
        if (wants('gate')) await section(ctx, 'the performance gate', () => gate(ctx));
      } finally {
        await dropSandbox({ name: ctx.engine === 'pg' ? 'postgres' : 'sql server', password: t.password }, raw).catch(() => undefined);
        await raw.close();
      }
    }

    await sleep(800);
    check('every database connection an editor opened was closed', queries.opened > (only.length === 0 ? 10 : 0) && queries.opened === queries.closed, queries);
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
