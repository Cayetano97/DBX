import assert from 'node:assert/strict';
import { test } from 'node:test';
import { canBeIdentity, canonicalType, isSerialType, lengthensInPlace, parseType, typeChange } from '../src/ddl/types.ts';

test('a type is read the way the server writes it, whatever it was typed as', () => {
  assert.deepEqual(parseType('pg', 'Character Varying(10)[]'), { base: 'character varying', args: ['10'], suffix: '[]' });
  assert.deepEqual(parseType('pg', 'timestamp(3)  with time zone'), { base: 'timestamp with time zone', args: ['3'], suffix: '' });
  assert.equal(canonicalType('pg', 'int4'), 'integer');
  assert.equal(canonicalType('pg', 'VARCHAR(20)'), 'character varying(20)');
  assert.equal(canonicalType('pg', 'timestamptz'), 'timestamp with time zone');
  assert.equal(canonicalType('pg', 'char'), 'character(1)');
  assert.equal(canonicalType('pg', 'numeric( 10 , 2 )'), 'numeric(10,2)');
  assert.equal(canonicalType('pg', 'int[]'), 'integer[]');
  assert.equal(canonicalType('mssql', 'Integer'), 'int');
  assert.equal(canonicalType('mssql', 'nvarchar'), 'nvarchar(1)');
  assert.equal(canonicalType('mssql', 'datetime2'), 'datetime2(7)');
  assert.equal(canonicalType('mssql', 'timestamp'), 'rowversion');
  assert.equal(canonicalType('mssql', 'decimal'), 'decimal(18,0)');
  assert.equal(canonicalType('mssql', 'NVARCHAR(MAX)'), 'nvarchar(max)');
});

test('changing a type: what keeps every value, and what may not', () => {
  const pg = (from: string, to: string) => typeChange('pg', from, to);
  assert.equal(pg('integer', 'int4'), 'same');
  assert.equal(pg('smallint', 'integer'), 'widening');
  assert.equal(pg('integer', 'bigint'), 'widening');
  assert.equal(pg('bigint', 'integer'), 'other');
  assert.equal(pg('character varying(10)', 'character varying(20)'), 'widening');
  assert.equal(pg('character varying(20)', 'character varying(10)'), 'other');
  assert.equal(pg('character varying(20)', 'text'), 'widening');
  assert.equal(pg('character varying', 'character varying(10)'), 'other', 'no limit to a limit');
  assert.equal(pg('character varying(10)', 'character varying'), 'widening');
  assert.equal(pg('text', 'character varying(10)'), 'other');
  assert.equal(pg('character(5)', 'character varying(10)'), 'widening');
  assert.equal(pg('character varying(5)', 'character(10)'), 'other');
  assert.equal(pg('numeric(10,2)', 'numeric(12,2)'), 'widening');
  assert.equal(pg('numeric(10,2)', 'numeric(10,4)'), 'other', 'fewer digits before the point');
  assert.equal(pg('numeric(10,2)', 'numeric(12,4)'), 'widening');
  assert.equal(pg('numeric(10,2)', 'numeric'), 'widening');
  assert.equal(pg('numeric', 'numeric(10,2)'), 'other');
  assert.equal(pg('integer', 'text'), 'other');
  assert.equal(pg('integer', 'integer[]'), 'other');
  assert.equal(pg('real', 'double precision'), 'widening');
  assert.equal(pg('double precision', 'real'), 'other');
  assert.equal(pg('date', 'timestamp with time zone'), 'widening');
  assert.equal(pg('timestamp(3) without time zone', 'timestamp(6) without time zone'), 'widening');
  const ms = (from: string, to: string) => typeChange('mssql', from, to);
  assert.equal(ms('int', 'integer'), 'same');
  assert.equal(ms('tinyint', 'bigint'), 'widening');
  assert.equal(ms('varchar(10)', 'varchar(max)'), 'widening');
  assert.equal(ms('varchar(10)', 'nvarchar(10)'), 'widening');
  assert.equal(ms('nvarchar(10)', 'varchar(10)'), 'other');
  assert.equal(ms('char(10)', 'varchar(10)'), 'widening');
  assert.equal(ms('varchar(10)', 'char(10)'), 'other');
  assert.equal(ms('nvarchar(max)', 'nvarchar(100)'), 'other');
  assert.equal(ms('decimal(10,2)', 'decimal(12,2)'), 'widening');
  assert.equal(ms('datetime2(3)', 'datetime2(7)'), 'widening');
  assert.equal(ms('datetime', 'datetime2(3)'), 'widening');
  assert.equal(ms('varbinary(10)', 'varbinary(max)'), 'widening');
  assert.equal(ms('real', 'float'), 'widening');
});

test('SQL Server lengthens a variable-length column in place, and nothing else', () => {
  assert.equal(lengthensInPlace('varchar(10)', 'varchar(20)'), true);
  assert.equal(lengthensInPlace('nvarchar(10)', 'nvarchar(max)'), false, '(max) is another kind of column');
  assert.equal(lengthensInPlace('nvarchar(max)', 'nvarchar(10)'), false);
  assert.equal(lengthensInPlace('nvarchar(max)', 'nvarchar(max)'), true);
  assert.equal(lengthensInPlace('varbinary(10)', 'varbinary(10)'), true);
  assert.equal(lengthensInPlace('nvarchar(20)', 'nvarchar(10)'), false);
  assert.equal(lengthensInPlace('varchar(10)', 'nvarchar(20)'), false);
  assert.equal(lengthensInPlace('char(10)', 'char(20)'), false);
  assert.equal(lengthensInPlace('int', 'bigint'), false);
});

test('serial types and identity types', () => {
  assert.equal(isSerialType('serial'), true);
  assert.equal(isSerialType(' BigSerial '), true);
  assert.equal(isSerialType('integer'), false);
  assert.equal(canBeIdentity('pg', 'bigint'), true);
  assert.equal(canBeIdentity('pg', 'numeric(10,0)'), false);
  assert.equal(canBeIdentity('pg', 'text'), false);
  assert.equal(canBeIdentity('mssql', 'decimal(10,0)'), true);
  assert.equal(canBeIdentity('mssql', 'decimal(10,2)'), false);
  assert.equal(canBeIdentity('mssql', 'tinyint'), true);
});
