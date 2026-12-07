// SQL Server catalog query variants: row-count source and primary-key lookup, on a database with 5,500 objects.
import { Connection, Request, TYPES } from 'tedious';
import { devEnv } from './env.ts';
import { measure, ms } from './util.ts';

const env = devEnv();
const connection = await new Promise<Connection>((resolve, reject) => {
  const c = new Connection({
    server: '127.0.0.1',
    authentication: { type: 'default', options: { userName: 'sa', password: env.DBX_MSSQL_PASSWORD } },
    options: { port: 41433, database: 'dbx', encrypt: true, trustServerCertificate: true, rowCollectionOnRequestCompletion: false },
  });
  c.connect((err) => (err ? reject(err) : resolve(c)));
});

const run = (sql: string, params: [string, (typeof TYPES)[keyof typeof TYPES], unknown][] = []) =>
  new Promise<number>((resolve, reject) => {
    let n = 0;
    const request = new Request(sql, (err) => (err ? reject(err) : resolve(n)));
    for (const [name, type, value] of params) request.addParameter(name, type, value as never);
    request.on('row', () => n++);
    connection.execSql(request);
  });

const objects = (counts: string) => `
  SELECT o.name, o.type, ps.n
  FROM sys.objects o
  JOIN sys.schemas s ON s.schema_id = o.schema_id
  LEFT JOIN (${counts}) ps ON ps.object_id = o.object_id AND o.type = 'U'
  WHERE s.name = @schema AND o.type IN ('U', 'V') AND o.is_ms_shipped = 0`;

const variants: Record<string, string> = {
  'objects: dm_db_partition_stats (grouped)': objects('SELECT object_id, SUM(row_count) AS n FROM sys.dm_db_partition_stats WHERE index_id IN (0, 1) GROUP BY object_id'),
  'objects: sys.partitions (grouped)': objects('SELECT object_id, SUM(rows) AS n FROM sys.partitions WHERE index_id IN (0, 1) GROUP BY object_id'),
  'objects: no row counts': `SELECT o.name, o.type, NULL FROM sys.objects o JOIN sys.schemas s ON s.schema_id = o.schema_id WHERE s.name = @schema AND o.type IN ('U', 'V') AND o.is_ms_shipped = 0`,
};

for (const schema of ['dbo', 'scale']) {
  console.log(`\nschema ${schema}`);
  for (const [name, sql] of Object.entries(variants)) {
    const stat = await measure(() => run(sql, [['schema', TYPES.NVarChar, schema]]), { warmup: 2, runs: 12 });
    console.log(`  ${name.padEnd(42)} median ${ms(stat.median).padStart(6)} ms  p95 ${ms(stat.p95).padStart(6)} ms`);
  }
}

const COLUMNS_JOIN = `
  SELECT c.name, TYPE_NAME(c.user_type_id), c.is_nullable, CASE WHEN ic.column_id IS NULL THEN 0 ELSE 1 END
  FROM sys.columns c
  LEFT JOIN sys.indexes i ON i.object_id = c.object_id AND i.is_primary_key = 1
  LEFT JOIN sys.index_columns ic ON ic.object_id = c.object_id AND ic.index_id = i.index_id AND ic.column_id = c.column_id
  WHERE c.object_id = OBJECT_ID(@rel) ORDER BY c.column_id`;
const COLUMNS_EXISTS = `
  SELECT c.name, TYPE_NAME(c.user_type_id), c.is_nullable,
    CASE WHEN EXISTS (
      SELECT 1 FROM sys.indexes i JOIN sys.index_columns ic ON ic.object_id = i.object_id AND ic.index_id = i.index_id
      WHERE i.object_id = c.object_id AND i.is_primary_key = 1 AND ic.column_id = c.column_id) THEN 1 ELSE 0 END
  FROM sys.columns c WHERE c.object_id = OBJECT_ID(@rel) ORDER BY c.column_id`;

console.log('\ncolumns of dbo.bench_rows');
for (const [name, sql, params] of [
  ['join (current)', COLUMNS_JOIN, [['rel', TYPES.NVarChar, '[dbo].[bench_rows]']]],
  ['exists', COLUMNS_EXISTS, [['rel', TYPES.NVarChar, '[dbo].[bench_rows]']]],
] as [string, string, [string, (typeof TYPES)[keyof typeof TYPES], unknown][]][]) {
  const stat = await measure(() => run(sql, params), { warmup: 2, runs: 12 });
  console.log(`  ${name.padEnd(42)} median ${ms(stat.median).padStart(6)} ms  p95 ${ms(stat.p95).padStart(6)} ms`);
}
connection.close();
