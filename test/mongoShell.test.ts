import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { describeMongo, hostList, mongoToStored, parseMongoProfile, parseMongoUrl, sameMongoTarget } from '../src/mongo/profile.ts';
import { showResult, validDatabaseName } from '../src/mongo/consoleRun.ts';
import { classifyError } from '../src/mongo/errors.ts';
import { diffDocument, toCell, toShell, typeOf } from '../src/mongo/format.ts';
import { classify, writesInPipeline } from '../src/mongo/safety.ts';
import { parseDocument, parseDocuments, parseStatements, parseValue, type Json, type Statement } from '../src/mongo/shell.ts';

const value = (text: string): Json => {
  const p = parseValue(text);
  assert.ok(p.ok, p.ok ? '' : p.error);
  return p.value;
};
const bad = (text: string): string => {
  const p = parseValue(text);
  assert.ok(!p.ok, `expected an error for ${text}`);
  return p.ok ? '' : p.error;
};
const statements = (text: string): Statement[] => {
  const p = parseStatements(text);
  assert.ok(p.ok, p.ok ? '' : p.error);
  return p.value;
};

describe('mongo shell values', () => {
  test('JSON and JavaScript literals', () => {
    assert.deepEqual(value('{ a: 1, "b": [1, 2.5, -3e2], c: \'x\', d: true, e: null, f: undefined, }'), { a: 1, b: [1, 2.5, -300], c: 'x', d: true, e: null, f: null });
    assert.deepEqual(value('{ "a.b": { $gt: 5 } }'), { 'a.b': { $gt: 5 } });
    assert.deepEqual(value('"a\\nb\\u0041"'), 'a\nbA');
    assert.deepEqual(value('/* c */ [ // x\n 1 ]'), [1]);
  });

  test('BSON constructors become Extended JSON', () => {
    assert.deepEqual(value('ObjectId("507f1f77bcf86cd799439011")'), { $oid: '507f1f77bcf86cd799439011' });
    assert.deepEqual(value('new ObjectId("507F1F77BCF86CD799439011")'), { $oid: '507f1f77bcf86cd799439011' });
    assert.deepEqual(value('ISODate("2024-01-31")'), { $date: '2024-01-31T00:00:00.000Z' });
    assert.deepEqual(value('ISODate("2024-01-31T10:30:00Z")'), { $date: '2024-01-31T10:30:00.000Z' });
    assert.deepEqual(value('new Date(0)'), { $date: '1970-01-01T00:00:00.000Z' });
    assert.deepEqual(value('NumberLong(5)'), { $numberLong: '5' });
    assert.deepEqual(value('NumberLong("9007199254740993")'), { $numberLong: '9007199254740993' });
    assert.deepEqual(value('NumberInt(7)'), { $numberInt: '7' });
    assert.deepEqual(value('NumberDecimal("12.50")'), { $numberDecimal: '12.50' });
    assert.deepEqual(value('UUID("123e4567-e89b-12d3-a456-426614174000")'), { $uuid: '123e4567-e89b-12d3-a456-426614174000' });
    assert.deepEqual(value('Timestamp(1700000000, 3)'), { $timestamp: { t: 1700000000, i: 3 } });
    assert.deepEqual(value('MinKey()'), { $minKey: 1 });
    assert.deepEqual(value('/^ab+c/i'), { $regularExpression: { pattern: '^ab+c', options: 'i' } });
    assert.deepEqual(value('/a[/]b\\/c/'), { $regularExpression: { pattern: 'a[/]b/c', options: '' } });
    assert.deepEqual(value('{ x: Infinity, y: -Infinity, z: NaN }'), { x: { $numberDouble: 'Infinity' }, y: { $numberDouble: '-Infinity' }, z: { $numberDouble: 'NaN' } });
  });

  test('a new ObjectId is a valid one', () => {
    const v = value('ObjectId()') as { $oid: string };
    assert.match(v.$oid, /^[0-9a-f]{24}$/);
  });

  test('code is not data', () => {
    assert.match(bad('{ a: function() { return 1 } }'), /not a value|not supported/);
    assert.match(bad('{ a: require("fs") }'), /not supported/);
    assert.match(bad('{ a: process }'), /not a value/);
    assert.match(bad('{ a: 1 + 2 }'), /Expected|Unexpected/);
    assert.match(bad('{ __proto__: 1 }'), /__proto__/);
    assert.match(bad('`x`'), /Template/);
  });

  test('errors say where', () => {
    assert.match(bad('{ a: 1,\n  b: }'), /line 2/);
    assert.match(bad('{ a: 1'), /text ends|Expected/);
    assert.match(bad('ObjectId("xyz")'), /24 hexadecimal/);
    assert.match(bad('ISODate("nope")'), /not a date/);
    assert.match(bad('{ a: 1 } x'), /Unexpected/);
    assert.match(bad('[1, 2'), /text ends|Expected/);
  });

  test('deeply nested input is refused, not a stack overflow', () => {
    assert.match(bad('['.repeat(5000)), /deeply/);
  });

  test('parseDocument and parseDocuments', () => {
    assert.deepEqual(parseDocument('  '), { ok: true, value: {} });
    assert.ok(!parseDocument('[1]').ok);
    const many = parseDocuments('{a:1}\n{a:2}, {a:3}');
    assert.ok(many.ok && many.value.length === 3);
    const list = parseDocuments('[{a:1},{a:2}]');
    assert.ok(list.ok && list.value.length === 2);
    assert.ok(!parseDocuments('[1]').ok);
    assert.ok(!parseDocuments('').ok);
  });
});

