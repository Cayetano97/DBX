import assert from 'node:assert/strict';
import http from 'node:http';
import { test } from 'node:test';
import { createHandler, type McpBackend, type McpConnection, type McpOptions } from '../src/mcp/core.ts';
import { checkQuery, readOnlyUnits } from '../src/mcp/guard.ts';
import { startMcpHttp } from '../src/mcp/http.ts';

const SHOP: McpConnection = { id: 'shop', name: 'Shop', engine: 'pg', database: 'shop', environment: 'production' };
const OPTIONS: McpOptions = { version: '9.9.9', maxRows: 100, defaultRows: 10, timeoutMs: 5000 };

function backend(overrides: Partial<McpBackend> = {}): McpBackend & { audits: string[]; queries: { sql: string; maxRows: number }[] } {
  const audits: string[] = [];
  const queries: { sql: string; maxRows: number }[] = [];
  return {
    audits,
    queries,
    connections: () => [SHOP],
    schemas: async () => ['public', 'sales'],
    tables: async () => [{ name: 'orders', kind: 'table', estimatedRows: 1200 }],
    describe: async (_c, schema, table) => `CREATE TABLE ${schema}.${table} (id integer);`,
    query: async (_c, sql, limits) => {
      queries.push({ sql, maxRows: limits.maxRows });
      return { columns: ['id', 'note'], rows: [['1', 'x'.repeat(5000)], ['2', null]], truncated: false, ms: 3.2 };
    },
    explain: async () => 'Seq Scan on orders',
    audit: (line) => void audits.push(line),
    ...overrides,
  };
}

const call = async (b: McpBackend, name: string, args: unknown): Promise<{ isError?: boolean; text: string }> => {
  const reply = (await createHandler(b, OPTIONS)({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } })) as { result: { isError?: boolean; content: { text: string }[] } };
  return { isError: reply.result.isError, text: reply.result.content[0].text };
};

// ---- the guard ----

test('one statement that starts like a query goes through, and nothing else does', () => {
  for (const sql of ['select 1', ' SELECT * FROM t;', '-- hi\nwith a as (select 1) select * from a', 'values (1)', 'show tables', 'explain select 1', '(select 1) union (select 2)', 'table t']) {
    assert.equal(checkQuery('pg', sql).ok, true, sql);
  }
  for (const sql of ['', '   ', 'insert into t values (1)', 'update t set a=1', 'delete from t', 'drop table t', 'create table t (a int)', 'truncate t', 'call p()', 'exec sp_x', 'set role admin', 'use other', 'copy t to stdout', 'grant all on t to x', 'vacuum']) {
    assert.equal(checkQuery('pg', sql).ok, false, sql);
  }
});

test('a second statement, a hidden write and an EXPLAIN that runs are all refused', () => {
  assert.match((checkQuery('pg', 'select 1; select 2') as { reason: string }).reason, /one statement/i);
  assert.match((checkQuery('pg', 'select 1; drop table t') as { reason: string }).reason, /one statement/i);
  assert.equal(checkQuery('pg', 'with d as (delete from t returning *) select * from d').ok, false);
  assert.equal(checkQuery('mssql', 'select * into copy from t').ok, false);
  assert.equal(checkQuery('pg', 'explain analyze delete from t').ok, false);
  assert.equal(checkQuery('mssql', 'select 1\ngo\ndrop table t').ok, false);
  assert.equal(checkQuery('pg', "select 'a; drop table t'").ok, true, 'a semicolon in a string is not a second statement');
  assert.equal(checkQuery('pg', 'x'.repeat(100_001)).ok, false);
});

test('every engine runs a query in a read-only transaction that is rolled back, or says what it does instead', () => {
  assert.deepEqual(readOnlyUnits('pg', 'select 1'), { units: ['BEGIN READ ONLY', 'select 1', 'ROLLBACK'], pick: 1 });
  assert.equal(readOnlyUnits('mysql', 'select 1').units[0], 'START TRANSACTION READ ONLY');
  assert.equal(readOnlyUnits('oracle', 'select 1 from dual').units[0], 'SET TRANSACTION READ ONLY');
  assert.deepEqual(readOnlyUnits('mssql', 'select 1').units, ['BEGIN TRANSACTION', 'select 1', 'ROLLBACK TRANSACTION']);
  assert.equal(readOnlyUnits('sqlite', 'select 1').units[0], 'PRAGMA query_only = ON');
});

// ---- the protocol ----

test('initialize answers with the protocol the client asked for when it is one we speak, and says what the server is for', async () => {
  const handler = createHandler(backend(), OPTIONS);
  const asked = (await handler({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } })) as { result: Record<string, any> };
  assert.equal(asked.result.protocolVersion, '2025-03-26');
  assert.equal(asked.result.serverInfo.version, '9.9.9');
  assert.ok(asked.result.capabilities.tools);
  assert.match(asked.result.instructions, /read-only/i);
  const other = (await handler({ jsonrpc: '2.0', id: 2, method: 'initialize', params: { protocolVersion: '1999-01-01' } })) as { result: Record<string, any> };
  assert.equal(other.result.protocolVersion, '2025-06-18');
});

