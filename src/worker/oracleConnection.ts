import { tr } from '../shared/translate.ts';
import oracledb, { type Connection, type FetchTypeHandler, type Result } from 'oracledb';
import type { Cell } from '../shared/codec.ts';
import { checkCsvOptions, insist, writeCsv, type RowSource } from './csv.ts';
import { CHECKPOINT_STEP, MAX_KEY_COLUMNS, MAX_WINDOW, OFFSET_LIMIT, openPair, warmSide, pickColumns, writeLimits, type DbConnection, type QuerySession, type TableRows, type TableSession, type WindowResult } from './engine.ts';
import { AdaptiveBatch } from './rowQueue.ts';
import { oracleDefinition, oracleTableDefinition, oracleTriggers, type OracleRun } from './oracleDdl.ts';
import { openOracleQuery } from './oracleQuery.ts';
import {
  OFFSET_FETCH,
  SESSION_SETTINGS,
  baseType,
  blobIsWhole,
  cutLong,
  oracleCompareExpr,
  oracleKeyEquals,
  oracleKeyExpr,
  oracleKeyPredicate,
  oracleKind,
  oraclePositionable,
  oracleSelectExpr,
  oracleTypeDisplay,
  prepareUnit,
  oracleWritable,
  type OracleColumn,
} from './oracleSql.ts';
import type { ApplyDdlResult, ApplyResult, ColumnInfo, ColumnWrite, ConnectionConfig, CsvResult, ForeignKeyInfo, FunctionInfo, KeyKind, ObjectInfo, Positioning, WriteInfo, WriteOp } from './protocol.ts';
import { quoteOracle as quote } from './sql.ts';
import { ViewController, type ViewEngine, type ViewSql } from './view.ts';
import { buildStatements, conflictMessage, previewSql, WriteError, type Statement, type WriteShape } from './writeSql.ts';

/** Rows read from the server at a time when a table is written to a file, and far past any value a file is cut at. */
const EXPORT_BATCH = 5000;
const EXPORT_CAP = 1_000_000_000;
// Far past any cell the viewer would ever show; this only bounds what a single "full value" request can pull.
const FULL_CELL_CHARS = 16_000_000;
/** The first release that has private temporary tables (what the order of a view is written into). */
const PRIVATE_TEMPORARY_TABLES = 1_800_000_000;

/** What a driver value is as a cell: the select lists ask the server for text, so this is mostly the value as it is (RAW and BLOB are bytes). */
export function toCell(v: unknown): Cell {
  if (v === null || v === undefined) return null;
  if (typeof v === 'string') return v;
  if (Buffer.isBuffer(v)) return `0x${v.toString('hex').toUpperCase()}`;
  return String(v);
}

/** Numbers, dates, intervals and LOBs come back as the text the server writes (with the session's formats), bytes as bytes. */
const asText: FetchTypeHandler = (m) => {
  switch (m.dbType.num) {
    case oracledb.DB_TYPE_NUMBER.num:
    case oracledb.DB_TYPE_DATE.num:
    case oracledb.DB_TYPE_TIMESTAMP.num:
    case oracledb.DB_TYPE_TIMESTAMP_TZ.num:
    case oracledb.DB_TYPE_TIMESTAMP_LTZ.num:
    case oracledb.DB_TYPE_INTERVAL_DS.num:
    case oracledb.DB_TYPE_INTERVAL_YM.num:
    case oracledb.DB_TYPE_CLOB.num:
    case oracledb.DB_TYPE_NCLOB.num:
      return { type: oracledb.DB_TYPE_VARCHAR };
    case oracledb.DB_TYPE_BLOB.num:
      return { type: oracledb.DB_TYPE_RAW };
    default:
      return undefined;
  }
};

/**
 * What a statement of an editor reads: numbers as the text the server writes them, LOBs as text and bytes as bytes. Dates, timestamps and
 * intervals stay what the driver makes of them: the thin driver writes a date it is asked for as text in JavaScript's way, so the editor's
 * formatter (oracleFormatter) writes them from the value instead.
 */
const queryText: FetchTypeHandler = (m) => {
  switch (m.dbType.num) {
    case oracledb.DB_TYPE_NUMBER.num:
    case oracledb.DB_TYPE_CLOB.num:
    case oracledb.DB_TYPE_NCLOB.num:
      return { type: oracledb.DB_TYPE_VARCHAR };
    case oracledb.DB_TYPE_BLOB.num:
      return { type: oracledb.DB_TYPE_RAW };
    default:
      return undefined;
  }
};

