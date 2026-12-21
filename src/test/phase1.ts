// Phase 1 integration test, run inside a real VS Code by `npm run test:integration` (bench/run-vscode.mjs suite=phase1).
// Needs the dbx-spike containers (see bench/README.md) with the bench_rows table and the 5,000-table "scale" schema.
import { readFileSync, writeFileSync } from 'node:fs';
import * as path from 'node:path';
import * as vscode from 'vscode';
import type { ConnectionProfile } from '../core/profiles.ts';
import type { WorkerClient } from '../core/workerClient.ts';
import type { ExtensionApi } from '../extension.ts';
import type { Node } from '../explorer/model.ts';

/** The schemas a connection lists: the engine's own, the "edge" tables of the viewer tests and the large "scale" catalog. */
const userSchemas = (main: string): string[] => [main, 'edge', 'scale'].sort();

interface Check {
  name: string;
  ok: boolean;
  detail?: string;
}

const checks: Check[] = [];
const metrics: Record<string, number> = {};
const check = (name: string, ok: boolean, detail?: string) => checks.push({ name, ok, detail: ok ? undefined : detail });
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

async function timed<T>(label: string, fn: () => Promise<T>): Promise<T> {
  const start = performance.now();
  try {
    return await fn();
  } finally {
    metrics[label] = Math.round((performance.now() - start) * 10) / 10;
  }
}

function devEnv(root: string): Record<string, string> {
  const text = readFileSync(path.join(root, 'dev', '.env'), 'utf8');
  return Object.fromEntries(text.split(/\r?\n/).filter((l) => l.includes('=') && !l.startsWith('#')).map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]));
}

interface Target {
  profile: ConnectionProfile;
  password: string;
  main: string; // schema holding bench_rows
  system: string; // a schema hidden by default
  quoted: string; // expected qualified name of bench_rows
}

