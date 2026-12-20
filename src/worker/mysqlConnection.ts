import { tr } from '../shared/translate.ts';
// MySQL and MariaDB (one driver for both: mysql2). Dedicated connections as in pg/mssql: window reads never queue behind catalog
// calls, positioning data builds on its own, and writes, exports and sort/filter views have connections of their own.
import net from 'node:net';
import mysql from 'mysql2';
import type { Cell } from '../shared/codec.ts';
import { checkCsvOptions, insist, writeCsv, type RowSource } from './csv.ts';
import { CHECKPOINT_STEP, MAX_KEY_COLUMNS, MAX_WINDOW, OFFSET_LIMIT, warmSide, pickColumns, writeLimits, type DbConnection, type QuerySession, type TableRows, type TableSession, type WindowResult } from './engine.ts';
import { errorText } from './errors.ts';
import { mysqlDefinition, mysqlDefault, mysqlFunctions, mysqlTableDefinition, mysqlTriggers, type MysqlRun } from './mysqlDdl.ts';
import { openMysqlQuery } from './mysqlQuery.ts';
import {
  bytesText,
  cachesStatistics,
  chooseKey,
  hasWindowFunctions,
  mysqlBooleanValue,
  mysqlCompareExpr,
  mysqlInt,
  mysqlKeyEquals,
  mysqlKeyExpr,
  mysqlKeyPredicate,
  mysqlKind,
  mysqlPositionable,
  mysqlSelectExpr,
  mysqlWritable,
  parseVersion,
  versionLabel,
  type MysqlColumn,
} from './mysqlSql.ts';
import type { ApplyDdlResult, ApplyResult, ColumnInfo, ColumnWrite, ConnectionConfig, CsvResult, ForeignKeyInfo, KeyKind, ObjectInfo, ObjectKind, Positioning, WriteInfo, WriteOp } from './protocol.ts';
import { RowQueue, rowChars } from './rowQueue.ts';
import { quoteMysql as quote } from './sql.ts';
import { ViewController, type ViewEngine, type ViewSql } from './view.ts';
import { buildStatements, conflictMessage, previewSql, WriteError, type Statement, type WriteShape } from './writeSql.ts';

// ---- the driver -----------------------------------------------------------------------------------------------------------

/** What a typeCast function is given for one value of a row. */
interface CastField {
  type: string;
  length: number;
  string(): string | null;
  buffer(): Buffer | null;
}

/** Types whose values the driver may hand over as bytes or parsed objects; the rest it reads as the text the server wrote. */
const BYTES = new Set(['BIT', 'GEOMETRY', 'VECTOR']);
const STRINGS = new Set(['VARCHAR', 'VAR_STRING', 'STRING', 'BLOB', 'TINY_BLOB', 'MEDIUM_BLOB', 'LONG_BLOB', 'JSON', 'ENUM', 'SET']);

/**
 * Every value as the text the server writes (a double's digits, a date's zeros, a bigint's every digit), never as what JavaScript would
 * make of it. Binary strings, bits and spatial values come as hex in upper case, a bit of width 1 as `1` or `0`.
 */
export function castValue(field: CastField, next: () => unknown): string | null {
  if (BYTES.has(field.type)) {
    const bytes = field.buffer();
    return bytes === null ? null : bytesText(bytes, field.type === 'BIT' && field.length === 1);
  }
  if (!STRINGS.has(field.type)) return field.string();
  const value = next();
  return value === null || value === undefined ? null : Buffer.isBuffer(value) ? bytesText(value, false) : String(value);
}