/** What a connection is: the driver's, queued (one call at a time), with the ways the engine reads through it. */
export class Serial {
  readonly connection: Connection;
  /** False once the connection has ended (the server dropped it, or it was closed). */
  alive = true;
  private tail: Promise<unknown> = Promise.resolve();

  constructor(connection: Connection) {
    this.connection = connection;
  }

  private queued<T>(job: () => Promise<T>): Promise<T> {
    const result = this.tail.then(job);
    this.tail = result.catch(() => {});
    return result;
  }

  /**
   * A statement with named binds; the rows as text. `expect` is how many rows it is likely to give: the driver asks for that
   * many at once (one more, which is how it learns there are no more without asking again). Its own default is 2 rows with
   * the statement and then 100 at a time, which made a window of 256 rows four trips to the server and the 2,049 rows a sort
   * starts with twenty-two.
   */
  rows(sql: string, binds: Record<string, unknown> = {}, expect = 1000): Promise<(string | null)[][]> {
    const size = Math.min(Math.max(100, Math.ceil(expect)), 5000);
    return this.queued(async () => {
      const res = await this.connection.execute(sql, binds, { outFormat: oracledb.OUT_FORMAT_ARRAY, fetchTypeHandler: asText, fetchArraySize: size, prefetchRows: size + 1 });
      return (res.rows ?? []).map((row) => row.map(toCell));
    });
  }

  /** A statement for what it does (a DML statement: how many rows it changed). The transaction is left open. */
  exec(sql: string, binds: Record<string, unknown> | unknown[] = {}): Promise<Result> {
    return this.queued(() => this.connection.execute(sql, binds, { autoCommit: false }));
  }

  /** A statement of an editor: a query gives a result set to read from, anything else is run. */
  queryExecute(sql: string, query: boolean, autoCommit = false): Promise<Result> {
    return this.queued(() =>
      this.connection.execute(sql, [], {
        outFormat: oracledb.OUT_FORMAT_ARRAY,
        fetchTypeHandler: queryText,
        resultSet: true,
        fetchArraySize: 1000,
        prefetchRows: 1000,
        autoCommit,
      }),
    );
  }

  /** A query read from its result set, in batches. */
  resultSet(sql: string, binds: Record<string, unknown>, fetchArraySize: number): Promise<NonNullable<Result['resultSet']>> {
    return this.queued(async () => {
      const res = await this.connection.execute(sql, binds, { outFormat: oracledb.OUT_FORMAT_ARRAY, fetchTypeHandler: asText, resultSet: true, fetchArraySize, prefetchRows: fetchArraySize });
      return res.resultSet!;
    });
  }

  /** Asks the server to stop the statement that is running (it answers with ORA-01013); harmless when none is. The thin driver sends the break, but the server only hears it between calls it reads from. */
  cancel(): Promise<void> {
    return this.connection.break().catch(() => undefined);
  }

  /** Gives the connection up without waiting for what it is doing: the server ends that when it can, and rolls back with the logoff. */
  abandon(): void {
    this.alive = false;
    void this.connection.close().catch(() => undefined);
  }

  async rollback(): Promise<void> {
    await this.queued(() => this.connection.rollback()).catch(() => undefined);
  }

  async close(): Promise<void> {
    this.alive = false;
    await this.connection.close().catch(() => undefined);
  }
}

async function open(config: ConnectionConfig): Promise<Serial> {
  if (config.ssl === 'no-verify') {
    throw new Error(tr('Oracle’s driver (thin mode) cannot connect over TLS without checking the server’s certificate: choose "SSL, verify certificate" or no SSL.'));
  }
  if (config.serverName && config.ssl === 'verify') {
    throw new Error(tr('Oracle’s driver cannot check the server’s certificate through an SSH tunnel: choose "No SSL" (the tunnel is already encrypted).'));
  }
  const address = `${config.host}:${config.port}/${config.database}`;
  const connection = await oracledb.getConnection({
    user: config.user,
    password: config.password,
    connectString: config.ssl === 'verify' ? `tcps://${address}` : address,
    connectTimeout: Math.max(1, Math.ceil((config.connectTimeoutMs ?? 15_000) / 1000)),
  });
  try {
    await connection.execute(SESSION_SETTINGS);
  } catch (err) {
    await connection.close().catch(() => undefined);
    throw err;
  }
  return new Serial(connection);
}

// ---- the catalog --------------------------------------------------------------------------------------------------------------

const SCHEMAS = "SELECT username FROM all_users WHERE oracle_maintained = 'N' ORDER BY username";
const ALL_SCHEMAS = 'SELECT username FROM all_users ORDER BY username';

