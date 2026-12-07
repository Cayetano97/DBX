import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mssqlColumn, mssqlFormatter, mssqlTypeName, pgColumns, unknownPgTypes, type TediousColumn } from '../src/worker/queryTypes.ts';

const col = (typeName: string, extra: Partial<TediousColumn> = {}): TediousColumn => ({ colName: 'c', type: { name: typeName }, ...extra });

test('PostgreSQL columns: well-known types by OID, sizes from the modifier', () => {
  const columns = pgColumns([
    { name: 'id', dataTypeID: 23, dataTypeModifier: -1 },
    { name: 'name', dataTypeID: 1043, dataTypeModifier: 24 },
    { name: 'price', dataTypeID: 1700, dataTypeModifier: ((10 << 16) | 2) + 4 },
    { name: 'flag', dataTypeID: 16, dataTypeModifier: -1 },
    { name: 'doc', dataTypeID: 3802, dataTypeModifier: -1 },
    { name: 'at', dataTypeID: 1184, dataTypeModifier: -1 },
    { name: 'u', dataTypeID: 2950, dataTypeModifier: -1 },
    { name: 'b', dataTypeID: 17, dataTypeModifier: -1 },
    { name: 'plain', dataTypeID: 25, dataTypeModifier: -1 },
  ]);
  assert.deepEqual(
    columns.map((c) => [c.type, c.kind]),
    [['integer', 'number'], ['character varying(20)', 'text'], ['numeric(10,2)', 'number'], ['boolean', 'boolean'], ['jsonb', 'json'], ['timestamp with time zone', 'datetime'], ['uuid', 'uuid'], ['bytea', 'binary'], ['text', 'text']],
  );
  assert.ok(columns.every((c) => c.nullable && !c.isKey));
});

test('PostgreSQL columns: types the table does not know are asked for once, then named', () => {
  const fields = [
    { name: 'a', dataTypeID: 23, dataTypeModifier: -1 },
    { name: 'b', dataTypeID: 1007, dataTypeModifier: -1 },
    { name: 'c', dataTypeID: 99999, dataTypeModifier: -1 },
    { name: 'd', dataTypeID: 1007, dataTypeModifier: -1 },
  ];
  assert.deepEqual(unknownPgTypes(fields, new Map()).sort(), [1007, 99999]);
  assert.deepEqual(unknownPgTypes(fields, new Map([[1007, 'integer[]']])), [99999]);
  const named = pgColumns(fields, new Map([[1007, 'integer[]'], [99999, 'mood']]));
  assert.deepEqual(named.map((c) => [c.type, c.kind]), [['integer', 'number'], ['integer[]', 'text'], ['mood', 'text'], ['integer[]', 'text']]);
  assert.equal(pgColumns([fields[2]])[0].type, 'unknown');
});

test('SQL Server: the nullable flavours tedious names IntN, FloatN... become the types they stand for', () => {
  assert.deepEqual([1, 2, 4, 8].map((n) => mssqlTypeName(col('IntN', { dataLength: n }))), ['tinyint', 'smallint', 'int', 'bigint']);
  assert.equal(mssqlTypeName(col('FloatN', { dataLength: 4 })), 'real');
  assert.equal(mssqlTypeName(col('FloatN', { dataLength: 8 })), 'float');
  assert.equal(mssqlTypeName(col('MoneyN', { dataLength: 4 })), 'smallmoney');
  assert.equal(mssqlTypeName(col('DateTimeN', { dataLength: 4 })), 'smalldatetime');
  assert.equal(mssqlTypeName(col('DateTimeN', { dataLength: 8 })), 'datetime');
  assert.equal(mssqlTypeName(col('BitN')), 'bit');
  assert.equal(mssqlTypeName(col('DecimalN')), 'decimal');
  assert.equal(mssqlTypeName(col('NVarChar')), 'nvarchar');
  assert.equal(mssqlTypeName(col('UniqueIdentifier')), 'uniqueidentifier');
});

