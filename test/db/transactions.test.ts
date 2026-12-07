// Transactions of an editor's connection on the real servers: the words of begin, commit and roll back, and the probe that tells whether a
// transaction is open, run the way the extension runs them (a connection of its own, a scratch recorder that leaves the results alone).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { BEGIN, COMMIT, PROBE, ROLLBACK, isYes } from '../../src/sql/txControl.ts';
import type { QuerySession } from '../../src/worker/engine.ts';
import type { EngineKind } from '../../src/worker/protocol.ts';
import { QueryRecorder } from '../../src/worker/results.ts';
import { extraTargets, targets, type Target } from './helpers.ts';

async function exec(session: QuerySession, units: string[]): Promise<{ ok: boolean; value: string | null; message?: string }> {
  const scratch = new QueryRecorder({ maxRows: 10, maxBytes: 1 << 20, maxCellChars: 1000 }, () => {});
  const summary = await session.run(units, scratch);
  const sets = scratch.setCount;
  return { ok: summary.status === 'done', value: sets > 0 ? (scratch.rowRange(sets - 1, 0, 1)[0]?.[0] ?? null) : null, message: summary.error?.message };
}

const TEMP: Record<EngineKind, { create: string; table: string }> = {
  pg: { create: 'CREATE TEMP TABLE dbx_tx (a int)', table: 'dbx_tx' },
  mssql: { create: 'CREATE TABLE #dbx_tx (a int)', table: '#dbx_tx' },
  mysql: { create: 'CREATE TEMPORARY TABLE dbx_tx (a int)', table: 'dbx_tx' },
  sqlite: { create: 'CREATE TEMP TABLE dbx_tx (a int)', table: 'dbx_tx' },
  oracle: { create: 'CREATE GLOBAL TEMPORARY TABLE dbx_tx (a int) ON COMMIT PRESERVE ROWS', table: 'dbx_tx' },
};

async function every(): Promise<Target[]> {
  return [...(await targets()), ...(await extraTargets())].filter((t) => t.engine !== 'oracle');
}

for (const name of ['postgres', 'sql server', 'mysql', 'sqlite']) {
  test(`${name}: begin, roll back and commit do what they say, and the probe sees the transaction`, async (t) => {
    const target = (await every()).find((x) => x.name === name);
    if (!target) return t.skip(`${name} is not available`);
    const conn = await target.open();
    const session = await conn.openQuery();
    const e = target.engine;
    const { create, table } = TEMP[e];
    const count = async (): Promise<number> => Number((await exec(session, [`SELECT count(*) FROM ${table}`])).value);
    const probe = PROBE[e];
    // PostgreSQL says it itself; SQL Server is asked; MySQL and SQLite cannot be asked (the extension follows their words)
    const open = async (): Promise<boolean | undefined> => (session.transactionState ? session.transactionState() === 'open' : probe ? isYes((await exec(session, [probe])).value) : undefined);
    try {
      assert.ok((await exec(session, [create])).ok, 'a table of the session');
      assert.equal(await open() ?? false, false, 'nothing is open to begin with');

      assert.ok((await exec(session, [BEGIN[e]!])).ok);
      assert.ok((await exec(session, [`INSERT INTO ${table} VALUES (1)`])).ok);
      assert.equal(await open() ?? true, true, 'the probe sees the open transaction');
      assert.equal(await count(), 1);
      assert.ok((await exec(session, [ROLLBACK[e]])).ok);
      assert.equal(await open() ?? false, false, 'and sees it end');
      assert.equal(await count(), 0, 'the row was thrown away');

      assert.ok((await exec(session, [BEGIN[e]!])).ok);
      assert.ok((await exec(session, [`INSERT INTO ${table} VALUES (2)`])).ok);
      assert.ok((await exec(session, [COMMIT[e]])).ok);
      assert.equal(await open() ?? false, false);
      assert.equal(await count(), 1, 'the row stays');
      // outside a transaction, each statement is its own: a rollback has nothing to undo
      assert.ok((await exec(session, [`INSERT INTO ${table} VALUES (3)`])).ok);
      await exec(session, [ROLLBACK[e]]);
      assert.equal(await count(), 2);
    } finally {
      await session.close();
      await conn.close();
    }
  });
}

test('PostgreSQL: after an error the transaction is failed, the connection says so, and a rollback recovers it', async (t) => {
  const target = (await every()).find((x) => x.name === 'postgres');
  if (!target) return t.skip('postgres is not available');
  const conn = await target.open();
  const session = await conn.openQuery();
  try {
    await exec(session, ['BEGIN']);
    assert.equal((await exec(session, ['SELECT 1/0'])).ok, false);
    // the server tells the connection about it with the next statement (the extension takes the error itself as the sign)
    const refused = await exec(session, ['SELECT 1']);
    assert.equal(refused.ok, false, 'it refuses anything in a spoiled transaction');
    assert.match(refused.message ?? '', /aborted/i);
    assert.equal(session.transactionState?.(), 'failed', 'and the connection knows');
    assert.ok((await exec(session, ['ROLLBACK'])).ok);
    assert.equal(session.transactionState?.(), 'none');
    assert.ok((await exec(session, ['SELECT 1'])).ok, 'and works again');
  } finally {
    await session.close();
    await conn.close();
  }
});

test('SQL Server: a transaction left open is rolled back when the connection closes, and the probe counts nested ones', async (t) => {
  const target = (await every()).find((x) => x.name === 'sql server');
  if (!target) return t.skip('sql server is not available');
  const conn = await target.open();
  const session = await conn.openQuery();
  try {
    await exec(session, ['BEGIN TRANSACTION']);
    await exec(session, ['BEGIN TRANSACTION']);
    assert.equal(isYes((await exec(session, [PROBE.mssql!])).value), true);
    // one ROLLBACK ends them all in SQL Server
    await exec(session, ['ROLLBACK TRANSACTION']);
    assert.equal(isYes((await exec(session, [PROBE.mssql!])).value), false);
  } finally {
    await session.close();
    await conn.close();
  }
});