// Tables and views and materialized views in one list. The table that holds a materialized view's rows is left out, with the dropped
// ones (the recycle bin), the nested tables, the overflow of an index-organized table and the internals of the text indexes.
const OBJECTS = `
  SELECT table_name, 'T', num_rows FROM all_tables t
  WHERE owner = :o AND nested = 'NO' AND dropped = 'NO' AND (iot_type IS NULL OR iot_type = 'IOT') AND table_name NOT LIKE 'BIN$%' AND table_name NOT LIKE 'DR$%'
    AND NOT EXISTS (SELECT 1 FROM all_mviews m WHERE m.owner = t.owner AND m.mview_name = t.table_name)
  UNION ALL SELECT view_name, 'V', NULL FROM all_views WHERE owner = :o
  UNION ALL SELECT mview_name, 'M', NULL FROM all_mviews WHERE owner = :o`;

const COLUMNS = `
  SELECT c.column_name, c.data_type, c.data_type_owner, c.data_length, c.char_length, c.char_used, c.data_precision, c.data_scale, c.nullable,
         CASE WHEN pk.column_name IS NULL THEN 0 ELSE 1 END
  FROM all_tab_cols c
  LEFT JOIN (
    SELECT cc.column_name FROM all_constraints k JOIN all_cons_columns cc ON cc.owner = k.owner AND cc.constraint_name = k.constraint_name
    WHERE k.owner = :o AND k.table_name = :t AND k.constraint_type = 'P'
  ) pk ON pk.column_name = c.column_name
  WHERE c.owner = :o AND c.table_name = :t AND c.hidden_column = 'NO'
  ORDER BY c.internal_column_id`;

// The routines of a schema and their parameters in one query (position 0 is the result of a function).
const ROUTINES = `
  SELECT o.object_name, o.object_type, a.position, a.argument_name, a.in_out, a.data_type, a.defaulted, a.type_name
  FROM all_objects o
  LEFT JOIN all_arguments a ON a.owner = o.owner AND a.object_name = o.object_name AND a.package_name IS NULL AND a.overload IS NULL AND a.data_level = 0
  WHERE o.owner = :o AND o.object_type IN ('FUNCTION', 'PROCEDURE') AND o.status IS NOT NULL
  ORDER BY o.object_name, a.position`;

// One row per column of each key that touches the table, from either side.
const FOREIGN_KEYS = `
  SELECT c.constraint_name, c.owner, c.table_name, cc.column_name, r.owner, r.table_name, rc.column_name, cc.position
  FROM all_constraints c
  JOIN all_cons_columns cc ON cc.owner = c.owner AND cc.constraint_name = c.constraint_name
  JOIN all_constraints r ON r.owner = c.r_owner AND r.constraint_name = c.r_constraint_name
  JOIN all_cons_columns rc ON rc.owner = r.owner AND rc.constraint_name = r.constraint_name AND rc.position = cc.position
  WHERE c.constraint_type = 'R' AND ((c.owner = :o AND c.table_name = :t) OR (r.owner = :o AND r.table_name = :t))
  ORDER BY c.owner, c.constraint_name, cc.position`;

const PRIMARY_KEY = `
  SELECT cc.column_name
  FROM all_constraints k JOIN all_cons_columns cc ON cc.owner = k.owner AND cc.constraint_name = k.constraint_name
  WHERE k.owner = :o AND k.table_name = :t AND k.constraint_type = 'P' AND k.status = 'ENABLED'
  ORDER BY cc.position`;

// Unique indexes on plain columns, with each column's NOT NULL: the smallest one whose columns can all be told apart stands in for a key.
const UNIQUE_INDEXES = `
  SELECT i.index_name, ic.column_name, ic.column_position, tc.nullable
  FROM all_indexes i
  JOIN all_ind_columns ic ON ic.index_owner = i.owner AND ic.index_name = i.index_name
  JOIN all_tab_cols tc ON tc.owner = i.table_owner AND tc.table_name = i.table_name AND tc.column_name = ic.column_name
  WHERE i.table_owner = :o AND i.table_name = :t AND i.uniqueness = 'UNIQUE' AND i.status = 'VALID' AND i.index_type = 'NORMAL' AND tc.virtual_column = 'NO'
  ORDER BY i.index_name, ic.column_position`;

const WRITE_COLUMNS = `
  SELECT c.column_name, c.virtual_column, c.identity_column, c.default_on_null, c.data_default, i.generation_type
  FROM all_tab_cols c
  LEFT JOIN all_tab_identity_cols i ON i.owner = c.owner AND i.table_name = c.table_name AND i.column_name = c.column_name
  WHERE c.owner = :o AND c.table_name = :t AND c.hidden_column = 'NO'
  ORDER BY c.internal_column_id`;

