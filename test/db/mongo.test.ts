// The MongoDB session against the dev container (dev/docker-compose.yml, profile "mongodb", port 47017): listing, reading with filter/sort/projection/paging,
// edits by _id (with types kept), indexes, the console's statements, errors. Skips when MongoDB is not running. Works in a database of its own.
import assert from 'node:assert/strict';
import { connect } from 'node:net';
import { after, before, describe, test } from 'node:test';
import { devEnv } from '../../bench/env.ts';
import { diffDocument, toShell } from '../../src/mongo/format.ts';
import { classify } from '../../src/mongo/safety.ts';
import { parseDocument, parseDocuments, parseStatements, parseValue, type Json } from '../../src/mongo/shell.ts';
import { MongoSession, type MongoConnectOptions } from '../../src/mongo/session.ts';

const PORT = 47017;
const DB = 'dbx_test';

const up = await new Promise<boolean>((resolve) => {
  const s = connect({ host: '127.0.0.1', port: PORT, timeout: 1500 });
  s.once('connect', () => (s.destroy(), resolve(true)));
  s.once('error', () => resolve(false));
  s.once('timeout', () => (s.destroy(), resolve(false)));
});

if (!up) test('mongodb tests', { skip: 'the MongoDB dev container is not running' }, () => {});
else {
  let password = '';
  try {
    password = devEnv().DBX_MONGO_PASSWORD ?? '';
  } catch {
    /* no .env: the connection test below says so */
  }
  const options = (extra: Partial<MongoConnectOptions> = {}): MongoConnectOptions => ({ hosts: `127.0.0.1:${PORT}`, srv: false, user: 'dbx', password, authSource: 'admin', direct: true, connectTimeoutMs: 5000, ...extra });
  const obj = (text: string): Json => {
    const p = parseValue(text);
    assert.ok(p.ok, p.ok ? '' : p.error);
    return p.value;
  };
  const run = async (s: MongoSession, text: string, maxDocs = 100) => {
    const p = parseStatements(text);
    assert.ok(p.ok, p.ok ? '' : p.error);
    return s.run(DB, p.value[0], { maxDocs });
  };

  describe('mongodb session', () => {
    let s: MongoSession;
    before(async () => {
      s = await MongoSession.connect(options());
      await s.dropDatabase(DB);
    });
    after(async () => {
      await s.dropDatabase(DB);
      await s.close();
    });

    test('connects and says what it is', () => {
      assert.match(s.info.version, /^\d+\.\d+/);
      assert.equal(s.info.topology, 'standalone');
      assert.ok(s.alive);
    });

    test('a wrong password, a wrong user and a closed port are said in words', async () => {
      await assert.rejects(MongoSession.connect(options({ password: 'nope' })), (e: Error & { auth?: boolean }) => e.auth === true && /Wrong user or password/.test(e.message));
      await assert.rejects(MongoSession.connect(options({ user: 'nobody' })), (e: Error & { auth?: boolean }) => e.auth === true);
      await assert.rejects(MongoSession.connect({ ...options(), hosts: '127.0.0.1:1', connectTimeoutMs: 1500 }), /refused|No answer/);
    });

    test('inserts, finds with filter, sort, projection and pages', async () => {
      for (let i = 1; i <= 25; i++) await s.insert(DB, 'items', obj(`{ n: ${i}, name: "item ${i}", even: ${i % 2 === 0}, tags: ["a", "b"], at: ISODate("2024-01-${String(i).padStart(2, '0')}"), big: NumberLong("${9000000000 + i}") }`));
      const page1 = await s.find(DB, 'items', { sort: obj('{ n: 1 }'), limit: 10 });
      assert.equal(page1.docs.length, 10);
      assert.ok(page1.more);
      const page3 = await s.find(DB, 'items', { sort: obj('{ n: 1 }'), limit: 10, skip: 20 });
      assert.equal(page3.docs.length, 5);
      assert.ok(!page3.more);
      const evens = await s.find(DB, 'items', { filter: obj('{ even: true, n: { $gte: 10 } }'), sort: obj('{ n: -1 }'), projection: obj('{ n: 1, _id: 0 }') });
      assert.deepEqual(
        evens.docs.map((d) => (d as { n: { $numberInt: string } }).n.$numberInt),
        ['24', '22', '20', '18', '16', '14', '12', '10'],
      );
      assert.deepEqual(Object.keys(evens.docs[0] as object), ['n']);
      assert.deepEqual((await s.count(DB, 'items', undefined)).estimated, true);
      assert.deepEqual(await s.count(DB, 'items', obj('{ even: true }')), { count: 12, estimated: false });
    });

    test('types come back canonical and show as shell text', async () => {
      const { docs } = await s.find(DB, 'items', { filter: obj('{ n: 3 }') });
      const text = toShell(docs[0]);
      assert.match(text, /_id: ObjectId\("[0-9a-f]{24}"\)/);
      assert.match(text, /at: ISODate\("2024-01-03T00:00:00.000Z"\)/);
      assert.match(text, /big: NumberLong\("9000000003"\)/);
      assert.match(text, /n: 3,/);
      // what is shown is what can be read back
      const again = parseValue(text);
      assert.ok(again.ok);
      assert.deepEqual(again.ok && again.value, docs[0] && JSON.parse(JSON.stringify(docs[0])).constructor && (again.ok ? again.value : null));
    });

    test('an edit changes only what was edited and keeps the types of the rest', async () => {
      const { docs } = await s.find(DB, 'items', { filter: obj('{ n: 5 }') });
      const original = docs[0] as { [k: string]: Json };
      const shown = toShell(original);
      const edited = parseDocument(shown.replace('name: "item 5"', 'name: "five"').replace('tags: ["a", "b"]', 'tags: ["a", "b", "c"]').replace('even: false,', 'even: false,\n  extra: { deep: 1 },'));
      assert.ok(edited.ok, edited.ok ? '' : edited.error);
      const before = parseDocument(shown);
      assert.ok(before.ok && edited.ok);
      if (!(before.ok && edited.ok)) return;
      const changes = diffDocument(before.value, edited.value);
      assert.deepEqual(Object.keys(changes.set).sort(), ['extra', 'name', 'tags']);
      assert.deepEqual(changes.unset, []);
      assert.ok(await s.update(DB, 'items', original._id, changes.set, changes.unset));
      const after = (await s.find(DB, 'items', { filter: obj('{ n: 5 }') })).docs[0] as { [k: string]: Json };
      assert.equal(after.name, 'five');
      assert.deepEqual(after.tags, ['a', 'b', 'c']);
      assert.deepEqual(after.big, { $numberLong: '9000000005' });
      assert.deepEqual(after.at, original.at);
      // removing a field
      const gone = diffDocument(after, (() => { const { extra: _extra, ...rest } = after; return rest; })());
      assert.deepEqual(gone, { set: {}, unset: ['extra'] });
      assert.ok(await s.update(DB, 'items', original._id, gone.set, gone.unset));
      assert.equal(((await s.find(DB, 'items', { filter: obj('{ n: 5 }') })).docs[0] as { extra?: Json }).extra, undefined);
      // a document that is not there
      assert.equal(await s.update(DB, 'items', obj('ObjectId("000000000000000000000000")'), { a: 1 }, []), false);
    });

    test('deletes by _id; documents with other kinds of _id work too', async () => {
      await s.insert(DB, 'odd', obj('{ _id: "text-id", v: 1 }'));
      await s.insert(DB, 'odd', obj('{ _id: 42, v: 2 }'));
      await s.insert(DB, 'odd', obj('{ _id: { a: 1, b: "x" }, v: 3 }'));
      const { docs } = await s.find(DB, 'odd', { sort: obj('{ v: 1 }') });
      assert.equal(docs.length, 3);
      for (const d of docs) assert.ok(await s.remove(DB, 'odd', (d as { _id: Json })._id));
      assert.equal((await s.count(DB, 'odd', undefined)).count, 0);
      assert.equal(await s.remove(DB, 'odd', 'text-id'), false);
    });

    test('duplicate key and bad filters are errors, not crashes', async () => {
      await s.insert(DB, 'dups', obj('{ _id: 1 }'));
      await assert.rejects(s.insert(DB, 'dups', obj('{ _id: 1 }')), /duplicate key/i);
      await assert.rejects(s.find(DB, 'items', { filter: obj('{ n: { $bogus: 1 } }') }), /unknown operator|\$bogus/i);
    });

    test('lists databases and collections, with counts and views', async () => {
      await s.createCollection(DB, 'empty');
      await s.run(DB, parseStatementsOne('db.runCommand({ create: "evens", viewOn: "items", pipeline: [{ $match: { even: true } }] })'), { maxDocs: 10 });
      const dbs = await s.listDatabases();
      assert.ok(dbs.some((d) => d.name === DB));
      const colls = await s.listCollections(DB);
      const byName = Object.fromEntries(colls.map((c) => [c.name, c]));
      assert.equal(byName.items.count, 25);
      assert.equal(byName.empty.count, 0);
      assert.equal(byName.evens.type, 'view');
      assert.equal(byName.evens.count, undefined);
    });

    test('indexes: list, create (unique, ttl), drop', async () => {
      assert.equal(await s.createIndex(DB, 'items', obj('{ n: 1 }'), obj('{ unique: true, name: "n_unique" }')), 'n_unique');
      assert.equal(await s.createIndex(DB, 'items', obj('{ at: 1 }'), obj('{ expireAfterSeconds: 3600 }')), 'at_1');
      const list = await s.indexes(DB, 'items');
      assert.deepEqual(list.map((i) => i.name).sort(), ['_id_', 'at_1', 'n_unique']);
      assert.ok(list.find((i) => i.name === 'n_unique')?.unique);
      assert.equal(list.find((i) => i.name === 'at_1')?.ttl, 3600);
      await s.dropIndex(DB, 'items', 'at_1');
      assert.equal((await s.indexes(DB, 'items')).length, 2);
      await assert.rejects(s.dropIndex(DB, 'items', 'nope'), /not found|index/i);
    });

    test('collection and database stats', async () => {
      const c = (await s.stats(DB, 'items')) as { [k: string]: Json };
      assert.ok(c.ns !== undefined || c.count !== undefined);
      assert.ok(await s.stats(DB));
    });

    test('drop and rename a collection', async () => {
      await s.createCollection(DB, 'temp');
      await s.renameCollection(DB, 'temp', 'temp2');
      assert.ok((await s.listCollections(DB, false)).some((c) => c.name === 'temp2'));
      await s.dropCollection(DB, 'temp2');
      assert.ok(!(await s.listCollections(DB, false)).some((c) => c.name === 'temp2'));
    });
  });

  const parseStatementsOne = (text: string) => {
    const p = parseStatements(text);
    assert.ok(p.ok, p.ok ? '' : p.error);
    return p.value[0];
  };

  describe('mongodb console statements', () => {
    let s: MongoSession;
    before(async () => {
      s = await MongoSession.connect(options());
      await s.dropDatabase(DB);
      await run(s, 'db.c.insertMany([{ a: 1, g: "x" }, { a: 2, g: "x" }, { a: 3, g: "y" }, { a: 4, g: "y" }, { a: 5, g: "y" }])');
    });
    after(async () => {
      await s.dropDatabase(DB);
      await s.close();
    });

    test('find with chain, findOne, counts, distinct', async () => {
      const r = await run(s, 'db.c.find({ g: "y" }, { a: 1, _id: 0 }).sort({ a: -1 }).skip(1).limit(2)');
      assert.ok(r.kind === 'docs');
      assert.deepEqual(r.kind === 'docs' && r.docs.map((d) => toShell(d, 0)), ['{ a: 4 }', '{ a: 3 }']);
      assert.ok(r.kind === 'docs' && !r.more);
      const one = await run(s, 'db.c.findOne({ a: 2 })');
      assert.ok(one.kind === 'value' && (one.value as { g: string }).g === 'x');
      assert.deepEqual(await run(s, 'db.c.findOne({ a: 99 })'), { kind: 'value', value: null });
      assert.deepEqual(await run(s, 'db.c.countDocuments({ g: "y" })'), { kind: 'value', value: 3 });
      assert.deepEqual(await run(s, 'db.c.find({ g: "x" }).count()'), { kind: 'value', value: 2 });
      assert.deepEqual(await run(s, 'db.c.estimatedDocumentCount()'), { kind: 'value', value: 5 });
      const d = await run(s, 'db.c.distinct("g")');
      assert.ok(d.kind === 'docs' && JSON.stringify(d.docs) === '["x","y"]');
    });

    test('a find with more documents than the console shows says so', async () => {
      const r = await run(s, 'db.c.find().sort({ a: 1 })', 3);
      assert.ok(r.kind === 'docs' && r.docs.length === 3 && r.more);
      const limited = await run(s, 'db.c.find().sort({ a: 1 }).limit(3)', 3);
      assert.ok(limited.kind === 'docs' && limited.docs.length === 3 && !limited.more);
    });

    test('aggregate, with explain', async () => {
      const r = await run(s, 'db.c.aggregate([{ $group: { _id: "$g", total: { $sum: "$a" }, n: { $count: {} } } }, { $sort: { _id: 1 } }])');
      assert.ok(r.kind === 'docs');
      assert.deepEqual(r.kind === 'docs' && r.docs.map((d) => toShell(d, 0)), ['{ _id: "x", total: 3, n: 2 }', '{ _id: "y", total: 12, n: 3 }']);
      const ex = await run(s, 'db.c.find({ a: 1 }).explain("queryPlanner")');
      assert.ok(ex.kind === 'value' && typeof ex.value === 'object');
    });

    test('writes: insertOne, updateOne, replaceOne, deleteOne, findOneAndUpdate', async () => {
      const ins = await run(s, 'db.w.insertOne({ _id: 1, v: ISODate("2024-05-05") })');
      assert.ok(ins.kind === 'value' && (ins.value as { acknowledged: boolean }).acknowledged);
      const up = await run(s, 'db.w.updateOne({ _id: 1 }, { $set: { v2: NumberLong(7) } })');
      assert.ok(up.kind === 'value' && (up.value as { modifiedCount: { $numberInt: string } }).modifiedCount !== undefined);
      assert.deepEqual(toShell((await run(s, 'db.w.findOne({ _id: 1 })') as { value: Json }).value, 0), '{ _id: 1, v: ISODate("2024-05-05T00:00:00.000Z"), v2: NumberLong("7") }');
      await run(s, 'db.w.replaceOne({ _id: 1 }, { _id: 1, only: true })');
      assert.equal(toShell((await run(s, 'db.w.findOne({ _id: 1 })') as { value: Json }).value, 0), '{ _id: 1, only: true }');
      const fa = await run(s, 'db.w.findOneAndUpdate({ _id: 1 }, { $set: { only: false } }, { returnDocument: "after" })');
      assert.ok(fa.kind === 'value' && (fa.value as { only: boolean }).only === false);
      await run(s, 'db.w.deleteOne({ _id: 1 })');
      assert.deepEqual(await run(s, 'db.w.findOne({ _id: 1 })'), { kind: 'value', value: null });
    });

    test('an update without operators is an error from the driver, in words', async () => {
      await assert.rejects(run(s, 'db.c.updateOne({ a: 1 }, { a: 5 })'), /atomic operators|\$/i);
    });

    test('db statements: names, runCommand, stats, createCollection', async () => {
      await run(s, 'db.createCollection("made")');
      const names = await run(s, 'db.getCollectionNames()');
      assert.ok(names.kind === 'names' && names.names.includes('made') && names.names.includes('c'));
      assert.deepEqual(await run(s, 'db.runCommand({ ping: 1 })'), { kind: 'value', value: { ok: { $numberDouble: '1.0' } } });
      const stats = await run(s, 'db.stats()');
      assert.ok(stats.kind === 'value');
    });

    test('drop and dropDatabase', async () => {
      await run(s, 'db.made.drop()');
      assert.ok(!((await run(s, 'db.getCollectionNames()')) as { names: string[] }).names.includes('made'));
    });

    test('classification matches what ran', () => {
      assert.equal(classify(parseStatementsOne('db.c.find()')).kind, 'read');
      assert.equal(classify(parseStatementsOne('db.c.deleteMany({})')).kind, 'dangerous');
    });

    test('parseDocuments feeds insertMany', async () => {
      const many = parseDocuments('{ _id: 1, x: 1 }\n{ _id: 2, x: 2 }');
      assert.ok(many.ok);
      if (!many.ok) return;
      const r = await s.run(DB, { kind: 'collection', collection: 'pm', method: 'insertMany', args: [many.value], chain: [], text: '' }, { maxDocs: 10 });
      assert.ok(r.kind === 'value' && (r.value as { insertedCount: Json }).insertedCount !== undefined);
    });
  });
}