function options(config: ConnectionConfig): mysql.ConnectionOptions {
  const tls = config.tls ?? {};
  const files = { ...(tls.ca ? { ca: tls.ca } : {}), ...(tls.cert ? { cert: tls.cert } : {}), ...(tls.key ? { key: tls.key } : {}) };
  // Through an SSH tunnel the driver is told the server's own name (it checks the certificate against it) and given the
  // socket to the tunnel's local end to talk on.
  const tunnel = config.serverName ? { host: config.serverName, stream: () => net.connect(config.port, config.host) } : { host: config.host };
  return {
    ...tunnel,
    port: config.port,
    user: config.user,
    password: config.password,
    database: config.database === '' ? undefined : config.database,
    charset: 'utf8mb4',
    // `verifyIdentity` is what makes the driver check that the certificate is for this host: without it any certificate a
    // known authority signed, for any name, is accepted.
    ssl: config.ssl === 'verify' ? { rejectUnauthorized: true, verifyIdentity: true, ...files } : config.ssl === 'no-verify' ? { rejectUnauthorized: false, ...files } : undefined,
    connectTimeout: config.connectTimeoutMs ?? 15_000,
    enableKeepAlive: true,
    keepAliveInitialDelay: 30_000,
    rowsAsArray: true,
    dateStrings: true,
    supportBigNumbers: true,
    bigNumberStrings: true,
    jsonStrings: true,
    typeCast: castValue as never,
  };
}

/** What the server says about a statement that returns no rows. */
export interface Outcome {
  affectedRows: number;
  info: string;
  warningStatus: number;
}

/** What a result set of a statement looks like, and what each row of it is. */
export interface RowHandlers {
  fields(fields: mysql.FieldPacket[]): void;
  row(row: Cell[]): void;
  outcome(outcome: Outcome): void;
}

/** One connection. mysql2 runs the statements sent to it one after the other, so callers need not queue. */
export class Link {
  readonly connection: mysql.Connection;
  /** False once the connection has ended (the server dropped it, or it was closed). */
  alive = true;
  private readonly failures = new Set<(err: Error) => void>();

  constructor(connection: mysql.Connection) {
    this.connection = connection;
    // A dropped idle connection emits 'error'; unhandled it would take the whole worker down. A statement that was running is told.
    connection.on('error', (err: Error) => {
      this.alive = false;
      for (const fail of [...this.failures]) fail(err);
    });
    connection.once('end', () => (this.alive = false));
  }

  get threadId(): number {
    return this.connection.threadId as number;
  }

  /** Runs a statement and gives its rows (as text) back; `?` in the text are filled with the values. */
  rows(sql: string, values?: (string | null)[]): Promise<Cell[][]> {
    return new Promise((resolve, reject) => {
      this.connection.query({ sql, values }, (err, result) => (err ? reject(err) : resolve(result as unknown as Cell[][])));
    });
  }

  /** Runs a statement that returns no rows and says what the server reported (found rows count as affected: see the FOUND_ROWS flag). */
  run(sql: string, values?: (string | null)[]): Promise<Outcome> {
    return new Promise((resolve, reject) => {
      this.connection.query({ sql, values }, (err, result) => (err ? reject(err) : resolve(result as unknown as Outcome)));
    });
  }

  /**
   * Runs a statement and hands over its result sets as they arrive, so that the first rows are in hand while the server still sends the
   * rest. Settles when the statement is over (a CALL may have several result sets and ends with its own outcome).
   */
  stream(sql: string, handlers: RowHandlers): Promise<void> {
    return new Promise((resolve, reject) => {
      let settled = false;
      const finish = (err?: Error): void => {
        if (settled) return;
        settled = true;
        this.failures.delete(finish);
        if (err) reject(err);
        else resolve();
      };
      // a lost connection is not told to the statement that was running: it is told to the connection
      this.failures.add(finish);
      let outcomeNext = false;
      const query = this.connection.query({ sql });
      query.on('fields', (fields: mysql.FieldPacket[] | undefined) => {
        outcomeNext = fields === undefined;
        if (fields) handlers.fields(fields);
      });
      query.on('result', (row: Cell[] | Outcome) => {
        if (outcomeNext) handlers.outcome(row as Outcome);
        else handlers.row(row as Cell[]);
      });
      query.on('error', (err: Error) => finish(err));
      query.on('end', () => finish());
    });
  }

  close(): Promise<void> {
    if (!this.alive) return Promise.resolve();
    this.alive = false;
    return new Promise((resolve) => {
      // a connection that is busy (or paused) would never get to the end of the queue
      const timer = setTimeout(() => {
        this.connection.destroy();
        resolve();
      }, 1000);
      this.connection.end(() => {
        clearTimeout(timer);
        resolve();
      });
    });
  }
}

/**
 * Connections the application opens for itself have a session that cannot be tricked by a value: with NO_BACKSLASH_ESCAPES on, a
 * backslash is not an escape and the driver's `\'` would end a string and let the rest of the value be SQL.
 */
