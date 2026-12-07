import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ChangeSet, DEFAULT_VALUE, NULL_VALUE, textValue } from '../src/table/changes.ts';
import { emptyMeansNull, textLimit, validateChanges, validateValue, type ColumnRules } from '../src/table/validate.ts';
import type { TypeKind } from '../src/worker/protocol.ts';

const column = (kind: TypeKind, type: string, over: Partial<ColumnRules> = {}): ColumnRules => ({
  name: 'c', type, kind, nullable: true, insertable: true, updatable: true, hasDefault: false, isKey: false, ...over,
});
const check = (engine: 'pg' | 'mssql', c: ColumnRules, text: string) => validateValue(engine, c, textValue(text));

test('whole-number columns take whole numbers; other numbers take any number', () => {
  const int = column('number', 'integer');
  for (const ok of ['0', '42', '-7', '+3', ' 12 ']) assert.equal(check('pg', int, ok), undefined, ok);
  for (const bad of ['', '1.5', '1e3', 'abc', '12a']) assert.match(check('pg', int, bad)!, /whole number/, bad);
  const numeric = column('number', 'numeric(10,2)');
  for (const ok of ['1', '1.5', '-0.25', '.5', '5.', '1e3', '2.5E-3']) assert.equal(check('pg', numeric, ok), undefined, ok);
  for (const bad of ['', '1,5', 'x', '1.2.3']) assert.match(check('pg', numeric, bad)!, /takes a number/, bad);
  assert.equal(check('mssql', column('number', 'tinyint'), '255'), undefined);
  assert.match(check('mssql', column('number', 'bigint'), '1.5')!, /whole number/);
});

test('PostgreSQL floats and numerics accept NaN and infinity; SQL Server does not', () => {
  assert.equal(check('pg', column('number', 'double precision'), 'NaN'), undefined);
  assert.equal(check('pg', column('number', 'real'), '-Infinity'), undefined);
  assert.match(check('pg', column('number', 'integer'), 'NaN')!, /whole number/);
  assert.match(check('mssql', column('number', 'float'), 'NaN')!, /takes a number/);
});

test('money is left to the server in PostgreSQL (its format follows the locale)', () => {
  assert.equal(check('pg', column('number', 'money'), '$1,234.50'), undefined);
  assert.match(check('mssql', column('number', 'money'), '$1,234.50')!, /takes a number/);
});

test('booleans differ by engine', () => {
  const flag = column('boolean', 'boolean');
  for (const ok of ['true', 'FALSE', 't', 'f', 'yes', 'No', 'on', 'off', '1', '0']) assert.equal(check('pg', flag, ok), undefined, ok);
  assert.match(check('pg', flag, 'maybe')!, /true or false/);
  const bit = column('boolean', 'bit');
  for (const ok of ['true', 'false', '1', '0']) assert.equal(check('mssql', bit, ok), undefined, ok);
  assert.match(check('mssql', bit, 'yes')!, /true or false/);
});

test('uuid, json and binary', () => {
  const uuid = column('uuid', 'uuid');
  assert.equal(check('pg', uuid, 'a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11'), undefined);
  assert.equal(check('pg', uuid, 'a0eebc999c0b4ef8bb6d6bb9bd380a11'), undefined, 'PostgreSQL takes it without hyphens');
  assert.match(check('mssql', column('uuid', 'uniqueidentifier'), 'a0eebc999c0b4ef8bb6d6bb9bd380a11')!, /UUID/);
  assert.match(check('pg', uuid, 'not-a-uuid')!, /UUID/);
  const json = column('json', 'jsonb');
  assert.equal(check('pg', json, '{"a": [1, 2]}'), undefined);
  assert.match(check('pg', json, '{oops')!, /valid JSON/);
  assert.equal(check('pg', column('binary', 'bytea'), '\\xDEADBEEF'), undefined);
  assert.match(check('pg', column('binary', 'bytea'), 'DEADBEEF')!, /hexadecimal/);
  assert.equal(check('mssql', column('binary', 'varbinary(max)'), '0xCAFE'), undefined);
  assert.match(check('mssql', column('binary', 'varbinary(max)'), '\\xCAFE')!, /hexadecimal/);
});

test('bounded text types hold only so many characters; dates are the database\'s business', () => {
  assert.equal(textLimit('character varying(20)'), 20);
  assert.equal(textLimit('nvarchar(50)'), 50);
  assert.equal(textLimit('char(5)'), 5);
  assert.equal(textLimit('text'), undefined);
  assert.equal(textLimit('nvarchar(max)'), undefined);
  assert.match(check('pg', column('text', 'character varying(3)'), 'abcd')!, /at most 3 characters/);
  assert.equal(check('pg', column('text', 'character varying(3)'), 'abc'), undefined);
  assert.equal(check('pg', column('datetime', 'timestamp without time zone'), 'whenever'), undefined);
});

test('NULL needs a nullable column and DEFAULT needs a default', () => {
  const required = column('text', 'text', { nullable: false });
  assert.match(validateValue('pg', required, NULL_VALUE)!, /cannot be NULL/);
  assert.equal(validateValue('pg', column('text', 'text'), NULL_VALUE), undefined);
  assert.match(validateValue('pg', column('text', 'text'), DEFAULT_VALUE)!, /no default/);
  assert.equal(validateValue('pg', column('text', 'text', { hasDefault: true }), DEFAULT_VALUE), undefined);
});

test('only text cells can be an empty string; for the rest an empty cell is NULL', () => {
  assert.equal(emptyMeansNull('text'), false);
  for (const kind of ['number', 'boolean', 'datetime', 'json', 'uuid', 'binary'] as const) assert.equal(emptyMeansNull(kind), true, kind);
});

test('saving checks every pending row and says which one is wrong', () => {
  const columns: ColumnRules[] = [
    { name: 'id', type: 'integer', kind: 'number', nullable: false, insertable: false, updatable: false, hasDefault: true, isKey: true },
    { name: 'name', type: 'character varying(5)', kind: 'text', nullable: false, insertable: true, updatable: true, hasDefault: false, isKey: false },
    { name: 'qty', type: 'integer', kind: 'number', nullable: true, insertable: true, updatable: true, hasDefault: false, isKey: false },
  ];
  const set = new ChangeSet();
  set.set(set.planEdit(['1'], 'qty', '1', textValue('many'))!.after);
  set.set(set.planEdit(['2'], 'id', '2', textValue('9'))!.after);
  set.set(set.planEdit(['3'], 'name', 'ok', textValue('fine'))!.after);
  set.set(set.planAdd().after);
  set.set(set.planEditNew(1, 'qty', textValue('2'))!.after); // the name is missing
  set.set(set.planAdd().after);
  set.set(set.planEditNew(2, 'name', textValue('toolong'))!.after);
  set.set(set.planDelete([['4']])!.after);
  const problems = validateChanges('pg', columns, set).map((p) => `${p.ref.kind}:${p.ref.id} ${p.message}`);
  assert.deepEqual(problems, [
    'update:["1"] "qty" takes a whole number.',
    'update:["2"] "id" cannot be changed.',
    'insert:1 "name" needs a value.',
    'insert:2 "name" holds at most 5 characters.',
  ]);
});
