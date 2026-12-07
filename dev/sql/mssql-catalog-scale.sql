-- 5,000 tables and 500 views in schema "scale", to exercise the object explorer with a large catalog.
SET NOCOUNT ON;
GO
USE dbx;
GO
IF SCHEMA_ID('scale') IS NOT NULL
BEGIN
  DECLARE @drop nvarchar(max) = N'';
  SELECT @drop += N'DROP VIEW scale.' + QUOTENAME(name) + N';' FROM sys.views WHERE schema_id = SCHEMA_ID('scale');
  SELECT @drop += N'DROP TABLE scale.' + QUOTENAME(name) + N';' FROM sys.tables WHERE schema_id = SCHEMA_ID('scale');
  EXEC sp_executesql @drop;
  DROP SCHEMA scale;
END
GO
CREATE SCHEMA scale;
GO
DECLARE @i int = 1, @n nvarchar(5), @sql nvarchar(max);
WHILE @i <= 5000
BEGIN
  SET @n = RIGHT(CONCAT('00000', @i), 5);
  SET @sql = N'CREATE TABLE scale.t_' + @n + N' (id int NOT NULL PRIMARY KEY, name nvarchar(100) NOT NULL, qty int NULL, created_at datetimeoffset NULL DEFAULT SYSDATETIMEOFFSET(), amount decimal(12,2) NULL)';
  EXEC (@sql);
  SET @i += 1;
END
GO
DECLARE @i int = 1, @n nvarchar(5), @sql nvarchar(max);
WHILE @i <= 500
BEGIN
  SET @n = RIGHT(CONCAT('00000', @i), 5);
  SET @sql = N'CREATE VIEW scale.v_' + @n + N' AS SELECT id, name FROM scale.t_' + @n;
  EXEC (@sql);
  SET @i += 1;
END
GO
SELECT (SELECT COUNT(*) FROM sys.tables WHERE schema_id = SCHEMA_ID('scale')) AS tables, (SELECT COUNT(*) FROM sys.views WHERE schema_id = SCHEMA_ID('scale')) AS views;
GO
