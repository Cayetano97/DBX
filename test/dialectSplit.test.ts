// The lexical forms and the script cutting of MySQL, SQLite and Oracle (PostgreSQL and SQL Server are in sqlSplit.test.ts).
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { changesSchema, splitScript, statementAt } from '../src/sql/split.ts';
import { tokenize } from '../src/sql/tokenize.ts';

const texts = (sql: string, dialect: Parameters<typeof splitScript>[1]) => splitScript(sql, dialect).map((u) => u.text);
const kinds = (sql: string, dialect: Parameters<typeof tokenize>[1]) => tokenize(sql, dialect).map((t) => `${t.kind}:${sql.slice(t.start, t.end)}`);

describe('MySQL tokens', () => {
  test('backticks quote names, double quotes make strings, # and -- (with a space) make comments', () => {
    assert.deepEqual(kinds('SELECT `a b`, "x" # note', 'mysql'), ['word:SELECT', 'quoted:`a b`', 'punct:,', 'string:"x"', 'comment:# note']);
    assert.deepEqual(kinds('SELECT 1--1', 'mysql'), ['word:SELECT', 'number:1', 'punct:-', 'punct:-', 'number:1']);
    assert.deepEqual(kinds('SELECT 1 -- hi', 'mysql'), ['word:SELECT', 'number:1', 'comment:-- hi']);
  });
  test('a backslash escapes a quote inside a string, and a doubled backtick is a backtick', () => {
    assert.deepEqual(kinds("SELECT 'it\\'s', `a``b`", 'mysql'), ['word:SELECT', "string:'it\\'s'", 'punct:,', 'quoted:`a``b`']);
  });
  test('block comments do not nest', () => {
    assert.deepEqual(kinds('/* a /* b */ x */', 'mysql'), ['comment:/* a /* b */', 'word:x', 'punct:*', 'punct:/']);
  });
});

describe('SQLite tokens', () => {
  test('double quotes, brackets and backticks are names', () => {
    assert.deepEqual(kinds('SELECT "a", [b], `c`', 'sqlite'), ['word:SELECT', 'quoted:"a"', 'punct:,', 'quoted:[b]', 'punct:,', 'quoted:`c`']);
  });
});

describe('Oracle tokens', () => {
  test('q-quoted strings run to their closing mark', () => {
    assert.deepEqual(kinds("SELECT q'[it's; ok]' FROM dual", 'oracle'), ['word:SELECT', "string:q'[it's; ok]'", 'word:FROM', 'word:dual']);
    assert.deepEqual(kinds("SELECT Q'!a'b!', 1", 'oracle'), ['word:SELECT', "string:Q'!a'b!'", 'punct:,', 'number:1']);
  });
  test('a word that starts with q is still a word', () => {
    assert.deepEqual(kinds('SELECT qty, q FROM t', 'oracle'), ['word:SELECT', 'word:qty', 'punct:,', 'word:q', 'word:FROM', 'word:t']);
  });
});

describe('splitting for SQLite', () => {
  test('cuts at semicolons and keeps a trigger body together', () => {
    const sql = 'CREATE TRIGGER t AFTER INSERT ON a BEGIN INSERT INTO b VALUES (1); UPDATE c SET x = 1; END; SELECT 1;';
    assert.deepEqual(texts(sql, 'sqlite'), ['CREATE TRIGGER t AFTER INSERT ON a BEGIN INSERT INTO b VALUES (1); UPDATE c SET x = 1; END', 'SELECT 1']);
  });
  test('BEGIN and BEGIN IMMEDIATE start transactions, they do not open a block', () => {
    assert.deepEqual(texts('BEGIN; INSERT INTO a VALUES (1); COMMIT;', 'sqlite'), ['BEGIN', 'INSERT INTO a VALUES (1)', 'COMMIT']);
    assert.deepEqual(texts('BEGIN IMMEDIATE; SELECT 1;', 'sqlite'), ['BEGIN IMMEDIATE', 'SELECT 1']);
  });
});

