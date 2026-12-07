-- Tables that stress the table viewer: composite and text keys, gaps, no key, odd identifiers, every kind of type, huge values.
-- For MySQL and MariaDB. A schema is a database here, so `edge` is a database. Same tables and same closed-form data as
-- pg-edge-cases.sql (test/db/helpers.ts describes the rows), except: no materialized view (MySQL has none), no arrays, intervals,
-- ranges or xml, and the types are MySQL's own.
-- Run by the test target (test/db/targets/mysql.ts) whenever the fixtures are missing, as one multi-statement call: no `;` inside a
-- string and no DELIMITER lines.
SET SESSION group_concat_max_len = 1000000;
SET SESSION sql_mode = 'STRICT_TRANS_TABLES,NO_ENGINE_SUBSTITUTION';

DROP DATABASE IF EXISTS edge;
CREATE DATABASE edge CHARACTER SET utf8mb4;

-- Numbers 1 to 300000, from which every row below is made (a recursive CTE would need a server setting that differs by product).
CREATE TABLE edge._digits (d tinyint NOT NULL PRIMARY KEY);
INSERT INTO edge._digits VALUES (0), (1), (2), (3), (4), (5), (6), (7), (8), (9);
CREATE TABLE edge._nums (n int NOT NULL PRIMARY KEY);
INSERT INTO edge._nums
SELECT a.d + b.d * 10 + c.d * 100 + e.d * 1000 + f.d * 10000 + g.d * 100000 + 1
FROM edge._digits a, edge._digits b, edge._digits c, edge._digits e, edge._digits f, edge._digits g
WHERE a.d + b.d * 10 + c.d * 100 + e.d * 1000 + f.d * 10000 + g.d * 100000 < 300000;

-- Composite primary key, 200,000 rows.
CREATE TABLE edge.composite_pk (tenant int NOT NULL, region varchar(2) NOT NULL, seq int NOT NULL, payload varchar(50), PRIMARY KEY (tenant, region, seq));
INSERT INTO edge.composite_pk
SELECT t.n, r.region, s.n, CONCAT('p', t.n, r.region, s.n)
FROM edge._nums t
CROSS JOIN (SELECT 'eu' AS region UNION ALL SELECT 'us' UNION ALL SELECT 'ap' UNION ALL SELECT 'af' UNION ALL SELECT 'sa') r
JOIN edge._nums s ON s.n <= 2000
WHERE t.n <= 20;

-- Heap without any key.
CREATE TABLE edge.no_key (a int, b varchar(50));
INSERT INTO edge.no_key SELECT n, CONCAT('row ', n) FROM edge._nums WHERE n <= 50000;

-- Unique index instead of a primary key.
CREATE TABLE edge.unique_only (code varchar(20) NOT NULL, label varchar(50), n int, UNIQUE KEY unique_only_code (code));
INSERT INTO edge.unique_only SELECT CONCAT('c', LPAD(n, 6, '0')), CONCAT('label ', n), n FROM edge._nums WHERE n <= 30000;

-- Key values with gaps: position is a rank, not the id.
CREATE TABLE edge.gappy (id bigint NOT NULL PRIMARY KEY, v varchar(50));
INSERT INTO edge.gappy SELECT n * 7, CONCAT('v', n) FROM edge._nums WHERE n <= 100000;

-- Text key in an order that differs from insertion order.
CREATE TABLE edge.text_key (code varchar(40) NOT NULL PRIMARY KEY, n int);
INSERT INTO edge.text_key SELECT CONCAT('K', MD5(CAST(n AS CHAR))), n FROM edge._nums WHERE n <= 20000;

-- Keys that a double cannot tell apart (past 2^53), a decimal key and a datetime key: the checkpoints must compare them exactly.
CREATE TABLE edge.big_key (id bigint unsigned NOT NULL PRIMARY KEY, v varchar(20));
INSERT INTO edge.big_key SELECT 9007199254740000 + n, CONCAT('b', n) FROM edge._nums WHERE n <= 25000;
CREATE TABLE edge.decimal_key (d decimal(20,3) NOT NULL PRIMARY KEY, v varchar(20));
INSERT INTO edge.decimal_key SELECT n / 8, CONCAT('d', n) FROM edge._nums WHERE n <= 15000;
CREATE TABLE edge.time_key (ts datetime(3) NOT NULL PRIMARY KEY, v varchar(20));
INSERT INTO edge.time_key SELECT TIMESTAMP('2020-01-01 00:00:00.000') + INTERVAL n * 2000 MICROSECOND,CONCAT('t', n) FROM edge._nums WHERE n <= 15000;

-- Identifiers that need quoting.
CREATE TABLE edge.`My Table` (`Weird Col` int NOT NULL PRIMARY KEY, `select` varchar(20), `order` int, `quote"d` varchar(20), `back``tick` varchar(20));
INSERT INTO edge.`My Table` SELECT n, CONCAT('v', n), n % 7, CONCAT('q', n), CONCAT('b', n) FROM edge._nums WHERE n <= 1000;