describe('mongo shell statements', () => {
  test('a find with a chain', () => {
    const [s] = statements('db.users.find({ age: { $gt: 30 } }, { name: 1 }).sort({ name: 1 }).limit(5)');
    assert.equal(s.kind, 'collection');
    assert.ok(s.kind === 'collection');
    assert.equal(s.collection, 'users');
    assert.equal(s.method, 'find');
    assert.deepEqual(s.args, [{ age: { $gt: 30 } }, { name: 1 }]);
    assert.deepEqual(
      s.chain.map((c) => c.name),
      ['sort', 'limit'],
    );
  });

  test('a chain may continue on the next line', () => {
    const list = statements('db.users.find()\n  .sort({ a: 1 })\n  .limit(2)');
    assert.equal(list.length, 1);
  });

  test('several statements, by semicolon or line', () => {
    assert.equal(statements('use shop; show collections\ndb.a.find()\ndb.b.countDocuments({});').length, 4);
    const [u] = statements('use "my-db"');
    assert.deepEqual(u, { kind: 'use', database: 'my-db', text: 'use "my-db"' });
  });

  test('getCollection and db methods', () => {
    const [a, b, c] = statements('db.getCollection("a.b").find(); db.runCommand({ ping: 1 }); db.getCollectionNames()');
    assert.ok(a.kind === 'collection' && a.collection === 'a.b');
    assert.ok(b.kind === 'db' && b.method === 'runCommand');
    assert.ok(c.kind === 'db' && c.method === 'getCollectionNames');
  });

  test('show', () => {
    assert.deepEqual(
      statements('show dbs; show collections').map((s) => s.kind === 'show' && s.what),
      ['dbs', 'collections'],
    );
    assert.ok(!parseStatements('show users').ok);
  });

  test('refuses what is not a command', () => {
    assert.ok(!parseStatements('console.log(1)').ok);
    assert.ok(!parseStatements('db.users.find() db.users.find()').ok);
    assert.ok(!parseStatements('db.users').ok);
    assert.ok(!parseStatements('').ok);
    assert.ok(!parseStatements('db.users.find({ a: })').ok);
  });
});

