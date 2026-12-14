// Phase 5 integration test: IntelliSense for SQL editors (completion, hover, parameter help, formatting) inside a real
// VS Code, against both engines. Run by `npm run test:intellisense` (bench/run-vscode.mjs suite=phase5). Needs the
// dbx-spike containers with bench_rows, the `edge` schema and the `scale` schema (5,000 tables and 500 views); it builds its
// own `sandbox` schema. Run `npm run build -- --production` first.
import { writeFileSync } from 'node:fs';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import * as vscode from 'vscode';
import { rawMssql, rawPg, type Raw } from '../../test/db/raw.ts';
import { dropSandbox, resetSandbox } from '../../test/db/sandbox.ts';
import type { WorkerClient } from '../core/workerClient.ts';
import type { ExtensionApi } from '../extension.ts';
import type { EngineKind } from '../worker/protocol.ts';
import { check, checks, devEnv, metrics, round, sleep, timeoutScale, until, type Target } from './support.ts';

interface Ctx {
  api: ExtensionApi;
  t: Target;
  engine: EngineKind;
  conn: string;
  raw: Raw;
}

interface Spot {
  editor: vscode.TextEditor;
  position: vscode.Position;
}

const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);
const text = (item: vscode.CompletionItem): string => (typeof item.label === 'string' ? item.label : item.label.label);
const labels = (items: vscode.CompletionItem[], ...kinds: vscode.CompletionItemKind[]): string[] => items.filter((i) => kinds.length === 0 || (i.kind !== undefined && kinds.includes(i.kind))).map(text);
const K = vscode.CompletionItemKind;

/** SQL with a `|` where the cursor is, in an editor bound to the connection (or to none). */
async function at(ctx: Ctx, sqlWithBar: string, bound = true): Promise<Spot> {
  const offset = sqlWithBar.indexOf('|');
  const content = sqlWithBar.slice(0, offset) + sqlWithBar.slice(offset + 1);
  let editor: vscode.TextEditor;
  if (bound) editor = await ctx.api.sql.openQuery(ctx.conn, content);
  else editor = await vscode.window.showTextDocument(await vscode.workspace.openTextDocument({ language: 'sql', content }), { preview: false });
  return { editor, position: editor.document.positionAt(offset) };
}

async function completeList(spot: Spot, trigger?: string): Promise<vscode.CompletionList> {
  const list = await vscode.commands.executeCommand<vscode.CompletionList | undefined>('vscode.executeCompletionItemProvider', spot.editor.document.uri, spot.position, trigger);
  return list ?? new vscode.CompletionList([]);
}

/** What DBX offers: the command also returns the words of the open documents, which VS Code suggests by itself. */
async function complete(spot: Spot, trigger?: string): Promise<vscode.CompletionItem[]> {
  return (await completeList(spot, trigger)).items.filter((i) => i.kind !== vscode.CompletionItemKind.Text);
}

/** The text of the hover, without the backslashes Markdown needs in front of an underscore. */
async function hover(spot: Spot): Promise<string> {
  const hovers = await vscode.commands.executeCommand<vscode.Hover[]>('vscode.executeHoverProvider', spot.editor.document.uri, spot.position);
  return (hovers ?? []).flatMap((h) => h.contents.map((c) => (typeof c === 'string' ? c : 'value' in c ? c.value : ''))).join('\n').replace(/\\/g, '');
}

const lower = (names: string[]): string[] => names.map((n) => n.toLowerCase());

async function signature(spot: Spot, trigger = '('): Promise<vscode.SignatureHelp | undefined> {
  return vscode.commands.executeCommand<vscode.SignatureHelp | undefined>('vscode.executeSignatureHelpProvider', spot.editor.document.uri, spot.position, trigger);
}

async function apply(doc: vscode.TextDocument, edits: vscode.TextEdit[] | undefined): Promise<string> {
  const edit = new vscode.WorkspaceEdit();
  for (const e of edits ?? []) edit.replace(doc.uri, e.range, e.newText);
  await vscode.workspace.applyEdit(edit);
  return doc.getText().replace(/\r\n/g, '\n'); // an editor made from text takes the line ends of the system
}