const SAFE_SQL_MODE = "SET SESSION sql_mode = TRIM(BOTH ',' FROM REPLACE(CONCAT(',', @@sql_mode, ','), ',NO_BACKSLASH_ESCAPES,', ','))";

/** `own` connections are the application's; the connection of a SQL editor is the user's, with the server's own settings. */
async function open(config: ConnectionConfig, own = true): Promise<Link> {
  const connection = mysql.createConnection(options(config));
  const link = new Link(connection);
  try {
    await new Promise<void>((resolve, reject) => connection.connect((err) => (err ? reject(err) : resolve())));
    if (own) await link.rows(SAFE_SQL_MODE);
  } catch (err) {
    connection.destroy();
    throw err;
  }
  return link;
}

/** Stops the statement a thread is running, from a connection of its own: any other may be busy with a statement that takes as long. */
export async function killQuery(config: ConnectionConfig, threadId: number): Promise<void> {
  if (!Number.isSafeInteger(threadId)) throw new Error(tr('Not a thread'));
  const link = await open(config, false);
  try {
    await link.rows(`KILL QUERY ${threadId}`);
  } finally {
    await link.close();
  }
}

/** The statements a user may not run because of who they are, not because of what is wrong with them: 1044, 1142, 1143, 1227 (denied), 1290 (read only). */
const DENIED = new Set([1044, 1142, 1143, 1227, 1290]);

const quiet = (link: Link | undefined): Promise<void> => link?.close().catch(() => {}) ?? Promise.resolve();

// ---- the catalog ------------------------------------------------------------------------------------------------------------

const SYSTEM_SCHEMAS = new Set(['information_schema', 'mysql', 'performance_schema', 'sys']);

const OBJECTS = 'SELECT table_name, table_type, table_rows FROM information_schema.tables WHERE table_schema = ? ORDER BY table_name';

const COLUMNS = `
  SELECT column_name, data_type, column_type, is_nullable, column_key, extra, column_default, character_maximum_length
  FROM information_schema.columns
  WHERE table_schema = ? AND table_name = ?
  ORDER BY ordinal_position`;

// The keys the table has and the keys that point at it, one row per column.
const FOREIGN_KEYS = `
  SELECT constraint_name, table_schema, table_name, column_name, referenced_table_schema, referenced_table_name, referenced_column_name
  FROM information_schema.key_column_usage
  WHERE referenced_table_name IS NOT NULL
    AND ((table_schema = ? AND table_name = ?) OR (referenced_table_schema = ? AND referenced_table_name = ?))
  ORDER BY constraint_name, table_schema, table_name, ordinal_position`;

// The unique indexes, one row per column: the primary key, or failing that the smallest one without NULLs, prefixes or expressions is the key.
const KEY_INDEXES = `
  SELECT s.index_name, s.column_name, s.sub_part, c.is_nullable
  FROM information_schema.statistics s
  LEFT JOIN information_schema.columns c ON c.table_schema = s.table_schema AND c.table_name = s.table_name AND c.column_name = s.column_name
  WHERE s.table_schema = ? AND s.table_name = ? AND s.non_unique = 0
  ORDER BY s.index_name, s.seq_in_index`;

const yes = (cell: Cell): boolean => cell === 'YES' || cell === '1';
const GENERATED = /\b(STORED|VIRTUAL) GENERATED\b/;

/** Rows read from the server at a time when a table is written to a file, and far past any value a file is cut at. */
const EXPORT_BATCH = 5000;
/** A row of text is also counted in characters: this much waiting makes the server wait, and a batch is taken at a quarter of it, so rows of big values do not pile up by the gigabyte. */
const EXPORT_WEIGHT = { pause: 32_000_000, batch: 8_000_000 };
const EXPORT_CAP = 1_000_000_000;

// Far past any cell the viewer would ever show; this only bounds what a single "full value" request can pull.
const FULL_CELL_CHARS = 16_000_000;