test('notifications get no answer; ping, unknown methods and bad messages are answered properly', async () => {
  const handler = createHandler(backend(), OPTIONS);
  assert.equal(await handler({ jsonrpc: '2.0', method: 'notifications/initialized' }), undefined);
  assert.deepEqual(await handler({ jsonrpc: '2.0', id: 7, method: 'ping' }), { jsonrpc: '2.0', id: 7, result: {} });
  assert.equal(((await handler({ jsonrpc: '2.0', id: 8, method: 'resources/list' })) as any).error.code, -32601);
  assert.equal(((await handler({ id: 9, method: 'x' })) as any).error.code, -32600);
  assert.equal(((await handler('hello')) as any).error.code, -32600);
});

test('the tools are listed, all marked read-only, with a schema that requires what they need', async () => {
  const reply = (await createHandler(backend(), OPTIONS)({ jsonrpc: '2.0', id: 1, method: 'tools/list' })) as { result: { tools: any[] } };
  assert.deepEqual(reply.result.tools.map((t) => t.name), ['list_connections', 'list_schemas', 'list_tables', 'describe_table', 'run_query', 'explain_query']);
  for (const tool of reply.result.tools) {
    assert.equal(tool.annotations.readOnlyHint, true);
    assert.equal(tool.inputSchema.type, 'object');
  }
  assert.deepEqual(reply.result.tools.find((t) => t.name === 'run_query').inputSchema.required, ['connection', 'sql']);
});

// ---- the tools ----

test('list_connections gives the allowed connections without ids or hosts', async () => {
  const out = await call(backend(), 'list_connections', {});
  assert.deepEqual(JSON.parse(out.text), [{ name: 'Shop', engine: 'pg', database: 'shop', environment: 'production' }]);
});

test('a connection that was not allowed does not exist for the client', async () => {
  const b = backend({ connections: () => [] });
  for (const tool of ['list_schemas', 'list_tables', 'describe_table', 'run_query', 'explain_query']) {
    const out = await call(b, tool, { connection: 'Shop', schema: 'public', table: 't', sql: 'select 1' });
    assert.equal(out.isError, true, tool);
    assert.match(out.text, /no connection "Shop"/);
  }
  assert.equal(b.queries.length, 0);
});

test('catalog tools pass what was asked and need their arguments', async () => {
  const b = backend();
  assert.deepEqual(JSON.parse((await call(b, 'list_schemas', { connection: 'Shop' })).text), ['public', 'sales']);
  assert.deepEqual(JSON.parse((await call(b, 'list_tables', { connection: 'shop', schema: 'public' })).text), [{ name: 'orders', kind: 'table', estimatedRows: 1200 }]);
  assert.equal((await call(b, 'describe_table', { connection: 'Shop', schema: 'public', table: 'orders' })).text, 'CREATE TABLE public.orders (id integer);');
  assert.equal((await call(b, 'list_tables', { connection: 'Shop' })).isError, true);
  assert.equal((await call(b, 'describe_table', { connection: 'Shop', schema: 'public', table: '' })).isError, true);
  assert.equal((await call(b, 'list_schemas', {})).isError, true);
});

test('run_query: the guard runs first, rows are capped by the client and by the server, long values are cut', async () => {
  const b = backend();
  const out = await call(b, 'run_query', { connection: 'Shop', sql: 'select id, note from t', max_rows: 50 });
  const body = JSON.parse(out.text);
  assert.deepEqual(body.columns, ['id', 'note']);
  assert.equal(body.rowCount, 2);
  assert.equal(body.rows[1][1], null);
  assert.match(body.rows[0][1], /5,000 characters, cut\)$/);
  assert.equal(b.queries[0].maxRows, 50);
  await call(b, 'run_query', { connection: 'Shop', sql: 'select 1', max_rows: 99999 });
  assert.equal(b.queries[1].maxRows, 100, 'the server limit wins');
  await call(b, 'run_query', { connection: 'Shop', sql: 'select 1' });
  assert.equal(b.queries[2].maxRows, 10, 'the default when none is asked');
  const refused = await call(b, 'run_query', { connection: 'Shop', sql: 'delete from t' });
  assert.equal(refused.isError, true);
  assert.equal(b.queries.length, 3, 'a refused statement never reaches the database');
});

test('a failure of the database is an answer the model can read, and every call is logged', async () => {
  const b = backend({
    query: async () => {
      throw new Error('relation "nope" does not exist');
    },
  });
  const out = await call(b, 'run_query', { connection: 'Shop', sql: 'select * from nope' });
  assert.equal(out.isError, true);
  assert.match(out.text, /does not exist/);
  await call(b, 'list_connections', {});
  assert.equal(b.audits.length, 2);
  assert.match(b.audits[0], /run_query .*select \* from nope.*failed/);
  assert.match(b.audits[1], /list_connections.*ok/);
});