async function exercise(api: ExtensionApi, target: Target): Promise<void> {
  const { explorer, manager, metadata } = api;
  const { profile } = target;
  const label = profile.engine;
  const text = (node: Node) => String(explorer.getTreeItem(node).label);
  const icon = (node: Node) => (explorer.getTreeItem(node).iconPath as vscode.ThemeIcon | undefined)?.id;

  const roots = await explorer.getChildren();
  const root = roots.find((n) => n.kind === 'connection' && n.conn === profile.id);
  check(`${label}: connection listed`, root !== undefined);
  if (!root) return;
  check(`${label}: starts disconnected`, explorer.getTreeItem(root).contextValue === 'connection.disconnected');

  const schemas = await timed(`${label}: connect + list schemas (ms)`, () => explorer.getChildren(root));
  const names = schemas.map(text);
  check(`${label}: user schemas only`, JSON.stringify(names) === JSON.stringify(userSchemas(target.main)), names.join(','));
  check(`${label}: connected`, explorer.getTreeItem(root).contextValue === 'connection.connected' && (explorer.getTreeItem(root).iconPath as vscode.Uri).scheme === 'data');
  await timed(`${label}: list schemas, cached (ms)`, () => explorer.getChildren(root));

  const mainSchema = schemas.find((n) => text(n) === target.main)!;
  const mainFolders = await timed(`${label}: expand ${target.main} (ms)`, () => explorer.getChildren(mainSchema));
  check(`${label}: ${target.main} has one Tables folder`, mainFolders.length === 1 && text(mainFolders[0]) === 'Tables' && explorer.getTreeItem(mainFolders[0]).description === '1', mainFolders.map(text).join(','));
  const mainTables = await explorer.getChildren(mainFolders[0]);
  const bench = mainTables.find((n) => text(n) === 'bench_rows')!;
  check(`${label}: bench_rows estimate`, explorer.getTreeItem(bench).description === '~10M rows', String(explorer.getTreeItem(bench).description));
  const columns = await timed(`${label}: expand bench_rows columns (ms)`, () => explorer.getChildren(bench));
  check(`${label}: 20 columns, id first and marked as key`, columns.length === 20 && text(columns[0]) === 'id' && icon(columns[0]) === 'key', `${columns.length} columns`);
  check(`${label}: other columns use the field icon`, icon(columns[1]) === 'symbol-field');

  // The large catalog: 5,000 tables and 500 views in one schema.
  const scale = schemas.find((n) => text(n) === 'scale')!;
  const folders = await timed(`${label}: expand scale schema (ms)`, () => explorer.getChildren(scale));
  check(`${label}: scale folders`, folders.map((f) => `${text(f)}=${explorer.getTreeItem(f).description}`).join() === 'Tables=5,000,Views=500', folders.map(text).join());
  const tables = await timed(`${label}: expand 5000 tables (ms)`, () => explorer.getChildren(folders[0]));
  const items = await timed(`${label}: build 5000 tree items (ms)`, async () => tables.map((n) => explorer.getTreeItem(n)));
  check(`${label}: 5000 tables, natural order`, tables.length === 5000 && items[0].label === 't_00001' && items[4999].label === 't_05000', `${tables.length}`);
  const views = await explorer.getChildren(folders[1]);
  check(`${label}: 500 views with the view icon`, views.length === 500 && icon(views[0]) === 'eye', `${views.length}`);

  // Cache: no loader calls while fresh, one after invalidation, a background refresh once stale.
  let loads = 0;
  const original = manager.objects.bind(manager);
  manager.objects = (conn, schema) => {
    loads++;
    return original(conn, schema);
  };
  await explorer.getChildren(scale);
  await explorer.getChildren(folders[0]);
  check(`${label}: warm expansions do not hit the database`, loads === 0, `loads=${loads}`);
  explorer.invalidate(scale);
  await explorer.getChildren(scale);
  check(`${label}: refresh queries once`, loads === 1, `loads=${loads}`);
  metadata.setTtl(1);
  await sleep(10);
  loads = 0;
  const stale = await timed(`${label}: stale expansion served from memory (ms)`, () => explorer.getChildren(folders[0]));
  await sleep(300);
  check(`${label}: stale data is returned and refreshed once in the background`, stale.length === 5000 && loads === 1, `len=${stale.length} loads=${loads}`);
  metadata.setTtl(300_000);
  manager.objects = original;

  // System schemas are opt-in.
  const config = vscode.workspace.getConfiguration('dbx');
  await config.update('explorer.showSystemSchemas', true, vscode.ConfigurationTarget.Global);
  await sleep(300);
  const withSystem = (await explorer.getChildren(root)).map(text);
  check(`${label}: system schemas appear when enabled`, withSystem.includes(target.system), withSystem.join(','));
  await config.update('explorer.showSystemSchemas', false, vscode.ConfigurationTarget.Global);
  await sleep(300);
  check(`${label}: and disappear again`, !(await explorer.getChildren(root)).map(text).includes(target.system));

  // Copy commands.
  await vscode.commands.executeCommand('dbx.explorer.copyName', bench);
  check(`${label}: copy name`, (await vscode.env.clipboard.readText()) === 'bench_rows');
  await vscode.commands.executeCommand('dbx.explorer.copyQualifiedName', bench);
  check(`${label}: copy qualified name`, (await vscode.env.clipboard.readText()) === target.quoted, await vscode.env.clipboard.readText());

  // The worker restarts and the next expansion reconnects on its own.
  await (manager as unknown as { worker: WorkerClient }).worker.dispose();
  metadata.invalidate(profile.id);
  const afterRestart = await timed(`${label}: expansion after a worker restart (ms)`, () => explorer.getChildren(root));
  check(`${label}: reconnects transparently after the worker died`, afterRestart.map(text).join() === userSchemas(target.main).join() && manager.state(profile.id).kind === 'connected', afterRestart.map(text).join());

  // Editing the profile: renaming keeps the connection open, pointing it elsewhere closes it, the password survives both.
  const { store } = api;
  await store.update({ ...profile, name: `${profile.name} (renamed)` });
  await sleep(300);
  check(`${label}: renaming keeps the connection open`, manager.state(profile.id).kind === 'connected');
  check(`${label}: update keeps the stored password`, (await store.getPassword(profile.id)) === target.password);
  await store.update({ ...profile, user: 'someone_else' });
  await sleep(300);
  check(`${label}: changing the target closes the connection`, manager.state(profile.id).kind === 'disconnected', manager.state(profile.id).kind);
  await store.update(profile);
  await sleep(300);
  check(`${label}: profile restored`, store.get(profile.id)?.user === profile.user && store.get(profile.id)?.name === profile.name);
  await manager.connect(profile.id);

  // VS Code re-queries every expanded node after each change; that must not undo a deliberate disconnect.
  const watcher = explorer.onDidChangeTreeData((changed) => {
    if (changed === undefined || (changed.kind === 'connection' && changed.conn === profile.id)) void explorer.getChildren(root);
  });
  await vscode.commands.executeCommand('dbx.connection.disconnect', root);
  await sleep(800);
  const closed = await explorer.getChildren(root);
  check(`${label}: disconnect sticks while the node is expanded`, manager.state(profile.id).kind === 'disconnected' && closed.length === 1 && closed[0].kind === 'message' && /Disconnected/.test(text(closed[0])), `${manager.state(profile.id).kind} ${closed.map(text).join()}`);
  check(`${label}: disconnected state shows in the item`, explorer.getTreeItem(root).contextValue === 'connection.disconnected');
  await vscode.commands.executeCommand('dbx.connection.connect', root);
  await sleep(300);
  const reopened = await explorer.getChildren(root);
  check(`${label}: connect command opens it again`, manager.state(profile.id).kind === 'connected' && reopened.map(text).join() === userSchemas(target.main).join(), reopened.map(text).join());
  watcher.dispose();
  await vscode.commands.executeCommand('dbx.connection.disconnect', root);
}

