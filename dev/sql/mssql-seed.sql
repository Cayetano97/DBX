-- Usage: sqlcmd -C -U sa -P <password> -v rows=10000000 -i mssql-seed.sql
SET NOCOUNT ON;
GO
IF DB_ID('dbx') IS NULL CREATE DATABASE dbx;
GO
ALTER DATABASE dbx SET RECOVERY SIMPLE;
GO
USE dbx;
GO
DROP TABLE IF EXISTS dbo.bench_rows;
CREATE TABLE dbo.bench_rows (
  id          bigint            NOT NULL CONSTRAINT pk_bench_rows PRIMARY KEY CLUSTERED,
  customer_id int               NOT NULL,
  order_no    nvarchar(32)      NOT NULL,
  status      nvarchar(16)      NOT NULL,
  amount      decimal(12,2)     NOT NULL,
  qty         int               NOT NULL,
  price       float             NOT NULL,
  is_active   bit               NOT NULL,
  created_at  datetimeoffset(3) NOT NULL,
  updated_at  datetime2(3)      NOT NULL,
  birth_date  date              NULL,
  email       nvarchar(100)     NULL,
  name        nvarchar(100)     NOT NULL,
  city        nvarchar(50)      NOT NULL,
  country     char(2)           NOT NULL,
  notes       nvarchar(400)     NULL,
  payload     nvarchar(200)     NOT NULL,
  uid         uniqueidentifier  NOT NULL,
  score       smallint          NOT NULL,
  ref_id      bigint            NULL
);
GO
DECLARE @rows bigint = $(rows);
DECLARE @batch bigint = 1000000;
DECLARE @from bigint = 1;
DECLARE @to bigint;
WHILE @from <= @rows
BEGIN
  SET @to = CASE WHEN @from + @batch - 1 < @rows THEN @from + @batch - 1 ELSE @rows END;
  INSERT INTO dbo.bench_rows WITH (TABLOCK)
  SELECT
    g.value,
    r.r01 % 100000,
    CONCAT('ORD-', RIGHT(CONCAT('0000000000', g.value), 10)),
    CHOOSE(1 + r.r02 % 5, N'new', N'paid', N'shipped', N'cancelled', N'refunded'),
    CAST((r.r03 % 1000000) / 100.0 AS decimal(12,2)),
    1 + r.r04 % 99,
    (r.r05 % 50000) / 100.0,
    CASE WHEN r.r06 % 10 < 8 THEN 1 ELSE 0 END,
    DATEADD(minute, r.r07 % 2880000, CAST('2020-01-01' AS datetimeoffset(3))),
    DATEADD(minute, r.r08 % 2880000, CAST('2020-01-01' AS datetime2(3))),
    CASE WHEN r.r09 % 20 = 0 THEN NULL ELSE DATEADD(day, r.r09 % 25000, CAST('1950-01-01' AS date)) END,
    CASE WHEN r.r10 % 10 = 0 THEN NULL ELSE CONCAT('user', g.value, '@example.com') END,
    CONCAT(CHOOSE(1 + r.r11 % 10, N'Ana', N'Luis', N'Marta', N'Pedro', N'Lucía', N'Jorge', N'Inés', N'Raúl', N'Zoë', N'李雷'),
           N' ',
           CHOOSE(1 + r.r12 % 10, N'García', N'Pérez', N'López', N'Martín', N'Sánchez', N'Gómez', N'Ruiz', N'Díaz', N'Müller', N'王')),
    CHOOSE(1 + r.r13 % 10, N'Madrid', N'Barcelona', N'Valencia', N'Sevilla', N'Bilbao', N'Málaga', N'Zaragoza', N'Murcia', N'Vigo', N'Gijón'),
    CHOOSE(1 + r.r14 % 10, 'ES', 'FR', 'DE', 'IT', 'PT', 'GB', 'US', 'MX', 'AR', 'CL'),
    CASE WHEN r.r15 % 10 < 3 THEN NULL
         ELSE LEFT(REPLICATE(CAST(N'lorem ipsum dolor sit amet ' AS nvarchar(max)), 1 + r.r16 % 8), 1 + r.r17 % 200) END,
    CONCAT(N'{"k":', g.value, N',"tag":"x', g.value % 100, N'"}'),
    NEWID(),
    CAST(r.r18 % 30000 AS smallint),
    CASE WHEN r.r19 % 2 = 0 THEN NULL ELSE g.value * 3 END
  FROM GENERATE_SERIES(@from, @to) AS g
  CROSS APPLY (SELECT
      ABS(CAST(CHECKSUM(NEWID()) AS bigint)) AS r01, ABS(CAST(CHECKSUM(NEWID()) AS bigint)) AS r02, ABS(CAST(CHECKSUM(NEWID()) AS bigint)) AS r03,
      ABS(CAST(CHECKSUM(NEWID()) AS bigint)) AS r04, ABS(CAST(CHECKSUM(NEWID()) AS bigint)) AS r05, ABS(CAST(CHECKSUM(NEWID()) AS bigint)) AS r06,
      ABS(CAST(CHECKSUM(NEWID()) AS bigint)) AS r07, ABS(CAST(CHECKSUM(NEWID()) AS bigint)) AS r08, ABS(CAST(CHECKSUM(NEWID()) AS bigint)) AS r09,
      ABS(CAST(CHECKSUM(NEWID()) AS bigint)) AS r10, ABS(CAST(CHECKSUM(NEWID()) AS bigint)) AS r11, ABS(CAST(CHECKSUM(NEWID()) AS bigint)) AS r12,
      ABS(CAST(CHECKSUM(NEWID()) AS bigint)) AS r13, ABS(CAST(CHECKSUM(NEWID()) AS bigint)) AS r14, ABS(CAST(CHECKSUM(NEWID()) AS bigint)) AS r15,
      ABS(CAST(CHECKSUM(NEWID()) AS bigint)) AS r16, ABS(CAST(CHECKSUM(NEWID()) AS bigint)) AS r17, ABS(CAST(CHECKSUM(NEWID()) AS bigint)) AS r18,
      ABS(CAST(CHECKSUM(NEWID()) AS bigint)) AS r19) AS r
  OPTION (MAXDOP 1);
  SET @from = @to + 1;
END
GO
UPDATE STATISTICS dbo.bench_rows WITH FULLSCAN;
GO
SELECT COUNT_BIG(*) AS [rows] FROM dbo.bench_rows;
EXEC sp_spaceused 'dbo.bench_rows';
GO
