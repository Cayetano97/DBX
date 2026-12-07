-- Tables that stress the table viewer, as in pg-edge-cases.sql (same names, same closed-form data), in SQLite. Idempotent.
-- Run by test/db/targets/sqlite.ts, which cuts it with the repo's own script splitter. Three things SQLite cannot do in SQL are done
-- there afterwards: text_key (its keys are md5 hashes), and ANALYZE. Sizes are the ones of the other engines, except bench_rows
-- (sqlite-seed.sql: 250,000 rows instead of 10,000,000).
PRAGMA foreign_keys = OFF;
DROP VIEW IF EXISTS v_composite;
DROP TABLE IF EXISTS composite_pk;
DROP TABLE IF EXISTS no_key;
DROP TABLE IF EXISTS unique_only;
DROP TABLE IF EXISTS gappy;
DROP TABLE IF EXISTS text_key;
DROP TABLE IF EXISTS "My Table";
DROP TABLE IF EXISTS types_zoo;
DROP TABLE IF EXISTS long_values;
DROP TABLE IF EXISTS binary_text;
DROP TABLE IF EXISTS wide;
DROP TABLE IF EXISTS empty_table;
DROP TABLE IF EXISTS one_row;
DROP TABLE IF EXISTS without_rowid;
DROP TABLE IF EXISTS null_pk;
DROP TABLE IF EXISTS real_key;
DROP TABLE IF EXISTS untyped;
DROP TABLE IF EXISTS strict_t;

-- Composite primary key, 200,000 rows.
CREATE TABLE composite_pk (tenant INTEGER NOT NULL, region TEXT NOT NULL, seq INTEGER NOT NULL, payload TEXT, PRIMARY KEY (tenant, region, seq));
WITH RECURSIVE s(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM s WHERE n < 2000),
  r(region) AS (VALUES ('eu'), ('us'), ('ap'), ('af'), ('sa')),
  t(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM t WHERE n < 20)
INSERT INTO composite_pk SELECT t.n, r.region, s.n, 'p' || t.n || r.region || s.n FROM t, r, s;

-- A table with no key at all (it has its rowid).
CREATE TABLE no_key (a INTEGER, b TEXT);
WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 50000)
INSERT INTO no_key SELECT i, 'row ' || i FROM n;

-- Unique index instead of a primary key.
CREATE TABLE unique_only (code TEXT NOT NULL, label TEXT, n INTEGER);
CREATE UNIQUE INDEX unique_only_code ON unique_only (code);
WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 30000)
INSERT INTO unique_only SELECT 'c' || printf('%06d', i), 'label ' || i, i FROM n;

-- Key values with gaps: position is a rank, not the id. BIGINT PRIMARY KEY is not the rowid (only INTEGER is), and says no NOT NULL.
CREATE TABLE gappy (id BIGINT PRIMARY KEY, v TEXT);
WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 100000)
INSERT INTO gappy SELECT i * 7, 'v' || i FROM n;

-- Text key in an order that differs from insertion order (filled by the test setup: md5 is not a SQLite function).
CREATE TABLE text_key (code TEXT PRIMARY KEY, n INTEGER);

-- Identifiers that need quoting.
CREATE TABLE "My Table" ("Weird Col" INTEGER PRIMARY KEY, "select" TEXT, "order" INTEGER, "quote""d" TEXT);
WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 1000)
INSERT INTO "My Table" SELECT i, 'v' || i, i % 7, 'q' || i FROM n;

-- One column of (almost) every declared type. Values keep the storage class they were given, whatever the column says.
CREATE TABLE types_zoo (
  id INTEGER PRIMARY KEY, i2 SMALLINT, i8 BIGINT, n NUMERIC(30,10), f4 REAL, f8 DOUBLE PRECISION, m DECIMAL(19,4), b BOOLEAN,
  d DATE, t TIME, ts DATETIME, tstz TIMESTAMP, u UUID, j JSON, bytes BLOB, txt TEXT, vc VARCHAR(20), ch CHAR(5), x TEXT, dyn
);
INSERT INTO types_zoo (i2, i8, n, f4, f8, m, b, d, t, ts, tstz, u, j, bytes, txt, vc, ch, x, dyn) VALUES
 (1, 2, 3.5, 1.25, 2.5, 12.34, 1, '2024-02-29', '13:45:10.123456', '2024-02-29 13:45:10.123456', '2024-02-29 11:45:10.123456+00', 'a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11', '{"a": 1}', x'deadbeef', 'plain text', 'varchar', 'ab   ', '<root><x>1</x></root>', 'anything'),
 (NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL),
 (-32768, 9223372036854775807, 12345678901234567890.1234567890, 1.5e-10, 1.7976931348623157e308, -92233720368547758.08, 0, '0001-01-01', '00:00:00', 'infinity', '-infinity', 'ffffffff-ffff-ffff-ffff-ffffffffffff', 'null', x'', '', '', '', '<a/>', 9e999),
 (0, 0, 0, 0, 0, 0, 1, '2000-01-01', '23:59:59', '2000-01-01', '2000-01-01+00', '00000000-0000-0000-0000-000000000000', '"str"', x'00',
  'line1' || char(10) || 'line2' || char(9) || 'tabbed "quoted" back' || char(92) || 'slash ''single''', 'üñíçødé 😀', 'x', '<p>text</p>', x'cafe');

