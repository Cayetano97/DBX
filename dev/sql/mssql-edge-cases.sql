-- Tables that stress the table viewer: composite and text keys, gaps, no key, odd identifiers, every kind of type, huge values.
SET NOCOUNT ON;
GO
USE dbx;
GO
IF SCHEMA_ID('edge') IS NOT NULL
BEGIN
  DECLARE @drop nvarchar(max) = N'';
  SELECT @drop += N'DROP VIEW edge.' + QUOTENAME(name) + N';' FROM sys.views WHERE schema_id = SCHEMA_ID('edge');
  SELECT @drop += N'DROP TABLE edge.' + QUOTENAME(name) + N';' FROM sys.tables WHERE schema_id = SCHEMA_ID('edge');
  EXEC sp_executesql @drop;
  DROP SCHEMA edge;
END
GO
CREATE SCHEMA edge;
GO
-- Composite primary key, 200,000 rows.
CREATE TABLE edge.composite_pk (tenant int NOT NULL, region varchar(2) NOT NULL, seq int NOT NULL, payload nvarchar(50) NULL, CONSTRAINT pk_composite PRIMARY KEY (tenant, region, seq));
INSERT INTO edge.composite_pk (tenant, region, seq, payload)
SELECT t.value, r.region, s.value, CONCAT('p', t.value, r.region, s.value)
FROM GENERATE_SERIES(1, 20) t CROSS JOIN (VALUES ('eu'), ('us'), ('ap'), ('af'), ('sa')) r(region) CROSS JOIN GENERATE_SERIES(1, 2000) s;

-- Heap without any key.
CREATE TABLE edge.no_key (a int NULL, b nvarchar(50) NULL);
INSERT INTO edge.no_key SELECT value, CONCAT('row ', value) FROM GENERATE_SERIES(1, 50000);

-- Unique index instead of a primary key.
CREATE TABLE edge.unique_only (code varchar(20) NOT NULL, label nvarchar(50) NULL, n int NULL);
CREATE UNIQUE INDEX unique_only_code ON edge.unique_only (code);
INSERT INTO edge.unique_only SELECT CONCAT('c', RIGHT(CONCAT('000000', value), 6)), CONCAT('label ', value), value FROM GENERATE_SERIES(1, 30000);

-- Key values with gaps: position is a rank, not the id.
CREATE TABLE edge.gappy (id bigint NOT NULL PRIMARY KEY, v nvarchar(50) NULL);
INSERT INTO edge.gappy SELECT CAST(value AS bigint) * 7, CONCAT('v', value) FROM GENERATE_SERIES(1, 100000);

-- Text key in an order that differs from insertion order.
CREATE TABLE edge.text_key (code varchar(40) NOT NULL PRIMARY KEY, n int NULL);
INSERT INTO edge.text_key SELECT CONCAT('K', LOWER(CONVERT(varchar(32), HASHBYTES('MD5', CAST(value AS varchar(12))), 2))), value FROM GENERATE_SERIES(1, 20000);