-- One column of (almost) every type.
CREATE TABLE edge.types_zoo (
  id int NOT NULL AUTO_INCREMENT PRIMARY KEY, ti tinyint, tiu tinyint unsigned, si smallint, mi mediumint, i int, iu int unsigned, bi bigint, biu bigint unsigned,
  dec30 decimal(30,10), num decimal(10,2), f float, d double, b bit(1), b12 bit(12), bo tinyint(1), dt date, tm time(6), dts datetime(6), ts timestamp(3) NULL, yr year,
  c char(5), vc varchar(20), tx text, ltx longtext, bin binary(4), vbin varbinary(20), blb blob, js json, en enum('sad', 'ok', 'happy'), st set('a', 'b', 'c'), geo point
);
INSERT INTO edge.types_zoo (ti, tiu, si, mi, i, iu, bi, biu, dec30, num, f, d, b, b12, bo, dt, tm, dts, ts, yr, c, vc, tx, ltx, bin, vbin, blb, js, en, st, geo) VALUES
 (1, 2, 3, 4, 5, 6, 7, 8, 9.5, 10.25, 1.25, 2.5, b'1', b'101010101010', 1, '2024-02-29', '13:45:10.123456', '2024-02-29 13:45:10.123456', '2024-02-29 13:45:10.123', 2024,
  'ab', 'varchar', 'plain text', 'long text', 0xDEADBEEF, 0xCAFE, 0x0102, '{"a": 1}', 'ok', 'a,c', ST_GeomFromText('POINT(1 2)')),
 (NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL),
 (-128, 255, -32768, 8388607, -2147483648, 4294967295, -9223372036854775808, 18446744073709551615, 12345678901234567890.1234567890, -99999999.99, -1.5e-10, 1.7976931348623157e308, b'0', b'000000000001', 0, '0001-01-01', '-838:59:59', '1000-01-01 00:00:00.000000', '1970-01-01 00:00:01.000', 1901,
  '', '', '', '', 0x00000000, X'', X'', '[]', 'sad', '', ST_GeomFromText('POINT(-1.5 1e3)')),
 (0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, b'1', b'111111111111', 5, '2000-01-01', '838:59:58.999999', '2000-01-01 00:00:00', '2000-01-01 00:00:00', 2155,
  'x', CONCAT('line1', CHAR(10), 'line2', CHAR(9), 'tabbed'), 'üñíçødé 😀 "quoted" back\\slash ''single''', 'ü', 0x00, 0x00, 0x00, '"str"', 'happy', 'a,b,c', ST_GeomFromText('POINT(10 20)'));

-- Dates a server written for MySQL 5 may still hold: the zero date and dates with a zero month or day (the sql_mode above allows them).
CREATE TABLE edge.zero_dates (id int NOT NULL PRIMARY KEY, d date, dt datetime, ts timestamp NULL);
INSERT INTO edge.zero_dates VALUES (1, '0000-00-00', '0000-00-00 00:00:00', '0000-00-00 00:00:00'), (2, '2024-00-00', '2024-02-00 10:00:00', NULL), (3, '2024-02-29', '2024-02-29 10:00:00', '2024-02-29 10:00:00');

-- Values far bigger than a cell can show.
CREATE TABLE edge.long_values (id int NOT NULL PRIMARY KEY, short varchar(50), huge longtext, bin longblob, doc json);
INSERT INTO edge.long_values
SELECT n, CONCAT('short ', n), CONCAT(REPEAT('x', 100000), n), UNHEX(REPEAT('AB', 100000)), JSON_OBJECT('k', REPEAT('y', 10000), 'i', n)
FROM edge._nums WHERE n <= 20;

-- Binary columns that hold text: UTF-8 XML with accents, UTF-16 with and without a byte order mark (each byte followed by a zero: ASCII only),
-- a code page, JSON, and a value that is not text.
CREATE TABLE edge.binary_text (id int NOT NULL PRIMARY KEY, label varchar(30) NOT NULL, payload varbinary(500) NOT NULL);
INSERT INTO edge.binary_text VALUES
 (1, 'utf16le-bom-xml', CONCAT(0xFFFE, CONVERT('<order id="7"><line sku="A1" qty="2"/><note>x</note></order>' USING utf16le))),
 (2, 'utf16le-xml', CONVERT('<order id="7"><line sku="A1" qty="2"/><note>x</note></order>' USING utf16le)),
 (3, 'utf8-xml', CONVERT('<order id="7"><note>é ñ</note></order>' USING utf8mb4)),
 (4, 'code-page', CONVERT('Peña, camión' USING latin1)),
 (5, 'not-text', 0xDEADBEEF),
 (6, 'json', CONVERT('{"a":[1,2]}' USING utf8mb4));

-- 100 columns.
SET @cols = (SELECT GROUP_CONCAT(CONCAT('c', LPAD(n, 3, '0'), ' int') ORDER BY n SEPARATOR ', ') FROM edge._nums WHERE n <= 99);
SET @vals = (SELECT GROUP_CONCAT(CONCAT('(g.n * ', n, ') % 1000') ORDER BY n SEPARATOR ', ') FROM edge._nums WHERE n <= 99);
SET @ddl = CONCAT('CREATE TABLE edge.wide (id int NOT NULL PRIMARY KEY, ', @cols, ')');
PREPARE dbx_stmt FROM @ddl;
EXECUTE dbx_stmt;
SET @dml = CONCAT('INSERT INTO edge.wide SELECT g.n, ', @vals, ' FROM edge._nums g WHERE g.n <= 1000');
PREPARE dbx_stmt FROM @dml;
EXECUTE dbx_stmt;
DEALLOCATE PREPARE dbx_stmt;

-- Empty and single-row tables.
CREATE TABLE edge.empty_table (id int NOT NULL PRIMARY KEY, v varchar(20));
CREATE TABLE edge.one_row (id int NOT NULL PRIMARY KEY, v varchar(20));
INSERT INTO edge.one_row VALUES (1, 'only');

-- A view (no key).
CREATE VIEW edge.v_composite AS SELECT tenant, region, seq FROM edge.composite_pk WHERE seq <= 10;

DROP TABLE edge._nums;
DROP TABLE edge._digits;
ANALYZE TABLE edge.composite_pk, edge.no_key, edge.unique_only, edge.gappy, edge.text_key, edge.big_key, edge.decimal_key, edge.time_key, edge.types_zoo, edge.long_values, edge.wide, edge.empty_table, edge.one_row;
