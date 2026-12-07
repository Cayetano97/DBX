-- Usage: psql -v rows=10000000 -f pg-seed.sql
\set ON_ERROR_STOP on
\timing on
SET synchronous_commit = off;
SELECT setseed(0.42);

DROP TABLE IF EXISTS bench_rows;
CREATE TABLE bench_rows (
  id          bigint PRIMARY KEY,
  customer_id integer          NOT NULL,
  order_no    text             NOT NULL,
  status      text             NOT NULL,
  amount      numeric(12,2)    NOT NULL,
  qty         integer          NOT NULL,
  price       double precision NOT NULL,
  is_active   boolean          NOT NULL,
  created_at  timestamptz      NOT NULL,
  updated_at  timestamp        NOT NULL,
  birth_date  date,
  email       text,
  name        text             NOT NULL,
  city        text             NOT NULL,
  country     char(2)          NOT NULL,
  notes       text,
  payload     jsonb            NOT NULL,
  uid         uuid             NOT NULL,
  score       smallint         NOT NULL,
  ref_id      bigint
);

INSERT INTO bench_rows
SELECT
  g.n,
  (random() * 100000)::int,
  'ORD-' || lpad(g.n::text, 10, '0'),
  (ARRAY['new','paid','shipped','cancelled','refunded'])[1 + floor(random() * 5)::int],
  round((random() * 10000)::numeric, 2),
  1 + floor(random() * 99)::int,
  random() * 500,
  random() < 0.8,
  timestamptz '2020-01-01 00:00:00+00' + random() * interval '2000 days',
  timestamp '2020-01-01 00:00:00' + random() * interval '2000 days',
  CASE WHEN random() < 0.05 THEN NULL ELSE date '1950-01-01' + floor(random() * 25000)::int END,
  CASE WHEN random() < 0.1 THEN NULL ELSE 'user' || g.n || '@example.com' END,
  (ARRAY['Ana','Luis','Marta','Pedro','Lucía','Jorge','Inés','Raúl','Zoë','李雷'])[1 + floor(random() * 10)::int]
    || ' ' ||
  (ARRAY['García','Pérez','López','Martín','Sánchez','Gómez','Ruiz','Díaz','Müller','王'])[1 + floor(random() * 10)::int],
  (ARRAY['Madrid','Barcelona','Valencia','Sevilla','Bilbao','Málaga','Zaragoza','Murcia','Vigo','Gijón'])[1 + floor(random() * 10)::int],
  (ARRAY['ES','FR','DE','IT','PT','GB','US','MX','AR','CL'])[1 + floor(random() * 10)::int],
  CASE WHEN random() < 0.3 THEN NULL
       ELSE left(repeat('lorem ipsum dolor sit amet ', 1 + floor(random() * 8)::int), 1 + floor(random() * 200)::int) END,
  jsonb_build_object('k', g.n, 'tag', 'x' || (g.n % 100)),
  gen_random_uuid(),
  floor(random() * 30000)::smallint,
  CASE WHEN random() < 0.5 THEN NULL ELSE g.n * 3 END
FROM generate_series(1, :rows) AS g(n);

VACUUM (ANALYZE) bench_rows;
SELECT pg_size_pretty(pg_total_relation_size('bench_rows')) AS size, count(*) AS rows FROM bench_rows;