// Counts the connect requests that actually reach the worker.
function countConnects(manager: ExtensionApi['manager'], conn: string): { attempts: () => number; restore: () => void } {
  const worker = (manager as unknown as { worker: WorkerClient }).worker;
  const real = worker.call.bind(worker);
  let attempts = 0;
  worker.call = ((type, params) => {
    if (type === 'connect' && (params as { conn: string }).conn === conn) attempts++;
    return real(type, params);
  }) as typeof worker.call;
  return { attempts: () => attempts, restore: () => { worker.call = real; } };
}

async function failures(api: ExtensionApi, pg: Target): Promise<void> {
  const { explorer, manager, store } = api;
  const text = (node: Node) => String(explorer.getTreeItem(node).label);
  const base = pg.profile;

  await store.add({ ...base, id: 'it-bad-password', name: 'IT bad password' }, 'definitely-wrong');
  await store.add({ ...base, id: 'it-closed-port', name: 'IT closed port', port: 1 }, pg.password);
  await store.add({ ...base, id: 'it-no-database', name: 'IT no database', database: 'no_such_db' }, pg.password);
  const roots = await explorer.getChildren();
  const node = (id: string) => roots.find((n) => n.kind === 'connection' && n.conn === id)!;

  // A failed login must not be retried by the redraws that the failure itself causes (VS Code re-queries expanded nodes).
  const counter = countConnects(manager, 'it-bad-password');
  const watcher = explorer.onDidChangeTreeData((changed) => {
    if (changed === undefined || (changed.kind === 'connection' && changed.conn === 'it-bad-password')) void explorer.getChildren(node('it-bad-password'));
  });
  const bad = await explorer.getChildren(node('it-bad-password'));
  await sleep(1500);
  check('wrong password: redraws do not retry the login', counter.attempts() === 1, `attempts=${counter.attempts()}`);
  explorer.invalidate(node('it-bad-password'));
  await sleep(1500);
  check('wrong password: refresh retries exactly once', counter.attempts() === 2, `attempts=${counter.attempts()}`);
  watcher.dispose();
  counter.restore();
  const badState = manager.state('it-bad-password');
  check('wrong password: one error node', bad.length === 1 && bad[0].kind === 'message' && bad[0].severity === 'error' && /password authentication failed/.test(text(bad[0])), bad.map(text).join());
  check('wrong password: classified as auth', badState.kind === 'error' && badState.errorKind === 'auth', JSON.stringify(badState));
  check('wrong password: connection shows the error icon', (explorer.getTreeItem(node('it-bad-password')).iconPath as vscode.ThemeIcon).id === 'error');

  const closed = await explorer.getChildren(node('it-closed-port'));
  const closedState = manager.state('it-closed-port');
  check('closed port: classified as network', closed[0]?.kind === 'message' && closedState.kind === 'error' && closedState.errorKind === 'network', JSON.stringify(closedState));

  const noDb = await explorer.getChildren(node('it-no-database'));
  const noDbState = manager.state('it-no-database');
  check('unknown database: classified as database', noDb[0]?.kind === 'message' && noDbState.kind === 'error' && noDbState.errorKind === 'database', JSON.stringify(noDbState));

  // Fixing the password is enough: refresh and expand again.
  await store.setPassword('it-bad-password', pg.password);
  explorer.invalidate(node('it-bad-password'));
  const fixed = await explorer.getChildren(node('it-bad-password'));
  check('wrong password: works after the password is corrected', fixed.map(text).join() === userSchemas(pg.main).join() && manager.state('it-bad-password').kind === 'connected', fixed.map(text).join());

  for (const id of ['it-bad-password', 'it-closed-port', 'it-no-database']) {
    await manager.disconnect(id);
    await store.remove(id);
    check(`removing ${id} deletes its password`, (await store.getPassword(id)) === undefined && store.get(id) === undefined);
  }
}