/** Runs a SELECT on a connection of its own and hands its rows over as the file takes them. Closing the source ends the connection. */
async function mysqlRowSource(config: ConnectionConfig, text: string, signal: AbortSignal): Promise<RowSource> {
  const link = await open(config);
  // the server sends as fast as it can: it is told to wait when the file is behind
  const queue = new RowQueue<Cell[]>(EXPORT_BATCH, EXPORT_BATCH * 4, EXPORT_BATCH, { pause: () => link.connection.pause(), resume: () => link.connection.resume() }, EXPORT_WEIGHT);
  let finished = false;
  const reading = link
    .stream(text, { fields: () => {}, row: (row) => queue.push(row, rowChars(row)), outcome: () => {} })
    .then(
      () => queue.end(),
      (err: unknown) => queue.end(err instanceof Error ? err : new Error(String(err))),
    )
    .finally(() => (finished = true));
  // a statement that is still working out its first rows (a big sort) only stops if the server is told (and told again if it was not yet listening)
  let release: (() => void) | undefined;
  let killing: Promise<void> | undefined;
  const kill = (): void => {
    if (finished || killing) return;
    killing = killQuery(config, link.threadId)
      .catch(() => {})
      .finally(() => (killing = undefined));
  };
  const stop = () => (release = insist(kill));
  signal.addEventListener('abort', stop, { once: true });
  if (signal.aborted) stop();
  return {
    batches: () => queue,
    async close() {
      signal.removeEventListener('abort', stop);
      release?.();
      await killing;
      // a connection that was told to wait would never deliver the end of the statement
      link.connection.resume();
      await Promise.race([reading, new Promise((resolve) => setTimeout(resolve, 2000))]);
      await link.close();
    },
  };
}

