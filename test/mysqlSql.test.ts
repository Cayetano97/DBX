import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { mysqlDefault } from '../src/worker/mysqlDdl.ts';
import { castValue } from '../src/worker/mysqlConnection.ts';
import { outcomeText, syntaxPosition, toMysqlQueryError } from '../src/worker/mysqlQuery.ts';
import {
  bitWidth,
  bytesText,
  cachesStatistics,
  chooseKey,
  hasChecks,
  hasWindowFunctions,
  mysqlBooleanValue,
  mysqlCompareExpr,
  mysqlFieldColumn,
  mysqlInt,
  mysqlKeyEquals,
  mysqlKeyExpr,
  mysqlKeyPredicate,
  mysqlKind,
  mysqlPositionable,
  mysqlSelectExpr,
  mysqlValueExpr,
  mysqlWritable,
  parseVersion,
  versionLabel,
  type MysqlColumn,
} from '../src/worker/mysqlSql.ts';

const col = (name: string, typeName: string, type = typeName, maxLength: number | null = null): MysqlColumn => ({ name, typeName, type, maxLength, nullable: true, isKey: false, kind: mysqlKind(typeName, type) });

describe('versions', () => {
  test('MySQL and MariaDB are told apart and what they can do is known', () => {
    assert.deepEqual(parseVersion('8.4.13'), { mariadb: false, major: 8, minor: 4, patch: 13 });
    assert.deepEqual(parseVersion('11.4.5-MariaDB-ubu2404'), { mariadb: true, major: 11, minor: 4, patch: 5 });
    assert.equal(versionLabel('8.4.13'), '8.4.13 (MySQL)');
    assert.equal(versionLabel('11.4.5-MariaDB-ubu2404'), '11.4.5-MariaDB');
    assert.deepEqual([hasWindowFunctions(parseVersion('5.7.44')), hasWindowFunctions(parseVersion('8.0.0')), hasWindowFunctions(parseVersion('10.1.48-MariaDB')), hasWindowFunctions(parseVersion('10.2.0-MariaDB'))], [false, true, false, true]);
    assert.deepEqual([hasChecks(parseVersion('8.0.15')), hasChecks(parseVersion('8.0.16')), hasChecks(parseVersion('10.2.1-MariaDB'))], [false, true, true]);
    assert.deepEqual([cachesStatistics(parseVersion('8.4.0')), cachesStatistics(parseVersion('11.4.0-MariaDB'))], [true, false]);
  });
});

describe('type kinds', () => {
  test('tinyint(1) and bit(1) are booleans, the rest of the numbers are numbers', () => {
    assert.deepEqual(
      [
        ['tinyint', 'tinyint(1)'],
        ['tinyint', 'tinyint(4)'],
        ['tinyint', 'tinyint(1) unsigned'],
        ['bit', 'bit(1)'],
        ['bit', 'bit(12)'],
        ['bigint', 'bigint unsigned'],
        ['decimal', 'decimal(10,2)'],
        ['year', 'year'],
        ['datetime', 'datetime(6)'],
        ['time', 'time'],
        ['varbinary', 'varbinary(20)'],
        ['json', 'json'],
        ['uuid', 'uuid'],
        ['enum', "enum('a')"],
        ['point', 'point'],
        ['longtext', 'longtext'],
      ].map(([name, type]) => mysqlKind(name, type)),
      ['boolean', 'number', 'boolean', 'boolean', 'binary', 'number', 'number', 'number', 'datetime', 'datetime', 'binary', 'json', 'uuid', 'text', 'text', 'text'],
    );
    assert.equal(bitWidth('bit(12)'), 12);
  });
});

