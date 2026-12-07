-- Tables that stress the table viewer: composite and text keys, gaps, no key, odd identifiers, every kind of type, huge values.
\set ON_ERROR_STOP on
\timing off
DROP SCHEMA IF EXISTS edge CASCADE;
CREATE SCHEMA edge;

-- Composite primary key, 200,000 rows.
CREATE TABLE edge.composite_pk (tenant int NOT NULL, region text NOT NULL, seq int NOT NULL, payload text, PRIMARY KEY (tenant, region, seq));
INSERT INTO edge.composite_pk
SELECT t, r, s, 'p' || t || r || s
FROM generate_series(1, 20) t, unnest(ARRAY['eu', 'us', 'ap', 'af', 'sa']) r, generate_series(1, 2000) s;

-- Heap without any key.
CREATE TABLE edge.no_key (a int, b text);
INSERT INTO edge.no_key SELECT i, 'row ' || i FROM generate_series(1, 50000) i;

-- Unique index instead of a primary key.
CREATE TABLE edge.unique_only (code text NOT NULL, label text, n int);
CREATE UNIQUE INDEX unique_only_code ON edge.unique_only (code);
INSERT INTO edge.unique_only SELECT 'c' || lpad(i::text, 6, '0'), 'label ' || i, i FROM generate_series(1, 30000) i;

-- Key values with gaps: position is a rank, not the id.
CREATE TABLE edge.gappy (id bigint PRIMARY KEY, v text);
INSERT INTO edge.gappy SELECT i * 7, 'v' || i FROM generate_series(1, 100000) i;

-- Text key in an order that differs from insertion order.
CREATE TABLE edge.text_key (code text PRIMARY KEY, n int);
INSERT INTO edge.text_key SELECT 'K' || md5(i::text), i FROM generate_series(1, 20000) i;

-- Identifiers that need quoting.
CREATE TABLE edge."My Table" ("Weird Col" int PRIMARY KEY, "select" text, "order" int, "quote""d" text);
INSERT INTO edge."My Table" SELECT i, 'v' || i, i % 7, 'q' || i FROM generate_series(1, 1000) i;

-- One column of (almost) every type.
CREATE TYPE edge.mood AS ENUM ('sad', 'ok', 'happy');
CREATE TABLE edge.types_zoo (
  id serial PRIMARY KEY, i2 smallint, i8 bigint, n numeric(30,10), f4 real, f8 double precision, m money, b boolean,
  d date, t time, ts timestamp, tstz timestamptz, iv interval, u uuid, j json, jb jsonb, bytes bytea, ip inet,
  arr int[], mood edge.mood, txt text, vc varchar(20), ch char(5), x xml
);
INSERT INTO edge.types_zoo (i2, i8, n, f4, f8, m, b, d, t, ts, tstz, iv, u, j, jb, bytes, ip, arr, mood, txt, vc, ch, x) VALUES
 (1, 2, 3.5, 1.25, 2.5, 12.34, true, '2024-02-29', '13:45:10.123456', '2024-02-29 13:45:10.123456', '2024-02-29 13:45:10.123456+02', '1 day 02:03:04', 'a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11', '{"a": 1}', '{"b": [1, 2, 3]}', '\xdeadbeef', '192.168.0.1/24', '{1,2,3}', 'ok', 'plain text', 'varchar', 'ab', '<root><x>1</x></root>'),
 (NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL),
 (-32768, 9223372036854775807, 12345678901234567890.1234567890, 1.5e-10, 1.7976931348623157e308, -92233720368547758.08, false, '0001-01-01', '00:00:00', 'infinity', '-infinity', '-178000000 years', 'ffffffff-ffff-ffff-ffff-ffffffffffff', 'null', '[]', '\x', '::1', '{}', 'sad', '', '', '', '<a/>'),
 (0, 0, 0, 0, 0, 0, true, '2000-01-01', '23:59:59', '2000-01-01', '2000-01-01+00', '0', '00000000-0000-0000-0000-000000000000', '"str"', '{"k": "v"}', '\x00', '10.0.0.0/8', '{NULL,1}', 'happy',
  E'line1\nline2\ttabbed "quoted" back\\slash ''single''', 'üñíçødé 😀', 'x', '<p>text</p>');

-- Values far bigger than a cell can show.
CREATE TABLE edge.long_values (id int PRIMARY KEY, short text, huge text, bin bytea, doc jsonb, arr int[]);
INSERT INTO edge.long_values
SELECT i, 'short ' || i, repeat('x', 100000) || i, decode(repeat('ab', 50000), 'hex'), jsonb_build_object('k', repeat('y', 10000), 'i', i), ARRAY(SELECT generate_series(1, 20000))
FROM generate_series(1, 20) i;

-- Binary columns that hold text: UTF-8 XML with accents, UTF-16 with and without a byte order mark (each byte followed by a zero: ASCII only),
-- a code page, JSON, and a value that is not text.
CREATE TABLE edge.binary_text (id int PRIMARY KEY, label text NOT NULL, payload bytea NOT NULL);
INSERT INTO edge.binary_text VALUES
 (1, 'utf16le-bom-xml', '\xfffe' || decode(regexp_replace(encode(convert_to('<order id="7"><line sku="A1" qty="2"/><note>x</note></order>', 'UTF8'), 'hex'), '(..)', '\100', 'g'), 'hex')),
 (2, 'utf16le-xml', decode(regexp_replace(encode(convert_to('<order id="7"><line sku="A1" qty="2"/><note>x</note></order>', 'UTF8'), 'hex'), '(..)', '\100', 'g'), 'hex')),
 (3, 'utf8-xml', convert_to('<order id="7"><note>é ñ</note></order>', 'UTF8')),
 (4, 'code-page', convert_to('Peña, camión', 'LATIN1')),
 (5, 'not-text', '\xdeadbeef'),
 (6, 'json', convert_to('{"a":[1,2]}', 'UTF8'));

-- 100 columns.
SELECT format('CREATE TABLE edge.wide (id int PRIMARY KEY, %s)', string_agg(format('c%s int', lpad(i::text, 3, '0')), ', ')) FROM generate_series(1, 99) i \gexec
SELECT format('INSERT INTO edge.wide SELECT g, %s FROM generate_series(1, 1000) g', string_agg(format('(g * %s) %% 1000', i), ', ')) FROM generate_series(1, 99) i \gexec

-- Empty and single-row tables.
CREATE TABLE edge.empty_table (id int PRIMARY KEY, v text);
CREATE TABLE edge.one_row (id int PRIMARY KEY, v text);
INSERT INTO edge.one_row VALUES (1, 'only');

-- A view (no key) and a materialized view with a unique index.
CREATE VIEW edge.v_composite AS SELECT tenant, region, seq FROM edge.composite_pk WHERE seq <= 10;
CREATE MATERIALIZED VIEW edge.mv_small AS SELECT i AS id, i * i AS sq FROM generate_series(1, 500) i;
CREATE UNIQUE INDEX mv_small_id ON edge.mv_small (id);

VACUUM (ANALYZE);
SELECT c.relname, c.relkind, c.reltuples::bigint AS est FROM pg_class c WHERE c.relnamespace = 'edge'::regnamespace AND c.relkind IN ('r', 'v', 'm') ORDER BY 1;