test('SQL Server columns: display type with its size, kind and nullability', () => {
  assert.deepEqual(mssqlColumn({ colName: 'a', type: { name: 'NVarChar' }, dataLength: 100, flags: 1 }), { name: 'a', type: 'nvarchar(50)', nullable: true, isKey: false, kind: 'text' });
  assert.equal(mssqlColumn({ colName: 'a', type: { name: 'NVarChar' }, dataLength: 0xffff }).type, 'nvarchar(max)');
  assert.equal(mssqlColumn({ colName: 'a', type: { name: 'DecimalN' }, precision: 10, scale: 2, dataLength: 5 }).type, 'decimal(10,2)');
  assert.equal(mssqlColumn({ colName: 'a', type: { name: 'DateTime2' }, scale: 7 }).type, 'datetime2(7)');
  assert.equal(mssqlColumn({ colName: 'a', type: { name: 'IntN' }, dataLength: 4, flags: 0 }).nullable, false);
  assert.equal(mssqlColumn({ colName: 'a', type: { name: 'IntN' }, dataLength: 4, flags: 0 }).kind, 'number');
  assert.equal(mssqlColumn({ colName: 'a', type: { name: 'Bit' } }).kind, 'boolean');
  assert.equal(mssqlColumn({ colName: 'a', type: { name: 'UniqueIdentifier' } }).kind, 'uuid');
});

test('SQL Server values: numbers, bits and strings', () => {
  assert.equal(mssqlFormatter('int', 0)(42), '42');
  assert.equal(mssqlFormatter('bigint', 0)('9007199254740993'), '9007199254740993');
  assert.equal(mssqlFormatter('bit', 0)(true), 'true');
  assert.equal(mssqlFormatter('bit', 0)(false), 'false');
  assert.equal(mssqlFormatter('bit', 0)(null), null);
  assert.equal(mssqlFormatter('decimal', 2)(1.5), '1.50');
  assert.equal(mssqlFormatter('numeric', 4)(12), '12.0000');
  assert.equal(mssqlFormatter('money', 4)(1.5), '1.50');
  assert.equal(mssqlFormatter('money', 4)(1.2345), '1.2345');
  assert.equal(mssqlFormatter('money', 4)(-3), '-3.00');
  assert.equal(mssqlFormatter('float', 0)(0.1), '0.1');
  assert.equal(mssqlFormatter('real', 0)(Math.fround(3.14)), '3.14');
  assert.equal(mssqlFormatter('nvarchar', 0)('üñí'), 'üñí');
  assert.equal(mssqlFormatter('nvarchar', 0)(null), null);
  assert.equal(mssqlFormatter('uniqueidentifier', 0)('A0EEBC99-9C0B-4EF8-BB6D-6BB9BD380A11'), 'A0EEBC99-9C0B-4EF8-BB6D-6BB9BD380A11');
});

test('SQL Server values: dates and times read the wall clock out of the UTC fields', () => {
  const at = new Date(Date.UTC(2024, 1, 29, 13, 45, 9, 123));
  assert.equal(mssqlFormatter('date', 0)(at), '2024-02-29');
  assert.equal(mssqlFormatter('smalldatetime', 0)(at), '2024-02-29 13:45:09');
  assert.equal(mssqlFormatter('datetime', 3)(at), '2024-02-29 13:45:09.123');
  assert.equal(mssqlFormatter('datetime2', 0)(at), '2024-02-29 13:45:09');
  assert.equal(mssqlFormatter('datetime2', 3)(at), '2024-02-29 13:45:09.123');
  assert.equal(mssqlFormatter('time', 2)(new Date(Date.UTC(1970, 0, 1, 1, 2, 3, 450))), '01:02:03.45');
  assert.equal(mssqlFormatter('time', 0)(new Date(Date.UTC(1970, 0, 1, 23, 59, 59, 999))), '23:59:59');
  assert.equal(mssqlFormatter('datetimeoffset', 3)(at), '2024-02-29 13:45:09.123 +00:00');
  assert.equal(mssqlFormatter('date', 0)(null), null);
  const precise = Object.assign(new Date(Date.UTC(2024, 0, 1, 0, 0, 0, 123)), { nanosecondsDelta: 0.0000004 });
  assert.equal(mssqlFormatter('datetime2', 7)(precise), '2024-01-01 00:00:00.1230004');
  assert.equal(mssqlFormatter('datetime2', 5)(precise), '2024-01-01 00:00:00.12300');
});

test('SQL Server values: binary is upper-case hex, anything unexpected is still text', () => {
  assert.equal(mssqlFormatter('varbinary', 0)(Buffer.from([0xde, 0xad, 0xbe, 0xef])), '0xDEADBEEF');
  assert.equal(mssqlFormatter('varbinary', 0)(Buffer.alloc(0)), '0x');
  assert.equal(mssqlFormatter('sql_variant', 0)(5), '5');
  assert.equal(mssqlFormatter('xml', 0)('<a/>'), '<a/>');
  assert.equal(mssqlFormatter('decimal', 2)('1.5'), '1.5', 'a string from the driver is left alone');
});
