import { parentPort, workerData } from 'node:worker_threads';
import { bundleTranslator, setBundle, setTranslator, tr } from '../shared/translate.ts';
import type { DbConnection, QuerySession, TableSession } from './engine.ts';
import { encodeRowsNode } from './encode.ts';
import { classifyError } from './errors.ts';
import type { CallName, Calls, EngineKind, WorkerEvent, WorkerRequest, WorkerResponse } from './protocol.ts';
import { dataWorkerFile, setExportLanguage } from './exportThreads.ts';
import { setSqliteLanguage } from './sqliteHandle.ts';
import { QueryRecorder } from './results.ts';

const l10n = (workerData as { l10n?: Record<string, unknown> } | undefined)?.l10n;
setTranslator(bundleTranslator(l10n));
setBundle(l10n);
const port = parentPort!;
const connections = new Map<string, DbConnection>();
const sessions = new Map<number, { conn: string; session: TableSession }>();
let nextSession = 1;
/** The exports that are running, to be stopped by the number they were given (or with the session they read). */
const runningExports = new Map<number, { session: number; stop: AbortController }>();
/** The export jobs (tables written to files) that are running, to be stopped by their number or with the connection they read. */
const runningJobs = new Map<number, { conn: string; stop: AbortController }>();
/** What each connection speaks: the statements an export writes are in its dialect. */
const dialects = new Map<string, EngineKind>();
/** How each connection was opened: an export of many tables opens it again on threads of its own. */
const configs = new Map<string, Calls['connect']['params']['config']>();
/** SQL editors' connections, with what the last run left (its rows stay until the next run replaces them). */
const queries = new Map<number, { conn: string; session: QuerySession; recorder?: QueryRecorder }>();
let nextQuery = 1;

function connection(conn: string): DbConnection {
  const found = connections.get(conn);
  if (!found) throw new Error(tr('Not connected: {0}', conn));
  return found;
}

function session(id: number): TableSession {
  const found = sessions.get(id);
  if (!found) throw new Error(tr('Unknown session {0}', id));
  return found.session;
}

function query(id: number): { conn: string; session: QuerySession; recorder?: QueryRecorder } {
  const found = queries.get(id);
  if (!found) throw new Error(tr('Unknown query {0}', id));
  return found;
}

/** A session that goes away takes its exports with it: they would go on reading from tables nobody is looking at. */
function stopExports(id: number): void {
  for (const running of runningExports.values()) if (running.session === id) running.stop.abort();
}

async function disconnect(conn: string): Promise<void> {
  for (const running of runningJobs.values()) if (running.conn === conn) running.stop.abort();
  for (const [id, entry] of sessions) {
    if (entry.conn !== conn) continue;
    sessions.delete(id);
    stopExports(id);
    await entry.session.close().catch(() => {});
  }
  for (const [id, entry] of queries) {
    if (entry.conn !== conn) continue;
    queries.delete(id);
    entry.recorder?.release();
    await entry.session.close().catch(() => {});
  }
  const existing = connections.get(conn);
  connections.delete(conn);
  dialects.delete(conn);
  configs.delete(conn);
  await existing?.close().catch(() => {});
}

/** A driver is loaded when the first connection that needs it is opened: each is a good part of what the worker takes to start. */
const engines: Record<EngineKind, () => Promise<(config: Calls['connect']['params']['config']) => Promise<DbConnection>>> = {
  pg: async () => (await import('./pgConnection.ts')).connectPg,
  mssql: async () => (await import('./mssqlConnection.ts')).connectMssql,
  mysql: async () => (await import('./mysqlConnection.ts')).connectMysql,
  sqlite: async () => (await import('./sqliteConnection.ts')).connectSqlite,
  oracle: async () => (await import('./oracleConnection.ts')).connectOracle,
};

type Handlers = { [K in CallName]: (params: Calls[K]['params']) => Promise<Calls[K]['result']> };

