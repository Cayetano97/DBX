// The MCP server end to end on the real servers: a real MCP client (the HTTP door and the JSON-RPC handler) in front of the real backend, which runs
// queries on connections of their own the way the extension does. What matters most is what cannot happen: a write that got past the words is
// stopped by the database, a query that runs long is stopped, and a connection that was not allowed cannot be reached.
import assert from 'node:assert/strict';
import http from 'node:http';
import { test } from 'node:test';
import { createBackend, type McpDb } from '../../src/mcp/backend.ts';
import { createHandler, type McpConnection } from '../../src/mcp/core.ts';
import { startMcpHttp } from '../../src/mcp/http.ts';
import type { DbConnection, QuerySession } from '../../src/worker/engine.ts';
import type { QueryWorkerEvent, RunLimits } from '../../src/worker/protocol.ts';
import { QueryRecorder } from '../../src/worker/results.ts';
import { extraTargets, targets, type Target } from './helpers.ts';

/** The calls of the connection manager that the backend uses, over one connection of a test target. */
function dbOver(conn: DbConnection): McpDb & { sessions: number } {
  const open = new Map<number, { session: QuerySession; recorder?: QueryRecorder }>();
  const listeners = new Set<(e: QueryWorkerEvent) => void>();
  let next = 1;
  const db = {
    get sessions() {
      return open.size;
    },
    async openQuery() {
      const id = next++;
      open.set(id, { session: await conn.openQuery() });
      return id;
    },
    async runQuery(query: number, run: number, units: string[], limits: RunLimits) {
      const entry = open.get(query)!;
      entry.recorder = new QueryRecorder(limits, (data) => listeners.forEach((l) => l({ event: 'query', query, run, data })));
      return entry.session.run(units, entry.recorder);
    },
    async cancelQuery(query: number) {
      await open.get(query)?.session.cancel();
    },
    async queryRows(query: number, set: number, start: number, count: number) {
      return open.get(query)!.recorder!.rowRange(set, start, count);
    },
    async closeQuery(query: number) {
      const entry = open.get(query);
      open.delete(query);
      await entry?.session.close();
    },
    onQueryEvent(listener: (e: QueryWorkerEvent) => void) {
      listeners.add(listener);
      return { dispose: () => void listeners.delete(listener) };
    },
    schemas: (_c: string) => conn.schemas(false),
    objects: (_c: string, schema: string) => conn.objects(schema),
    tableDefinition: (_c: string, schema: string, table: string) => conn.tableDefinition(schema, table),
  };
  return db as McpDb & { sessions: number };
}