describe('select list', () => {
  const cap = 100;
  test('numbers and dates are as the server writes them; cut only what can be long', () => {
    assert.equal(mysqlSelectExpr(col('n', 'int'), cap), '`n`');
    assert.equal(mysqlSelectExpr(col('d', 'datetime', 'datetime(6)'), cap), '`d`');
    assert.equal(mysqlSelectExpr(col('v', 'varchar', 'varchar(40)', 40), cap), '`v`');
    assert.equal(mysqlSelectExpr(col('v', 'varchar', 'varchar(400)', 400), cap), 'LEFT(`v`, 101) AS `v`');
    assert.equal(mysqlSelectExpr(col('t', 'text', 'text', 65535), cap), 'LEFT(`t`, 101) AS `t`');
    assert.equal(mysqlSelectExpr(col('t', 'tinytext', 'tinytext', 255), 1000), '`t`');
    assert.equal(mysqlSelectExpr(col('j', 'json'), cap), 'LEFT(CAST(`j` AS CHAR), 101) AS `j`');
    assert.equal(mysqlSelectExpr(col('g', 'point'), cap), 'LEFT(ST_AsText(`g`), 101) AS `g`');
    assert.equal(mysqlSelectExpr(col('e', 'enum', "enum('a','b')", 1), cap), '`e`');
  });
  test('bits: a flag is a number, a wider bit string is hex of whole bytes', () => {
    assert.equal(mysqlValueExpr(col('b', 'bit', 'bit(1)'), cap), 'CAST(`b` AS UNSIGNED)');
    assert.equal(mysqlValueExpr(col('b', 'bit', 'bit(12)'), cap), "CONCAT('0x', LPAD(HEX(`b`), 4, '0'))");
  });
  test('binary: hex in upper case; what fits is shown whole and what does not is cut one byte past the cap', () => {
    assert.equal(mysqlValueExpr(col('b', 'binary', 'binary(4)', 4), cap), "CONCAT('0x', HEX(`b`))");
    // 0x and 98 digits fit in 100 characters: 49 bytes, and the 50th tells it was cut
    assert.equal(mysqlValueExpr(col('b', 'blob', 'blob', 65535), cap), "CONCAT('0x', HEX(SUBSTRING(`b`, 1, 50)))");
    assert.equal(mysqlValueExpr(col('b', 'varbinary', 'varbinary(49)', 49), cap), "CONCAT('0x', HEX(`b`))");
    assert.equal(mysqlValueExpr(col('b', 'varbinary', 'varbinary(50)', 50), cap), "CONCAT('0x', HEX(SUBSTRING(`b`, 1, 50)))");
  });
  test('the original of an edited cell is compared byte for byte, as it was read', () => {
    assert.equal(mysqlCompareExpr(col('n', 'int'), cap), 'CAST(`n` AS BINARY)');
    assert.equal(mysqlCompareExpr(col('v', 'varchar', 'varchar(400)', 400), cap), 'CAST(LEFT(`v`, 101) AS BINARY)');
  });
  test('names with backticks are quoted', () => {
    assert.equal(mysqlSelectExpr(col('a`b', 'int'), cap), '`a``b`');
  });
});

describe('keys', () => {
  const tenant = col('tenant', 'int');
  const region = col('region', 'varchar', 'varchar(2)', 2);
  const seq = col('seq', 'int');
  test('the expanded form, with numbers written in and the rest as parameters in the order they are written', () => {
    const p = mysqlKeyPredicate([tenant, region, seq], ['5', 'eu', '100']);
    assert.equal(p.sql, '(`tenant` > 5) OR (`tenant` = 5 AND `region` > ?) OR (`tenant` = 5 AND `region` = ? AND `seq` >= 100)');
    assert.deepEqual(p.params, ['eu', 'eu']);
    assert.deepEqual(mysqlKeyPredicate([tenant], ['7']), { sql: '(`tenant` >= 7)', params: [] });
  });
  test('a number past 2^53 is written exactly, text that looks like one is a parameter', () => {
    assert.equal(mysqlKeyEquals([col('id', 'bigint', 'bigint unsigned')], ['18446744073709551615']).sql, '`id` = 18446744073709551615');
    const odd = mysqlKeyEquals([col('id', 'bigint')], ['1; DROP TABLE x']);
    assert.deepEqual(odd, { sql: '`id` = ?', params: ['1; DROP TABLE x'] });
    assert.deepEqual(mysqlKeyEquals([col('c', 'varchar', 'varchar(5)', 5)], ["it's"]), { sql: '`c` = ?', params: ["it's"] });
  });
  test('binary keys go through hex both ways', () => {
    const id = col('id', 'binary', 'binary(16)', 16);
    assert.equal(mysqlKeyExpr(id, 's.'), "CONCAT('0x', HEX(s.`id`))");
    assert.deepEqual(mysqlKeyEquals([id], ['0xABCD']), { sql: '`id` = UNHEX(SUBSTRING(?, 3))', params: ['0xABCD'] });
  });
  test('what cannot be a key for positioning', () => {
    assert.equal(mysqlPositionable([tenant, region, col('t', 'datetime', 'datetime(3)'), col('d', 'decimal', 'decimal(10,2)'), col('b', 'binary', 'binary(4)', 4)]), true);
    for (const type of ['float', 'double', 'bit', 'enum', 'set', 'json', 'text', 'longblob', 'point']) assert.equal(mysqlPositionable([col('x', type)]), false, type);
  });
  test('the key is the primary key, or the smallest unique index without NULLs, prefixes or expressions', () => {
    assert.deepEqual(chooseKey([['PRIMARY', 'a', null, 'NO'], ['PRIMARY', 'b', null, 'NO'], ['u', 'c', null, 'NO']]), { primary: true, columns: ['a', 'b'] });
    assert.deepEqual(chooseKey([['u2', 'x', null, 'NO'], ['u2', 'y', null, 'NO'], ['u1', 'c', null, 'NO']]), { primary: false, columns: ['c'] });
    assert.deepEqual(chooseKey([['u1', 'c', null, 'YES'], ['u2', 'd', '10', 'NO'], ['u3', null, null, null], ['u4', 'e', null, 'NO']]), { primary: false, columns: ['e'] });
    assert.equal(chooseKey([['u1', 'c', null, 'YES']]), undefined);
    assert.equal(chooseKey([]), undefined);
  });
  test('a count and a position are whole numbers', () => {
    assert.equal(mysqlInt(10_000), '10000');
    for (const bad of [-1, 1.5, NaN, Infinity]) assert.throws(() => mysqlInt(bad));
  });
});

