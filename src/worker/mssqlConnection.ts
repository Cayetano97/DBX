import { tr } from '../shared/translate.ts';
import { Connection, Request, TYPES } from 'tedious';
import { checkCsvOptions, insist, writeCsv, type RowSource } from './csv.ts';
import { RowQueue, rowChars } from './rowQueue.ts';
import { ViewController, type ViewEngine, type ViewSql } from './view.ts';
import { errorText } from './errors.ts';
import { openMssqlQuery } from './mssqlQuery.ts';
import type { Cell } from '../shared/codec.ts';
import { CHECKPOINT_STEP, MAX_KEY_COLUMNS, MAX_WINDOW, OFFSET_LIMIT, openPair, warmSide, pickColumns, writeLimits, type DbConnection, type QuerySession, type TableRows, type TableSession, type WindowResult } from './engine.ts';
import { mssqlDefinition, mssqlTableDefinition, mssqlTriggers, type MssqlRun } from './mssqlDdl.ts';
import type { ApplyDdlResult, ApplyResult, ColumnInfo, ColumnWrite, ConnectionConfig, CsvResult, ForeignKeyInfo, FunctionInfo, KeyKind, ObjectInfo, ObjectKind, Positioning, WriteInfo, WriteOp } from './protocol.ts';
import {
  mssqlKeyEquals,
  mssqlKeyExpr,
  mssqlKeyIsVarchar,
  mssqlKeyPredicate,
  mssqlKind,
  mssqlPositionable,
  mssqlSelectExpr,
  mssqlTypeDisplay,
  quoteMssql as quote,
  type MssqlColumn,
} from './sql.ts';
import { buildStatements, conflictMessage, previewSql, WriteError, type Statement, type WriteShape } from './writeSql.ts';

function toCell(v: unknown): Cell {
  if (v === null || v === undefined) return null;
  if (typeof v === 'string') return v;
  if (v instanceof Date) return v.toISOString();
  if (Buffer.isBuffer(v)) return `0x${v.toString('hex')}`;
  return String(v);
}

type Param = [name: string, type: (typeof TYPES)[keyof typeof TYPES], value: unknown];

function run(connection: Connection, sql: string, params: Param[]): Promise<Cell[][]> {
  return new Promise((resolve, reject) => {
    const out: Cell[][] = [];
    const request = new Request(sql, (err) => (err ? reject(err) : resolve(out)));
    for (const [name, type, value] of params) request.addParameter(name, type, value as never);
    request.on('row', (columns: { value: unknown }[]) => {
      const row = new Array<Cell>(columns.length);
      for (let i = 0; i < columns.length; i++) row[i] = toCell(columns[i].value);
      out.push(row);
    });
    connection.execSql(request);
  });
}

/** Runs a statement that returns no rows and says how many it changed. */
function execute(connection: Connection, sql: string, params: Param[]): Promise<number> {
  return new Promise((resolve, reject) => {
    const request = new Request(sql, (err, rowCount) => (err ? reject(err) : resolve(rowCount ?? 0)));
    for (const [name, type, value] of params) request.addParameter(name, type, value as never);
    connection.execSql(request);
  });
}

/**
 * Runs a plain batch (no sp_executesql around it). Session settings and transaction control belong here: inside
 * sp_executesql a SET is undone when the call returns, and BEGIN TRANSACTION without its COMMIT is an error.
 */
function executeBatch(connection: Connection, sql: string): Promise<void> {
  return new Promise((resolve, reject) => {
    connection.execSqlBatch(new Request(sql, (err) => (err ? reject(err) : resolve())));
  });
}

// tedious runs one request at a time per connection and fails the second one outright, so callers queue here.
export class Serial {
  readonly connection: Connection;
  private tail: Promise<unknown> = Promise.resolve();
  /** False once the connection has ended (the server dropped it, or it was closed). */
  alive = true;

  constructor(connection: Connection) {
    this.connection = connection;
    connection.once('end', () => (this.alive = false));
  }

  rows(sql: string, params: Param[] = []): Promise<Cell[][]> {
    const result = this.tail.then(() => run(this.connection, sql, params));
    this.tail = result.catch(() => {});
    return result;
  }

  exec(sql: string, params: Param[] = []): Promise<number> {
    const result = this.tail.then(() => execute(this.connection, sql, params));
    this.tail = result.catch(() => {});
    return result;
  }

  batch(sql: string): Promise<void> {
    const result = this.tail.then(() => executeBatch(this.connection, sql));
    this.tail = result.catch(() => {});
    return result;
  }

