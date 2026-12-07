-- 5,000 tables and 500 views in schema "scale", to exercise the object explorer with a large catalog.
\set ON_ERROR_STOP on
\timing on
DROP SCHEMA IF EXISTS scale CASCADE;
CREATE SCHEMA scale;

SELECT format('CREATE TABLE scale.t_%s (id int PRIMARY KEY, name text NOT NULL, qty int, created_at timestamptz DEFAULT now(), amount numeric(12,2))', lpad(i::text, 5, '0'))
FROM generate_series(1, 5000) AS i \gexec

SELECT format('CREATE VIEW scale.v_%s AS SELECT id, name FROM scale.t_%s', lpad(i::text, 5, '0'), lpad(i::text, 5, '0'))
FROM generate_series(1, 500) AS i \gexec

ANALYZE;
SELECT count(*) FILTER (WHERE relkind = 'r') AS tables, count(*) FILTER (WHERE relkind = 'v') AS views
FROM pg_class WHERE relnamespace = 'scale'::regnamespace;