-- Identifiers that need quoting.
CREATE TABLE edge.[My Table] ([Weird Col] int NOT NULL PRIMARY KEY, [select] nvarchar(20) NULL, [order] int NULL, [quote"d] nvarchar(20) NULL, [br]]acket] nvarchar(20) NULL);
INSERT INTO edge.[My Table] SELECT value, CONCAT('v', value), value % 7, CONCAT('q', value), CONCAT('b', value) FROM GENERATE_SERIES(1, 1000);

-- One column of (almost) every type.
CREATE TABLE edge.types_zoo (
  id int IDENTITY(1,1) PRIMARY KEY, ti tinyint NULL, si smallint NULL, i int NULL, bi bigint NULL, dec38 decimal(38,10) NULL, num numeric(10,2) NULL,
  mny money NULL, smny smallmoney NULL, f float NULL, r real NULL, b bit NULL, d date NULL, t time(7) NULL, dt datetime NULL, dt2 datetime2(7) NULL,
  sdt smalldatetime NULL, dto datetimeoffset(7) NULL, u uniqueidentifier NULL, bin binary(4) NULL, vbin varbinary(max) NULL, c char(5) NULL,
  vc varchar(20) NULL, nc nchar(5) NULL, nvc nvarchar(max) NULL, x xml NULL, rv rowversion
);
INSERT INTO edge.types_zoo (ti, si, i, bi, dec38, num, mny, smny, f, r, b, d, t, dt, dt2, sdt, dto, u, bin, vbin, c, vc, nc, nvc, x) VALUES
 (1, 2, 3, 4, 5.5, 6.25, 7.5, 8.5, 1.25, 2.5, 1, '2024-02-29', '13:45:10.1234567', '2024-02-29 13:45:10.123', '2024-02-29 13:45:10.1234567', '2024-02-29 13:45', '2024-02-29 13:45:10.1234567 +02:00',
  'A0EEBC99-9C0B-4EF8-BB6D-6BB9BD380A11', 0xDEADBEEF, 0xCAFE, 'ab', 'varchar', N'nchar', N'plain text', N'<root><x>1</x></root>'),
 (NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL),
 (255, -32768, -2147483648, 9223372036854775807, 123456789012345678.1234567890, -99999999.99, 922337203685477.5807, -214748.3648, 1.7976931348623157E+308, 1.5E-10, 0, '0001-01-01', '00:00:00', '1753-01-01', '0001-01-01 00:00:00.0000000', '1900-01-01', '9999-12-31 23:59:59.9999999 +14:00',
  'FFFFFFFF-FFFF-FFFF-FFFF-FFFFFFFFFFFF', 0x00000000, 0x, '', '', N'', N'', N'<a/>'),
 (0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, '2000-01-01', '23:59:59', '2000-01-01', '2000-01-01', '2000-01-01', '2000-01-01 00:00:00 +00:00',
  '00000000-0000-0000-0000-000000000000', 0x00, 0x00, 'x', 'line1' + CHAR(10) + 'line2' + CHAR(9) + 'tab', N'üñíç', N'üñíçødé 😀 "quoted" back\slash ''single''', N'<p>text</p>');

-- Values far bigger than a cell can show.
CREATE TABLE edge.long_values (id int NOT NULL PRIMARY KEY, short nvarchar(50) NULL, huge nvarchar(max) NULL, bin varbinary(max) NULL, doc nvarchar(max) NULL, x xml NULL);
INSERT INTO edge.long_values
SELECT value, CONCAT('short ', value), CONCAT(REPLICATE(CAST(N'x' AS nvarchar(max)), 100000), value), CAST(REPLICATE(CAST(0xAB AS varbinary(max)), 100000) AS varbinary(max)),
  CONCAT(N'{"k":"', REPLICATE(CAST(N'y' AS nvarchar(max)), 10000), N'","i":', value, N'}'), CAST(CONCAT(N'<r>', REPLICATE(CAST(N'z' AS nvarchar(max)), 20000), N'</r>') AS xml)
FROM GENERATE_SERIES(1, 20);

-- Binary columns that hold text: XML as SQL Server stores it (UTF-16 with a byte order mark), UTF-16 without one, UTF-8 (as hex, with accents),
-- a code page, JSON, and a value that is not text.
CREATE TABLE edge.binary_text (id int NOT NULL PRIMARY KEY, label varchar(30) NOT NULL, payload varbinary(max) NOT NULL);
INSERT INTO edge.binary_text VALUES
 (1, 'utf16le-bom-xml', CAST(CAST(N'<order id="7"><line sku="A1" qty="2"/><note>x</note></order>' AS xml) AS varbinary(max))),
 (2, 'utf16le-xml', CAST(N'<order id="7"><line sku="A1" qty="2"/><note>x</note></order>' AS varbinary(max))),
 (3, 'utf8-xml', CONVERT(varbinary(max), '3C6F726465722069643D2237223E3C6E6F74653EC3A920C3B13C2F6E6F74653E3C2F6F726465723E', 2)),
 (4, 'code-page', CAST('Peña, camión' AS varbinary(max))),
 (5, 'not-text', 0xDEADBEEF),
 (6, 'json', CAST('{"a":[1,2]}' AS varbinary(max)));
GO
-- 100 columns.
DECLARE @cols nvarchar(max) = N'', @vals nvarchar(max) = N'', @i int = 1;
WHILE @i <= 99
BEGIN
  SET @cols += N', c' + RIGHT(CONCAT('000', @i), 3) + N' int NULL';
  SET @vals += N', (value * ' + CAST(@i AS nvarchar(10)) + N') % 1000';
  SET @i += 1;
END
EXEC (N'CREATE TABLE edge.wide (id int NOT NULL PRIMARY KEY' + @cols + N')');
EXEC (N'INSERT INTO edge.wide SELECT value' + @vals + N' FROM GENERATE_SERIES(1, 1000)');
GO
-- Empty and single-row tables.
CREATE TABLE edge.empty_table (id int NOT NULL PRIMARY KEY, v nvarchar(20) NULL);
CREATE TABLE edge.one_row (id int NOT NULL PRIMARY KEY, v nvarchar(20) NULL);
INSERT INTO edge.one_row VALUES (1, N'only');
GO
-- A view (no key).
CREATE VIEW edge.v_composite AS SELECT tenant, region, seq FROM edge.composite_pk WHERE seq <= 10;
GO
SELECT t.name, SUM(p.rows) AS est FROM sys.tables t JOIN sys.partitions p ON p.object_id = t.object_id AND p.index_id IN (0, 1) WHERE t.schema_id = SCHEMA_ID('edge') GROUP BY t.name ORDER BY 1;
GO