export async function connectMysql(config: ConnectionConfig): Promise<DbConnection> {
  const meta = await open(config);
  let version: string;
  try {
    version = String((await meta.rows('SELECT VERSION()'))[0][0]);
  } catch (err) {
    await quiet(meta);
    throw err;
  }
  const flavor = parseVersion(version);
  const windows = hasWindowFunctions(flavor);
  // MySQL 8 keeps the row estimates a day: a table that was just filled would say it is empty
  if (cachesStatistics(flavor)) await meta.rows('SET SESSION information_schema_stats_expiry = 0').catch(() => {});

  const rows: MysqlRun = (sql, params) => meta.rows(sql, params);

  async function mysqlColumns(schema: string, object: string): Promise<{ column: MysqlColumn; extra: string; defaultValue: string | null }[]> {
    return (await meta.rows(COLUMNS, [schema, object])).map((r) => {
      const typeName = r[1]!.toLowerCase();
      const type = r[2]!;
      const column: MysqlColumn = { name: r[0]!, type, nullable: yes(r[3]), isKey: r[4] === 'PRI', kind: mysqlKind(typeName, type), typeName, maxLength: r[7] === null ? null : Number(r[7]) };
      return { column, extra: r[5] ?? '', defaultValue: r[6] };
    });
  }

  const publicColumn = ({ name, type, nullable, isKey, kind }: MysqlColumn): ColumnInfo => ({ name, type, nullable, isKey, kind });

  // A database is the user's own first and the four system ones last.
  async function schemas(includeSystem: boolean): Promise<{ name: string }[]> {
    const names = (await meta.rows('SELECT schema_name FROM information_schema.schemata ORDER BY schema_name')).map((r) => r[0]!);
    const user = names.filter((n) => !SYSTEM_SCHEMAS.has(n));
    return [...user, ...(includeSystem ? names.filter((n) => SYSTEM_SCHEMAS.has(n)) : [])].map((name) => ({ name }));
  }

  async function openTable(schema: string, table: string, cap: number): Promise<TableSession> {
    const rel = `${quote(schema)}.${quote(table)}`;
    // Dedicated connections: window reads never queue behind catalog calls, and positioning data builds on its own.
    const opening = Promise.all([open(config), open(config)]);
    let data: Link;
    let aux: Link;
    let base: Awaited<ReturnType<typeof mysqlColumns>>;
    let keyRows: Cell[][];
    let tableRow: Cell[];
    try {
      [base, keyRows, [tableRow]] = await Promise.all([
        mysqlColumns(schema, table),
        meta.rows(KEY_INDEXES, [schema, table]),
        meta.rows('SELECT table_type, table_rows FROM information_schema.tables WHERE table_schema = ? AND table_name = ?', [schema, table]),
      ]);
      if (base.length === 0 || !tableRow) throw new Error(tr("Table '{0}.{1}' doesn't exist", schema, table)); // what the server itself says
    } catch (err) {
      await opening.then(([d, a]) => Promise.all([quiet(d), quiet(a)]), () => {});
      throw err;
    }
    [data, aux] = await opening;

    const objectKind: ObjectKind = tableRow[0] === 'VIEW' ? 'view' : 'table';
    const chosen = chooseKey(keyRows);
    const keyNames = chosen?.columns ?? [];
    const keyKind: KeyKind = chosen === undefined ? 'none' : chosen.primary ? 'primary' : 'unique';
    const cols: MysqlColumn[] = base.map(({ column }) => ({ ...column, isKey: keyNames.includes(column.name) }));
    const keyCols = keyNames.map((n) => cols.find((c) => c.name === n)!);
    // Generated columns and the types that cannot be written back as text are the server's; a default, a counter or a generated value lets an INSERT leave the column out.
    const writeColumns = base.map(({ column, extra, defaultValue }): ColumnWrite => {
      const generated = GENERATED.test(extra);
      const locked = generated || !mysqlWritable(column);
      return { insertable: !locked, updatable: !locked, hasDefault: generated || /\bauto_increment\b/i.test(extra) || mysqlDefault(flavor, { typeName: column.typeName, nullable: column.nullable, value: defaultValue, extra }) !== undefined };
    });
    // A key that cannot be compared exactly as text (floats, bits...) could address the wrong row, or none.
    const badKey = keyCols.find((c) => !mysqlPositionable([c]));
    const keyed = keyCols.length > 0 && keyCols.length <= MAX_KEY_COLUMNS && mysqlPositionable(keyCols);
    const privileges = objectKind === 'view' ? { insert: false, update: false, delete: false } : await probePrivileges(data, rel, cols, writeColumns);
    const write: WriteInfo = {
      privileges,
      columns: writeColumns,
      blocked: badKey ? tr('The key column "{0}" is {1}, which cannot identify a row reliably.', badKey.name, badKey.type) : undefined,
    };
    // The statements see a boolean as the number it is (what is written is `1` or `0`: the viewer's `true` is turned into it).
    const shape: WriteShape = {
      engine: 'mysql',
      rel,
      columns: cols.map((c) => (c.kind === 'boolean' ? { ...c, kind: 'number' } : c)),
      write: writeColumns,
      keyColumns: keyNames,
      cap,
      valueExpr: (c) => mysqlCompareExpr(c as MysqlColumn, cap),
      inlineNumbers: true,
    };
    const booleans = new Set(cols.filter((c) => c.kind === 'boolean').map((c) => c.name));
    const normalized = (ops: WriteOp[]): WriteOp[] =>
      ops.map((op) => {
        if (op.type === 'delete') return op;
        const cells = op.cells.map((cell) => (cell.value.t === 'v' && booleans.has(cell.column) ? { ...cell, value: { t: 'v' as const, v: mysqlBooleanValue(cell.value.v) } } : cell));
        return { ...op, cells } as WriteOp;
      });
    const list = cols.map((c) => mysqlSelectExpr(c, cap)).join(', ');
    const order = keyNames.map(quote).join(', ');
    let side: Promise<Link> | undefined;
    const sideLink = () => (side ??= open(config));
    // Writes get a connection of their own, opened by the first save: a transaction must not share one with window reads.
    let writer: Promise<Link> | undefined;
    const writeLink = async (): Promise<Link> => {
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
        statements = buildStatements(shape, normalized(ops));
      } catch (err) {
        return { ok: false, at: err instanceof WriteError ? err.op : 0, kind: 'error', message: errorText(err) };
      }
      if (statements.length === 0) return { ok: true, affected: 0 };
      let current = 0;
      let link: Link | undefined;
      try {
        link = await writeLink();
        const wait = mysqlInt(writeLimits.lockTimeoutSeconds);
        await link.rows(`SET SESSION innodb_lock_wait_timeout = ${wait}, SESSION lock_wait_timeout = ${wait}`);
        await link.rows('START TRANSACTION');
        for (const statement of statements) {
          current = statement.op;
          const outcome = await link.run(statement.sql, statement.params.map((p) => p.value));
          if (outcome.affectedRows !== 1) {
            await link.rows('ROLLBACK');
            return { ok: false, at: statement.op, kind: 'conflict', message: conflictMessage(statement) };
          }
        }
        await link.rows('COMMIT');
        return { ok: true, affected: statements.length };
      } catch (err) {
        await link?.rows('ROLLBACK').catch(() => {});
        return { ok: false, at: current, kind: 'error', message: errorText(err) };
      }
    };

    // Checkpoints: the key of every CHECKPOINT_STEP-th row, from ROW_NUMBER (an older server reads every window by OFFSET).
    let checkpoints: string[][] | null = null;
    let positioning: Positioning = 'unavailable';
    let ready: Promise<void> | undefined;
    if (keyed && windows) {
      positioning = 'building';
      const exprs = keyCols.map((c) => mysqlKeyExpr(c, 's.')).join(', ');
      ready = aux
        .rows(`SELECT ${exprs} FROM (SELECT ${order}, ROW_NUMBER() OVER (ORDER BY ${order}) AS _dbx_rn FROM ${rel}) s WHERE _dbx_rn % ${mysqlInt(CHECKPOINT_STEP)} = 1`)
        .then((r) => {
          checkpoints = r as string[][];
          positioning = 'ready';
        })
        .catch(() => {
          positioning = 'unavailable';
        })
        .finally(() => quiet(aux));
    } else void quiet(aux);

    // The table as it is: windows by the key's checkpoints.
    const plainWindow = async (start: number, count: number): Promise<WindowResult> => {
      const n = Math.min(Math.max(1, count), MAX_WINDOW);
      // A deep OFFSET would hog the data connection for seconds; the checkpoints are only moments away.
      if (positioning === 'building' && start >= OFFSET_LIMIT && ready) await ready;
      const t = performance.now();
      const ck = checkpoints;
      if (ck && ck.length > 0) {
        const k = Math.min(Math.floor(start / CHECKPOINT_STEP), ck.length - 1);
        const from = mysqlKeyPredicate(keyCols, ck[k]);
        const res = await data.rows(`SELECT ${list} FROM ${rel} WHERE ${from.sql} ORDER BY ${order} LIMIT ${mysqlInt(n)} OFFSET ${mysqlInt(start - k * CHECKPOINT_STEP)}`, from.params);
        return { rows: res, strategy: 'checkpoint', positioning, queryMs: performance.now() - t };
      }
      const res = await data.rows(`SELECT ${list} FROM ${rel}${order ? ` ORDER BY ${order}` : ''} LIMIT ${mysqlInt(n)} OFFSET ${mysqlInt(start)}`);
      return { rows: res, strategy: 'offset', positioning, queryMs: performance.now() - t };
    };
    const countRows = async (where: string, limit: number | undefined): Promise<{ count: number; exact: boolean }> => {
      const link = await sideLink();
      if (limit === undefined) return { count: Number((await link.rows(`SELECT COUNT(*) FROM ${rel} ${where}`))[0][0]), exact: true };
      const probed = Number((await link.rows(`SELECT COUNT(*) FROM (SELECT 1 FROM ${rel} ${where} LIMIT ${mysqlInt(limit + 1)}) s`))[0][0]);
      return probed > limit ? { count: limit, exact: false } : { count: probed, exact: true };
    };

    // The table sorted and filtered (view.ts decides what to do when; this is what each step says in SQL).
    const orderPart = (sql: ViewSql) => (sql.orderBy ? `ORDER BY ${sql.orderBy}` : '');
    // A temporary table on a connection of its own: the key of each row of the view and its place in the order.
    let viewLink: Promise<Link> | undefined;
    const viewConnection = () => (viewLink ??= open(config));
    let building: Promise<void> | undefined;
    const keyAliases = keyNames.map((_, i) => `_dbx_k${i}`);
    const dropOrder = 'DROP TEMPORARY TABLE IF EXISTS dbx_view';
    const viewEngine: ViewEngine = {
      async head(sql, limit) {
        return (await data.rows(`SELECT ${list} FROM ${rel} ${sql.where} ${orderPart(sql)} LIMIT ${mysqlInt(limit)}`));
      },
      async offsetWindow(sql, start, count) {
        return data.rows(`SELECT ${list} FROM ${rel} ${sql.where} ${orderPart(sql)} LIMIT ${mysqlInt(count)} OFFSET ${mysqlInt(start)}`);
      },
      materialize(sql) {
        const run = (async () => {
          const link = await viewConnection();
          await link.rows(dropOrder);
          // the key of each row, copied with its type and collation, and its position in the order (unique, so that a range of positions is found at once)
          await link.rows(
            `CREATE TEMPORARY TABLE dbx_view (PRIMARY KEY (_dbx_pos)) AS SELECT ${keyNames.map((k, i) => `${quote(k)} AS ${keyAliases[i]}`).join(', ')}, ROW_NUMBER() OVER (ORDER BY ${sql.orderBy}) AS _dbx_pos FROM ${rel} ${sql.where}`,
          );
          return Number((await link.rows('SELECT COUNT(*) FROM dbx_view'))[0][0]);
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
        const link = await viewConnection();
        const on = keyNames.map((k, i) => `${rel}.${quote(k)} = v.${keyAliases[i]}`).join(' AND ');
        return link.rows(`SELECT ${list} FROM dbx_view v JOIN ${rel} ON ${on} WHERE v._dbx_pos > ${mysqlInt(start)} AND v._dbx_pos <= ${mysqlInt(start + count)} ORDER BY v._dbx_pos`);
      },
      countRows: (sql, limit) => countRows(sql.where, limit),
      async cancelBuild() {
        if (!viewLink) return;
        const link = await viewLink;
        if (building) {
          // the server stops the statement that is running on that connection; the build then ends with an error that is of no interest
          await killQuery(config, link.threadId).catch(() => {});
          await building;
        }
        await link.rows(dropOrder).catch(() => {});
      },
      async close() {
        await viewLink?.then(quiet, () => {});
      },
    };
    // a table with no key has no row address to tell rows apart by
    const views = new ViewController({ window: plainWindow, count: (limit) => countRows('', limit), positioning: () => positioning }, viewEngine, {
      dialect: 'mysql',
      columns: cols,
      tieBreakers: keyNames,
      canMaterialize: keyed && windows,
      qualifier: rel,
    });

    const estimatedRows = objectKind === 'view' || tableRow[1] === null ? null : Number(tableRow[1]);
    warmSide(estimatedRows, sideLink);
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
        const source = await mysqlRowSource(config, `SELECT ${infos.map((c) => mysqlSelectExpr(c, EXPORT_CAP)).join(', ')} FROM ${rel} ${sql.where} ${orderPart(sql)}`, signal);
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
        const where = mysqlKeyEquals(keyCols, key);
        const link = await sideLink();
        const res = await link.rows(`SELECT ${mysqlSelectExpr(col, FULL_CELL_CHARS)} FROM ${rel} WHERE ${where.sql}`, where.params);
        return res[0]?.[0] ?? null;
      },
      apply(ops: WriteOp[]): Promise<ApplyResult> {
        // One transaction at a time on the writer's connection.
        const result = applying.then(() => applyNow(ops));
        applying = result;
        return result;
      },
      preview(ops: WriteOp[]): string {
        return previewSql('mysql', buildStatements(shape, normalized(ops)));
      },
      async close() {
        await Promise.all([quiet(data), quiet(aux), side?.then(quiet, () => {}), writer?.then(quiet, () => {}), views.close()]);
      },
    };
  }

  return {
    serverVersion: versionLabel(version),
    async databases() {
      return (await schemas(true)).map((s) => s.name);
    },
    schemas,
    async objects(schema): Promise<ObjectInfo[]> {
      return (await meta.rows(OBJECTS, [schema])).map((r) => ({
        name: r[0]!,
        kind: r[1] === 'VIEW' || r[1] === 'SYSTEM VIEW' ? 'view' : 'table',
        estimatedRows: r[2] === null ? null : Number(r[2]),
      }));
    },
    async columns(schema, object) {
      return (await mysqlColumns(schema, object)).map((c) => publicColumn(c.column));
    },
    async context() {
      const database = (await meta.rows('SELECT DATABASE()'))[0][0];
      // a schema is a database: what a bare name means is the one the connection is in
      return { database: database ?? '', searchPath: database === null ? [] : [database] };
    },
    functions: (schema) => mysqlFunctions(rows, schema),
    triggers: (schema) => mysqlTriggers(rows, schema),
    tableDefinition: (schema, object) => mysqlTableDefinition(rows, flavor, schema, object),
    definition: (schema, name, kind) => mysqlDefinition(rows, schema, name, kind),
    async applyDdl(statements): Promise<ApplyDdlResult> {
      // A connection of its own, and no transaction: MySQL commits before and after every DDL statement.
      let link: Link | undefined;
      let current = 0;
      try {
        link = await open(config);
        await link.rows(`SET SESSION lock_wait_timeout = ${mysqlInt(writeLimits.lockTimeoutSeconds)}`);
        for (; current < statements.length; current++) await link.rows(statements[current]);
        return { ok: true };
      } catch (err) {
        const done = current === 0 ? '' : ` (the ${current === 1 ? 'statement' : `${current} statements`} before it ${current === 1 ? 'was' : 'were'} already applied: MySQL cannot undo DDL)`;
        return { ok: false, at: current, message: `${errorText(err)}${done}` };
      } finally {
        await quiet(link);
      }
    },
    async foreignKeys(schema, object) {
      const res = await meta.rows(FOREIGN_KEYS, [schema, object, schema, object]);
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
    openTable: (schema, table, cap) => openTable(schema, table, cap),
    async range(schema, object, column) {
      const q = quote(column);
      const r = (await meta.rows(`SELECT MIN(${q}), MAX(${q}) FROM ${quote(schema)}.${quote(object)}`))[0];
      return r && r[0] !== null && r[1] !== null ? { min: r[0], max: r[1] } : undefined;
    },
    async openRows(schema, object, wanted, signal, where): Promise<TableRows> {
      const found = pickColumns((await mysqlColumns(schema, object)).map(({ column }) => column), wanted, `${schema}.${object}`);
      const source = await mysqlRowSource(config, `SELECT ${found.map((c) => mysqlSelectExpr(c, EXPORT_CAP)).join(', ')} FROM ${quote(schema)}.${quote(object)}${where ? ` WHERE ${where}` : ''}`, signal);
      return { columns: found.map(publicColumn), ...source };
    },
    openQuery(): Promise<QuerySession> {
      return openMysqlQuery({ open: () => open(config, false), kill: (threadId) => killQuery(config, threadId) });
    },
    async close() {
      await quiet(meta);
    },
  };
}