const handlers: Handlers = {
  async connect({ conn, config }) {
    await disconnect(conn);
    const opened = await (await engines[config.engine]())(config);
    connections.set(conn, opened);
    dialects.set(conn, config.engine);
    configs.set(conn, config);
    return { serverVersion: opened.serverVersion };
  },
  async disconnect({ conn }) {
    await disconnect(conn);
    return {};
  },
  async warm({ engine }) {
    await engines[engine]();
    return {};
  },
  async databases({ conn }) {
    return { databases: await connection(conn).databases() };
  },
  async schemas({ conn, includeSystem }) {
    return { schemas: await connection(conn).schemas(includeSystem) };
  },
  async objects({ conn, schema }) {
    return { objects: await connection(conn).objects(schema) };
  },
  async columns({ conn, schema, object }) {
    return { columns: await connection(conn).columns(schema, object) };
  },
  async context({ conn }) {
    return connection(conn).context();
  },
  async functions({ conn, schema }) {
    return { functions: await connection(conn).functions(schema) };
  },
  async foreignKeys({ conn, schema, object }) {
    return { keys: await connection(conn).foreignKeys(schema, object) };
  },
  async triggers({ conn, schema }) {
    return { triggers: await connection(conn).triggers(schema) };
  },
  async tableDefinition({ conn, schema, object }) {
    return { table: await connection(conn).tableDefinition(schema, object) };
  },
  async definition({ conn, schema, name, kind, objectId }) {
    return connection(conn).definition(schema, name, kind, objectId);
  },
  async applyDdl({ conn, statements }) {
    return connection(conn).applyDdl(statements);
  },
  async openTable({ conn, schema, table, maxCellChars }) {
    const opened = await connection(conn).openTable(schema, table, maxCellChars);
    const id = nextSession++;
    sessions.set(id, { conn, session: opened });
    return {
      session: id,
      objectKind: opened.objectKind,
      columns: opened.columns,
      keyColumns: opened.keyColumns,
      keyKind: opened.keyKind,
      estimatedRows: opened.estimatedRows,
      write: opened.write,
    };
  },
  async window({ session: id, start, count }) {
    const opened = session(id);
    const { rows, strategy, positioning, queryMs } = await opened.window(start, count);
    const t = performance.now();
    const buffer = encodeRowsNode(rows, opened.columns.length);
    return { start, buffer, strategy, positioning, queryMs, encodeMs: performance.now() - t };
  },
  async setView({ session: id, sort, filter }) {
    return { positioning: await session(id).setView({ sort, filter }) };
  },
  async count({ session: id, limit }) {
    return session(id).count(limit);
  },
  async cell({ session: id, key, column }) {
    return { value: await session(id).cell(key, column) };
  },
  async apply({ session: id, ops }) {
    return session(id).apply(ops);
  },
  async previewWrite({ session: id, ops }) {
    return { sql: session(id).preview(ops) };
  },
  async exportCsv({ session: id, export: job, path, columns, options }) {
    const stop = new AbortController();
    runningExports.set(job, { session: id, stop });
    try {
      return await session(id).exportCsv({ path, columns, options }, (rows, bytes) => port.postMessage({ event: 'export', session: id, export: job, rows, bytes } satisfies WorkerEvent), stop.signal);
    } finally {
      runningExports.delete(job);
    }
  },
  async cancelExport({ export: job }) {
    runningExports.get(job)?.stop.abort();
    return {};
  },
  async exportJob({ conn, job, spec }) {
    const opened = connection(conn);
    const stop = new AbortController();
    runningJobs.set(job, { conn, stop });
    try {
      const { runExportJob } = await import('./exportJob.ts');
      return await runExportJob(opened, dialects.get(conn)!, spec, (progress) => port.postMessage({ event: 'job', job, ...progress } satisfies WorkerEvent), stop.signal, { config: configs.get(conn)!, file: dataWorkerFile() });
    } finally {
      runningJobs.delete(job);
    }
  },
  async cancelExportJob({ job }) {
    runningJobs.get(job)?.stop.abort();
    return {};
  },
  async closeSession({ session: id }) {
    const entry = sessions.get(id);
    sessions.delete(id);
    stopExports(id);
    await entry?.session.close().catch(() => {});
    return {};
  },
  async openQuery({ conn }) {
    const session = await connection(conn).openQuery();
    const id = nextQuery++;
    queries.set(id, { conn, session });
    return { query: id };
  },
  async runQuery({ query: id, run, units, maxRows, maxBytes, maxCellChars }) {
    const entry = query(id);
    entry.recorder?.release();
    const recorder = new QueryRecorder({ maxRows, maxBytes, maxCellChars }, (data) => port.postMessage({ event: 'query', query: id, run, data } satisfies WorkerEvent));
    entry.recorder = recorder;
    return entry.session.run(units, recorder);
  },
  async cancelQuery({ query: id }) {
    await query(id).session.cancel();
    return {};
  },
  async queryWindow({ query: id, set, start, count, viewed }) {
    const { recorder } = query(id);
    if (!recorder) throw new Error(tr('This query has not run yet'));
    return { start, buffer: recorder.window(set, start, count, viewed) };
  },
  async queryCell({ query: id, set, row, col, viewed }) {
    const { recorder } = query(id);
    if (!recorder) throw new Error(tr('This query has not run yet'));
    return { value: recorder.cell(set, row, col, viewed) };
  },
  async queryView({ query: id, set, sort, find }) {
    const { recorder } = query(id);
    if (!recorder) throw new Error(tr('This query has not run yet'));
    return { rows: recorder.setView(set, { sort, find }) };
  },
  async queryExec({ query: id, units }) {
    const scratch = new QueryRecorder({ maxRows: 10, maxBytes: 1 << 20, maxCellChars: 1000 }, () => {});
    const summary = await query(id).session.run(units, scratch);
    const sets = scratch.setCount;
    const value = sets > 0 ? (scratch.rowRange(sets - 1, 0, 1)[0]?.[0] ?? null) : null;
    return { ok: summary.status === 'done', message: summary.error?.message, value, tx: query(id).session.transactionState?.() };
  },
  async queryMode({ query: id, autoCommit }) {
    query(id).session.setAutoCommit?.(autoCommit);
    return {};
  },
  async queryRows({ query: id, set, start, count, viewed }) {
    const { recorder } = query(id);
    if (!recorder) throw new Error(tr('This query has not run yet'));
    return { rows: recorder.rowRange(set, start, count, viewed) };
  },
  async closeQuery({ query: id }) {
    const entry = queries.get(id);
    queries.delete(id);
    entry?.recorder?.release();
    await entry?.session.close().catch(() => {});
    return {};
  },
};

function reply(response: WorkerResponse, transfer: ArrayBuffer[] = []): void {
  port.postMessage(response, transfer);
}

port.on('message', (message: unknown) => {
  const control = message as { type?: unknown; l10n?: Record<string, unknown> };
  if (control.type === '__language') {
    setTranslator(bundleTranslator(control.l10n));
    setBundle(control.l10n);
    setSqliteLanguage(control.l10n);
    setExportLanguage(control.l10n);
    return;
  }
  const req = message as WorkerRequest;
  (handlers[req.type] as (params: unknown) => Promise<unknown>)(req)
    .then((result) => {
      const buffer = (result as { buffer?: unknown }).buffer;
      reply({ id: req.id, ok: true, result }, buffer instanceof ArrayBuffer ? [buffer] : []);
    })
    .catch((err: unknown) => {
      const { message, kind, code } = classifyError(err);
      reply({ id: req.id, ok: false, error: message, kind, code });
    });
});