export async function run(): Promise<void> {
  const out = process.env.DBX_BENCH_OUT;
  if (!out) throw new Error('DBX_BENCH_OUT is not set');
  let fatal: string | undefined;
  try {
    const extension = vscode.extensions.getExtension<ExtensionApi>('CayetanoLopez.dbx');
    if (!extension) throw new Error('extension CayetanoLopez.dbx not found');
    const api = await extension.activate();
    const env = devEnv(extension.extensionPath);
    const config = vscode.workspace.getConfiguration('dbx');
    const { store, manager } = api;

    const commands = await vscode.commands.getCommands(true);
    for (const id of ['dbx.connection.add', 'dbx.connection.edit', 'dbx.connection.remove', 'dbx.connection.connect', 'dbx.connection.disconnect', 'dbx.connection.changeDatabase', 'dbx.explorer.refresh', 'dbx.explorer.refreshAll', 'dbx.explorer.copyName', 'dbx.explorer.copyQualifiedName']) {
      check(`command registered: ${id}`, commands.includes(id));
    }
    check('settings contributed with defaults', config.get('explorer.cacheSeconds') === 300 && config.get('explorer.showSystemSchemas') === false && config.get('connection.timeoutSeconds') === 15 && Array.isArray(config.get('connections')));

    const pg: Target = {
      profile: { id: 'it-pg', name: 'IT Postgres', engine: 'pg', host: '127.0.0.1', port: 55432, database: 'dbx', user: 'dbx', ssl: 'disable' },
      password: env.DBX_PG_PASSWORD,
      main: 'public',
      system: 'pg_catalog',
      quoted: '"public"."bench_rows"',
    };
    const sql: Target = {
      profile: { id: 'it-sql', name: 'IT SQL Server', engine: 'mssql', host: '127.0.0.1', port: 41433, database: 'dbx', user: 'sa', encrypt: true, trustServerCertificate: true },
      password: env.DBX_MSSQL_PASSWORD,
      main: 'dbo',
      system: 'sys',
      quoted: '[dbo].[bench_rows]',
    };

    // Hand-edited settings: a broken entry must be skipped and must survive our own writes.
    await config.update('connections', [{ name: 'broken' }], vscode.ConfigurationTarget.Global);
    await sleep(300);
    check('invalid entries are ignored', store.list().length === 0);
    await store.add(pg.profile, pg.password);
    await store.add(sql.profile, sql.password);
    const stored = JSON.stringify(config.inspect('connections')?.globalValue);
    check('profiles are saved without passwords', !stored.includes(pg.password) && !stored.includes(sql.password));
    check('the broken entry was left untouched', stored.includes('"broken"'));
    check('both profiles are listed', store.list().map((p) => p.id).sort().join() === 'it-pg,it-sql');
    check('passwords come back from SecretStorage', (await store.getPassword('it-pg')) === pg.password && (await store.getPassword('it-sql')) === sql.password);

    await exercise(api, pg);
    await exercise(api, sql);
    await failures(api, pg);

    for (const id of ['it-pg', 'it-sql']) {
      await manager.disconnect(id);
      await store.remove(id);
    }
    check('cleanup leaves only the broken entry', store.list().length === 0 && JSON.stringify(config.inspect('connections')?.globalValue) === '[{"name":"broken"}]');
    await config.update('connections', undefined, vscode.ConfigurationTarget.Global);
    metrics['extension host rss (MB)'] = Math.round(process.memoryUsage().rss / 1048576);
  } catch (err) {
    fatal = err instanceof Error ? err.stack : String(err);
  }
  const failed = checks.filter((c) => !c.ok);
  writeFileSync(out, JSON.stringify({ passed: checks.length - failed.length, failed: failed.length, fatal, failures: failed, metrics, checks: checks.map((c) => c.name) }, null, 2));
  if (fatal || failed.length > 0) throw new Error(fatal ?? `${failed.length} checks failed: ${failed.map((c) => `${c.name} (${c.detail ?? ''})`).join('; ')}`);
}