const KIND_OF = `
  SELECT 'T', num_rows FROM all_tables WHERE owner = :o AND table_name = :t
  UNION ALL SELECT 'V', NULL FROM all_views WHERE owner = :o AND view_name = :t
  UNION ALL SELECT 'M', NULL FROM all_mviews WHERE owner = :o AND mview_name = :t`;

/** The object privileges the connected user has on a table: its own, granted to it or to PUBLIC or to a role it has, or through ANY. */
const PRIVILEGES = `
  SELECT privilege FROM all_tab_privs
  WHERE table_schema = :o AND table_name = :t AND (grantee IN (SYS_CONTEXT('USERENV', 'SESSION_USER'), 'PUBLIC') OR grantee IN (SELECT role FROM session_roles))
  UNION SELECT REPLACE(privilege, ' ANY TABLE', '') FROM session_privs WHERE privilege IN ('INSERT ANY TABLE', 'UPDATE ANY TABLE', 'DELETE ANY TABLE')`;

const FULL_COLUMN = (column: OracleColumn): string => {
  const base = baseType(column.dataType);
  // a CLOB is read whole by the driver (as text), not cut by SQL
  return base === 'CLOB' || base === 'NCLOB' || base === 'LONG' ? quote(column.name) : oracleSelectExpr(column, EXPORT_CAP);
};

const message = (err: unknown): string => (err instanceof Error ? err.message.replace(/\nHelp: https?:\/\/\S+\s*$/, '') : String(err));

/** Runs a SELECT on a connection of its own and hands its rows over as the file takes them. Closing the source ends the connection. */
async function oracleRowSource(config: ConnectionConfig, text: string, signal: AbortSignal): Promise<RowSource> {
  const link = await open(config);
  let release: (() => void) | undefined;
  const stop = () => (release = insist(() => void link.cancel()));
  signal.addEventListener('abort', stop, { once: true });
  if (signal.aborted) stop();
  let resultSet: Awaited<ReturnType<Serial['resultSet']>> | undefined;
  return {
    async *batches() {
      resultSet = await link.resultSet(text, {}, EXPORT_BATCH);
      const batch = new AdaptiveBatch(EXPORT_BATCH);
      for (;;) {
        const asked = batch.rows;
        const rows = (await resultSet.getRows(asked)).map((row) => row.map(toCell));
        if (rows.length === 0) return;
        batch.saw(rows);
        yield rows;
        if (rows.length < asked) return;
      }
    },
    async close() {
      signal.removeEventListener('abort', stop);
      release?.();
      await resultSet?.close().catch(() => undefined);
      await link.close();
    },
  };
}