function post(port: number, body: unknown, token = 'tok'): Promise<any> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: '/mcp', method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` } }, (res) => {
      let data = '';
      res.on('data', (c) => (data += c));
      res.on('end', () => resolve(data === '' ? undefined : JSON.parse(data)));
    });
    req.on('error', reject);
    req.end(JSON.stringify(body));
  });
}

async function every(): Promise<Target[]> {
  return [...(await targets()), ...(await extraTargets())].filter((t) => t.engine !== 'oracle');
}

// a statement that makes the server wait, to prove the time limit, by engine
const SLEEP: Record<string, string> = { pg: 'select pg_sleep(30)', mssql: "waitfor delay '00:00:30'; select 1", mysql: 'select sleep(30)' };

for (const name of ['postgres', 'sql server', 'mysql', 'sqlite']) {
  test(`${name}: a client reads the catalog and runs a query through the door, and nothing is left open`, async (t) => {
    const target = (await every()).find((x) => x.name === name);
    if (!target) return t.skip(`${name} is not available`);
    const conn = await target.open();
    const db = dbOver(conn);
    const me: McpConnection = { id: 'c1', name: 'Test', engine: target.engine, database: 'x' };
    const lines: string[] = [];
    const handler = createHandler(createBackend({ db, allowed: () => [me], audit: (l) => lines.push(l) }), { version: '1', maxRows: 50, defaultRows: 5, timeoutMs: 20_000 });
    const server = await startMcpHttp({ port: 0, token: 'tok', handler });
    const call = async (tool: string, args: unknown): Promise<{ isError?: boolean; text: string }> => {
      const r = await post(server.port, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: tool, arguments: args } });
      return { isError: r.result.isError, text: r.result.content[0].text };
    };
    try {
      const init = await post(server.port, { jsonrpc: '2.0', id: 0, method: 'initialize', params: { protocolVersion: '2025-06-18' } });
      assert.equal(init.result.serverInfo.name, 'dbx');

      const schemas = JSON.parse((await call('list_schemas', { connection: 'Test' })).text) as string[];
      assert.ok(schemas.includes(target.schema), `${target.schema} in ${schemas}`);
      const tables = JSON.parse((await call('list_tables', { connection: 'Test', schema: target.schema })).text) as { name: string }[];
      assert.ok(tables.some((x) => x.name.toLowerCase() === 'bench_rows'));
      const script = (await call('describe_table', { connection: 'Test', schema: target.schema, table: 'bench_rows' })).text;
      assert.match(script, /CREATE TABLE/i);
      assert.match(script, /customer_id/i);

      const sql = `select id, status from ${target.schema}.bench_rows order by id`;
      const q = await call('run_query', { connection: 'Test', sql });
      assert.equal(q.isError, undefined, q.text);
      const body = JSON.parse(q.text);
      assert.equal(body.rowCount, 5, 'the default number of rows');
      assert.equal(body.truncated, true, 'and it says there were more');
      assert.deepEqual(body.columns, ['id', 'status']);
      assert.equal(body.rows[0][0], '1');
      const more = JSON.parse((await call('run_query', { connection: 'Test', sql, max_rows: 20 })).text);
      assert.equal(more.rowCount, 20);
      assert.equal(JSON.parse((await call('run_query', { connection: 'Test', sql: `select count(*) from ${target.schema}.bench_rows where id < 4` })).text).rows[0][0], '3');

      const plan = await call('explain_query', { connection: 'Test', sql });
      assert.equal(plan.isError, undefined, plan.text);
      assert.match(plan.text, /bench_rows|\w/);

      assert.equal((await call('run_query', { connection: 'Test', sql: 'select * from no_such_table_anywhere' })).isError, true);
      assert.equal(db.sessions, 0, 'every query closed its connection, the failed one too');
      assert.ok(lines.length >= 8, 'every call was logged');
    } finally {
      await server.close();
      await conn.close();
    }
  });
}

for (const name of ['postgres', 'sql server', 'mysql', 'sqlite']) {
  test(`${name}: a write that got past the words is stopped by the database, or undone`, async (t) => {
    const target = (await every()).find((x) => x.name === name);
    if (!target) return t.skip(`${name} is not available`);
    const conn = await target.open();
    const raw = await target.raw();
    const db = dbOver(conn);
    const backend = createBackend({ db, allowed: () => [{ id: 'c1', name: 'Test', engine: target.engine, database: 'x' }], audit: () => {} });
    const table = `${target.schema}.bench_rows`;
    try {
      const before = (await raw.rows(`select count(*) from ${table}`))[0][0];
      // the backend is handed statements the guard would never let through: what stops them is the connection
      const writes = [`delete from ${table} where id < 5`, `update ${table} set status = 'zz' where id < 5`];
      for (const sql of writes) {
        const outcome = await backend.query(backend.connections()[0], sql, { maxRows: 10, timeoutMs: 20_000 }).then(
          () => 'ran',
          () => 'refused',
        );
        // PostgreSQL, MySQL and SQLite refuse; SQL Server runs it and the rollback undoes it
        if (target.engine === 'mssql') assert.equal(outcome, 'ran');
        else assert.equal(outcome, 'refused', `${name}: ${sql}`);
      }
      assert.equal((await raw.rows(`select count(*) from ${table}`))[0][0], before, 'no row was lost');
      assert.equal((await raw.rows(`select count(*) from ${table} where status = 'zz'`))[0][0], '0', 'no row was changed');
      assert.equal(db.sessions, 0);
    } finally {
      await raw.close();
      await conn.close();
    }
  });
}

for (const name of ['postgres', 'sql server', 'mysql']) {
  test(`${name}: a query that takes too long is stopped and says so`, async (t) => {
    const target = (await every()).find((x) => x.name === name);
    if (!target) return t.skip(`${name} is not available`);
    const conn = await target.open();
    const db = dbOver(conn);
    const backend = createBackend({ db, allowed: () => [{ id: 'c1', name: 'Test', engine: target.engine, database: 'x' }], audit: () => {} });
    try {
      const started = Date.now();
      await assert.rejects(backend.query(backend.connections()[0], SLEEP[target.engine], { maxRows: 10, timeoutMs: 700 }), /longer than|stopped/i);
      assert.ok(Date.now() - started < 15_000, 'it did not wait for the 30 s');
      assert.equal(db.sessions, 0);
    } finally {
      await conn.close();
    }
  });
}

test('a connection that is not allowed cannot be reached, even by id', async (t) => {
  const target = (await every()).find((x) => x.name === 'postgres');
  if (!target) return t.skip('postgres is not available');
  const conn = await target.open();
  const db = dbOver(conn);
  const handler = createHandler(createBackend({ db, allowed: () => [], audit: () => {} }), { version: '1', maxRows: 50, defaultRows: 5, timeoutMs: 5000 });
  try {
    for (const name of ['Test', 'c1', 'postgres', '*']) {
      const r = (await handler({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'run_query', arguments: { connection: name, sql: 'select 1' } } })) as any;
      assert.equal(r.result.isError, true, name);
    }
    assert.equal(db.sessions, 0, 'nothing was even opened');
  } finally {
    await conn.close();
  }
});

test('queries at the same time wait their turn beyond the limit', async (t) => {
  const target = (await every()).find((x) => x.name === 'postgres');
  if (!target) return t.skip('postgres is not available');
  const conn = await target.open();
  const db = dbOver(conn);
  let most = 0;
  const original = db.openQuery.bind(db);
  db.openQuery = async (c: string) => {
    const id = await original(c);
    most = Math.max(most, db.sessions);
    return id;
  };
  const backend = createBackend({ db, allowed: () => [{ id: 'c1', name: 'Test', engine: 'pg', database: 'x' }], audit: () => {}, concurrency: 2 });
  try {
    const results = await Promise.all(Array.from({ length: 6 }, () => backend.query(backend.connections()[0], 'select pg_sleep(0.1), 1', { maxRows: 5, timeoutMs: 10_000 })));
    assert.equal(results.length, 6);
    assert.ok(most <= 2, `${most} at once`);
  } finally {
    await conn.close();
  }
});