-- Values far bigger than a cell can show.
CREATE TABLE long_values (id INTEGER PRIMARY KEY, short TEXT, huge TEXT, bin BLOB, doc JSON, arr TEXT);
WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 20),
  g(k) AS (SELECT 1 UNION ALL SELECT k + 1 FROM g WHERE k < 20000),
  list(v) AS (SELECT '[' || group_concat(k) || ']' FROM g)
INSERT INTO long_values
SELECT i, 'short ' || i, replace(hex(zeroblob(50000)), '00', 'x') || i, unhex(replace(hex(zeroblob(50000)), '00', 'AB')),
       '{"k": "' || replace(hex(zeroblob(10000)), '00', 'y') || '", "i": ' || i || '}', (SELECT v FROM list)
FROM n;

-- Binary columns that hold text: UTF-8 XML with accents, UTF-16 (each byte followed by a zero), a code page, JSON, and a value that is not text.
CREATE TABLE binary_text (id INTEGER PRIMARY KEY, label TEXT NOT NULL, payload BLOB NOT NULL);
INSERT INTO binary_text VALUES
 (1, 'utf16le-xml', unhex('3C006F0072006400650072003E00')),
 (2, 'utf8-xml', CAST('<order id="7"><note>é ñ</note></order>' AS BLOB)),
 (3, 'not-text', x'deadbeef'),
 (4, 'json', CAST('{"a":[1,2]}' AS BLOB));