describe('splitting for MySQL', () => {
  test('cuts at semicolons', () => {
    assert.deepEqual(texts("SELECT 'a;b'; SELECT 2 # c;\n; SELECT 3", 'mysql'), ["SELECT 'a;b'", 'SELECT 2 # c;', 'SELECT 3']);
  });
  test('BEGIN alone is a transaction, START TRANSACTION too', () => {
    assert.deepEqual(texts('BEGIN; SELECT 1; COMMIT;', 'mysql'), ['BEGIN', 'SELECT 1', 'COMMIT']);
  });
  test('a stored program with BEGIN ... END is one unit even without DELIMITER', () => {
    const sql = 'CREATE PROCEDURE p() BEGIN DECLARE x INT; IF x > 1 THEN SET x = 1; END IF; WHILE x < 3 DO SET x = x + 1; END WHILE; CASE x WHEN 1 THEN SET x = 2; END CASE; SELECT CASE WHEN x = 1 THEN 1 ELSE 2 END; END; SELECT 9;';
    assert.deepEqual(texts(sql, 'mysql'), [sql.slice(0, sql.indexOf('; SELECT 9')), 'SELECT 9']);
  });
  test('DELIMITER sets what ends a unit, and its lines are not sent', () => {
    const sql = 'SELECT 1;\nDELIMITER $$\nCREATE PROCEDURE p()\nBEGIN\n  SELECT 1;\n  SELECT 2;\nEND$$\nDELIMITER ;\nSELECT 3;';
    assert.deepEqual(texts(sql, 'mysql'), ['SELECT 1', 'CREATE PROCEDURE p()\nBEGIN\n  SELECT 1;\n  SELECT 2;\nEND', 'SELECT 3']);
    const units = splitScript(sql, 'mysql');
    for (const unit of units) assert.equal(sql.slice(unit.start, unit.end), unit.text);
  });
  test('// as a delimiter, and a delimiter inside a string is not one', () => {
    const sql = "DELIMITER //\nSELECT '//' ; SELECT 2//\nDELIMITER ;\nSELECT 3";
    assert.deepEqual(texts(sql, 'mysql'), ["SELECT '//' ; SELECT 2", 'SELECT 3']);
  });
  test('DELIMITER inside a comment is text', () => {
    assert.deepEqual(texts('/*\nDELIMITER $$\n*/ SELECT 1; SELECT 2', 'mysql'), ['/*\nDELIMITER $$\n*/ SELECT 1', 'SELECT 2']);
  });
});