  /** Runs a batch whose events the caller listens to (attached to the request before it is sent); queued like the rest. */
  stream(sql: string, attach: (request: Request) => void): Promise<void> {
    const result = this.tail.then(
      () =>
        new Promise<void>((resolve, reject) => {
          const request = new Request(sql, (err) => (err ? reject(err) : resolve()));
          attach(request);
          this.connection.execSqlBatch(request);
        }),
    );
    this.tail = result.catch(() => {});
    return result;
  }

  /** Tells the server to stop the batch that is running (an attention signal); false when there is none. */
  cancel(): boolean {
    return this.connection.cancel();
  }

  close(): Promise<void> {
    return new Promise((resolve) => {
      this.connection.once('end', () => resolve());
      this.connection.close();
      setTimeout(resolve, 1000);
    });
  }
}

function open(config: ConnectionConfig): Promise<Serial> {
  return new Promise((resolve, reject) => {
    const connection = new Connection({
      server: config.host,
      authentication: { type: 'default', options: { userName: config.user, password: config.password } },
      options: {
        port: config.port,
        database: config.database,
        encrypt: config.encrypt ?? true,
        trustServerCertificate: config.trustServerCertificate ?? false,
        ...(config.serverName ? { serverName: config.serverName } : {}),
        ...(config.tls && (config.tls.ca || config.tls.cert || config.tls.key) ? { cryptoCredentialsDetails: { ...(config.tls.ca ? { ca: config.tls.ca } : {}), ...(config.tls.cert ? { cert: config.tls.cert } : {}), ...(config.tls.key ? { key: config.tls.key } : {}) } } : {}),
        connectTimeout: config.connectTimeoutMs ?? 15_000,
        rowCollectionOnRequestCompletion: false,
        useUTC: true,
        requestTimeout: 0,
      },
    });
    // A dropped idle connection emits 'error'; unhandled it would take the whole worker down.
    connection.on('error', () => {});
    connection.connect((err) => (err ? reject(err) : resolve(new Serial(connection))));
  });
}

const SCHEMAS = "SELECT name FROM sys.schemas WHERE name NOT IN ('sys', 'INFORMATION_SCHEMA', 'guest') AND name NOT LIKE 'db[_]%'";
const ALL_SCHEMAS = 'SELECT name FROM sys.schemas';

// Online databases this login can enter; the four system ones (database_id 1-4) go last.
const DATABASES = 'SELECT name FROM sys.databases WHERE state = 0 AND HAS_DBACCESS(name) = 1 ORDER BY CASE WHEN database_id <= 4 THEN 1 ELSE 0 END, name';

// sys.partitions only needs metadata visibility; dm_db_partition_stats would demand VIEW DATABASE STATE.
const OBJECTS = `
  SELECT o.name, o.type, ps.n
  FROM sys.objects o
  JOIN sys.schemas s ON s.schema_id = o.schema_id
  LEFT JOIN (
    SELECT object_id, SUM(rows) AS n FROM sys.partitions WHERE index_id IN (0, 1) GROUP BY object_id
  ) ps ON ps.object_id = o.object_id AND o.type = 'U'
  WHERE s.name = @schema AND o.type IN ('U', 'V') AND o.is_ms_shipped = 0`;

const COLUMNS = `
  SELECT c.name, COALESCE(TYPE_NAME(c.system_type_id), TYPE_NAME(c.user_type_id)), c.max_length, c.precision, c.scale, c.is_nullable,
         CASE WHEN ic.column_id IS NULL THEN 0 ELSE 1 END
  FROM sys.columns c
  LEFT JOIN sys.indexes i ON i.object_id = c.object_id AND i.is_primary_key = 1
  LEFT JOIN sys.index_columns ic ON ic.object_id = c.object_id AND ic.index_id = i.index_id AND ic.column_id = c.column_id
  WHERE c.object_id = OBJECT_ID(@rel)
  ORDER BY c.column_id`;

// What IntelliSense asks besides the tree's catalog. Routines: scalar, inline and multi-statement table-valued, CLR aggregate, procedure.
const ROUTINE_TYPES = "'FN', 'IF', 'TF', 'P', 'AF', 'FS', 'FT'";

// The routines and their parameters in one query (a row for each parameter, one with NULLs for a routine that has none): one round trip.
const ROUTINES = `
  SELECT o.object_id, o.name, o.type, p.parameter_id, p.name, TYPE_NAME(p.user_type_id), p.max_length, p.precision, p.scale, p.is_output
  FROM sys.objects o
  JOIN sys.schemas s ON s.schema_id = o.schema_id
  LEFT JOIN sys.parameters p ON p.object_id = o.object_id
  WHERE s.name = @schema AND o.type IN (${ROUTINE_TYPES}) AND o.is_ms_shipped = 0
  ORDER BY o.name, o.object_id, p.parameter_id`;