-- 100 columns.
CREATE TABLE wide (id INTEGER PRIMARY KEY, c001 INTEGER, c002 INTEGER, c003 INTEGER, c004 INTEGER, c005 INTEGER, c006 INTEGER, c007 INTEGER, c008 INTEGER, c009 INTEGER, c010 INTEGER, c011 INTEGER, c012 INTEGER, c013 INTEGER, c014 INTEGER, c015 INTEGER, c016 INTEGER, c017 INTEGER, c018 INTEGER, c019 INTEGER, c020 INTEGER, c021 INTEGER, c022 INTEGER, c023 INTEGER, c024 INTEGER, c025 INTEGER, c026 INTEGER, c027 INTEGER, c028 INTEGER, c029 INTEGER, c030 INTEGER, c031 INTEGER, c032 INTEGER, c033 INTEGER, c034 INTEGER, c035 INTEGER, c036 INTEGER, c037 INTEGER, c038 INTEGER, c039 INTEGER, c040 INTEGER, c041 INTEGER, c042 INTEGER, c043 INTEGER, c044 INTEGER, c045 INTEGER, c046 INTEGER, c047 INTEGER, c048 INTEGER, c049 INTEGER, c050 INTEGER, c051 INTEGER, c052 INTEGER, c053 INTEGER, c054 INTEGER, c055 INTEGER, c056 INTEGER, c057 INTEGER, c058 INTEGER, c059 INTEGER, c060 INTEGER, c061 INTEGER, c062 INTEGER, c063 INTEGER, c064 INTEGER, c065 INTEGER, c066 INTEGER, c067 INTEGER, c068 INTEGER, c069 INTEGER, c070 INTEGER, c071 INTEGER, c072 INTEGER, c073 INTEGER, c074 INTEGER, c075 INTEGER, c076 INTEGER, c077 INTEGER, c078 INTEGER, c079 INTEGER, c080 INTEGER, c081 INTEGER, c082 INTEGER, c083 INTEGER, c084 INTEGER, c085 INTEGER, c086 INTEGER, c087 INTEGER, c088 INTEGER, c089 INTEGER, c090 INTEGER, c091 INTEGER, c092 INTEGER, c093 INTEGER, c094 INTEGER, c095 INTEGER, c096 INTEGER, c097 INTEGER, c098 INTEGER, c099 INTEGER);
WITH RECURSIVE n(g) AS (SELECT 1 UNION ALL SELECT g + 1 FROM n WHERE g < 1000)
INSERT INTO wide SELECT g, (g * 1) % 1000, (g * 2) % 1000, (g * 3) % 1000, (g * 4) % 1000, (g * 5) % 1000, (g * 6) % 1000, (g * 7) % 1000, (g * 8) % 1000, (g * 9) % 1000, (g * 10) % 1000, (g * 11) % 1000, (g * 12) % 1000, (g * 13) % 1000, (g * 14) % 1000, (g * 15) % 1000, (g * 16) % 1000, (g * 17) % 1000, (g * 18) % 1000, (g * 19) % 1000, (g * 20) % 1000, (g * 21) % 1000, (g * 22) % 1000, (g * 23) % 1000, (g * 24) % 1000, (g * 25) % 1000, (g * 26) % 1000, (g * 27) % 1000, (g * 28) % 1000, (g * 29) % 1000, (g * 30) % 1000, (g * 31) % 1000, (g * 32) % 1000, (g * 33) % 1000, (g * 34) % 1000, (g * 35) % 1000, (g * 36) % 1000, (g * 37) % 1000, (g * 38) % 1000, (g * 39) % 1000, (g * 40) % 1000, (g * 41) % 1000, (g * 42) % 1000, (g * 43) % 1000, (g * 44) % 1000, (g * 45) % 1000, (g * 46) % 1000, (g * 47) % 1000, (g * 48) % 1000, (g * 49) % 1000, (g * 50) % 1000, (g * 51) % 1000, (g * 52) % 1000, (g * 53) % 1000, (g * 54) % 1000, (g * 55) % 1000, (g * 56) % 1000, (g * 57) % 1000, (g * 58) % 1000, (g * 59) % 1000, (g * 60) % 1000, (g * 61) % 1000, (g * 62) % 1000, (g * 63) % 1000, (g * 64) % 1000, (g * 65) % 1000, (g * 66) % 1000, (g * 67) % 1000, (g * 68) % 1000, (g * 69) % 1000, (g * 70) % 1000, (g * 71) % 1000, (g * 72) % 1000, (g * 73) % 1000, (g * 74) % 1000, (g * 75) % 1000, (g * 76) % 1000, (g * 77) % 1000, (g * 78) % 1000, (g * 79) % 1000, (g * 80) % 1000, (g * 81) % 1000, (g * 82) % 1000, (g * 83) % 1000, (g * 84) % 1000, (g * 85) % 1000, (g * 86) % 1000, (g * 87) % 1000, (g * 88) % 1000, (g * 89) % 1000, (g * 90) % 1000, (g * 91) % 1000, (g * 92) % 1000, (g * 93) % 1000, (g * 94) % 1000, (g * 95) % 1000, (g * 96) % 1000, (g * 97) % 1000, (g * 98) % 1000, (g * 99) % 1000 FROM n;

-- Empty and single-row tables.
CREATE TABLE empty_table (id INTEGER PRIMARY KEY, v TEXT);
CREATE TABLE one_row (id INTEGER PRIMARY KEY, v TEXT);
INSERT INTO one_row VALUES (1, 'only');

-- A view (no key).
CREATE VIEW v_composite AS SELECT tenant, region, seq FROM composite_pk WHERE seq <= 10;

-- What only SQLite has: a table without a rowid, a PRIMARY KEY that holds NULL, keys that text cannot name, a table that says no types, STRICT.
CREATE TABLE without_rowid (a INTEGER, b TEXT, v TEXT, PRIMARY KEY (a, b)) WITHOUT ROWID;
INSERT INTO without_rowid VALUES (1, 'x', 'one-x'), (1, 'y', 'one-y'), (2, 'x', 'two-x');
CREATE TABLE null_pk (code TEXT PRIMARY KEY, v TEXT);
INSERT INTO null_pk VALUES (NULL, 'nothing'), ('a', 'A'), ('b', 'B');
CREATE TABLE real_key (f REAL PRIMARY KEY NOT NULL, v TEXT);
INSERT INTO real_key VALUES (1.5, 'a'), (0.1, 'b'), (0.30000000000000004, 'c');
CREATE TABLE untyped (a PRIMARY KEY, b);
INSERT INTO untyped VALUES (1, 'x'), ('two', 2.5);
CREATE TABLE strict_t (id INTEGER PRIMARY KEY, n INTEGER NOT NULL, s TEXT) STRICT;
INSERT INTO strict_t VALUES (1, 10, 'ten');
