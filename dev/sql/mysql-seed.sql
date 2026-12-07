-- The big table of the benchmarks and of the position tests, for MySQL and MariaDB: dbx.bench_rows with the columns of pg-seed.sql.
-- 300,000 rows (pg-seed.sql makes 10,000,000: a second per million rows is not worth waiting for in a test run). Run by the test target
-- (test/db/targets/mysql.ts) when the table is missing, as one multi-statement call.
SET SESSION sql_mode = 'STRICT_TRANS_TABLES,NO_ENGINE_SUBSTITUTION';
SET SESSION group_concat_max_len = 1000000;
USE dbx;
DROP TABLE IF EXISTS bench_rows;
DROP TABLE IF EXISTS bench_digits;
DROP TABLE IF EXISTS bench_nums;

CREATE TABLE bench_digits (d tinyint NOT NULL PRIMARY KEY);
INSERT INTO bench_digits VALUES (0), (1), (2), (3), (4), (5), (6), (7), (8), (9);
CREATE TABLE bench_nums (n int NOT NULL PRIMARY KEY);
INSERT INTO bench_nums
SELECT a.d + b.d * 10 + c.d * 100 + e.d * 1000 + f.d * 10000 + g.d * 100000 + 1
FROM bench_digits a, bench_digits b, bench_digits c, bench_digits e, bench_digits f, bench_digits g
WHERE a.d + b.d * 10 + c.d * 100 + e.d * 1000 + f.d * 10000 + g.d * 100000 < 300000;

CREATE TABLE bench_rows (
  id          bigint        NOT NULL PRIMARY KEY,
  customer_id int           NOT NULL,
  order_no    varchar(20)   NOT NULL,
  status      varchar(20)   NOT NULL,
  amount      decimal(12,2) NOT NULL,
  qty         int           NOT NULL,
  price       double        NOT NULL,
  is_active   tinyint(1)    NOT NULL,
  created_at  datetime(6)   NOT NULL,
  updated_at  datetime      NOT NULL,
  birth_date  date,
  email       varchar(100),
  name        varchar(100)  NOT NULL,
  city        varchar(60)   NOT NULL,
  country     char(2)       NOT NULL,
  notes       text,
  payload     json          NOT NULL,
  uid         char(36)      NOT NULL,
  score       smallint      NOT NULL,
  ref_id      bigint
);

INSERT INTO bench_rows
SELECT
  n,
  FLOOR(RAND(n) * 100000),
  CONCAT('ORD-', LPAD(n, 10, '0')),
  ELT(1 + FLOOR(RAND(n + 1) * 5), 'new', 'paid', 'shipped', 'cancelled', 'refunded'),
  ROUND(RAND(n + 2) * 10000, 2),
  1 + FLOOR(RAND(n + 3) * 99),
  RAND(n + 4) * 500,
  RAND(n + 5) < 0.8,
  TIMESTAMP('2020-01-01 00:00:00') + INTERVAL FLOOR(RAND(n + 6) * 172800000) SECOND,
  TIMESTAMP('2020-01-01 00:00:00') + INTERVAL FLOOR(RAND(n + 7) * 172800000) SECOND,
  CASE WHEN RAND(n + 8) < 0.05 THEN NULL ELSE DATE '1950-01-01' + INTERVAL FLOOR(RAND(n + 9) * 25000) DAY END,
  CASE WHEN RAND(n + 10) < 0.1 THEN NULL ELSE CONCAT('user', n, '@example.com') END,
  CONCAT(ELT(1 + FLOOR(RAND(n + 11) * 10), 'Ana', 'Luis', 'Marta', 'Pedro', 'Lucía', 'Jorge', 'Inés', 'Raúl', 'Zoë', '李雷'), ' ',
         ELT(1 + FLOOR(RAND(n + 12) * 10), 'García', 'Pérez', 'López', 'Martín', 'Sánchez', 'Gómez', 'Ruiz', 'Díaz', 'Müller', '王')),
  ELT(1 + FLOOR(RAND(n + 13) * 10), 'Madrid', 'Barcelona', 'Valencia', 'Sevilla', 'Bilbao', 'Málaga', 'Zaragoza', 'Murcia', 'Vigo', 'Gijón'),
  ELT(1 + FLOOR(RAND(n + 14) * 10), 'ES', 'FR', 'DE', 'IT', 'PT', 'GB', 'US', 'MX', 'AR', 'CL'),
  CASE WHEN RAND(n + 15) < 0.3 THEN NULL ELSE LEFT(REPEAT('lorem ipsum dolor sit amet ', 1 + FLOOR(RAND(n + 16) * 8)), 1 + FLOOR(RAND(n + 17) * 200)) END,
  JSON_OBJECT('k', n, 'tag', CONCAT('x', n % 100)),
  UUID(),
  FLOOR(RAND(n + 18) * 30000),
  CASE WHEN RAND(n + 19) < 0.5 THEN NULL ELSE n * 3 END
FROM bench_nums;

DROP TABLE bench_nums;
DROP TABLE bench_digits;
ANALYZE TABLE bench_rows;