describe('writes', () => {
  test('what a boolean is written as', () => {
    assert.deepEqual(['true', 'TRUE', ' t ', 'false', 'f', '1', '0', '5', 'maybe'].map(mysqlBooleanValue), ['1', '1', '1', '0', '0', '1', '0', '5', 'maybe']);
  });
  test('spatial columns cannot be written back', () => {
    assert.equal(mysqlWritable(col('g', 'point')), false);
    assert.equal(mysqlWritable(col('j', 'json')), true);
  });
});

describe('defaults', () => {
  const mysql8 = parseVersion('8.4.0');
  const maria = parseVersion('11.4.0-MariaDB');
  const d = (flavor: typeof mysql8, typeName: string, value: string | null, extra = '', nullable = true) => mysqlDefault(flavor, { typeName, nullable, value, extra });
  test('MySQL gives the value, quoted here; an expression is in parentheses unless it is the time', () => {
    assert.equal(d(mysql8, 'varchar', 'unnamed'), "'unnamed'");
    assert.equal(d(mysql8, 'varchar', "it's \\"), "'it''s \\\\'");
    assert.equal(d(mysql8, 'int', '5'), '5');
    assert.equal(d(mysql8, 'decimal', '0.00'), '0.00');
    assert.equal(d(mysql8, 'datetime', '2000-01-01 00:00:00'), "'2000-01-01 00:00:00'");
    assert.equal(d(mysql8, 'timestamp', 'CURRENT_TIMESTAMP(3)', 'DEFAULT_GENERATED'), 'CURRENT_TIMESTAMP(3)');
    assert.equal(d(mysql8, 'char', 'uuid()', 'DEFAULT_GENERATED'), '(uuid())');
    assert.equal(d(mysql8, 'int', null), undefined);
  });
  test('MariaDB gives SQL text, with NULL for no default', () => {
    assert.equal(d(maria, 'varchar', "'unnamed'"), "'unnamed'");
    assert.equal(d(maria, 'int', 'NULL'), undefined);
    assert.equal(d(maria, 'timestamp', 'current_timestamp(3)', 'on update current_timestamp(3)'), 'current_timestamp(3) ON UPDATE current_timestamp(3)');
  });
  test('a generated column has none', () => {
    assert.equal(d(mysql8, 'int', null, 'STORED GENERATED'), undefined);
    assert.equal(d(maria, 'int', 'NULL', 'VIRTUAL GENERATED'), undefined);
  });
  test('an ON UPDATE goes with the default', () => {
    assert.equal(d(mysql8, 'timestamp', 'CURRENT_TIMESTAMP(3)', 'DEFAULT_GENERATED on update CURRENT_TIMESTAMP(3)'), 'CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3)');
  });
});

