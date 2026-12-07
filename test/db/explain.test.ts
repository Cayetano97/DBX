// What "Explain" sends, on the real servers, and the plans that come back: the statements of `explainAttempts` run on a connection of their
// own exactly as the extension does it, and the rows read as the extension reads them. Skipped for the engines whose container is not up.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { explainAttempts, flatten, parsePlan, type Plan, type PlanNode } from '../../src/sql/plan.ts';
import type { DbConnection } from '../../src/worker/engine.ts';
import { QueryRecorder } from '../../src/worker/results.ts';
import type { EngineKind, QueryEvent } from '../../src/worker/protocol.ts';
import { extraTargets, targets, type Target } from './helpers.ts';

async function plan(conn: DbConnection, engine: EngineKind, sql: string, analyze: boolean): Promise<Plan> {
  let failure: Error | undefined;
  for (const attempt of explainAttempts(engine, sql, analyze)) {
    const session = await conn.openQuery();
    const sets: { id: number; statement: number; columns: string[] }[] = [];
    const recorder = new QueryRecorder({ maxRows: 100_000, maxBytes: 1 << 28, maxCellChars: 16_000_000 }, (e: QueryEvent) => {
      if (e.kind === 'columns') sets[e.set] = { id: e.set, statement: e.statement, columns: e.columns.map((c) => c.name) };
    });
    try {
      const summary = await session.run(attempt.units, recorder);
      if (summary.status !== 'done') throw new Error(summary.error?.message ?? 'failed');
      const mine = sets.filter((s) => s && s.statement === attempt.pick);
      const set = mine[mine.length - 1];
      assert.ok(set, 'a result set for the plan');
      return parsePlan(engine, attempt.kind, set.columns, recorder.rowRange(set.id, 0, recorder.rowsOf(set.id)));
    } catch (err) {
      failure = err as Error;
    } finally {
      await session.close();
    }
  }
  throw failure;
}

const all = (plan: Plan): PlanNode[] => flatten(plan).map((f) => f.node);

async function every(): Promise<Target[]> {
  return [...(await targets()), ...(await extraTargets())].filter((t) => t.engine !== 'oracle');
}

const QUERY = (t: Target): string => `select o.status, count(*) from ${t.schema === '' ? '' : `${t.schema}.`}bench_rows o where o.id < 1000 group by o.status order by 2`;

for (const name of ['postgres', 'sql server', 'mysql', 'mariadb', 'sqlite']) {
  test(`${name}: the estimated plan is a tree of steps that read the table`, async (t) => {
    const target = (await every()).find((x) => x.name === name);
    if (!target) return t.skip(`${name} is not available`);
    const conn = await target.open();
    try {
      const p = await plan(conn, target.engine, QUERY(target), false);
      assert.equal(p.analyzed, false);
      assert.ok(p.nodes >= 2, `${p.nodes} steps`);
      assert.ok(p.raw.length > 20);
      assert.ok(all(p).some((n) => n.target !== undefined || /bench_rows/i.test(n.detail.join(' '))), 'a step names what it reads (the table or its alias)');
      assert.deepEqual(flatten(p).map((f) => f.node.id), flatten(p).map((_, i) => i));
    } finally {
      await conn.close();
    }
  });
}

for (const name of ['postgres', 'sql server', 'mysql']) {
  test(`${name}: running the statement gives real rows and times, and a DELETE that is analyzed deletes nothing`, async (t) => {
    const target = (await every()).find((x) => x.name === name);
    if (!target) return t.skip(`${name} is not available`);
    const conn = await target.open();
    const raw = await target.raw();
    const table = `${target.schema}.bench_rows`;
    try {
      const before = (await raw.rows(`select count(*) from ${table}`))[0][0];
      const p = await plan(conn, target.engine, QUERY(target), true);
      assert.equal(p.analyzed, true, 'the plan says it was measured');
      assert.ok(all(p).some((n) => n.actualRows !== undefined && n.actualRows > 0), 'some step really gave rows');
      const gone = await plan(conn, target.engine, `delete from ${table} where id < 50`, true);
      // MySQL explains a single-table DELETE without running it, and says so by not claiming to have measured it
      if (target.engine !== 'mysql') assert.equal(gone.analyzed, true);
      assert.equal((await raw.rows(`select count(*) from ${table}`))[0][0], before, 'the rows are still there');
    } finally {
      await raw.close();
      await conn.close();
    }
  });
}

test('a statement the server rejects is an error that says why, not an empty plan', async (t) => {
  const target = (await every()).find((x) => x.name === 'postgres');
  if (!target) return t.skip('postgres is not available');
  const conn = await target.open();
  try {
    await assert.rejects(plan(conn, 'pg', 'select * from no_such_table_here', false), /no_such_table_here/);
  } finally {
    await conn.close();
  }
});