/**
 * What the user may do to the table, found by asking the server: statements that change nothing (`WHERE 1 = 0`) are checked for privileges
 * before anything else, and a transaction that is rolled back leaves nothing behind. Roles, wildcard grants, a read-only server: whatever
 * the server decides is what is reported, which no reading of the grant tables would get right on both products.
 */
async function probePrivileges(link: Link, rel: string, cols: MysqlColumn[], write: ColumnWrite[]): Promise<WriteInfo['privileges']> {
  const insertable = cols.find((_, i) => write[i].insertable);
  const probes = {
    delete: `DELETE FROM ${rel} WHERE 1 = 0`,
    insert: insertable && `INSERT INTO ${rel} (${quote(insertable.name)}) SELECT ${quote(insertable.name)} FROM ${rel} WHERE 1 = 0`,
    update: insertable && `UPDATE ${rel} SET ${quote(insertable.name)} = ${quote(insertable.name)} WHERE 1 = 0`,
  };
  const granted = { insert: false, update: false, delete: false };
  try {
    // a table that is being altered would make the probe wait for as long as the alteration takes
    await link.rows('SET SESSION lock_wait_timeout = 3');
    await link.rows('START TRANSACTION');
    for (const [name, sql] of Object.entries(probes) as [keyof typeof granted, string | undefined][]) {
      if (!sql) continue;
      try {
        await link.run(sql);
        granted[name] = true;
      } catch (err) {
        // only a refusal means no; anything else (a lock, a view that cannot be changed) is for the save to say
        granted[name] = !DENIED.has((err as { errno?: number }).errno ?? 0);
      }
    }
  } finally {
    await link.rows('ROLLBACK').catch(() => {});
    await link.rows('SET SESSION lock_wait_timeout = DEFAULT').catch(() => {});
  }
  return granted;
}