describe('mongo safety', () => {
  const kind = (text: string) => classify(statements(text)[0]).kind;
  test('reads, writes and dangerous commands', () => {
    assert.equal(kind('db.a.find({})'), 'read');
    assert.equal(kind('db.a.aggregate([{ $match: {} }])'), 'read');
    assert.equal(kind('db.a.aggregate([{ $group: { _id: 1 } }, { $out: "b" }])'), 'write');
    assert.equal(kind('db.a.aggregate([{ $lookup: { from: "x", pipeline: [{ $merge: "y" }] } }])'), 'write');
    assert.equal(kind('db.a.insertOne({ a: 1 })'), 'write');
    assert.equal(kind('db.a.updateOne({ a: 1 }, { $set: { a: 2 } })'), 'write');
    assert.equal(kind('db.a.deleteMany({ a: 1 })'), 'write');
    assert.equal(kind('db.a.deleteMany({})'), 'dangerous');
    assert.equal(kind('db.a.updateMany({}, { $set: { a: 1 } })'), 'dangerous');
    assert.equal(kind('db.a.drop()'), 'dangerous');
    assert.equal(kind('db.dropDatabase()'), 'dangerous');
    assert.equal(kind('db.runCommand({ ping: 1 })'), 'read');
    assert.equal(kind('db.runCommand({ shutdown: 1 })'), 'dangerous');
    assert.equal(kind('db.runCommand({ insert: "a", documents: [] })'), 'write');
    assert.equal(kind('db.getCollectionNames()'), 'read');
    assert.equal(kind('use x'), 'read');
  });
  test('what a console does not run', () => {
    assert.equal(kind('db.a.mapReduce()'), 'unsupported');
    assert.equal(kind('db.a.find().forEach()'), 'unsupported');
    assert.equal(kind('db.eval()'), 'unsupported');
  });
  test('writesInPipeline', () => {
    assert.ok(writesInPipeline([{ $match: {} }, { $merge: { into: 'x' } }]));
    assert.ok(!writesInPipeline(undefined));
  });
});

