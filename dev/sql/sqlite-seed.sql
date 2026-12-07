-- bench_rows as pg-seed.sql makes it, in SQLite, with 250,000 rows (not 10,000,000: a file for the tests, built when it is missing).
-- Deterministic: the values are arithmetic on the row number. Idempotent.
DROP TABLE IF EXISTS bench_rows;
CREATE TABLE bench_rows (
  id          INTEGER PRIMARY KEY,
  customer_id INTEGER       NOT NULL,
  order_no    TEXT          NOT NULL,
  status      TEXT          NOT NULL,
  amount      NUMERIC(12,2) NOT NULL,
  qty         INTEGER       NOT NULL,
  price       REAL          NOT NULL,
  is_active   BOOLEAN       NOT NULL,
  created_at  DATETIME      NOT NULL,
  updated_at  TIMESTAMP     NOT NULL,
  birth_date  DATE,
  email       TEXT,
  name        TEXT          NOT NULL,
  city        TEXT          NOT NULL,
  country     CHAR(2)       NOT NULL,
  notes       TEXT,
  payload     JSON          NOT NULL,
  uid         TEXT          NOT NULL,
  score       SMALLINT      NOT NULL,
  ref_id      BIGINT
);
WITH RECURSIVE g(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM g WHERE n < 250000)
INSERT INTO bench_rows
SELECT n,
  (n * 7919) % 100000,
  'ORD-' || printf('%010d', n),
  CASE n % 5 WHEN 0 THEN 'new' WHEN 1 THEN 'paid' WHEN 2 THEN 'shipped' WHEN 3 THEN 'cancelled' ELSE 'refunded' END,
  ((n * 104729) % 1000000) / 100.0,
  1 + (n * 31) % 99,
  ((n * 6007) % 50000) / 100.0,
  n % 5 <> 0,
  datetime('2020-01-01', '+' || (n % 2000) || ' days', '+' || (n % 86400) || ' seconds'),
  datetime('2020-01-01', '+' || ((n * 3) % 2000) || ' days'),
  CASE WHEN n % 20 = 0 THEN NULL ELSE date('1950-01-01', '+' || ((n * 13) % 25000) || ' days') END,
  CASE WHEN n % 10 = 0 THEN NULL ELSE 'user' || n || '@example.com' END,
  CASE n % 10 WHEN 0 THEN 'Ana' WHEN 1 THEN 'Luis' WHEN 2 THEN 'Marta' WHEN 3 THEN 'Pedro' WHEN 4 THEN 'Lucía' WHEN 5 THEN 'Jorge' WHEN 6 THEN 'Inés' WHEN 7 THEN 'Raúl' WHEN 8 THEN 'Zoë' ELSE '李雷' END
    || ' ' || CASE (n / 10) % 10 WHEN 0 THEN 'García' WHEN 1 THEN 'Pérez' WHEN 2 THEN 'López' WHEN 3 THEN 'Martín' WHEN 4 THEN 'Sánchez' WHEN 5 THEN 'Gómez' WHEN 6 THEN 'Ruiz' WHEN 7 THEN 'Díaz' WHEN 8 THEN 'Müller' ELSE '王' END,
  CASE n % 10 WHEN 0 THEN 'Madrid' WHEN 1 THEN 'Barcelona' WHEN 2 THEN 'Valencia' WHEN 3 THEN 'Sevilla' WHEN 4 THEN 'Bilbao' WHEN 5 THEN 'Málaga' WHEN 6 THEN 'Zaragoza' WHEN 7 THEN 'Murcia' WHEN 8 THEN 'Vigo' ELSE 'Gijón' END,
  CASE (n / 7) % 10 WHEN 0 THEN 'ES' WHEN 1 THEN 'FR' WHEN 2 THEN 'DE' WHEN 3 THEN 'IT' WHEN 4 THEN 'PT' WHEN 5 THEN 'GB' WHEN 6 THEN 'US' WHEN 7 THEN 'MX' WHEN 8 THEN 'AR' ELSE 'CL' END,
  CASE WHEN n % 10 < 3 THEN NULL ELSE substr('lorem ipsum dolor sit amet lorem ipsum dolor sit amet lorem ipsum dolor sit amet', 1, 1 + n % 80) END,
  json_object('k', n, 'tag', 'x' || (n % 100)),
  lower(printf('%08x-%04x-4%03x-a%03x-%012x', n, n % 65536, n % 4096, (n * 7) % 4096, n * 13)),
  (n * 17) % 30000,
  CASE WHEN n % 2 = 0 THEN NULL ELSE n * 3 END
FROM g;