describe('splitting for Oracle', () => {
  test('plain statements are cut at ; and the ; is not sent', () => {
    assert.deepEqual(texts("SELECT 'a;b' FROM dual; SELECT 2 FROM dual;", 'oracle'), ["SELECT 'a;b' FROM dual", 'SELECT 2 FROM dual']);
  });
  test('an anonymous block keeps its semicolons, the last one included', () => {
    const sql = 'BEGIN\n  INSERT INTO a VALUES (1);\n  UPDATE a SET x = 2;\nEND;\nSELECT 1 FROM dual;';
    assert.deepEqual(texts(sql, 'oracle'), ['BEGIN\n  INSERT INTO a VALUES (1);\n  UPDATE a SET x = 2;\nEND;', 'SELECT 1 FROM dual']);
  });
  test('DECLARE with a nested procedure is one unit', () => {
    const sql = 'DECLARE\n  v NUMBER;\n  PROCEDURE g IS BEGIN NULL; END g;\nBEGIN\n  g;\n  v := 1;\nEND;\nSELECT 2 FROM dual';
    assert.deepEqual(texts(sql, 'oracle'), [sql.slice(0, sql.indexOf('\nSELECT 2')), 'SELECT 2 FROM dual']);
  });
  test('CREATE PROCEDURE ... IS ... BEGIN ... END; is one unit; IF and CASE inside do not end it early', () => {
    const sql = 'CREATE OR REPLACE PROCEDURE p (a NUMBER) IS\n  v NUMBER := 0;\nBEGIN\n  IF a > 1 THEN v := 1; END IF;\n  FOR i IN 1..3 LOOP v := v + i; END LOOP;\n  v := CASE WHEN a = 1 THEN 1 ELSE 2 END;\n  CASE a WHEN 1 THEN NULL; ELSE NULL; END CASE;\nEND p;\nSELECT 1 FROM dual;';
    assert.deepEqual(texts(sql, 'oracle'), [sql.slice(0, sql.indexOf('\nSELECT 1')), 'SELECT 1 FROM dual']);
  });
  test('a package spec and a package body each end at their END', () => {
    const spec = 'CREATE OR REPLACE PACKAGE pk AS\n  FUNCTION f RETURN NUMBER;\n  PROCEDURE p;\nEND pk;';
    const body = 'CREATE OR REPLACE PACKAGE BODY pk AS\n  FUNCTION f RETURN NUMBER IS BEGIN RETURN 1; END f;\n  PROCEDURE p IS BEGIN NULL; END p;\nEND pk;';
    assert.deepEqual(texts(`${spec}\n${body}\nSELECT 1 FROM dual;`, 'oracle'), [spec, body, 'SELECT 1 FROM dual']);
  });
  test('a trigger with a WHEN clause and IS NULL in it is one unit', () => {
    const sql = 'CREATE OR REPLACE TRIGGER trg BEFORE INSERT ON t FOR EACH ROW WHEN (new.a IS NULL)\nBEGIN\n  :new.a := 1;\nEND;\nSELECT 1 FROM dual;';
    assert.deepEqual(texts(sql, 'oracle'), [sql.slice(0, sql.indexOf('\nSELECT 1')), 'SELECT 1 FROM dual']);
  });
  test('a line with only / ends a unit and is not sent', () => {
    const sql = 'BEGIN\n  NULL;\nEND;\n/\nSELECT 1 FROM dual\n/\nSELECT 2 FROM dual;';
    assert.deepEqual(texts(sql, 'oracle'), ['BEGIN\n  NULL;\nEND;', 'SELECT 1 FROM dual', 'SELECT 2 FROM dual']);
  });
  test('a comment before a PL/SQL unit does not hide it', () => {
    const sql = '-- header\nBEGIN NULL; END;\nSELECT 1 FROM dual;';
    assert.deepEqual(texts(sql, 'oracle'), ['-- header\nBEGIN NULL; END;', 'SELECT 1 FROM dual']);
  });
  test('a division is not a terminator, and CREATE TABLE is not PL/SQL', () => {
    assert.deepEqual(texts('SELECT 4 / 2 FROM dual; CREATE TABLE t (a NUMBER); SELECT 2 FROM dual', 'oracle'), ['SELECT 4 / 2 FROM dual', 'CREATE TABLE t (a NUMBER)', 'SELECT 2 FROM dual']);
  });
  test('CREATE TYPE ... AS TABLE OF is a plain statement', () => {
    assert.deepEqual(texts('CREATE TYPE nums AS TABLE OF NUMBER; SELECT 1 FROM dual;', 'oracle'), ['CREATE TYPE nums AS TABLE OF NUMBER', 'SELECT 1 FROM dual']);
  });
});

describe('statementAt for the new engines', () => {
  test('finds the unit under the cursor', () => {
    const sql = 'SELECT 1 FROM dual;\nBEGIN\n  NULL;\nEND;\nSELECT 2 FROM dual;';
    assert.equal(statementAt(sql, sql.indexOf('NULL') + 1, 'oracle')?.text, 'BEGIN\n  NULL;\nEND;');
    assert.equal(statementAt('SELECT 1; SELECT 2;', 12, 'mysql')?.text, 'SELECT 2');
    assert.equal(statementAt('SELECT 1; SELECT 2;', 2, 'sqlite')?.text, 'SELECT 1');
  });
});

describe('changesSchema for the new engines', () => {
  test('DDL changes the schema, queries do not', () => {
    assert.equal(changesSchema('CREATE TABLE a (b int)', 'sqlite'), true);
    assert.equal(changesSchema('ALTER TABLE a ADD c int', 'mysql'), true);
    assert.equal(changesSchema('DROP TABLE a', 'oracle'), true);
    assert.equal(changesSchema('SELECT 1 FROM dual', 'oracle'), false);
  });
});