describe('mongo profile', () => {
  test('parses, defaults and round-trips', () => {
    const p = parseMongoProfile({ name: 'Local', engine: 'mongodb', host: 'localhost', user: 'dbx', readOnly: true });
    assert.ok(p.ok);
    if (!p.ok) return;
    assert.equal(p.profile.port, 27017);
    assert.equal(p.profile.ssl, 'disable');
    assert.equal(p.profile.id, 'Local');
    const stored = mongoToStored(p.profile);
    const again = parseMongoProfile(stored);
    assert.ok(again.ok && JSON.stringify(mongoToStored(again.profile)) === JSON.stringify(stored));
  });
  test('srv turns TLS on and rejects what does not fit', () => {
    const p = parseMongoProfile({ name: 'Atlas', engine: 'mongodb', host: 'cluster0.abc.mongodb.net', srv: true });
    assert.ok(p.ok && p.profile.ssl === 'verify');
    assert.ok(!parseMongoProfile({ name: 'x', engine: 'mongodb', host: 'a,b', srv: true }).ok);
    assert.ok(!parseMongoProfile({ name: 'x', engine: 'mongodb', host: 'a', ssh: { host: 'h', user: 'u' }, srv: true }).ok);
    assert.ok(!parseMongoProfile({ name: 'x', engine: 'mongodb', host: 'a', port: 0 }).ok);
    assert.ok(!parseMongoProfile({ name: 'x', engine: 'mongodb', host: 'a', pageSize: 2 }).ok);
    assert.ok(!parseMongoProfile({ name: 'x', engine: 'mongodb', host: 'a', ssl: 'maybe' }).ok);
  });
  test('same target ignores what does not need a new connection', () => {
    const a = parseMongoProfile({ name: 'a', engine: 'mongodb', host: 'h', user: 'u' });
    const b = parseMongoProfile({ name: 'b', engine: 'mongodb', host: 'h', user: 'u', readOnly: true, environment: 'prod', pageSize: 100 });
    const c = parseMongoProfile({ name: 'a', engine: 'mongodb', host: 'other', user: 'u' });
    assert.ok(a.ok && b.ok && c.ok);
    if (a.ok && b.ok && c.ok) {
      assert.ok(sameMongoTarget(a.profile, b.profile));
      assert.ok(!sameMongoTarget(a.profile, c.profile));
    }
  });
  test('host lists and descriptions', () => {
    assert.equal(hostList({ host: 'a, b:1', port: 27017 }), 'a:27017,b:1');
    assert.equal(hostList({ host: 'x.mongodb.net', port: 27017, srv: true }), 'x.mongodb.net');
    const p = parseMongoProfile({ name: 'a', engine: 'mongodb', host: 'h', user: 'u' });
    assert.ok(p.ok && describeMongo(p.profile) === 'h:27017 as u');
  });
  test('URLs', () => {
    const u = parseMongoUrl('mongodb://us%40er:p%3Ass@db.example.com:27018/shop?authSource=admin&replicaSet=rs0&tls=true');
    assert.ok(u.ok);
    if (u.ok) {
      assert.equal(u.profile.user, 'us@er');
      assert.equal(u.password, 'p:ss');
      assert.equal(u.profile.host, 'db.example.com');
      assert.equal(u.profile.port, 27018);
      assert.equal(u.profile.database, 'shop');
      assert.equal(u.profile.authSource, 'admin');
      assert.equal(u.profile.replicaSet, 'rs0');
      assert.equal(u.profile.ssl, 'verify');
    }
    const srv = parseMongoUrl('mongodb+srv://u:p@cluster0.x.mongodb.net/?retryWrites=true');
    assert.ok(srv.ok && srv.profile.srv === true && srv.profile.ssl === 'verify');
    const multi = parseMongoUrl('mongodb://a:1,b:2,c:3/db');
    assert.ok(multi.ok && multi.profile.host === 'a:1,b:2,c:3');
    assert.ok(!parseMongoUrl('postgres://x').ok);
    assert.ok(!parseMongoUrl('mongodb+srv://a,b/db').ok);
  });
});

describe('mongo document text', () => {
  const roundTrip = (v: Json): Json => {
    const p = parseValue(toShell(v));
    assert.ok(p.ok, p.ok ? '' : p.error);
    return p.value;
  };
  test('Extended JSON is written as shell text and read back as the same value', () => {
    const doc: Json = {
      _id: { $oid: '507f1f77bcf86cd799439011' },
      at: { $date: { $numberLong: '1704067200000' } },
      n: { $numberInt: '7' },
      big: { $numberLong: '9007199254740993' },
      price: { $numberDecimal: '12.50' },
      d: { $numberDouble: '2.0' },
      pi: { $numberDouble: '3.14' },
      u: { $uuid: '123e4567-e89b-12d3-a456-426614174000' },
      re: { $regularExpression: { pattern: 'a/b', options: 'i' } },
      list: [1, 'two', { three: 3 }],
      'odd key': { nested: null },
      empty: {},
      none: [],
    };
    const text = toShell(doc);
    assert.match(text, /_id: ObjectId\("507f1f77bcf86cd799439011"\)/);
    assert.match(text, /at: ISODate\("2024-01-01T00:00:00.000Z"\)/);
    assert.match(text, /n: 7,/);
    assert.match(text, /big: NumberLong\("9007199254740993"\)/);
    assert.match(text, /d: Double\(2\)/);
    assert.match(text, /pi: 3.14/);
    assert.match(text, /"odd key"/);
    assert.deepEqual(roundTrip(doc), {
      ...doc,
      n: 7,
      at: { $date: '2024-01-01T00:00:00.000Z' },
      d: { $numberDouble: '2' },
      pi: 3.14,
    });
  });
  test('one line, a cell and a type', () => {
    assert.equal(toShell({ a: 1, b: [1, 2] }, 0), '{ a: 1, b: [ 1, 2 ] }');
    assert.equal(toCell('x'.repeat(200), 10), 'xxxxxxxxxx…');
    assert.equal(toCell({ $oid: '507f1f77bcf86cd799439011' }), 'ObjectId("507f1f77bcf86cd799439011")');
    assert.equal(typeOf({ $date: '2024-01-01T00:00:00Z' }), 'date');
    assert.equal(typeOf({ $numberLong: '1' }), 'long');
    assert.equal(typeOf(1.5), 'double');
    assert.equal(typeOf(2), 'int');
    assert.equal(typeOf({ a: 1 }), 'object');
    assert.equal(typeOf([]), 'array');
  });
});

