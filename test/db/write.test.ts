// The write path against the real dev databases (see bench/README.md): updates, inserts and deletes in one transaction,
// conflicts, rollback, every kind of value, permissions. Everything skips when the containers are not running.
import assert from 'node:assert/strict';
import { after, afterEach, before, beforeEach, describe, test } from 'node:test';
import { writeLimits, type DbConnection, type TableSession } from '../../src/worker/engine.ts';
import type { WriteOp, WriteValue } from '../../src/worker/protocol.ts';
import { targets, type Raw } from './helpers.ts';
import { dropSandbox, resetSandbox } from './sandbox.ts';

const available = await targets();
const CAP = 4096;
const v = (text: string): WriteValue => ({ t: 'v', v: text });
const NULL: WriteValue = { t: 'null' };
const DEFAULT: WriteValue = { t: 'default' };

if (available.length === 0) test('database write tests', { skip: 'dev containers are not running' }, () => {});

for (const target of available) {
  const pg = target.name === 'postgres';
  describe(`${target.name} writes`, () => {
    let conn: DbConnection;
    let raw: Raw;
    const sessions: TableSession[] = [];
    const open = async (table: string, via?: DbConnection) => {
      const session = await (via ?? conn).openTable(target.sandbox, table, CAP);
      sessions.push(session);
      return session;
    };
    const col = (s: TableSession, name: string) => {
      const i = s.columns.findIndex((c) => c.name === name);
      assert.ok(i >= 0, `no column ${name}`);
      return i;
    };
    const rowsOf = async (s: TableSession, count = 50) => (await s.window(0, count)).rows;
    const cell = async (s: TableSession, row: number, name: string) => (await rowsOf(s))[row][col(s, name)];
    const scalar = async (sql: string) => (await raw.rows(sql))[0]?.[0];
    const update = (key: string[], ...cells: [column: string, original: string | null, value: WriteValue][]): WriteOp => ({
      type: 'update', key, cells: cells.map(([column, original, value]) => ({ column, original, value })),
    });

    before(async () => {
      conn = await target.open();
      raw = await target.raw();
    });
    beforeEach(async () => {
      await resetSandbox(target, raw);
    });
    afterEach(async () => {
      writeLimits.lockTimeoutSeconds = 10;
      await Promise.all(sessions.splice(0).map((s) => s.close()));
    });
    after(async () => {
      await dropSandbox(target, raw);
      await raw.close();
      await conn.close();
    });

    test('updates a cell and nothing else', async () => {
      const s = await open('items');
      const [first] = await rowsOf(s);
      const result = await s.apply([update(['1'], ['name', first[col(s, 'name')], v('renamed')])]);
      assert.deepEqual(result, { ok: true, affected: 1 });
      const rows = await rowsOf(s);
      assert.equal(rows[0][col(s, 'name')], 'renamed');
      assert.equal(rows[0][col(s, 'qty')], first[col(s, 'qty')]);
      assert.equal(rows[1][col(s, 'name')], 'beta');
      assert.equal(rows.length, 5);
    });

    test('writes and compares every kind of value, twice over (what is stored now is the next edit\'s starting point)', async () => {
      const s = await open('items');
      const [row] = await rowsOf(s);
      const first: Record<string, string> = pg
        ? { price: '9.99', active: 'false', born: '2030-05-06', seen: '2031-02-03 04:05:06', uid: 'ffffffff-ffff-ffff-ffff-ffffffffffff', doc: '{"z": [1, 2]}', blob: '\\xdead', tags: '{1,2,3}', note: 'short', ch: 'ab' }
        : { price: '9.99', active: 'false', born: '2030-05-06', seen: '2031-02-03 04:05:06', uid: 'ffffffff-ffff-ffff-ffff-ffffffffffff', doc: '{"z": [1, 2]}', blob: '0xDEAD', note: 'short', ch: 'ab' };
      const names = Object.keys(first);
      const one = await s.apply([update(['1'], ...names.map((n): [string, string | null, WriteValue] => [n, row[col(s, n)], v(first[n])]))]);
      assert.deepEqual(one, { ok: true, affected: 1 }, JSON.stringify(one));
      const stored = (await rowsOf(s))[0];
      const expected: Record<string, string> = pg
        ? { price: '9.99', active: 'f', born: '2030-05-06', seen: '2031-02-03 04:05:06', uid: 'ffffffff-ffff-ffff-ffff-ffffffffffff', doc: '{"z": [1, 2]}', blob: '\\xdead', tags: '{1,2,3}', note: 'short', ch: 'ab   ' }
        : { price: '9.99', active: 'false', born: '2030-05-06', seen: '2031-02-03 04:05:06.000', uid: 'FFFFFFFF-FFFF-FFFF-FFFF-FFFFFFFFFFFF', doc: '{"z": [1, 2]}', blob: '0xDEAD', note: 'short', ch: 'ab   ' };
      for (const [name, value] of Object.entries(expected)) assert.equal(stored[col(s, name)], value, name);
      const second: Record<string, string> = pg
        ? { price: '0.01', active: 'true', born: '1999-12-31', seen: '2000-01-01 00:00:00', uid: '00000000-0000-0000-0000-000000000001', doc: '[]', blob: '\\x', tags: '{}', note: '', ch: 'z' }
        : { price: '0.01', active: 'true', born: '1999-12-31', seen: '2000-01-01 00:00:00', uid: '00000000-0000-0000-0000-000000000001', doc: '[]', blob: '0x', note: '', ch: 'z' };
      const two = await s.apply([update(['1'], ...names.map((n): [string, string | null, WriteValue] => [n, stored[col(s, n)], v(second[n])]))]);
      assert.deepEqual(two, { ok: true, affected: 1 }, JSON.stringify(two));
    });

    test('NULL and DEFAULT', async () => {
      const s = await open('items');
      const [row] = await rowsOf(s);
      const result = await s.apply([update(['1'], ['qty', row[col(s, 'qty')], NULL], ['name', row[col(s, 'name')], DEFAULT], ['active', row[col(s, 'active')], DEFAULT])]);
      assert.deepEqual(result, { ok: true, affected: 1 });
      const after = (await rowsOf(s))[0];
      assert.equal(after[col(s, 'qty')], null);
      assert.equal(after[col(s, 'name')], 'unnamed');
      assert.equal(after[col(s, 'active')], pg ? 't' : 'true');
      const back = await s.apply([update(['1'], ['qty', null, v('3')])]);
      assert.equal(back.ok, true, 'a NULL original is compared as IS NULL');
    });

    test('inserts: explicit values, DEFAULT, and an all-default row; the server assigns the identity', async () => {
      const s = await open('items');
      const result = await s.apply([
        { type: 'insert', cells: [{ column: 'name', value: v('new') }, { column: 'qty', value: v('7') }, { column: 'active', value: DEFAULT }] },
        { type: 'insert', cells: [] },
      ]);
      assert.deepEqual(result, { ok: true, affected: 2 });
      const rows = await rowsOf(s);
      assert.equal(rows.length, 7);
      assert.deepEqual([rows[5][col(s, 'id')], rows[5][col(s, 'name')], rows[5][col(s, 'qty')]], ['6', 'new', '7']);
      assert.deepEqual([rows[6][col(s, 'id')], rows[6][col(s, 'name')], rows[6][col(s, 'qty')]], ['7', 'unnamed', null]);
    });

    test('deletes a row by key', async () => {
      const s = await open('items');
      assert.deepEqual(await s.apply([{ type: 'delete', key: ['5'] }]), { ok: true, affected: 1 });
      assert.equal((await rowsOf(s)).length, 4);
      assert.equal(await scalar(`SELECT COUNT(*) FROM ${target.sandbox}.items WHERE id = 5`), '0');
    });

    test('a batch deletes first, then updates, then inserts, in one go', async () => {
      const s = await open('items');
      const result = await s.apply([
        { type: 'insert', cells: [{ column: 'name', value: v('inserted') }] },
        update(['1'], ['name', 'alpha', v('updated')]),
        { type: 'delete', key: ['5'] },
      ]);
      assert.deepEqual(result, { ok: true, affected: 3 });
      const rows = await rowsOf(s);
      assert.deepEqual(rows.map((r) => r[col(s, 'name')]), ['updated', 'beta', 'gamma', 'delta', 'inserted']);
    });

    test('composite keys, text keys, and changing a key', async () => {
      const pairs = await open('pairs');
      assert.equal((await pairs.apply([update(['1', 'y'], ['val', 'one-y', v('changed')])])).ok, true);
      assert.equal(await scalar(`SELECT val FROM ${target.sandbox}.pairs WHERE a = 1 AND b = 'y'`), 'changed');
      assert.equal(await scalar(`SELECT val FROM ${target.sandbox}.pairs WHERE a = 1 AND b = 'x'`), 'one-x', 'the neighbour is untouched');
      assert.equal((await pairs.apply([update(['2', 'x'], ['a', '2', v('9')])])).ok, true, 'a key column can be edited');
      assert.equal(await scalar(`SELECT val FROM ${target.sandbox}.pairs WHERE a = 9 AND b = 'x'`), 'two-x');
      assert.equal(await scalar(`SELECT COUNT(*) FROM ${target.sandbox}.pairs WHERE a = 2`), '0');
      const codes = await open('codes');
      assert.equal((await codes.apply([update(['B2'], ['n', '2', v('22')])])).ok, true);
      assert.equal(await scalar(`SELECT n FROM ${target.sandbox}.codes WHERE code = 'B2'`), '22');
    });

    test('a value changed by someone else in the meantime is a conflict, and the whole batch is undone', async () => {
      const s = await open('items');
      await raw.run(`UPDATE ${target.sandbox}.items SET qty = 11 WHERE id = 1`);
      const result = await s.apply([update(['2'], ['name', 'beta', v('changed')]), update(['1'], ['qty', '10', v('12')])]);
      assert.equal(result.ok, false);
      if (!result.ok) {
        assert.equal(result.kind, 'conflict');
        assert.equal(result.at, 1, 'the second operation is the one that found the row changed');
        assert.match(result.message, /id=1.*changed or removed/);
      }
      assert.equal(await scalar(`SELECT name FROM ${target.sandbox}.items WHERE id = 2`), 'beta', 'the first update was rolled back');
      assert.equal(await scalar(`SELECT qty FROM ${target.sandbox}.items WHERE id = 1`), '11');
      assert.equal((await s.apply([update(['1'], ['qty', '11', v('12')])])).ok, true, 'the session is fine afterwards');
    });

    test('a row deleted by someone else is a conflict for both an update and a delete', async () => {
      const s = await open('items');
      await raw.run(`DELETE FROM ${target.sandbox}.items WHERE id = 4`);
      const edit = await s.apply([update(['4'], ['qty', '40', v('41')])]);
      assert.deepEqual(edit.ok === false && [edit.kind, edit.at], ['conflict', 0]);
      const remove = await s.apply([{ type: 'delete', key: ['4'] }]);
      assert.equal(remove.ok === false && remove.kind, 'conflict');
      assert.equal(remove.ok === false && /already gone/.test(remove.message), true);
    });

    test('database errors undo the batch and say which operation failed', async () => {
      const s = await open('checks');
      const check = await s.apply([update(['1'], ['name', 'one', v('uno')]), update(['2'], ['qty', '2', v('-1')])]);
      assert.equal(check.ok === false && check.kind, 'error');
      assert.equal(check.ok === false && check.at, 1);
      assert.match(check.ok === false ? check.message : '', /check|constraint/i);
      assert.equal(await scalar(`SELECT name FROM ${target.sandbox}.checks WHERE id = 1`), 'one', 'rolled back');
      const unique = await s.apply([update(['2'], ['name', 'two', v('one')])]);
      assert.match(unique.ok === false ? unique.message : '', /unique|duplicate/i);
      const notNull = await open('items');
      const nullName = await notNull.apply([update(['1'], ['name', 'alpha', NULL])]);
      assert.match(nullName.ok === false ? nullName.message : '', /null/i);
      const badNumber = await notNull.apply([update(['1'], ['qty', '10', v('abc')])]);
      assert.match(badNumber.ok === false ? badNumber.message : '', /invalid|convert|conversion/i);
      const tooLong = await notNull.apply([update(['1'], ['note', 'n1', v('this is much too long')])]);
      assert.match(tooLong.ok === false ? tooLong.message : '', /too long|truncated/i);
      assert.equal((await notNull.apply([update(['1'], ['qty', '10', v('11')])])).ok, true, 'and the connection keeps working');
    });

    test('foreign keys are enforced both ways', async () => {
      const items = await open('items');
      const parent = await items.apply([{ type: 'delete', key: ['1'] }]);
      assert.match(parent.ok === false ? parent.message : '', /foreign key|reference/i);
      const kids = await open('kids');
      const orphan = await kids.apply([{ type: 'insert', cells: [{ column: 'id', value: v('2') }, { column: 'item_id', value: v('99') }] }]);
      assert.match(orphan.ok === false ? orphan.message : '', /foreign key|reference/i);
    });

    test('what the database generates or forbids is reported, and refused', async () => {
      const items = await open('items');
      const id = items.write.columns[col(items, 'id')];
      assert.deepEqual(id, pg ? { insertable: true, updatable: true, hasDefault: true } : { insertable: false, updatable: false, hasDefault: true }, 'identity');
      assert.deepEqual(items.write.columns[col(items, 'name')], { insertable: true, updatable: true, hasDefault: true });
      assert.deepEqual(items.write.columns[col(items, 'qty')], { insertable: true, updatable: true, hasDefault: false });
      assert.deepEqual(items.write.privileges, { insert: true, update: true, delete: true });
      assert.equal(items.write.blocked, undefined);
      const gen = await open('gen');
      const locked = { insertable: false, updatable: false };
      assert.deepEqual(gen.write.columns[col(gen, 'total')], { ...locked, hasDefault: true }, 'computed');
      assert.deepEqual(gen.write.columns[col(gen, 'ident')], { ...locked, hasDefault: true }, 'identity that cannot be overridden');
      if (!pg) assert.deepEqual(gen.write.columns[col(gen, 'rv')], { ...locked, hasDefault: false }, 'rowversion');
      const refused = await gen.apply([update(['1'], ['total', '3', v('5')])]);
      assert.deepEqual(refused.ok === false && [refused.kind, refused.at], ['error', 0]);
      assert.match(refused.ok === false ? refused.message : '', /cannot be changed/);
    });

    test('a key that cannot identify a row reliably blocks writing (SQL Server floats)', { skip: pg }, async () => {
      const s = await open('floatkey');
      assert.match(s.write.blocked ?? '', /"f".*float/);
    });

    test('a user who may only read sees no privileges, and a write is refused by the server', async () => {
      const ro = await target.openAs('dbx_ro');
      try {
        const s = await open('items', ro);
        assert.deepEqual(s.write.privileges, { insert: false, update: false, delete: false });
        const result = await s.apply([update(['1'], ['name', 'alpha', v('hacked')])]);
        assert.match(result.ok === false ? result.message : '', /denied|permission/i);
        assert.equal(await scalar(`SELECT name FROM ${target.sandbox}.items WHERE id = 1`), 'alpha');
      } finally {
        await ro.close();
      }
    });

    test('a lock held by someone else ends the save with an error instead of hanging', async () => {
      writeLimits.lockTimeoutSeconds = 2;
      const s = await open('items');
      const holder = await target.raw();
      try {
        await holder.run(pg ? 'BEGIN' : 'BEGIN TRANSACTION');
        await holder.run(`UPDATE ${target.sandbox}.items SET qty = 99 WHERE id = 1`);
        const started = Date.now();
        const result = await s.apply([update(['1'], ['name', 'alpha', v('blocked')])]);
        const took = Date.now() - started;
        assert.equal(result.ok === false && result.kind, 'error');
        assert.match(result.ok === false ? result.message : '', /lock/i);
        assert.ok(took >= 1500 && took < 8000, `gave up after ${took} ms`);
      } finally {
        await holder.run(pg ? 'ROLLBACK' : 'ROLLBACK TRANSACTION').catch(() => {});
        await holder.close();
      }
      assert.equal((await s.apply([update(['1'], ['name', 'alpha', v('free')])])).ok, true, 'and once the lock is gone saving works again');
    });

    test('saves on one session run one after the other', async () => {
      const s = await open('items');
      const [a, b] = await Promise.all([s.apply([update(['1'], ['name', 'alpha', v('first')])]), s.apply([update(['2'], ['name', 'beta', v('second')])])]);
      assert.deepEqual([a.ok, b.ok], [true, true]);
      assert.deepEqual((await rowsOf(s)).slice(0, 2).map((r) => r[col(s, 'name')]), ['first', 'second']);
    });

    test('nothing to do is fine; an operation that cannot be built is reported with its index', async () => {
      const s = await open('items');
      assert.deepEqual(await s.apply([]), { ok: true, affected: 0 });
      const bad = await s.apply([{ type: 'delete', key: ['1'] }, update(['1'], ['nope', null, v('x')])]);
      assert.deepEqual(bad.ok === false && [bad.kind, bad.at], ['error', 1]);
      assert.equal(await scalar(`SELECT COUNT(*) FROM ${target.sandbox}.items WHERE id = 1`), '1', 'nothing ran');
    });

    test('the preview shows what would run, with the values written in, and runs nothing', async () => {
      const s = await open('items');
      const sql = s.preview([update(['1'], ['name', 'alpha', v("it's")], ['qty', '10', NULL]), { type: 'delete', key: ['5'] }, { type: 'insert', cells: [{ column: 'name', value: v('n') }] }]);
      assert.match(sql, /^-- DBX preview/);
      assert.match(sql, pg ? /BEGIN;/ : /BEGIN TRANSACTION;/);
      assert.match(sql, /DELETE FROM .*items.* WHERE .*id.* = 5;/);
      assert.match(sql, pg ? /"name" = 'it''s'/ : /\[name\] = N'it''s'/);
      assert.match(sql, /INSERT INTO .*items.*VALUES/);
      assert.equal(await scalar(`SELECT name FROM ${target.sandbox}.items WHERE id = 1`), 'alpha');
      assert.throws(() => s.preview([update(['1'], ['nope', null, v('x')])]), /no column "nope"/);
    });
  });
}