async function closeEditors(ctx: Ctx): Promise<void> {
  for (let guard = 0; guard < 30; guard++) {
    const tabs = vscode.window.tabGroups.all.flatMap((group) => group.tabs);
    if (tabs.length === 0) break;
    const input = tabs[0].input;
    if (input instanceof vscode.TabInputText) await vscode.window.showTextDocument(input.uri, { viewColumn: tabs[0].group.viewColumn });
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

const settings = () => vscode.workspace.getConfiguration('dbx.sql');
const normalized = (rows: (string | null)[][]): string[] => rows.map((r) => r[0] ?? '');

// ---- completion --------------------------------------------------------------------------------------------------------------

async function completion(ctx: Ctx): Promise<void> {
  const { engine, raw, t } = ctx;
  const main = t.main;
  const quoted = (name: string) => (engine === 'pg' ? `"${name}"` : `[${name}]`);
  await resetSandbox({ name: engine === 'pg' ? 'postgres' : 'sql server', password: t.password }, raw);
  await raw.run(engine === 'pg' ? `CREATE TABLE sandbox."Mixed Case" (id integer)` : 'CREATE TABLE sandbox.[Mixed Case] (id int)');
  await raw.run(engine === 'pg' ? 'CREATE FUNCTION sandbox.add_one(n integer) RETURNS integer LANGUAGE sql AS $$ select n + 1 $$' : 'CREATE FUNCTION sandbox.add_one (@n int) RETURNS int AS BEGIN RETURN @n + 1 END');
  ctx.api.metadata.invalidate(ctx.conn);

  // tables, views and schemas
  let items = await complete(await at(ctx, 'select * from |'));
  check(`${engine}: after FROM the tables of the search path are offered`, labels(items, K.Class).includes('bench_rows'), labels(items, K.Class).slice(0, 10));
  check(`${engine}: and the schemas, which ask for a table next`, ['edge', 'sandbox', 'scale'].every((s) => labels(items, K.Module).includes(s)) && items.filter((i) => i.kind === K.Module).every((i) => i.command?.command === 'editor.action.triggerSuggest'), labels(items, K.Module));
  check(`${engine}: a table says how big it is`, items.find((i) => text(i) === 'bench_rows' && typeof i.label !== 'string')?.label !== undefined && /table · ~10M rows/.test((items.find((i) => text(i) === 'bench_rows')!.label as vscode.CompletionItemLabel).description ?? ''), items.find((i) => text(i) === 'bench_rows')?.label);
  check(`${engine}: no column is offered where a table goes`, !items.some((i) => i.kind === K.Field), labels(items, K.Field));

  const edge = await complete(await at(ctx, 'select * from edge.|', true), '.');
  // (PostgreSQL keeps materialized views out of information_schema)
  const expected = normalized(await raw.rows(`SELECT table_name FROM information_schema.tables WHERE table_schema = 'edge' ${engine === 'pg' ? "UNION SELECT matviewname FROM pg_matviews WHERE schemaname = 'edge'" : ''}`)).sort();
  check(`${engine}: after a schema: exactly its tables and views`, same(labels(edge, K.Class, K.Interface).sort(), expected) && expected.length > 5, { got: labels(edge).sort(), expected });

  // columns
  const columns = normalized(await raw.rows(`SELECT column_name FROM information_schema.columns WHERE table_schema = '${main}' AND table_name = 'bench_rows' ORDER BY ordinal_position`));
  items = await complete(await at(ctx, 'select | from bench_rows'));
  check(`${engine}: in the select list the columns of the table in FROM, in the order of the table`, same(labels(items, K.Field), columns) && columns.length >= 8, { got: labels(items, K.Field), columns });
  const id = items.find((i) => text(i) === 'id');
  check(`${engine}: columns come in the order of the table`, items.filter((i) => i.kind === K.Field).sort((a, b) => (a.sortText ?? '').localeCompare(b.sortText ?? '')).map(text).join() === columns.join(), items.filter((i) => i.kind === K.Field).map((i) => i.sortText));
  check(`${engine}: a column says its type, that it is not null and that it is a key`, /not null/.test((id?.label as vscode.CompletionItemLabel | undefined)?.description ?? '') && /key/.test((id?.label as vscode.CompletionItemLabel | undefined)?.description ?? ''), id?.label);
  check(`${engine}: functions and keywords come after the columns`, lower(labels(items, K.Function)).includes('coalesce') && lower(labels(items, K.Keyword)).includes('case') && lower(labels(items, K.Function)).includes('count'), labels(items, K.Function).slice(0, 5));
  check(`${engine}: the order puts columns first`, [...items].sort((a, b) => (a.sortText ?? text(a)).localeCompare(b.sortText ?? text(b)))[0].kind === K.Field);

  items = await complete(await at(ctx, 'select b.| from bench_rows b'), '.');
  check(`${engine}: after an alias: its columns and nothing else`, same(labels(items), columns), labels(items));
  items = await complete(await at(ctx, `select ${main}.bench_rows.| from ${main}.bench_rows`), '.');
  check(`${engine}: after schema.table: its columns`, same(labels(items), columns), labels(items));

  items = await complete(await at(ctx, 'with x as (select id, status from bench_rows) select x.| from x'), '.');
  check(`${engine}: the columns of a common table expression come from its select list`, same(labels(items), ['id', 'status']), labels(items));
  items = await complete(await at(ctx, 'select t.| from (select * from sandbox.items) t'), '.');
  check(`${engine}: a star in a subquery stands for the columns of the table`, same(labels(items), ['id', 'name', 'qty', 'price', 'active', 'born', 'seen', 'uid', 'doc', 'blob', ...(engine === 'pg' ? ['tags'] : []), 'note', 'ch']), labels(items));

  // joins
  items = await complete(await at(ctx, 'select * from sandbox.kids k join |'));
  const firstGroup = items.filter((i) => (i.sortText ?? '').startsWith('0')).map(text);
  check(`${engine}: after JOIN the table the foreign key points at comes first, with its schema when it is not searched`, firstGroup.includes('sandbox.items'), { firstGroup, sample: items.slice(0, 3).map((i) => [text(i), i.sortText]) });
  items = await complete(await at(ctx, 'select * from sandbox.kids k join sandbox.items i on |'));
  const join = items.find((i) => i.kind === K.Snippet);
  check(`${engine}: after ON the condition of the foreign key is offered`, join !== undefined && text(join) === 'k.item_id = i.id' && (join.sortText ?? '').startsWith('0'), items.filter((i) => i.kind === K.Snippet).map(text));
  items = await complete(await at(ctx, 'select * from sandbox.items i join sandbox.kids k on |'));
  check(`${engine}: whichever table is written first`, labels(items, K.Snippet).includes('k.item_id = i.id'), labels(items, K.Snippet));

  // names that need quotes, and functions
  items = await complete(await at(ctx, 'select * from sandbox.|'), '.');
  const mixed = items.find((i) => text(i) === 'Mixed Case');
  check(`${engine}: a name that needs quotes is inserted with them`, mixed !== undefined && mixed.insertText === quoted('Mixed Case'), mixed?.insertText);
  items = await complete(await at(ctx, 'select sandbox.|'), '.');
  check(`${engine}: after a schema in an expression: its functions and its tables`, labels(items, K.Function).includes('add_one') && labels(items, K.Class).includes('items'), labels(items));
  const fn = items.find((i) => text(i) === 'add_one');
  check(`${engine}: a function is inserted with its parentheses and asks for its parameters`, fn?.insertText instanceof vscode.SnippetString && fn.insertText.value === 'add_one($0)' && fn.command?.command === 'editor.action.triggerParameterHints', fn?.insertText);

  // a name being typed in quotes replaces the quoted word
  const open = engine === 'pg' ? '"Mix' : '[Mix';
  const typing = await at(ctx, `select * from sandbox.${open}|`);
  items = await complete(typing);
  const reopened = items.find((i) => text(i) === 'Mixed Case');
  const range = reopened?.range instanceof vscode.Range ? reopened.range : (reopened?.range as { replacing: vscode.Range } | undefined)?.replacing;
  check(`${engine}: a quote that is open is part of what completion replaces`, reopened !== undefined && reopened.insertText === quoted('Mixed Case') && range?.start.character === 'select * from sandbox.'.length, { insert: reopened?.insertText, range });
  check(`${engine}: and only names are offered inside it`, items.every((i) => [K.Class, K.Interface, K.Field, K.Module, K.Struct, K.Variable].includes(i.kind as vscode.CompletionItemKind)), items.slice(0, 5).map((i) => [text(i), i.kind]));

  // types, keywords and case
  items = await complete(await at(ctx, 'select 1::|'));
  check(`${engine}: after :: the types`, engine !== 'pg' || (labels(items, K.TypeParameter).includes('integer') && labels(items, K.TypeParameter).includes('timestamptz')), labels(items).slice(0, 5));
  items = await complete(await at(ctx, 'select cast(1 as |)'));
  check(`${engine}: in a cast the types`, labels(items, K.TypeParameter).length > 10, labels(items).slice(0, 5));
  items = await complete(await at(ctx, 'select * from bench_rows |'));
  check(`${engine}: after a table the clauses that can follow, in the case being written`, labels(items, K.Keyword).includes('where') && labels(items, K.Keyword).includes('group by') && !labels(items).includes('WHERE'), labels(items));
  await settings().update('completion.keywordCase', 'upper', vscode.ConfigurationTarget.Global);
  items = await complete(await at(ctx, 'select * from bench_rows |'));
  check(`${engine}: the setting forces the case`, labels(items, K.Keyword).includes('WHERE') && !labels(items).includes('where'), labels(items).slice(0, 8));
  await settings().update('completion.keywordCase', undefined, vscode.ConfigurationTarget.Global);

  // where it does not apply
  items = await complete(await at(ctx, 'select * from |', false));
  check(`${engine}: an editor with no connection gets nothing from DBX`, items.length === 0, labels(items).slice(0, 5));
  await settings().update('intellisense.enabled', false, vscode.ConfigurationTarget.Global);
  items = await complete(await at(ctx, 'select * from |'));
  check(`${engine}: the setting turns it off`, items.length === 0, labels(items).slice(0, 5));
  await settings().update('intellisense.enabled', undefined, vscode.ConfigurationTarget.Global);
  items = await complete(await at(ctx, "select 'ab|c'"));
  check(`${engine}: nothing inside a string`, items.length === 0, labels(items).slice(0, 5));
  items = await complete(await at(ctx, 'select 1 -- a note|'));
  check(`${engine}: nothing inside a comment`, items.length === 0, labels(items).slice(0, 5));

  if (engine === 'mssql') {
    items = await complete(await at(ctx, 'declare @total int\nselect @t|'));
    const variable = items.find((i) => text(i) === '@total');
    const r = variable?.range instanceof vscode.Range ? variable.range : (variable?.range as { replacing: vscode.Range } | undefined)?.replacing;
    check('mssql: a variable that was declared is offered, replacing the @ too', variable !== undefined && r?.start.character === 'select '.length, { variable: variable && text(variable), range: r });
    items = await complete(await at(ctx, 'select @@|'));
    check('mssql: the system variables', labels(items, K.Variable).includes('@@ROWCOUNT'), labels(items));
  }
}

// ---- hover and parameter help ---------------------------------------------------------------------------------------------

async function hovers(ctx: Ctx): Promise<void> {
  const { engine } = ctx;
  const table = await hover(await at(ctx, 'select * from bench_r|ows'));
  check(`${engine}: hovering a table gives its name, its size and its columns`, /bench_rows/.test(table) && /table · ~10M rows/.test(table) && /customer_id/.test(table), table);
  const column = await hover(await at(ctx, 'select customer|_id from bench_rows b'));
  check(`${engine}: hovering a column gives its table and its type`, /b\.customer_id/.test(column.replace(/\\/g, '')) && /int/.test(column), column);
  const alias = await hover(await at(ctx, 'select |b.id from bench_rows b'));
  check(`${engine}: hovering an alias says which table it is`, /alias of/.test(alias) && /bench_rows/.test(alias), alias);
  const fn = await hover(await at(ctx, 'select coal|esce(1, 2)'));
  check(`${engine}: hovering a function shows its signature`, /coalesce\((value|expression), \.\.\.\)/i.test(fn), fn);
  const own = await hover(await at(ctx, 'select sandbox.add_o|ne(1)'));
  check(`${engine}: and the signature of a function of the schema`, /add_one\(/.test(own), own);
  const nothing = await hover(await at(ctx, 'select * from no_such_t|able'));
  check(`${engine}: a name that is not known says nothing`, nothing === '', nothing);
  const keyword = await hover(await at(ctx, 'sel|ect 1'));
  check(`${engine}: neither does a keyword`, keyword === '', keyword);

  const help = await signature(await at(ctx, 'select coalesce(|'));
  check(`${engine}: parameter help for a built-in function`, /^coalesce\((value|expression), \.\.\.\) → same as input$/i.test(help?.signatures[0]?.label ?? '') && help?.activeParameter === 0, help && { signatures: help.signatures.map((s) => s.label), active: help.activeParameter });
  const second = await signature(await at(ctx, 'select round(coalesce(a, 1), |'), ',');
  check(`${engine}: it follows the argument and the nesting`, second?.signatures[0]?.label.toLowerCase().startsWith('round(') === true && second.activeParameter === 1, second && { label: second.signatures[0].label, active: second.activeParameter });
  const own2 = await signature(await at(ctx, 'select sandbox.add_one(|'));
  check(`${engine}: and for the functions of a schema`, own2?.signatures[0]?.label.startsWith('add_one(') === true, own2?.signatures.map((s) => s.label));
  const none = await signature(await at(ctx, 'select a + |'));
  check(`${engine}: none outside a call`, none === undefined || none.signatures.length === 0, none?.signatures.map((s) => s.label));
}

// ---- formatting ---------------------------------------------------------------------------------------------------------------

async function formatting(ctx: Ctx): Promise<void> {
  const { engine } = ctx;
  const options = { tabSize: 2, insertSpaces: true };
  const format = async (spot: Spot) => vscode.commands.executeCommand<vscode.TextEdit[]>('vscode.executeFormatDocumentProvider', spot.editor.document.uri, options);

  let spot = await at(ctx, 'select a,b from t where x=1 and y=2 order by a|');
  let result = await apply(spot.editor.document, await format(spot));
  check(`${engine}: Format Document lays a query out`, result === ['select a, b', 'from t', 'where x = 1', '  and y = 2', 'order by a'].join('\n'), result);
  result = await apply(spot.editor.document, await format(spot));
  const again = await format(spot);
  // No edits left to make: VS Code may answer undefined or [] for that, by version.
  check(`${engine}: formatting again changes nothing`, !again?.length && result.split('\n').length === 5, { edits: again?.length ?? 'none returned', result });

  spot = await at(ctx, 'select a,b from t;\nselect c,d from u;\nselect e,f from v;|');
  const second = spot.editor.document.positionAt(spot.editor.document.getText().indexOf('select c'));
  const edits = await vscode.commands.executeCommand<vscode.TextEdit[]>('vscode.executeFormatRangeProvider', spot.editor.document.uri, new vscode.Range(second, second.translate(0, 4)), options);
  result = await apply(spot.editor.document, edits);
  check(`${engine}: Format Selection formats the statement it touches and no other`, result === 'select a,b from t;\nselect c, d\nfrom u;\nselect e,f from v;', result);

  await settings().update('format.keywordCase', 'upper', vscode.ConfigurationTarget.Global);
  spot = await at(ctx, 'select a from t where b = 1|');
  result = await apply(spot.editor.document, await format(spot));
  check(`${engine}: the keyword case is a setting`, result === ['SELECT a', 'FROM t', 'WHERE b = 1'].join('\n'), result);
  await settings().update('format.keywordCase', undefined, vscode.ConfigurationTarget.Global);

  spot = await at(ctx, 'select a from t where b = 1|', false);
  result = await apply(spot.editor.document, await format(spot));
  check(`${engine}: an editor with no connection is formatted too`, result === ['select a', 'from t', 'where b = 1'].join('\n'), result);

  spot = await at(ctx, 'select a from t where b = 1|');
  const tabs = await vscode.commands.executeCommand<vscode.TextEdit[]>('vscode.executeFormatDocumentProvider', spot.editor.document.uri, { tabSize: 4, insertSpaces: false });
  result = await apply(spot.editor.document, tabs);
  check(`${engine}: the indentation is the editor's`, result === 'select a\nfrom t\nwhere b = 1' && (await at(ctx, 'select a from t where b = 1 and c = 2|').then(async (s) => (await apply(s.editor.document, await vscode.commands.executeCommand<vscode.TextEdit[]>('vscode.executeFormatDocumentProvider', s.editor.document.uri, { tabSize: 4, insertSpaces: false }))).includes('\n\tand c = 2'))), result);

  const script = Array.from({ length: 3000 }, (_, i) => `select a${i}, b from t${i} join u${i} on u${i}.x = t${i}.x where c = ${i};`).join('\n');
  spot = await at(ctx, `${script}|`);
  const started = performance.now();
  const big = await format(spot);
  const ms = performance.now() - started;
  metrics[`${engine}: Format Document of 3,000 statements (ms)`] = round(ms);
  check(`${engine}: a script of 3,000 statements is formatted in under a second`, (big?.length ?? 0) === 1 && ms < 1000, ms);
}

// ---- connections --------------------------------------------------------------------------------------------------------------

async function connections(ctx: Ctx): Promise<void> {
  const { api, engine, conn } = ctx;
  const { manager, store } = api;

  // closed behind its back (the link died): a completion opens it again, the password is stored
  await manager.disconnect(conn);
  let items = await complete(await at(ctx, 'select * from |'));
  check(`${engine}: a completion connects an editor's connection when the password is stored`, labels(items, K.Class).includes('bench_rows') && manager.state(conn).kind === 'connected', { state: manager.state(conn), got: labels(items).slice(0, 5) });

  // closed by the user: not opened again behind their back
  await manager.disconnect(conn, true);
  items = await complete(await at(ctx, 'select | from bench_rows'));
  check(`${engine}: a connection the user closed is left closed`, manager.state(conn).kind === 'disconnected' && !items.some((i) => i.kind === K.Field || i.kind === K.Class), { state: manager.state(conn), got: labels(items).slice(0, 5) });
  check(`${engine}: and the editor still gets functions and keywords`, lower(labels(items, K.Function)).includes('coalesce') && lower(labels(items, K.Keyword)).includes('case'), labels(items).slice(0, 5));
  await manager.connect(conn);
  items = await complete(await at(ctx, 'select | from bench_rows'));
  check(`${engine}: connecting it again brings the columns back`, labels(items, K.Field).includes('customer_id'), labels(items).slice(0, 5));

  // a connection that cannot open is tried once, not on every keystroke
  const worker = (manager as unknown as { worker: WorkerClient }).worker;
  const real = worker.call.bind(worker);
  let connects = 0;
  worker.call = (async (type, params) => {
    if (type === 'connect' && (params as { conn: string }).conn === `${conn}-bad`) connects++;
    return real(type, params);
  }) as typeof worker.call;
  try {
    const bad = { ...ctx.t.profile, id: `${conn}-bad`, name: `${ctx.t.profile.name} (wrong password)` };
    await store.add(bad, 'not the password');
    const editor = await vscode.window.showTextDocument(await vscode.workspace.openTextDocument({ language: 'sql', content: 'select | from t' }), { preview: false });
    api.sql.documents.bind(editor.document, bad.id);
    const spot: Spot = { editor, position: editor.document.positionAt(7) };
    for (let i = 0; i < 4; i++) items = await complete(spot);
    check(`${engine}: a connection that fails is tried once`, connects === 1 && manager.state(bad.id).kind === 'error', { connects, state: manager.state(bad.id).kind });
    check(`${engine}: its editor still gets the words that need no catalog`, lower(labels(items, K.Function)).includes('coalesce'), labels(items).slice(0, 5));
    await manager.disconnect(bad.id);
    await store.remove(bad.id);
  } finally {
    worker.call = real;
  }
}

// ---- the performance gate -----------------------------------------------------------------------------------------------------

async function gate(ctx: Ctx): Promise<void> {
  const { api, engine, conn } = ctx;
  const provider = api.intellisense;

  // 5,500 objects in one schema: the list is cut at 1,000 and asked for again as the name is typed
  const cold = await at(ctx, 'select * from scale.|');
  api.metadata.invalidate(conn);
  const started = performance.now();
  const first = await completeList(cold, '.');
  metrics[`${engine}: first completion in a schema of 5,500 objects, catalog included (ms)`] = round(performance.now() - started);
  let items = first.items.filter((i) => i.kind !== K.Text);
  const objects = items.filter((i) => i.kind === K.Class || i.kind === K.Interface);
  check(`${engine}: a schema of 5,500 tables and views gives 1,000 names and says that there are more`, first.isIncomplete === true && objects.length === 1000, { incomplete: first.isIncomplete, objects: objects.length });
  check(`${engine}: the ones that are given are the first by name`, [...objects].sort((a, b) => (a.sortText ?? '').localeCompare(b.sortText ?? '')).slice(0, 3).map(text).join() === 't_00001,t_00002,t_00003', objects.slice(0, 3).map(text));

  const typed = await completeList(await at(ctx, 'select * from scale.t_0042|'));
  const named = (typed.items.filter((i) => i.kind !== K.Text)).filter((i) => i.kind === K.Class || i.kind === K.Interface).map(text);
  check(`${engine}: typing a name asks again and the list narrows to what matches`, typed.isIncomplete === true && named.includes('t_00420') && named.includes('t_00042') && named.length < 1000 && named.every((n) => /^[tv]_/.test(n)), { incomplete: typed.isIncomplete, count: named.length });

  const times: number[] = [];
  const inside: number[] = [];
  const loop = monitorEventLoopDelay({ resolution: 5 });
  loop.enable();
  const REQUESTS = 150;
  for (let i = 0; i < REQUESTS; i++) {
    const t0 = performance.now();
    items = await complete(cold, '.');
    times.push(performance.now() - t0);
    inside.push(provider.stats.lastCompletionMs);
  }
  loop.disable();
  times.sort((a, b) => a - b);
  inside.sort((a, b) => a - b);
  const at95 = Math.floor(REQUESTS * 0.95);
  metrics[`${engine}: completion in a schema of 5,500 objects, warm, median (ms)`] = round(times[REQUESTS / 2]);
  metrics[`${engine}: completion in a schema of 5,500 objects, warm, p95 (ms)`] = round(times[at95]);
  metrics[`${engine}: of which in the provider, median (ms)`] = round(inside[REQUESTS / 2]);
  metrics[`${engine}: extension host event loop lag during those, p99 (ms)`] = round(Math.max(0, loop.percentile(99) / 1e6 - 5));
  check(`${engine}: a warm completion in a schema of 5,500 objects takes under 100 ms (p95)`, times[at95] < 100, times.slice(-10));
  check(`${engine}: the provider itself takes under 16 ms (p95)`, inside[at95] < 16, inside.slice(-10));
  check(`${engine}: the extension host is never blocked for more than 16 ms (p99)`, Math.max(0, loop.percentile(99) / 1e6 - 5) < 16, loop.percentile(99) / 1e6);

  // typing a name letter by letter: each letter asks again
  const spots: Spot[] = [];
  for (const typedSoFar of ['', 't', 't_', 't_0', 't_00', 't_004', 't_0042']) spots.push(await at(ctx, `select * from scale.${typedSoFar}|`));
  const steps: number[] = [];
  const stepLoop = monitorEventLoopDelay({ resolution: 5 });
  stepLoop.enable();
  for (let lap = 0; lap < 10; lap++) {
    for (const spot of spots) {
      const t0 = performance.now();
      await completeList(spot);
      steps.push(performance.now() - t0);
    }
  }
  stepLoop.disable();
  steps.sort((a, b) => a - b);
  metrics[`${engine}: each letter typed in a schema of 5,500 objects, p95 (ms)`] = round(steps[Math.floor(steps.length * 0.95)]);
  metrics[`${engine}: extension host event loop lag while typing it, p99 (ms)`] = round(Math.max(0, stepLoop.percentile(99) / 1e6 - 5));
  check(`${engine}: every letter typed in such a schema is answered within 100 ms (p95)`, steps[Math.floor(steps.length * 0.95)] < 100, steps.slice(-5));
  check(`${engine}: and the extension host is never blocked for more than 16 ms (p99)`, Math.max(0, stepLoop.percentile(99) / 1e6 - 5) < 16, stepLoop.percentile(99) / 1e6);

  // the usual case: columns of a table of 20 columns, keywords, functions
  const usual = await at(ctx, 'select u.| from bench_rows u join bench_rows v on v.id = u.id where u.id > 0');
  await complete(usual, '.');
  const usualTimes: number[] = [];
  for (let i = 0; i < 40; i++) {
    const t0 = performance.now();
    await complete(usual, '.');
    usualTimes.push(performance.now() - t0);
  }
  usualTimes.sort((a, b) => a - b);
  metrics[`${engine}: completion of the columns of a table, warm, p95 (ms)`] = round(usualTimes[38]);
  check(`${engine}: a warm completion of the columns of a table takes under 50 ms (p95)`, usualTimes[38] < 50, usualTimes);

  // a long script: only what is around the cursor is read
  const script = `${Array.from({ length: 20_000 }, (_, i) => `select a${i}, b from t${i} where c = ${i};`).join('\n')}\nselect | from bench_rows`;
  const long = await at(ctx, script);
  const t1 = performance.now();
  items = await complete(long);
  const longMs = performance.now() - t1;
  metrics[`${engine}: completion in a script of 20,000 statements (ms)`] = round(longMs);
  metrics[`${engine}: of which in the provider (ms)`] = round(provider.stats.lastCompletionMs);
  metrics[`${engine}: of which reading the text of the document (ms)`] = round(provider.stats.lastSliceMs);
  metrics[`${engine}: of which analysing it (ms)`] = round(provider.stats.lastAnalyzeMs);
  metrics[`${engine}: of which making the candidates (ms)`] = round(provider.stats.lastCandidatesMs);
  check(`${engine}: in a script of 20,000 statements the columns are right and arrive within 150 ms`, labels(items, K.Field).includes('customer_id') && longMs < 150, { ms: longMs, got: labels(items).slice(0, 4) });
  await closeEditors(ctx);
}

const SECTIONS = ['completion', 'hover', 'format', 'connection', 'gate'];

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

    // The budget of the extension's own start-up (docs §4.9): IntelliSense adds providers, no work.
    const activation = await vscode.commands.executeCommand<{ ownActivationMs: number; marks: Record<string, number> }>('dbx.spike.activationInfo');
    metrics['own activation: module load to the end of activate() (ms)'] = round(activation.ownActivationMs);
    for (const [name, ms] of Object.entries(activation.marks)) metrics[`activation, at ${name} (ms)`] = round(ms);
    check(`the extension still activates within its ${50 * timeoutScale()} ms budget`, activation.ownActivationMs <= 50 * timeoutScale(), activation.ownActivationMs);
    const config = vscode.workspace.getConfiguration('dbx.sql');
    check('settings contributed with their defaults', config.get('intellisense.enabled') === true && config.get('completion.keywordCase') === 'auto' && config.get('format.keywordCase') === 'preserve' && config.get('format.lineWidth') === 100, [config.get('intellisense.enabled'), config.get('completion.keywordCase'), config.get('format.keywordCase'), config.get('format.lineWidth')]);

    const targets: Target[] = [
      { profile: { id: 'it-pg', name: 'IT Postgres', engine: 'pg', host: '127.0.0.1', port: 55432, database: 'dbx', user: 'dbx', ssl: 'disable' }, password: env.DBX_PG_PASSWORD, main: 'public' },
      { profile: { id: 'it-sql', name: 'IT SQL Server', engine: 'mssql', host: '127.0.0.1', port: 41433, database: 'dbx', user: 'sa', encrypt: true, trustServerCertificate: true }, password: env.DBX_MSSQL_PASSWORD, main: 'dbo' },
    ];
    // `only=pg,gate` narrows the run to engines (pg, mssql) and sections (completion, hover, format, connection, gate);
    // a kind that is not named is not narrowed.
    const only = (process.env.DBX_BENCH_ONLY ?? '').split(',').filter(Boolean);
    const narrowed = (names: string[]) => only.some((name) => names.includes(name));
    const wants = (name: string) => only.includes(name) || !narrowed(['pg', 'mssql'].includes(name) ? ['pg', 'mssql'] : SECTIONS);
    const engines = targets.filter((t) => wants(t.profile.engine));
    for (const t of targets) await store.add(t.profile, t.password);

    for (const t of engines) {
      const dbConfig = { engine: t.profile.engine, host: '127.0.0.1', port: t.profile.port!, user: t.profile.user, password: t.password, database: 'dbx', trustServerCertificate: true } as const;
      const raw = await (t.profile.engine === 'pg' ? rawPg(dbConfig) : rawMssql(dbConfig));
      const ctx: Ctx = { api, t, engine: t.profile.engine, conn: t.profile.id, raw };
      try {
        await manager.connect(ctx.conn);
        if (wants('completion')) await section(ctx, 'completion', () => completion(ctx));
        if (wants('hover')) await section(ctx, 'hover and parameter help', () => hovers(ctx));
        if (wants('format')) await section(ctx, 'formatting', () => formatting(ctx));
        if (wants('connection')) await section(ctx, 'connections', () => connections(ctx));
        if (wants('gate')) await section(ctx, 'the performance gate', () => gate(ctx));
      } finally {
        await dropSandbox({ name: ctx.engine === 'pg' ? 'postgres' : 'sql server', password: t.password }, raw).catch(() => undefined);
        await raw.close();
      }
    }

    await sleep(300);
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
