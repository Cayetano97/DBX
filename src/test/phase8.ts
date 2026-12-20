// Phase 8 integration test, run inside a real VS Code by `npm run test:features` (bench/run-vscode.mjs suite=phase8). The features of the second
// round, in the real extension host with the real worker: the MCP server (its door, its token, the connections it may read, what it refuses), the
// plan page opened by the Explain command, and manual transactions in an SQL editor. Needs the dbx-spike PostgreSQL container.
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import http from 'node:http';
import * as vscode from 'vscode';
import { rawPg } from '../../test/db/raw.ts';
import { autoMap, makeConverter } from '../import/convert.ts';
import { factsFor, runImport, targetColumns } from '../import/run.ts';
import { openRows, sniff } from '../import/source.ts';
import type { ExtensionApi } from '../extension.ts';
import { check, checks, devEnv, metrics, sleep, until } from './support.ts';

const PORT = 47866;

function post(token: string | undefined, body: unknown, port = PORT): Promise<{ status: number; json: any }> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: '/mcp', method: 'POST', headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) } }, (res) => {
      let data = '';
      res.on('data', (c) => (data += c));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, json: data === '' ? undefined : JSON.parse(data) }));
    });
    req.on('error', reject);
    req.end(JSON.stringify(body));
  });
}

const tool = async (token: string, name: string, args: unknown): Promise<{ isError?: boolean; text: string; status: number }> => {
  const r = await post(token, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } });
  return { status: r.status, isError: r.json?.result?.isError, text: r.json?.result?.content?.[0]?.text ?? '' };
};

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
    const pg = { id: 'it8-pg', name: 'IT8 Postgres', engine: 'pg' as const, host: '127.0.0.1', port: 55432, database: 'dbx', user: 'dbx', ssl: 'disable' as const, environment: 'staging' };
    const other = { id: 'it8-other', name: 'IT8 Other', engine: 'pg' as const, host: '127.0.0.1', port: 55432, database: 'dbx', user: 'dbx', ssl: 'disable' as const };
    await store.add(pg, env.DBX_PG_PASSWORD);
    await store.add(other, env.DBX_PG_PASSWORD);
    const raw = await rawPg({ engine: 'pg', host: '127.0.0.1', port: 55432, user: 'dbx', password: env.DBX_PG_PASSWORD, database: 'dbx' });

    const commands = await vscode.commands.getCommands(true);
    for (const id of ['dbx.mcp.menu', 'dbx.mcp.copyToken', 'dbx.mcp.chooseConnections', 'dbx.mcp.copyClaudeUserCommand', 'dbx.mcp.copyClaudeProjectCommand', 'dbx.mcp.writeProjectConfig', 'dbx.sql.explain', 'dbx.sql.explainAnalyze', 'dbx.sql.exportResult', 'dbx.sql.commit', 'dbx.sql.rollback', 'dbx.sql.transaction', 'dbx.queries.save', 'dbx.connection.addFromUrl', 'dbx.import.open', 'dbx.er.open']) {
      check(`command registered: ${id}`, commands.includes(id));
    }

    // ---- MCP ------------------------------------------------------------------------------------------------------
    const mcp = vscode.workspace.getConfiguration('dbx.mcp');
    check('the MCP server is off until it is turned on', api.mcp.running() === undefined);
    await mcp.update('port', PORT, vscode.ConfigurationTarget.Global);
    await mcp.update('connections', ['IT8 Postgres'], vscode.ConfigurationTarget.Global);
    await mcp.update('enabled', true, vscode.ConfigurationTarget.Global);
    await until('the MCP server to start', () => api.mcp.running() === PORT);
    const token = await api.mcp.token();
    check('the token is long and random', token.length >= 40 && token === (await api.mcp.token()), token.length);

    await vscode.commands.executeCommand('dbx.mcp.writeProjectConfig');
    const projectFile = vscode.Uri.joinPath(vscode.workspace.workspaceFolders![0].uri, '.mcp.json');
    const projectText = new TextDecoder().decode(await vscode.workspace.fs.readFile(projectFile));
    const projectJson = JSON.parse(projectText) as { mcpServers: { dbx: { url: string; headers: { Authorization: string } } } };
    check('writing the project config leaves a .mcp.json with this port and no token in it', projectJson.mcpServers.dbx.url === `http://127.0.0.1:${PORT}/mcp` && projectJson.mcpServers.dbx.headers.Authorization === 'Bearer ${DBX_MCP_TOKEN}' && !projectText.includes(token), projectJson);
    await vscode.workspace.fs.delete(projectFile);

    check('without the token the door is closed', (await post(undefined, { jsonrpc: '2.0', id: 1, method: 'ping' })).status === 401);
    check('with the wrong token it is closed too', (await post('nope', { jsonrpc: '2.0', id: 1, method: 'ping' })).status === 401);
    const init = await post(token, { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } });
    check('initialize answers', init.status === 200 && init.json.result.serverInfo.name === 'dbx', init.json);

    const list = await tool(token, 'list_connections', {});
    const names = (JSON.parse(list.text) as { name: string; environment?: string }[]).map((c) => `${c.name}/${c.environment ?? ''}`);
    check('only the connection that was allowed is visible, with its environment', JSON.stringify(names) === JSON.stringify(['IT8 Postgres/staging']), names);
    const denied = await tool(token, 'run_query', { connection: 'IT8 Other', sql: 'select 1' });
    check('a connection that was not allowed cannot be queried', denied.isError === true && /no connection/.test(denied.text), denied);

    const tables = await tool(token, 'list_tables', { connection: 'IT8 Postgres', schema: 'public' });
    check('the catalog is readable through the real worker', /bench_rows/.test(tables.text), tables.text.slice(0, 200));
    const described = await tool(token, 'describe_table', { connection: 'IT8 Postgres', schema: 'public', table: 'bench_rows' });
    check('describe_table gives the CREATE statement', /CREATE TABLE/.test(described.text) && /customer_id/.test(described.text), described.text.slice(0, 200));
    const q = await tool(token, 'run_query', { connection: 'IT8 Postgres', sql: 'select id from public.bench_rows order by id', max_rows: 3 });
    const body = JSON.parse(q.text) as { rows: string[][]; truncated: boolean };
    check('run_query returns the rows asked for and says there were more', body.rows.length === 3 && body.truncated === true && body.rows[0][0] === '1', body);

    const before = (await raw.rows('select count(*) from public.bench_rows'))[0][0];
    for (const sql of ['delete from public.bench_rows where id < 10', 'select 1; delete from public.bench_rows', "with d as (delete from public.bench_rows where id = 1 returning *) select * from d", 'truncate public.bench_rows', 'drop table public.bench_rows']) {
      const refused = await tool(token, 'run_query', { connection: 'IT8 Postgres', sql });
      check(`refused: ${sql.slice(0, 40)}`, refused.isError === true, refused);
    }
    check('and nothing was changed', (await raw.rows('select count(*) from public.bench_rows'))[0][0] === before);
    const slow = await tool(token, 'run_query', { connection: 'IT8 Postgres', sql: 'select pg_sleep(0.2), 1' });
    check('a query that is allowed and a little slow still answers', slow.isError === undefined, slow);

    await mcp.update('connections', [], vscode.ConfigurationTarget.Global);
    await sleep(300);
    const none = await tool(token, 'list_connections', {});
    check('taking the connection off the list takes effect at once', none.text === '[]', none.text);
    await mcp.update('connections', ['IT8 Postgres'], vscode.ConfigurationTarget.Global);

    // the list is by id: a name written in it becomes the id of its connection, and renaming the connection keeps the access
    const stored = await until('the name in the list to become an id', () => {
      const list = vscode.workspace.getConfiguration('dbx.mcp').get<string[]>('connections', []); // (a fresh read: `mcp` is a snapshot)
      return list.length === 1 && list[0] === pg.id ? list : undefined;
    });
    check('a name written in the list is turned into the id of its connection', stored[0] === pg.id, stored);
    await store.rename(pg.id, 'IT8 Renamed');
    await sleep(500);
    const renamed = JSON.parse((await tool(token, 'list_connections', {})).text) as { name: string }[];
    check('a connection that was renamed keeps its access, under its new name', JSON.stringify(renamed.map((c) => c.name)) === JSON.stringify(['IT8 Renamed']), renamed);
    const stillAsked = await tool(token, 'run_query', { connection: 'IT8 Renamed', sql: 'select 1' });
    check('... and can be queried by it', stillAsked.isError === undefined, stillAsked);
    await store.rename(pg.id, 'IT8 Postgres');
    await sleep(300);

    // regenerate: the old token stops working
    const confirm = vscode.window.showWarningMessage;
    (vscode.window as unknown as { showWarningMessage: unknown }).showWarningMessage = async () => 'Make New Token';
    await vscode.commands.executeCommand('dbx.mcp.regenerateToken');
    (vscode.window as unknown as { showWarningMessage: unknown }).showWarningMessage = confirm;
    await until('the server to come back', () => api.mcp.running() === PORT);
    const fresh = await api.mcp.token();
    check('a new token is made and the old one is refused', fresh !== token && (await post(token, { jsonrpc: '2.0', id: 1, method: 'ping' })).status === 401 && (await post(fresh, { jsonrpc: '2.0', id: 1, method: 'ping' })).status === 200);

    await mcp.update('enabled', false, vscode.ConfigurationTarget.Global);
    await until('the server to stop', () => api.mcp.running() === undefined);
    await post(fresh, { jsonrpc: '2.0', id: 1, method: 'ping' }).then(
      () => check('the port is closed when it is turned off', false),
      () => check('the port is closed when it is turned off', true),
    );
    await mcp.update('connections', undefined, vscode.ConfigurationTarget.Global);
    await mcp.update('port', undefined, vscode.ConfigurationTarget.Global);
    await mcp.update('enabled', undefined, vscode.ConfigurationTarget.Global);

    // ---- Explain ----------------------------------------------------------------------------------------------------
    const planEditor = await api.sql.openQuery(pg.id, 'select status, count(*) from public.bench_rows where id < 1000 group by status;\n');
    planEditor.selection = new vscode.Selection(0, 5, 0, 5);
    await vscode.commands.executeCommand('dbx.sql.explain');
    const tab = await until('the plan tab', () => vscode.window.tabGroups.all.flatMap((g) => g.tabs).find((t) => t.label.startsWith('Plan:')));
    check('Explain opens a plan page named after the statement', /^Plan: select status/.test(tab.label), tab.label);
    await vscode.commands.executeCommand('workbench.action.closeAllEditors');

    // ---- manual transactions ----------------------------------------------------------------------------------------
    await vscode.workspace.getConfiguration('dbx.sql').update('transactionMode', 'manual', vscode.ConfigurationTarget.Global);
    const tx = await api.sql.openQuery(pg.id, 'create temp table dbx_it8 (a int);\n');
    tx.selection = new vscode.Selection(0, 3, 0, 3);
    const key = tx.document.uri.toString();
    await vscode.commands.executeCommand('dbx.sql.run');
    const session = await until('the editor session', () => api.sql.service.sessions.get(key));
    await until('the run to end', () => session.run?.status === 'done');
    check('in manual mode a run leaves a transaction open', session.tx === 'open', session.tx);
    // (the table was made inside the transaction: a rollback would take it too)
    await vscode.commands.executeCommand('dbx.sql.commit');
    await until('the first commit', () => session.tx === 'none');
    await tx.edit((e) => e.replace(new vscode.Range(0, 0, 1, 0), 'insert into dbx_it8 values (1), (2);\n'));
    tx.selection = new vscode.Selection(0, 3, 0, 3);
    await vscode.commands.executeCommand('dbx.sql.run');
    await until('the insert', () => session.run?.statements[0]?.status === 'done' && session.run.status === 'done');
    check('a run after a commit begins a new transaction, and it is still open after the insert', session.tx === 'open', session.tx);
    await vscode.commands.executeCommand('dbx.sql.rollback');
    await until('the rollback', () => session.tx === 'none');
    await tx.edit((e) => e.replace(new vscode.Range(0, 0, 1, 0), 'select count(*) from dbx_it8;\n'));
    tx.selection = new vscode.Selection(0, 3, 0, 3);
    await vscode.commands.executeCommand('dbx.sql.run');
    await until('the count', () => session.run?.status === 'done' && session.run.sets.length === 1 && session.run.sets[0].done);
    const count = await manager.queryRows(session.queryId!, 0, 0, 1);
    check('Roll back threw the rows away', count[0][0] === '0', count);
    check('and the next run begins a new transaction', session.tx === 'open', session.tx);
    await vscode.commands.executeCommand('dbx.sql.commit');
    await until('the commit', () => session.tx === 'none');
    check('Commit ends it', session.tx === 'none');
    await vscode.workspace.getConfiguration('dbx.sql').update('transactionMode', undefined, vscode.ConfigurationTarget.Global);
    await vscode.commands.executeCommand('workbench.action.closeAllEditors');

    // ---- import: the real manager runs the import of a real file ------------------------------------------------------
    const dir = mkdtempSync(path.join(tmpdir(), 'dbx-it8-'));
    const csv = path.join(dir, 'people.csv');
    writeFileSync(csv, ['id;name;born;active', ...Array.from({ length: 3000 }, (_, i) => `${i + 1};"Ana, ${i}";31/03/2024;${i % 2 ? 'yes' : 'no'}`)].join('\r\n'));
    await raw.run('drop table if exists public.dbx_it8_people');
    await raw.run('create table public.dbx_it8_people (id integer primary key, name text not null, born date, active boolean)');
    try {
      const sniffed = await sniff(csv);
      check('the file is sniffed: semicolons, header, names', sniffed.options.delimiter === ';' && sniffed.options.header && sniffed.columns.join() === 'id,name,born,active', sniffed);
      const def = await manager.tableDefinition(pg.id, 'public', 'dbx_it8_people');
      const cols = targetColumns(def, await manager.columns(pg.id, 'public', 'dbx_it8_people'));
      const opened = await openRows(csv, sniffed.options);
      const converter = makeConverter(opened.columns, autoMap(opened.columns, cols, true).targets, cols, { dateOrder: 'dmy', decimalComma: false });
      const result = await runImport(manager, { conn: pg.id, engine: 'pg', schema: 'public', table: 'dbx_it8_people', rows: opened.rows, converter, facts: factsFor('pg', def, converter.columns.map((c) => c.name)), firstLine: 2, onProblem: 'stop', isCancelled: () => false });
      check('the real manager imports 3000 rows from the file', result.status === 'done' && result.inserted === 3000, result);
      const count = (await raw.rows('select count(*), min(born)::text, count(*) filter (where active) from public.dbx_it8_people'))[0];
      check('and they are there with their values', count[0] === '3000' && count[1] === '2024-03-31' && count[2] === '1500', count);
    } finally {
      await raw.run('drop table if exists public.dbx_it8_people');
      rmSync(dir, { recursive: true, force: true });
    }

    // ---- charts: a result drawn in the results page --------------------------------------------------------------------
    const chartEditor = await api.sql.openQuery(pg.id, "select g % 4 as grp, 'region ' || (g % 4) as region, g as amount from generate_series(1, 400) g;\n");
    chartEditor.selection = new vscode.Selection(0, 5, 0, 5);
    await vscode.commands.executeCommand('dbx.sql.run');
    const chartKey = chartEditor.document.uri.toString();
    const chartSession = await until('the chart query session', () => api.sql.service.sessions.get(chartKey));
    await until('the chart query to end', () => chartSession.run?.status === 'done');
    const chartOn = (await api.sql.view.test('chart', { on: true })) as { visible: boolean; gridHidden: boolean; marks: number; legend: string[]; label: string | null; pressed: string };
    check('the chart replaces the grid and draws bars for the result', chartOn.visible && chartOn.gridHidden && chartOn.marks >= 4 && chartOn.pressed === 'true', chartOn);
    check('and says what it is in words for a screen reader', /chart of .* by region/i.test(chartOn.label ?? ''), chartOn.label);
    const chartOff = (await api.sql.view.test('chart', { on: false })) as { visible: boolean; gridHidden: boolean };
    check('switching it off brings the grid back', !chartOff.visible && !chartOff.gridHidden, chartOff);
    await vscode.commands.executeCommand('workbench.action.closeAllEditors');

    // ---- ER diagram: a table with its neighbours, in a page of its own ----------------------------------------------
    for (const sql of ['drop table if exists public.dbx_it8_child', 'drop table if exists public.dbx_it8_parent', 'create table public.dbx_it8_parent (id integer primary key)', 'create table public.dbx_it8_child (id integer primary key, parent_id integer references public.dbx_it8_parent (id))']) await raw.run(sql);
    try {
      await vscode.commands.executeCommand('dbx.er.open', { kind: 'object', conn: pg.id, schema: 'public', name: 'dbx_it8_child', objectKind: 'table', estimatedRows: null });
      const erTab = await until('the ER tab', () => vscode.window.tabGroups.all.flatMap((g) => g.tabs).find((t) => t.label.startsWith('ER:')));
      check('the ER command opens a diagram page named after the table', /^ER: dbx_it8_child/.test(erTab.label), erTab.label);
      await vscode.commands.executeCommand('workbench.action.closeAllEditors');
    } finally {
      await raw.run('drop table if exists public.dbx_it8_child');
      await raw.run('drop table if exists public.dbx_it8_parent');
    }

    await raw.close();
    for (const p of [pg, other]) {
      await manager.disconnect(p.id);
      await store.remove(p.id);
    }
    metrics['extension host rss (MB)'] = Math.round(process.memoryUsage().rss / 1048576);
  } catch (err) {
    fatal = err instanceof Error ? err.stack : String(err);
  }
  const failed = checks.filter((c) => !c.ok);
  writeFileSync(out, JSON.stringify({ passed: checks.length - failed.length, failed: failed.length, fatal, failures: failed, metrics, checks: checks.map((c) => c.name) }, null, 2));
  if (fatal || failed.length > 0) throw new Error(fatal ?? `${failed.length} checks failed: ${failed.map((c) => `${c.name} (${c.detail ?? ''})`).join('; ')}`);
}