test('explain_query goes through the same guard', async () => {
  const b = backend();
  assert.equal((await call(b, 'explain_query', { connection: 'Shop', sql: 'select 1' })).text, 'Seq Scan on orders');
  assert.equal((await call(b, 'explain_query', { connection: 'Shop', sql: 'drop table t' })).isError, true);
});

// ---- the door ----

function post(port: number, body: string, headers: Record<string, string> = {}, method = 'POST', path = '/mcp'): Promise<{ status: number; body: string; headers: http.IncomingHttpHeaders }> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path, headers: { 'content-type': 'application/json', ...headers } }, (res) => {
      let data = '';
      res.on('data', (c) => (data += c));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body: data, headers: res.headers }));
    });
    req.on('error', reject);
    req.end(body);
  });
}

async function server(): Promise<{ port: number; close: () => Promise<void>; logs: string[] }> {
  const logs: string[] = [];
  const handler = createHandler(backend(), OPTIONS);
  const s = await startMcpHttp({ port: 0, token: 'secret-token', handler, log: (l) => logs.push(l) });
  return { port: s.port, close: s.close, logs };
}
const AUTH = { authorization: 'Bearer secret-token' };
const PING = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' });

test('HTTP: a request with the token is answered, and only on 127.0.0.1', async () => {
  const s = await server();
  try {
    const r = await post(s.port, PING, AUTH);
    assert.equal(r.status, 200);
    assert.deepEqual(JSON.parse(r.body), { jsonrpc: '2.0', id: 1, result: {} });
    assert.match(r.headers['content-type'] ?? '', /application\/json/);
  } finally {
    await s.close();
  }
});

test('HTTP: no token, a wrong token or another scheme is 401, and the reason is logged', async () => {
  const s = await server();
  try {
    assert.equal((await post(s.port, PING)).status, 401);
    assert.equal((await post(s.port, PING, { authorization: 'Bearer nope' })).status, 401);
    assert.equal((await post(s.port, PING, { authorization: 'Basic c2VjcmV0LXRva2Vu' })).status, 401);
    assert.equal((await post(s.port, PING, { authorization: 'Bearer secret-token2' })).status, 401);
    assert.equal(s.logs.filter((l) => /token/.test(l)).length, 4);
  } finally {
    await s.close();
  }
});

test('HTTP: a request a web page could send is refused even with the token: another host name, or any origin that is not local', async () => {
  const s = await server();
  try {
    assert.equal((await post(s.port, PING, { ...AUTH, host: 'evil.example' })).status, 403, 'DNS rebinding');
    assert.equal((await post(s.port, PING, { ...AUTH, host: `localhost:${s.port + 1}` })).status, 403);
    assert.equal((await post(s.port, PING, { ...AUTH, origin: 'https://evil.example' })).status, 403);
    assert.equal((await post(s.port, PING, { ...AUTH, origin: 'null' })).status, 403);
    assert.equal((await post(s.port, PING, { ...AUTH, host: `localhost:${s.port}` })).status, 200);
    assert.equal((await post(s.port, PING, { ...AUTH, origin: 'http://localhost:3000' })).status, 200);
  } finally {
    await s.close();
  }
});

test('HTTP: other paths, other methods, other content types and bad JSON get the right status', async () => {
  const s = await server();
  try {
    assert.equal((await post(s.port, PING, AUTH, 'POST', '/other')).status, 404);
    assert.equal((await post(s.port, '', AUTH, 'GET')).status, 405);
    assert.equal((await post(s.port, '', AUTH, 'DELETE')).status, 405);
    assert.equal((await post(s.port, PING, { ...AUTH, 'content-type': 'text/plain' })).status, 415);
    const bad = await post(s.port, '{nope', AUTH);
    assert.equal(bad.status, 400);
    assert.equal(JSON.parse(bad.body).error.code, -32700);
  } finally {
    await s.close();
  }
});

test('HTTP: a notification is 202 without a body, a batch is answered as a batch, a body over a megabyte is refused', async () => {
  const s = await server();
  try {
    const note = await post(s.port, JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }), AUTH);
    assert.deepEqual([note.status, note.body], [202, '']);
    const batch = await post(s.port, JSON.stringify([{ jsonrpc: '2.0', id: 1, method: 'ping' }, { jsonrpc: '2.0', method: 'notifications/initialized' }, { jsonrpc: '2.0', id: 2, method: 'ping' }]), AUTH);
    assert.equal(batch.status, 200);
    assert.deepEqual(JSON.parse(batch.body).map((r: { id: number }) => r.id), [1, 2]);
    assert.equal((await post(s.port, '[]', AUTH)).status, 400);
    const big = await post(s.port, JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping', params: { pad: 'x'.repeat(1_100_000) } }), AUTH).catch(() => ({ status: 413 }));
    assert.equal(big.status, 413);
  } finally {
    await s.close();
  }
});

test('HTTP: closing the server frees the port', async () => {
  const s = await server();
  await s.close();
  await assert.rejects(post(s.port, PING, AUTH));
});