describe('mongo edits', () => {
  test('only the fields that differ are written, nested documents field by field', () => {
    const before = { _id: 1, a: 1, b: { x: 1, y: { $numberLong: '5' } }, c: [1, 2], gone: true } as { [k: string]: Json };
    const after = { _id: 1, a: 1, b: { x: 2, y: { $numberLong: '5' }, z: 9 }, c: [1, 2, 3], added: 'x' } as { [k: string]: Json };
    assert.deepEqual(diffDocument(before, after), { set: { 'b.x': 2, 'b.z': 9, c: [1, 2, 3], added: 'x' }, unset: ['gone'] });
    assert.deepEqual(diffDocument(before, before), { set: {}, unset: [] });
  });
  test('a field with a dot or a dollar in its name is replaced whole', () => {
    const d = diffDocument({ o: { 'a.b': 1 } }, { o: { 'a.b': 2 } });
    assert.deepEqual(d, { set: { o: { 'a.b': 2 } }, unset: [] });
  });
  test('a special value is replaced, not walked into', () => {
    const d = diffDocument({ at: { $date: '2024-01-01T00:00:00.000Z' } }, { at: { $date: '2025-01-01T00:00:00.000Z' } });
    assert.deepEqual(d, { set: { at: { $date: '2025-01-01T00:00:00.000Z' } }, unset: [] });
  });
});

describe('mongo errors and console text', () => {
  test('driver failures are said in words', () => {
    assert.ok(classifyError({ code: 18, message: 'Authentication failed.' }, 'h:1', 1000).auth);
    assert.match(classifyError({ message: 'connect ECONNREFUSED 127.0.0.1:1' }, '127.0.0.1:1', 1000).message, /refused the connection/);
    assert.match(classifyError({ name: 'MongoServerSelectionError', message: 'Server selection timed out after 5000 ms' }, 'h:1', 5000).message, /No answer from h:1 in 5 s/);
    assert.match(classifyError({ message: 'getaddrinfo ENOTFOUND nope' }, 'nope', 1000).message, /was not found/);
    assert.ok(classifyError({ message: 'self-signed certificate' }, 'h', 1000).certificate);
    assert.match(classifyError({ code: 50, codeName: 'MaxTimeMSExpired', message: 'x' }, '', 0).message, /time limit/);
    const plain = new Error('E11000 duplicate key');
    assert.equal(classifyError(plain, '', 0), plain);
  });
  test('replies as the console shows them', () => {
    assert.equal(showResult({ kind: 'docs', docs: [], more: false }), '(no documents)');
    assert.equal(showResult({ kind: 'names', names: ['a', 'b'] }), 'a\nb');
    assert.equal(showResult({ kind: 'value', value: 3 }), '3');
    assert.equal(showResult({ kind: 'value', value: 'text' }), 'text');
    assert.match(showResult({ kind: 'docs', docs: [{ a: 1 }], more: true }), /\[\n {2}\{\n {4}a: 1\n {2}\}\n\]\n… more documents/);
    assert.equal(validDatabaseName('shop'), undefined);
    assert.match(validDatabaseName('a.b') ?? '', /database name/);
    assert.match(validDatabaseName('') ?? '', /needs a name/);
  });
});