// One row per column of each key that touches the table, from either side.
const FOREIGN_KEYS = `
  SELECT fk.name, SCHEMA_NAME(pt.schema_id), pt.name, pc.name, SCHEMA_NAME(rt.schema_id), rt.name, rc.name
  FROM sys.foreign_keys fk
  JOIN sys.foreign_key_columns fkc ON fkc.constraint_object_id = fk.object_id
  JOIN sys.tables pt ON pt.object_id = fk.parent_object_id
  JOIN sys.tables rt ON rt.object_id = fk.referenced_object_id
  JOIN sys.columns pc ON pc.object_id = fkc.parent_object_id AND pc.column_id = fkc.parent_column_id
  JOIN sys.columns rc ON rc.object_id = fkc.referenced_object_id AND rc.column_id = fkc.referenced_column_id
  WHERE fk.parent_object_id = OBJECT_ID(@rel) OR fk.referenced_object_id = OBJECT_ID(@rel)
  ORDER BY fk.name, pt.name, fkc.constraint_column_id`;

// The primary key, or failing that the smallest unique index without NULLs and without a filter.
const KEY_INDEX = `
  SELECT TOP (1) i.index_id, i.is_primary_key
  FROM sys.indexes i
  WHERE i.object_id = OBJECT_ID(@rel) AND i.is_unique = 1 AND i.has_filter = 0 AND i.is_hypothetical = 0 AND i.type IN (1, 2)
    AND (i.is_primary_key = 1 OR NOT EXISTS (
      SELECT 1 FROM sys.index_columns ic JOIN sys.columns c ON c.object_id = ic.object_id AND c.column_id = ic.column_id
      WHERE ic.object_id = i.object_id AND ic.index_id = i.index_id AND ic.is_included_column = 0 AND c.is_nullable = 1))
  ORDER BY i.is_primary_key DESC, CASE WHEN i.type = 1 THEN 0 ELSE 1 END,
           (SELECT COUNT(*) FROM sys.index_columns x WHERE x.object_id = i.object_id AND x.index_id = i.index_id AND x.is_included_column = 0), i.index_id`;

const KEY_COLUMNS = `
  SELECT c.name
  FROM sys.index_columns ic JOIN sys.columns c ON c.object_id = ic.object_id AND c.column_id = ic.column_id
  WHERE ic.object_id = OBJECT_ID(@rel) AND ic.index_id = @idx AND ic.is_included_column = 0
  ORDER BY ic.key_ordinal`;

const WRITE_COLUMNS = `
  SELECT c.is_computed, c.is_identity, c.default_object_id, COALESCE(TYPE_NAME(c.system_type_id), TYPE_NAME(c.user_type_id))
  FROM sys.columns c
  WHERE c.object_id = OBJECT_ID(@rel)
  ORDER BY c.column_id`;

const PRIVILEGES = `
  SELECT HAS_PERMS_BY_NAME(@rel, 'OBJECT', 'INSERT'), HAS_PERMS_BY_NAME(@rel, 'OBJECT', 'UPDATE'), HAS_PERMS_BY_NAME(@rel, 'OBJECT', 'DELETE'),
         CASE WHEN DATABASEPROPERTYEX(DB_NAME(), 'Updateability') = 'READ_ONLY' THEN 1 ELSE 0 END`;

// Types whose values cannot be sent as text and converted back by the server (or have no usable comparison).
const NOT_WRITABLE = new Set(['timestamp', 'geography', 'geometry', 'hierarchyid', 'sql_variant', 'text', 'ntext', 'image']);

/** Rows read from the server at a time when a table is written to a file, and far past any value a file is cut at. */
const EXPORT_BATCH = 5000;
/** A row of text is also counted in characters: this much waiting makes the server wait, and a batch is taken at a quarter of it, so rows of big values do not pile up by the gigabyte. */
const EXPORT_WEIGHT = { pause: 32_000_000, batch: 8_000_000 };
const EXPORT_CAP = 1_000_000_000;

// Far past any cell the viewer would ever show; this only bounds what a single "full value" request can pull.
const FULL_CELL_CHARS = 16_000_000;

const yes = (cell: Cell): boolean => cell === 'true' || cell === '1';