export async function connectOracle(config: ConnectionConfig): Promise<DbConnection> {
  const meta = await open(config);
  let serverVersion = '';
  let versionNumber = 0;
  let sessionUser = '';
  try {
    serverVersion = meta.connection.oracleServerVersionString;
    versionNumber = meta.connection.oracleServerVersion;
    sessionUser = (await meta.rows("SELECT SYS_CONTEXT('USERENV', 'SESSION_USER') FROM dual"))[0][0] ?? config.user.toUpperCase();
  } catch (err) {
    await meta.close();
    throw err;
  }

  const run: OracleRun = (sql, binds) => meta.rows(sql, binds);

  async function oracleColumns(schema: string, object: string): Promise<OracleColumn[]> {
    const rows = await meta.rows(COLUMNS, { o: schema, t: object });
    return rows.map((r) => {
      const dataType = r[1]!;
      const base = baseType(dataType);
      const characters = ['VARCHAR2', 'NVARCHAR2', 'CHAR', 'NCHAR'].includes(base);
      return {
        name: r[0]!,
        dataType,
        length: characters ? Number(r[4]) : Number(r[3]),
        precision: r[6] === null ? null : Number(r[6]),
        scale: r[7] === null ? null : Number(r[7]),
        type: oracleTypeDisplay({ dataType, typeOwner: r[2], dataLength: Number(r[3]), charLength: Number(r[4]), charUsed: r[5], precision: r[6] === null ? null : Number(r[6]), scale: r[7] === null ? null : Number(r[7]) }),
        nullable: r[8] === 'Y',
        isKey: r[9] === '1',
        kind: oracleKind(dataType),
      };
    });
  }

  const publicColumn = ({ name, type, nullable, isKey, kind }: OracleColumn): ColumnInfo => ({ name, type, nullable, isKey, kind });

  return {
    serverVersion: `Oracle Database ${serverVersion}`,
    async databases() {
      return [config.database];
    },
    async schemas(includeSystem) {
      return (await meta.rows(includeSystem ? ALL_SCHEMAS : SCHEMAS)).map((r) => ({ name: r[0]! }));
    },
    async objects(schema): Promise<ObjectInfo[]> {
      const rows = await meta.rows(OBJECTS, { o: schema });
      return rows.map((r) => ({ name: r[0]!, kind: r[1] === 'V' ? 'view' : r[1] === 'M' ? 'matview' : 'table', estimatedRows: r[2] === null ? null : Number(r[2]) }));
    },
    async columns(schema, object) {
      return (await oracleColumns(schema, object)).map(publicColumn);
    },
    async context() {
      const rows = await meta.rows("SELECT COALESCE(SYS_CONTEXT('USERENV', 'CON_NAME'), SYS_CONTEXT('USERENV', 'DB_NAME')), SYS_CONTEXT('USERENV', 'CURRENT_SCHEMA') FROM dual");
      return { database: rows[0]?.[0] ?? config.database, searchPath: [rows[0]?.[1] ?? sessionUser] };
    },
    async functions(schema) {
      const rows = await meta.rows(ROUTINES, { o: schema });
      const routines = new Map<string, { kind: FunctionInfo['kind']; args: string[]; result: string }>();
      for (const r of rows) {
        const routine = routines.get(r[0]!) ?? routines.set(r[0]!, { kind: r[1] === 'PROCEDURE' ? 'procedure' : 'function', args: [], result: '' }).get(r[0]!)!;
        if (r[2] === null) continue;
        const type = r[7] ? `${r[7]}` : r[5] ?? '';
        if (Number(r[2]) === 0) routine.result = type;
        else routine.args.push(`${r[3]} ${(r[4] ?? 'IN').replace('/', ' ')} ${type}${r[6] === 'Y' ? ' DEFAULT NULL' : ''}`);
      }
      return [...routines].map(([name, routine]): FunctionInfo => ({ name, kind: routine.kind, args: routine.args.join(', '), returns: routine.kind === 'procedure' ? '' : routine.result, id: name }));
    },
    async triggers(schema) {
      return oracleTriggers(run, schema);
    },
    async tableDefinition(schema, object) {
      return oracleTableDefinition(run, schema, object);
    },
    async definition(schema, name, kind) {
      return oracleDefinition(run, schema, name, kind);
    },
    async applyDdl(statements): Promise<ApplyDdlResult> {
      // A connection of its own. Oracle commits as each DDL statement ends and cannot undo it: the first failure stops, and says what stayed.
      let link: Serial | undefined;
      let current = 0;
      try {
        link = await open(config);
        await link.connection.execute(`ALTER SESSION SET DDL_LOCK_TIMEOUT = ${writeLimits.lockTimeoutSeconds}`);
        for (; current < statements.length; current++) {
          await link.exec(prepareUnit(statements[current]));
        }
        await link.connection.commit();
        return { ok: true };
      } catch (err) {
        await link?.rollback();
        const done = current === 0 ? '' : ` (the ${current === 1 ? 'statement' : `${current} statements`} before it ${current === 1 ? 'was' : 'were'} already applied: Oracle cannot undo DDL)`;
        return { ok: false, at: current, message: `${message(err)}${done}` };
      } finally {
        await link?.close();
      }
    },
    async foreignKeys(schema, object) {
      const rows = await meta.rows(FOREIGN_KEYS, { o: schema, t: object });
      const keys = new Map<string, ForeignKeyInfo>();
      for (const r of rows) {
        const id = `${r[1]}\u0001${r[0]}`;
        const key = keys.get(id) ?? { name: r[0]!, schema: r[1]!, table: r[2]!, columns: [], refSchema: r[4]!, refTable: r[5]!, refColumns: [] };
        key.columns.push(r[3]!);
        key.refColumns.push(r[6]!);
        keys.set(id, key);
      }
      return [...keys.values()];
    },
    async openTable(schema, table, cap): Promise<TableSession> {
      const rel = `${quote(schema)}.${quote(table)}`;
      // Opened while the catalog is read (its queries wait for each other on one connection; connecting takes as long).
      const opening = openPair(() => open(config), (s) => s.close());
      opening.catch(() => {});
      const guard = <T>(work: Promise<T>): Promise<T> =>
        work.catch(async (err: unknown) => {
          await opening.then(([d, a]) => Promise.all([d.close().catch(() => {}), a.close().catch(() => {})]), () => {});
          throw err;
        });
      const base = await guard(oracleColumns(schema, table));
      if (base.length === 0) return guard(Promise.reject(new Error(tr('ORA-00942: table or view {0}.{1} does not exist', schema, table))));
      const binds = { o: schema, t: table };
      const [kindRows, pkRows, uniqueRows, writeRows, privRows] = await guard(Promise.all([meta.rows(KIND_OF, binds), meta.rows(PRIMARY_KEY, binds), meta.rows(UNIQUE_INDEXES, binds), meta.rows(WRITE_COLUMNS, binds), meta.rows(PRIVILEGES, binds)]));
      const objectKind = kindRows[0]?.[0] === 'V' ? 'view' : kindRows[0]?.[0] === 'M' ? 'matview' : 'table';
      let keyNames = pkRows.map((r) => r[0]!);
      let keyKind: KeyKind = keyNames.length > 0 ? 'primary' : 'none';
      if (keyNames.length === 0) {
        // the unique index with the fewest columns, all of them NOT NULL
        const indexes = new Map<string, { column: string; nullable: boolean }[]>();
        for (const r of uniqueRows) indexes.set(r[0]!, [...(indexes.get(r[0]!) ?? []), { column: r[1]!, nullable: r[3] === 'Y' }]);
        const best = [...indexes].filter(([, cols]) => cols.every((c) => !c.nullable)).sort((a, b) => a[1].length - b[1].length || (a[0] < b[0] ? -1 : 1))[0];
        if (best) {
          keyNames = best[1].map((c) => c.column);
          keyKind = 'unique';
        }
      }
      const cols = base.map((c) => ({ ...c, isKey: keyNames.includes(c.name) }));
      const keyCols = keyNames.map((n) => cols.find((c) => c.name === n)!);
      const writeColumns = cols.map((c, i): ColumnWrite => {
        const w = writeRows.find((r) => r[0] === c.name) ?? writeRows[i];
        const virtual = w?.[1] === 'YES';
        const identity = w?.[2] === 'YES';
        const always = identity && w?.[5] === 'ALWAYS';
        const locked = virtual || always || !oracleWritable(c);
        return { insertable: !locked, updatable: !locked, hasDefault: virtual || identity || w?.[3] === 'YES' || (w?.[4] !== null && w?.[4] !== undefined) };
      });
      const own = schema === sessionUser;
      const granted = new Set(privRows.map((r) => r[0]));
      const can = (privilege: string): boolean => (own || granted.has(privilege)) && objectKind === 'table';
      const badKey = keyCols.find((c) => !oraclePositionable([c]));
      const write: WriteInfo = {
        privileges: { insert: can('INSERT'), update: can('UPDATE'), delete: can('DELETE') },
        columns: writeColumns,
        blocked: badKey ? tr('The key column "{0}" is {1}, which cannot identify a row reliably.', badKey.name, badKey.type) : undefined,
      };
      const shape: WriteShape = { engine: 'oracle', rel, columns: cols, write: writeColumns, keyColumns: keyNames, cap, valueExpr: (c) => oracleCompareExpr(c as OracleColumn, cap) };
      const list = cols.map((c) => oracleSelectExpr(c, cap)).join(', ');
      const order = keyNames.map(quote).join(', ');
      // a table with no key is told apart by its address (an index-organized table has none; a view neither)
      const heap = objectKind === 'table' && kindRows[0]?.[0] === 'T';
      const orderBy = keyNames.length > 0 ? keyNames.map((k) => `${rel}.${quote(k)}`).join(', ') : heap ? `${rel}.ROWID` : '';
      /** What a row is, once read: LONG and a BLOB read whole are cut here, and bytes written as hex. */
      const cells = (rows: (string | null)[][]): Cell[][] => {
        const cut = cols.map((c, i) => ({ i, long: baseType(c.dataType) === 'LONG', blob: baseType(c.dataType) === 'BLOB' && blobIsWhole(cap) })).filter((x) => x.long || x.blob);
        if (cut.length > 0) for (const row of rows) for (const x of cut) row[x.i] = cutLong(row[x.i], x.long ? cap : 2 + (Math.floor(cap / 2) + 1) * 2);
        return rows;
      };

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
          return { ok: false, at: err instanceof WriteError ? err.op : 0, kind: 'error', message: message(err) };
        }
        if (statements.length === 0) return { ok: true, affected: 0 };
        let current = 0;
        let link: Serial | undefined;
        try {
          link = await writeConnection();
          for (const statement of statements) {
            current = statement.op;
            const bound: Record<string, string | null> = {};
            statement.params.forEach((p, i) => (bound[`p${i + 1}`] = p.value));
            // a row that another session holds locked: Oracle's UPDATE would wait for ever, so after the limit the connection is given up on
            // (the driver's break is only heard when the server is reading, which a lock wait is not): the server ends the statement when it
            // can, and rolls the transaction back with the connection
            let timer: ReturnType<typeof setTimeout> | undefined;
            const expired = new Promise<never>((_, reject) => {
              timer = setTimeout(() => {
                writer = undefined;
                link!.abandon();
                reject(new Error(tr('Timed out after {0} s waiting for a lock that another session holds.', writeLimits.lockTimeoutSeconds)));
              }, writeLimits.lockTimeoutSeconds * 1000);
            });
            let res: Result;
            try {
              res = await Promise.race([link.exec(statement.sql, bound), expired]);
            } finally {
              clearTimeout(timer);
            }
            if (res.rowsAffected !== 1) {
              await link.rollback();
              return { ok: false, at: statement.op, kind: 'conflict', message: conflictMessage(statement) };
            }
          }
          await link.connection.commit();
          return { ok: true, affected: statements.length };
        } catch (err) {
          if (link?.alive) await link.rollback();
          return { ok: false, at: current, kind: 'error', message: message(err) };
        }
      };
      const keyBinds = (values: string[]): Record<string, string> => Object.fromEntries(values.map((v, i) => [`k${i}`, v]));
      const keyParamNames = keyCols.map((_, i) => `:k${i}`);

      let checkpoints: string[][] | null = null;
      let positioning: Positioning = 'unavailable';
      let ready: Promise<void> | undefined;
      const keyed = keyCols.length > 0 && keyCols.length <= MAX_KEY_COLUMNS && oraclePositionable(keyCols);
      if (keyed) {
        positioning = 'building';
        const exprs = keyCols.map((c) => oracleKeyExpr(c, 's.')).join(', ');
        ready = aux
          .rows(`SELECT ${exprs} FROM (SELECT ${order}, ROW_NUMBER() OVER (ORDER BY ${order}) AS rn FROM ${rel}) s WHERE MOD(rn, :step) = 1`, { step: CHECKPOINT_STEP })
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
        // a deep OFFSET would hog the data connection for seconds; the checkpoints are only moments away
        if (positioning === 'building' && start >= OFFSET_LIMIT && ready) await ready;
        const t = performance.now();
        const ck = checkpoints;
        if (ck && ck.length > 0) {
          const k = Math.min(Math.floor(start / CHECKPOINT_STEP), ck.length - 1);
          const res = await data.rows(`SELECT ${list} FROM ${rel} WHERE ${oracleKeyPredicate(keyNames, keyParamNames)} ORDER BY ${orderBy} ${OFFSET_FETCH}`, { ...keyBinds(ck[k]), skip: start - k * CHECKPOINT_STEP, n }, n);
          return { rows: cells(res), strategy: 'checkpoint', positioning, queryMs: performance.now() - t };
        }
        const res = await data.rows(`SELECT ${list} FROM ${rel}${orderBy ? ` ORDER BY ${orderBy}` : ''} ${OFFSET_FETCH}`, { skip: start, n }, n);
        return { rows: cells(res), strategy: 'offset', positioning, queryMs: performance.now() - t };
      };
      const counted = async (where: string, limit?: number): Promise<{ count: number; exact: boolean }> => {
        const link = await sideConnection();
        if (limit === undefined) return { count: Number((await link.rows(`SELECT COUNT(*) FROM ${rel} ${where}`))[0][0]), exact: true };
        const probed = Number((await link.rows(`SELECT COUNT(*) FROM (SELECT 1 FROM ${rel} ${where} FETCH FIRST :n ROWS ONLY)`, { n: limit + 1 }))[0][0]);
        return probed > limit ? { count: limit, exact: false } : { count: probed, exact: true };
      };

      // The table sorted and filtered (view.ts decides what to do when; this is what each step says in SQL).
      const orderPart = (sql: ViewSql) => (sql.orderBy ? `ORDER BY ${sql.orderBy}` : '');
      // A private temporary table on a connection of its own: the key of each row of the view and its place in the order.
      const PTT = 'ORA$PTT_DBX_VIEW';
      let viewConn: Promise<Serial> | undefined;
      const viewConnection = () => (viewConn ??= open(config));
      let building: Promise<void> | undefined;
      const keyAliases = keyNames.map((_, i) => `DBX_K${i}`);
      const dropOrder = async (link: Serial): Promise<void> => {
        await link.exec(`DROP TABLE ${PTT}`).catch(() => undefined);
      };
      const viewEngine: ViewEngine = {
        async head(sql, limit) {
          return cells(await data.rows(`SELECT ${list} FROM ${rel} ${sql.where} ${orderPart(sql)} FETCH FIRST :n ROWS ONLY`, { n: limit }, limit));
        },
        async offsetWindow(sql, start, count) {
          return cells(await data.rows(`SELECT ${list} FROM ${rel} ${sql.where} ${orderPart(sql)} ${OFFSET_FETCH}`, { skip: start, n: count }, count));
        },
        materialize(sql) {
          const job = (async () => {
            const link = await viewConnection();
            await dropOrder(link);
            await link.exec(`CREATE PRIVATE TEMPORARY TABLE ${PTT} ON COMMIT PRESERVE DEFINITION AS SELECT ${keyNames.map((k, i) => `${quote(k)} AS ${keyAliases[i]}`).join(', ')}, ROW_NUMBER() OVER (ORDER BY ${sql.orderBy}) AS DBX_POS FROM ${rel} ${sql.where}`);
            return Number((await link.rows(`SELECT COUNT(*) FROM ${PTT}`))[0][0]);
          })();
          const tracked = job.then(
            () => {},
            () => {},
          );
          building = tracked;
          void tracked.then(() => building === tracked && (building = undefined));
          return job;
        },
        async materializedWindow(start, count) {
          const link = await viewConnection();
          const on = keyNames.map((k, i) => `${rel}.${quote(k)} = v.${keyAliases[i]}`).join(' AND ');
          return cells(await link.rows(`SELECT ${list} FROM ${PTT} v JOIN ${rel} ON ${on} WHERE v.DBX_POS > :a AND v.DBX_POS <= :b ORDER BY v.DBX_POS`, { a: start, b: start + count }, count));
        },
        countRows: (sql, limit) => counted(sql.where, limit),
        async cancelBuild() {
          if (!viewConn) return;
          const link = await viewConn;
          if (building) {
            // a break: the server stops the statement that is running and the build ends with an error that is of no interest
            await link.cancel();
            await building;
          }
          await dropOrder(link);
        },
        async close() {
          await viewConn?.then((c) => c.close(), () => {});
        },
      };
      const views = new ViewController(
        { window: plainWindow, count: (limit) => counted('', limit), positioning: () => positioning },
        viewEngine,
        { dialect: 'oracle', columns: cols, tieBreakers: keyNames.length > 0 ? keyNames : heap ? ['ROWID'] : [], canMaterialize: keyed && versionNumber >= PRIVATE_TEMPORARY_TABLES, qualifier: rel },
      );

      const estimatedRows = objectKind !== 'table' || kindRows[0]?.[1] == null ? null : Number(kindRows[0][1]);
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
          const source = await oracleRowSource(config, `SELECT ${infos.map(FULL_COLUMN).join(', ')} FROM ${rel} ${sql.where} ${sql.orderBy ? `ORDER BY ${sql.orderBy}` : ''}`, signal);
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
          const link = await sideConnection();
          const res = await link.rows(`SELECT ${FULL_COLUMN(col)} FROM ${rel} WHERE ${oracleKeyEquals(keyNames, keyParamNames)}`, keyBinds(key));
          const value = res[0]?.[0] ?? null;
          return value !== null && value.length > FULL_CELL_CHARS ? value.slice(0, FULL_CELL_CHARS) : value;
        },
        apply(ops: WriteOp[]): Promise<ApplyResult> {
          // One transaction at a time on the writer's connection.
          const result = applying.then(() => applyNow(ops));
          applying = result;
          return result;
        },
        preview(ops: WriteOp[]): string {
          return previewSql('oracle', buildStatements(shape, ops));
        },
        async close() {
          await Promise.all([data.close(), aux.close().catch(() => {}), side?.then((s) => s.close(), () => {}), writer?.then((w) => w.close(), () => {}), views.close()]);
        },
      };
    },
    async range(schema, object, column) {
      const q = quote(column);
      const r = (await meta.rows(`SELECT TO_CHAR(MIN(${q}), 'TM9'), TO_CHAR(MAX(${q}), 'TM9') FROM ${quote(schema)}.${quote(object)}`))[0];
      return r && r[0] !== null && r[1] !== null ? { min: r[0], max: r[1] } : undefined;
    },
    async openRows(schema, object, wanted, signal, where): Promise<TableRows> {
      const found = pickColumns(await oracleColumns(schema, object), wanted, `${schema}.${object}`);
      const source = await oracleRowSource(config, `SELECT ${found.map(FULL_COLUMN).join(', ')} FROM ${quote(schema)}.${quote(object)}${where ? ` WHERE ${where}` : ''}`, signal);
      return { columns: found.map(publicColumn), ...source };
    },
    openQuery(): Promise<QuerySession> {
      return openOracleQuery({ open: () => open(config) });
    },
    async close() {
      await meta.close();
    },
  };
}