describe('result sets', () => {
  const field = (columnType: number, over: Partial<{ flags: number; characterSet: number; columnLength: number; decimals: number }> = {}) =>
    mysqlFieldColumn({ name: 'c', columnType, flags: 0, characterSet: 45, columnLength: 11, decimals: 0, ...over });
  test('types as the definition would write them, and their kinds', () => {
    assert.deepEqual([field(1, { characterSet: 63, columnLength: 1 }).type, field(1, { characterSet: 63, columnLength: 4 }).type, field(1, { characterSet: 63, flags: 32, columnLength: 3 }).type], ['tinyint(1)', 'tinyint', 'tinyint unsigned']);
    assert.equal(field(1, { columnLength: 1 }).kind, 'boolean');
    assert.deepEqual([field(246, { characterSet: 63, columnLength: 12, decimals: 2 }).type, field(246, { characterSet: 63, columnLength: 32, decimals: 10 }).type, field(246, { characterSet: 63, flags: 32, columnLength: 11, decimals: 2 }).type], ['decimal(10,2)', 'decimal(30,10)', 'decimal(10,2) unsigned']);
    assert.deepEqual([field(12, { decimals: 6 }).type, field(12).type, field(7, { decimals: 3 }).type, field(11, { decimals: 6 }).type, field(10).type], ['datetime(6)', 'datetime', 'timestamp(3)', 'time(6)', 'date']);
    assert.deepEqual([field(252, { columnLength: 65535 * 4 }).type, field(252, { characterSet: 63, columnLength: 65535 }).type, field(252, { columnLength: 4_294_967_295 }).type, field(250, { columnLength: 16_777_215 * 4 }).type], ['text', 'blob', 'longtext', 'mediumtext']);
    assert.deepEqual([field(253).type, field(253, { characterSet: 63 }).type, field(254).type, field(254, { characterSet: 63 }).type, field(254, { flags: 256 }).type, field(254, { flags: 2048 }).type], ['varchar', 'varbinary', 'char', 'binary', 'enum', 'set']);
    assert.deepEqual([field(16, { columnLength: 1 }).kind, field(16, { columnLength: 12 }).kind, field(245).kind, field(255).type, field(13).type], ['boolean', 'binary', 'json', 'geometry', 'year']);
    assert.deepEqual([field(3, { flags: 32 }).type, field(8).type, field(4).type, field(5).type], ['int unsigned', 'bigint', 'float', 'double']);
  });
  test('values the driver reads: the server\'s own text, bytes as hex, a flag as a digit', () => {
    const f = (type: string, value: unknown, length = 0) => castValue({ type, length, string: () => (value as string | null), buffer: () => value as Buffer | null }, () => value);
    assert.equal(f('NEWDECIMAL', '1.50'), '1.50');
    assert.equal(f('DOUBLE', '1.7976931348623157e308'), '1.7976931348623157e308');
    assert.equal(f('LONGLONG', '18446744073709551615'), '18446744073709551615');
    assert.equal(f('DATETIME', '0000-00-00 00:00:00'), '0000-00-00 00:00:00');
    assert.equal(f('BLOB', Buffer.from([0xde, 0xad])), '0xDEAD');
    assert.equal(f('BLOB', 'text'), 'text');
    assert.equal(f('BIT', Buffer.from([1]), 1), '1');
    assert.equal(f('BIT', Buffer.from([0x0a, 0xaa]), 12), '0x0AAA');
    assert.equal(f('GEOMETRY', Buffer.from([0, 0, 0, 0, 1])), '0x0000000001');
    assert.equal(f('VAR_STRING', null), null);
    assert.equal(bytesText(Buffer.alloc(0), false), '0x');
  });
});

describe('query errors and messages', () => {
  test('a syntax error says where, when the server quoted the end of the statement', () => {
    const message = "You have an error in your SQL syntax; check the manual that corresponds to your MySQL server version for the right syntax to use near 'from' at line 1";
    assert.deepEqual(syntaxPosition(message, 'select * from from'), { line: 1, position: 15 });
    assert.deepEqual(syntaxPosition(message, 'select * from from;'), { line: 1, position: 15 });
    assert.deepEqual(syntaxPosition("... near 'selec 2' at line 1", 'selec 2'), { line: 1, position: 1 });
    assert.deepEqual(syntaxPosition("... near '' at line 1", 'select'), { line: 1, position: undefined });
    assert.equal(syntaxPosition('Unknown column', 'select 1'), undefined);
  });
  test('the error keeps its code, number and state', () => {
    const err = Object.assign(new Error("Table 'x.y' doesn't exist"), { code: 'ER_NO_SUCH_TABLE', errno: 1146, sqlState: '42S02' });
    assert.deepEqual(toMysqlQueryError(err, 'select 1'), { message: "Table 'x.y' doesn't exist", code: 'ER_NO_SUCH_TABLE', detail: 'Error 1146, SQLSTATE 42S02', position: undefined, line: undefined });
  });
  test('what the server says about a statement that returns no rows', () => {
    assert.equal(outcomeText({ affectedRows: 1, info: '', warningStatus: 0 }), 'Query OK, 1 row affected');
    assert.equal(outcomeText({ affectedRows: 2, info: 'Rows matched: 2  Changed: 2  Warnings: 0', warningStatus: 0 }), 'Query OK, 2 rows affected\nRows matched: 2  Changed: 2  Warnings: 0');
  });
});