/** Runs a SELECT on a connection of its own and hands its rows over as the file takes them. Closing the source ends the connection. */
async function mssqlRowSource(config: ConnectionConfig, text: string, signal: AbortSignal): Promise<RowSource> {
  const connection = await open(config);
  let request: Request | undefined;
  // the server sends as fast as it can: it is told to wait when the file is behind
  const queue = new RowQueue<Cell[]>(EXPORT_BATCH, EXPORT_BATCH * 4, EXPORT_BATCH, { pause: () => request?.pause(), resume: () => request?.resume() }, EXPORT_WEIGHT);
  const reading = connection
    .stream(text, (r) => {
      request = r;
      r.on('row', (columns: { value: unknown }[]) => {
        const row = new Array<Cell>(columns.length);
        for (let i = 0; i < columns.length; i++) row[i] = toCell(columns[i].value);
        queue.push(row, rowChars(row));
      });
    })
    .then(
      () => queue.end(),
      (err: unknown) => queue.end(err instanceof Error ? err : new Error(String(err))),
    );
  // (an attention signal that arrives before the request has started is lost: it is sent again until the export is over)
  let release: (() => void) | undefined;
  const stop = () => (release = insist(() => void connection.cancel()));
  signal.addEventListener('abort', stop, { once: true });
  if (signal.aborted) stop();
  return {
    batches: () => queue,
    async close() {
      signal.removeEventListener('abort', stop);
      release?.();
      connection.cancel();
      await reading;
      await connection.close();
    },
  };
}

export async function connectMssql(config: ConnectionConfig): Promise<DbConnection> {
  const meta = await open(config);
  let serverVersion = '';
  try {
    const info = await meta.rows("SELECT CAST(SERVERPROPERTY('ProductVersion') AS nvarchar(50)), CAST(SERVERPROPERTY('Edition') AS nvarchar(100))");
    serverVersion = `${info[0][0]} (${info[0][1]})`;
  } catch (err) {
    await meta.close();
    throw err;
  }

  async function mssqlColumns(schema: string, object: string): Promise<MssqlColumn[]> {
    const res = await meta.rows(COLUMNS, [['rel', TYPES.NVarChar, `${quote(schema)}.${quote(object)}`]]);
    return res.map((r) => {
      const typeName = r[1]!;
      const maxLength = Number(r[2]);
      return {
        name: r[0]!,
        typeName,
        maxLength,
        type: mssqlTypeDisplay(typeName, maxLength, Number(r[3]), Number(r[4])),
        nullable: r[5] === 'true' || r[5] === '1',
        isKey: r[6] === '1',
        kind: mssqlKind(typeName),
      };
    });
  }

  const publicColumn = ({ name, type, nullable, isKey, kind }: MssqlColumn): ColumnInfo => ({ name, type, nullable, isKey, kind });

  const rows: MssqlRun = (sql, params) => meta.rows(sql, Object.entries(params).map(([name, value]): Param => [name, TYPES.NVarChar, value]));

  return {
    serverVersion,
    async databases() {
      return (await meta.rows(DATABASES)).map((r) => r[0]!);
    },
    async schemas(includeSystem) {
      const res = await meta.rows(includeSystem ? ALL_SCHEMAS : SCHEMAS);
      return res.map((r) => ({ name: r[0]! }));
    },
    async objects(schema): Promise<ObjectInfo[]> {
      const res = await meta.rows(OBJECTS, [['schema', TYPES.NVarChar, schema]]);
      return res.map((r) => ({
        name: r[0]!,
        kind: r[1]!.trim() === 'V' ? 'view' : 'table',
        estimatedRows: r[2] === null ? null : Number(r[2]),
      }));
    },
    async columns(schema, object) {
      return (await mssqlColumns(schema, object)).map(publicColumn);
    },
    async context() {
      const res = await meta.rows('SELECT DB_NAME(), SCHEMA_NAME()');
      const schema = res[0]?.[1] ?? 'dbo';
      return { database: res[0]?.[0] ?? '', searchPath: schema === 'dbo' ? ['dbo'] : [schema, 'dbo'] };
    },
    async functions(schema) {
      const rows = await meta.rows(ROUTINES, [['schema', TYPES.NVarChar, schema]]);
      // a row for each parameter of each routine, the routines in order: the parameters are put together as they go by (parameter 0 is the result)
      const routines = new Map<string, { name: string; type: string; args: string[]; result: string }>();
      for (const r of rows) {
        const routine = routines.get(r[0]!) ?? routines.set(r[0]!, { name: r[1]!, type: r[2]!.trim(), args: [], result: '' }).get(r[0]!)!;
        if (r[3] === null) continue;
        const type = mssqlTypeDisplay(r[5]!, Number(r[6]), Number(r[7]), Number(r[8]));
        if (Number(r[3]) === 0) routine.result = type;
        else routine.args.push(`${r[4]} ${type}${yes(r[9]) ? ' OUTPUT' : ''}`);
      }
      return [...routines].map(([id, routine]): FunctionInfo => {
        const kind: FunctionInfo['kind'] = routine.type === 'P' ? 'procedure' : routine.type === 'AF' ? 'aggregate' : 'function';
        return { name: routine.name, kind, args: routine.args.join(', '), returns: routine.type === 'P' ? '' : routine.type === 'IF' || routine.type === 'TF' || routine.type === 'FT' ? 'table' : routine.result, id };
      });
    },
    async triggers(schema) {
      return mssqlTriggers(rows, schema);
    },
    async tableDefinition(schema, object) {
      return mssqlTableDefinition(rows, schema, object);
    },
    async definition(schema, name, kind, id) {
      return mssqlDefinition(rows, schema, name, kind, id);
    },
    async applyDdl(statements): Promise<ApplyDdlResult> {
      // A connection of its own: the transaction must not share one with the catalog queries.
      let connection: Serial | undefined;
      let current = 0;
      try {
        connection = await open(config);
        // XACT_ABORT: any error rolls the whole transaction back by itself.
        await connection.batch(`SET LOCK_TIMEOUT ${writeLimits.lockTimeoutSeconds * 1000}; SET XACT_ABORT ON; BEGIN TRANSACTION`);
        for (; current < statements.length; current++) await connection.batch(statements[current]);
        await connection.batch('COMMIT TRANSACTION');
        return { ok: true };
      } catch (err) {
        await connection?.batch('IF @@TRANCOUNT > 0 ROLLBACK TRANSACTION').catch(() => {});
        return { ok: false, at: current, message: errorText(err) };
      } finally {
        await connection?.close();
      }
    },
    async foreignKeys(schema, object) {
      const res = await meta.rows(FOREIGN_KEYS, [['rel', TYPES.NVarChar, `${quote(schema)}.${quote(object)}`]]);
      const keys = new Map<string, ForeignKeyInfo>();
      for (const r of res) {
        const id = `${r[0]}\u0001${r[1]}\u0001${r[2]}`;
        const key = keys.get(id) ?? { name: r[0]!, schema: r[1]!, table: r[2]!, columns: [], refSchema: r[4]!, refTable: r[5]!, refColumns: [] };
        key.columns.push(r[3]!);
        key.refColumns.push(r[6]!);
        keys.set(id, key);
      }
      return [...keys.values()];
    },
    async openTable(schema, table, cap): Promise<TableSession> {
      const rel = `${quote(schema)}.${quote(table)}`;
      const relParam: Param = ['rel', TYPES.NVarChar, rel];
      // Opened while the catalog is read (its queries wait for each other on one connection, and a login with TLS takes longer than they do).
      const opening = openPair(() => open(config), (s) => s.close());
      opening.catch(() => {});
      const guard = <T>(work: Promise<T>): Promise<T> =>
        work.catch(async (err: unknown) => {
          await opening.then(([d, a]) => Promise.all([d.close().catch(() => {}), a.close().catch(() => {})]), () => {});
          throw err;
        });
      const base = await guard(mssqlColumns(schema, table));
      if (base.length === 0) return guard(Promise.reject(new Error(tr("Invalid object name '{0}.{1}'.", schema, table)))); // PostgreSQL's regclass cast already fails like this
      const [typeRow, estimate, keyIndex, writeRows, privRows] = await guard(Promise.all([
        meta.rows('SELECT type FROM sys.objects WHERE object_id = OBJECT_ID(@rel)', [relParam]),
        meta.rows('SELECT SUM(rows) FROM sys.partitions WHERE object_id = OBJECT_ID(@rel) AND index_id IN (0, 1)', [relParam]),
        meta.rows(KEY_INDEX, [relParam]),
        meta.rows(WRITE_COLUMNS, [relParam]),
        meta.rows(PRIVILEGES, [relParam]),
      ]));
      const objectKind: ObjectKind = typeRow[0]?.[0]?.trim() === 'V' ? 'view' : 'table';
      let keyNames: string[] = [];
      let keyKind: KeyKind = 'none';
      if (keyIndex[0]) {
        keyNames = (await guard(meta.rows(KEY_COLUMNS, [relParam, ['idx', TYPES.Int, Number(keyIndex[0][0])]]))).map((r) => r[0]!);
        keyKind = keyIndex[0][1] === '1' || keyIndex[0][1] === 'true' ? 'primary' : 'unique';
      }
      const cols = base.map((c) => ({ ...c, isKey: keyNames.includes(c.name) }));
      const keyCols = keyNames.map((n) => cols.find((c) => c.name === n)!);
      // Computed and identity columns are the server's; the rest can be written unless the type cannot travel as text.
      const writeColumns = writeRows.map((r): ColumnWrite => {
        const computed = yes(r[0]);
        const identity = yes(r[1]);
        const locked = computed || identity || NOT_WRITABLE.has(String(r[3]).toLowerCase());
        return { insertable: !locked, updatable: !locked, hasDefault: (r[2] !== null && r[2] !== '0') || identity || computed };
      });
      const readOnlyDatabase = privRows[0]?.[3] === '1';
      const grant = (i: number) => privRows[0]?.[i] === '1' && !readOnlyDatabase;
      // A key that cannot be compared exactly as text (floats, binary...) could address the wrong row, or none.
      const badKey = keyCols.find((c) => c.typeName === 'float' || c.typeName === 'real' || !mssqlPositionable([c]));
      const write: WriteInfo = {
        privileges: { insert: grant(0), update: grant(1), delete: grant(2) },
        columns: writeColumns,
        blocked: badKey ? tr('The key column "{0}" is {1}, which cannot identify a row reliably.', badKey.name, badKey.type) : undefined,
      };
      const shape: WriteShape = { engine: 'mssql', rel, columns: cols, write: writeColumns, keyColumns: keyNames, cap };
      const list = cols.map((c) => mssqlSelectExpr(c, cap)).join(', ');
      const order = keyNames.map(quote).join(', ');
      const [data, aux] = await opening;
      let side: Promise<Serial> | undefined;
      const sideConnection = () => (side ??= open(config));
      // Writes get a connection of their own, opened by the first save: a transaction must not share one with window reads.
      let writer: Promise<Serial> | undefined;
      const writeConnection = async (): Promise<Serial> => {
        if (writer && !(await writer.catch(() => undefined))?.alive) writer = undefined;
        writer ??= open(config).catch((err: unknown) => {
          writer = undefined;
          throw err;
        });
        return writer;
      };
      let applying: Promise<unknown> = Promise.resolve();
      const applyNow = async (ops: WriteOp[]): Promise<ApplyResult> => {
        let statements: Statement[];
        try {
          statements = buildStatements(shape, ops);
        } catch (err) {
          return { ok: false, at: err instanceof WriteError ? err.op : 0, kind: 'error', message: errorText(err) };
        }
        if (statements.length === 0) return { ok: true, affected: 0 };
        let current = 0;
        let connection: Serial | undefined;
        try {
          connection = await writeConnection();
          // XACT_ABORT: any error rolls the whole transaction back by itself.
          await connection.batch(`SET LOCK_TIMEOUT ${writeLimits.lockTimeoutSeconds * 1000}; SET XACT_ABORT ON; BEGIN TRANSACTION`);
          for (const statement of statements) {
            current = statement.op;
            const changed = await connection.exec(
              statement.sql,
              statement.params.map((p, i): Param => [`p${i + 1}`, p.type === 'varchar' ? TYPES.VarChar : TYPES.NVarChar, p.value]),
            );
            if (changed !== 1) {
              await connection.batch('ROLLBACK TRANSACTION');
              return { ok: false, at: statement.op, kind: 'conflict', message: conflictMessage(statement) };
            }
          }
          await connection.batch('COMMIT TRANSACTION');
          return { ok: true, affected: statements.length };
        } catch (err) {
          await connection?.batch('IF @@TRANCOUNT > 0 ROLLBACK TRANSACTION').catch(() => {});
          return { ok: false, at: current, kind: 'error', message: errorText(err) };
        }
      };
      const keyParams = (values: string[]): Param[] => keyCols.map((c, i) => [`k${i}`, mssqlKeyIsVarchar(c) ? TYPES.VarChar : TYPES.NVarChar, values[i]]);
      const keyParamNames = keyCols.map((_, i) => `@k${i}`);

      let checkpoints: string[][] | null = null;
      let positioning: Positioning = 'unavailable';
      let ready: Promise<void> | undefined;
      if (keyCols.length > 0 && keyCols.length <= MAX_KEY_COLUMNS && mssqlPositionable(keyCols)) {
        positioning = 'building';
        const exprs = keyCols.map((c) => mssqlKeyExpr(c, 's.')).join(', ');
        ready = aux
          .rows(`SELECT ${exprs} FROM (SELECT ${order}, ROW_NUMBER() OVER (ORDER BY ${order}) AS rn FROM ${rel}) s WHERE rn % @step = 1`, [['step', TYPES.Int, CHECKPOINT_STEP]])
          .then((r) => {
            checkpoints = r as string[][];
            positioning = 'ready';
          })
          .catch(() => {
            positioning = 'unavailable';
          })
          .finally(() => aux.close());
      } else void aux.close();

      // The table as it is: windows by the key's checkpoints.
      const plainWindow = async (start: number, count: number): Promise<WindowResult> => {
        const n = Math.min(Math.max(1, count), MAX_WINDOW);
        // A deep OFFSET would hog the data connection for seconds; the checkpoints are only moments away.
        if (positioning === 'building' && start >= OFFSET_LIMIT && ready) await ready;
        const t = performance.now();
        const ck = checkpoints;
        if (ck && ck.length > 0) {
          const k = Math.min(Math.floor(start / CHECKPOINT_STEP), ck.length - 1);
          const res = await data.rows(
            `SELECT ${list} FROM ${rel} WHERE ${mssqlKeyPredicate(keyNames, keyParamNames)} ORDER BY ${order} OFFSET @skip ROWS FETCH NEXT @n ROWS ONLY`,
            [...keyParams(ck[k]), ['skip', TYPES.BigInt, start - k * CHECKPOINT_STEP], ['n', TYPES.Int, n]],
          );
          return { rows: res, strategy: 'checkpoint', positioning, queryMs: performance.now() - t };
        }
        const res = await data.rows(`SELECT ${list} FROM ${rel} ORDER BY ${order || '(SELECT NULL)'} OFFSET @skip ROWS FETCH NEXT @n ROWS ONLY`, [
          ['skip', TYPES.BigInt, start],
          ['n', TYPES.Int, n],
        ]);
        return { rows: res, strategy: 'offset', positioning, queryMs: performance.now() - t };
      };
      const plainCount = async (limit?: number): Promise<{ count: number; exact: boolean }> => {
        const connection = await sideConnection();
        if (limit === undefined) return { count: Number((await connection.rows(`SELECT COUNT_BIG(*) FROM ${rel}`))[0][0]), exact: true };
        const probed = Number((await connection.rows(`SELECT COUNT_BIG(*) FROM (SELECT TOP (@n) 1 AS x FROM ${rel}) s`, [['n', TYPES.BigInt, limit + 1]]))[0][0]);
        return probed > limit ? { count: limit, exact: false } : { count: probed, exact: true };
      };

      // The table sorted and filtered (view.ts decides what to do when; this is what each step says in SQL).
      const orderPart = (sql: ViewSql) => `ORDER BY ${sql.orderBy || '(SELECT NULL)'}`;
      // A temporary table on a connection of its own: the key of each row of the view and its place in the order.
      let viewConn: Promise<Serial> | undefined;
      const viewConnection = () => (viewConn ??= open(config));
      let building: Promise<void> | undefined;
      const keyAliases = keyNames.map((_, i) => `_dbx_k${i}`);
      const dropOrder = "IF OBJECT_ID('tempdb..#dbx_view') IS NOT NULL DROP TABLE #dbx_view";
      const viewEngine: ViewEngine = {
        async head(sql, limit) {
          return data.rows(`SELECT TOP (@n) ${list} FROM ${rel} ${sql.where} ${orderPart(sql)}`, [['n', TYPES.Int, limit]]);
        },
        async offsetWindow(sql, start, count) {
          return data.rows(`SELECT ${list} FROM ${rel} ${sql.where} ${orderPart(sql)} OFFSET @skip ROWS FETCH NEXT @n ROWS ONLY`, [
            ['skip', TYPES.BigInt, start],
            ['n', TYPES.Int, count],
          ]);
        },
        materialize(sql) {
          const run = (async () => {
            const connection = await viewConnection();
            await connection.batch(dropOrder);
            await connection.batch(
              `SELECT ${keyNames.map((k, i) => `${quote(k)} AS ${keyAliases[i]}`).join(', ')}, ROW_NUMBER() OVER (ORDER BY ${sql.orderBy}) AS _dbx_pos INTO #dbx_view FROM ${rel} ${sql.where}`,
            );
            await connection.batch('CREATE UNIQUE CLUSTERED INDEX dbx_view_pos ON #dbx_view (_dbx_pos)');
            return Number((await connection.rows('SELECT COUNT_BIG(*) FROM #dbx_view'))[0][0]);
          })();
          const tracked = run.then(
            () => {},
            () => {},
          );
          building = tracked;
          void tracked.then(() => building === tracked && (building = undefined));
          return run;
        },
        async materializedWindow(start, count) {
          const connection = await viewConnection();
          const on = keyNames.map((k, i) => `${rel}.${quote(k)} = v.${keyAliases[i]}`).join(' AND ');
          return connection.rows(`SELECT ${list} FROM #dbx_view v JOIN ${rel} ON ${on} WHERE v._dbx_pos > @a AND v._dbx_pos <= @b ORDER BY v._dbx_pos`, [
            ['a', TYPES.BigInt, start],
            ['b', TYPES.BigInt, start + count],
          ]);
        },
        async countRows(sql, limit) {
          const connection = await sideConnection();
          if (limit === undefined) return { count: Number((await connection.rows(`SELECT COUNT_BIG(*) FROM ${rel} ${sql.where}`))[0][0]), exact: true };
          const probed = Number((await connection.rows(`SELECT COUNT_BIG(*) FROM (SELECT TOP (@n) 1 AS x FROM ${rel} ${sql.where}) s`, [['n', TYPES.BigInt, limit + 1]]))[0][0]);
          return probed > limit ? { count: limit, exact: false } : { count: probed, exact: true };
        },
        async cancelBuild() {
          if (!viewConn) return;
          const connection = await viewConn;
          if (building) {
            // an attention signal: the server stops the batch that is running and the build ends with an error that is of no interest
            connection.cancel();
            await building;
          }
          await connection.batch(dropOrder).catch(() => {});
        },
        async close() {
          await viewConn?.then((c) => c.close(), () => {});
        },
      };
      const keyed = keyCols.length > 0 && keyCols.length <= MAX_KEY_COLUMNS && mssqlPositionable(keyCols);
      const views = new ViewController({ window: plainWindow, count: plainCount, positioning: () => positioning }, viewEngine, { dialect: 'mssql', columns: cols, tieBreakers: keyNames, canMaterialize: keyed, qualifier: rel });

      const estimatedRows = objectKind === 'view' || estimate[0]?.[0] == null ? null : Number(estimate[0][0]);
      warmSide(estimatedRows, sideConnection);
      return {
        objectKind,
        columns: cols.map(publicColumn),
        keyColumns: keyNames,
        keyKind,
        estimatedRows,
        write,
        setView: (spec) => views.setView(spec),
        window: (start, count) => views.window(start, count),
        count: (limit) => views.count(limit),
        async exportCsv(job, onProgress, signal): Promise<CsvResult> {
          const started = performance.now();
          const refusal = checkCsvOptions(job.options);
          if (refusal) throw new Error(refusal);
          const infos = job.columns.map((name) => {
            const info = cols.find((c) => c.name === name);
            if (!info) throw new Error(tr('No column named {0}', name));
            return info;
          });
          const sql = views.currentSql();
          // the values as the server writes them, whole (the viewer's windows cut long ones)
          const source = await mssqlRowSource(config, `SELECT ${infos.map((c) => mssqlSelectExpr(c, EXPORT_CAP)).join(', ')} FROM ${rel} ${sql.where} ${sql.orderBy ? `ORDER BY ${sql.orderBy}` : ''}`, signal);
          try {
            return await writeCsv(job, infos.map((c) => c.kind), source, onProgress, signal);
          } catch (err) {
            if (signal.aborted) return { rows: 0, bytes: 0, ms: performance.now() - started, cancelled: true };
            throw err;
          }
        },
        async cell(key, column): Promise<Cell> {
          const col = cols.find((c) => c.name === column);
          if (!col) throw new Error(tr('No column named {0}', column));
          if (keyCols.length === 0) throw new Error(tr('This table has no key to find the row by'));
          const connection = await sideConnection();
          const res = await connection.rows(`SELECT ${mssqlSelectExpr(col, FULL_CELL_CHARS)} FROM ${rel} WHERE ${mssqlKeyEquals(keyNames, keyParamNames)}`, keyParams(key));
          return res[0]?.[0] ?? null;
        },
        apply(ops: WriteOp[]): Promise<ApplyResult> {
          // One transaction at a time on the writer's connection.
          const result = applying.then(() => applyNow(ops));
          applying = result;
          return result;
        },
        preview(ops: WriteOp[]): string {
          return previewSql('mssql', buildStatements(shape, ops));
        },
        async close() {
          await Promise.all([data.close(), aux.close().catch(() => {}), side?.then((s) => s.close(), () => {}), writer?.then((w) => w.close(), () => {}), views.close()]);
        },
      };
    },
    async range(schema, object, column) {
      const q = quote(column);
      const r = (await meta.rows(`SELECT CAST(MIN(${q}) AS varchar(64)), CAST(MAX(${q}) AS varchar(64)) FROM ${quote(schema)}.${quote(object)}`))[0];
      return r && r[0] !== null && r[1] !== null ? { min: r[0], max: r[1] } : undefined;
    },
    async openRows(schema, object, wanted, signal, where): Promise<TableRows> {
      const found = pickColumns(await mssqlColumns(schema, object), wanted, `${schema}.${object}`);
      const source = await mssqlRowSource(config, `SELECT ${found.map((c) => mssqlSelectExpr(c, EXPORT_CAP)).join(', ')} FROM ${quote(schema)}.${quote(object)}${where ? ` WHERE ${where}` : ''}`, signal);
      return { columns: found.map(publicColumn), ...source };
    },
    openQuery(): Promise<QuerySession> {
      return openMssqlQuery({ open: () => open(config) });
    },
    async close() {
      await meta.close();
    },
  };
}
