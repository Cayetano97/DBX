import { tr } from '../shared/translate.ts';
import pg from 'pg';
import Cursor from 'pg-cursor';
import type { Cell } from '../shared/codec.ts';
import { checkCsvOptions, insist, writeCsv, type RowSource } from './csv.ts';
import { CHECKPOINT_STEP, MAX_KEY_COLUMNS, MAX_WINDOW, OFFSET_LIMIT, openPair, warmSide, pickColumns, writeLimits, type CsvPieces, type DbConnection, type QuerySession, type TableRows, type TableSession, type WindowResult } from './engine.ts';
import { AdaptiveBatch } from './rowQueue.ts';
import type { ApplyDdlResult, ApplyResult, ColumnInfo, ColumnWrite, ConnectionConfig, CsvResult, ForeignKeyInfo, FunctionInfo, KeyKind, ObjectInfo, ObjectKind, Positioning, WriteInfo, WriteOp } from './protocol.ts';
import { pgDefinition, pgTableDefinition, pgTriggers, type PgRun } from './pgDdl.ts';
import { openPgQuery, readCursor } from './pgQuery.ts';
import { pgKeyEquals, pgKeyPredicate, pgKind, pgSelectExpr, quotePg as quote } from './sql.ts';
import { ViewController, type ViewEngine, type ViewSql } from './view.ts';
import { buildStatements, conflictMessage, previewSql, WriteError, type Statement, type WriteShape } from './writeSql.ts';

const rawTypes = { getTypeParser: () => (v: string) => v } as never;

const KINDS: Record<string, ObjectKind> = { r: 'table', p: 'table', v: 'view', m: 'matview', f: 'foreign' };

const USER_SCHEMAS = "SELECT nspname FROM pg_namespace WHERE nspname !~ '^pg_' AND nspname <> 'information_schema'";
const ALL_SCHEMAS = 'SELECT nspname FROM pg_namespace';

// Templates and databases that refuse connections cannot be opened; "postgres" (the maintenance one) goes last.
const DATABASES = "SELECT datname FROM pg_database WHERE NOT datistemplate AND datallowconn AND has_database_privilege(oid, 'CONNECT') ORDER BY datname = 'postgres', datname";

// Partitions are hidden: they would drown the parent table in thousands of children.
const OBJECTS = `
  SELECT c.relname, c.relkind, c.reltuples::bigint
  FROM pg_class c
  JOIN pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname = $1 AND c.relkind IN ('r', 'p', 'v', 'm', 'f') AND NOT c.relispartition`;

const COLUMNS = `
  SELECT a.attname, format_type(a.atttypid, a.atttypmod), NOT a.attnotnull, COALESCE(bool_or(i.indisprimary), false)
  FROM pg_attribute a
  LEFT JOIN pg_index i ON i.indrelid = a.attrelid AND i.indisprimary AND a.attnum = ANY (i.indkey)
  WHERE a.attrelid = $1::regclass AND a.attnum > 0 AND NOT a.attisdropped
  GROUP BY a.attnum, a.attname, a.atttypid, a.atttypmod, a.attnotnull
  ORDER BY a.attnum`;

// What IntelliSense asks besides the tree's catalog.
const CONTEXT = `
  SELECT current_database(), s.name
  FROM unnest(current_schemas(true)) WITH ORDINALITY AS s(name, ord)
  ORDER BY s.ord`;

// The functions that triggers call come too (the tree lists them, to be edited); IntelliSense leaves them out.
const FUNCTIONS = `
  SELECT p.proname, p.prokind, pg_get_function_arguments(p.oid), COALESCE(pg_get_function_result(p.oid), ''),
         p.oid::text, pg_get_function_identity_arguments(p.oid), p.prorettype IN ('trigger'::regtype, 'event_trigger'::regtype)
  FROM pg_proc p
  JOIN pg_namespace n ON n.oid = p.pronamespace
  WHERE n.nspname = $1
  ORDER BY p.proname, p.oid`;

const FUNCTION_KINDS: Record<string, FunctionInfo['kind']> = { f: 'function', w: 'function', a: 'aggregate', p: 'procedure' };

// The keys the table has and the keys that point at it; the column lists come joined by a unit separator.
const FOREIGN_KEYS = `
  SELECT c.conname, ns.nspname, cl.relname,
         (SELECT string_agg(a.attname, chr(31) ORDER BY k.ord) FROM unnest(c.conkey) WITH ORDINALITY AS k(attnum, ord)
            JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = k.attnum),
         fns.nspname, fcl.relname,
         (SELECT string_agg(a.attname, chr(31) ORDER BY k.ord) FROM unnest(c.confkey) WITH ORDINALITY AS k(attnum, ord)
            JOIN pg_attribute a ON a.attrelid = c.confrelid AND a.attnum = k.attnum)
  FROM pg_constraint c
  JOIN pg_class cl ON cl.oid = c.conrelid
  JOIN pg_namespace ns ON ns.oid = cl.relnamespace
  JOIN pg_class fcl ON fcl.oid = c.confrelid
  JOIN pg_namespace fns ON fns.oid = fcl.relnamespace
  WHERE c.contype = 'f' AND (c.conrelid = $1::regclass OR c.confrelid = $1::regclass)
  ORDER BY c.conname`;

// The primary key, or failing that the smallest unique index without NULLs, whole-table and not on expressions.
const KEY = `
  WITH chosen AS (
    SELECT i.indrelid, i.indisprimary, i.indkey::int2[] AS keys
    FROM pg_index i
    WHERE i.indrelid = $1::regclass AND i.indisunique AND i.indisvalid AND i.indpred IS NULL AND i.indexprs IS NULL
      AND (i.indisprimary OR NOT EXISTS (
        SELECT 1 FROM unnest(i.indkey::int2[]) AS u(attnum)
        JOIN pg_attribute x ON x.attrelid = i.indrelid AND x.attnum = u.attnum
        WHERE NOT x.attnotnull))
    ORDER BY i.indisprimary DESC, i.indnatts, i.indexrelid
    LIMIT 1
  )
  SELECT a.attname, c.indisprimary
  FROM chosen c
  CROSS JOIN LATERAL unnest(c.keys) WITH ORDINALITY AS k(attnum, ord)
  JOIN pg_attribute a ON a.attrelid = c.indrelid AND a.attnum = k.attnum
  ORDER BY k.ord`;

// Which columns the database fills in or forbids writing, aligned with COLUMNS (same filter, same order).
const WRITE_COLUMNS = `
  SELECT a.attgenerated, a.attidentity, a.atthasdef
  FROM pg_attribute a
  WHERE a.attrelid = $1::regclass AND a.attnum > 0 AND NOT a.attisdropped
  ORDER BY a.attnum`;

const PRIVILEGES = `
  SELECT has_table_privilege($1::regclass, 'INSERT'), has_table_privilege($1::regclass, 'UPDATE'), has_table_privilege($1::regclass, 'DELETE'),
         pg_is_in_recovery() OR current_setting('transaction_read_only') = 'on'`;

/** Rows read from the server at a time when a table is written to a file. */
const EXPORT_BATCH = 5000;

// Far past any cell the viewer would ever show; this only bounds what a single "full value" request can pull.
const FULL_CELL_CHARS = 16_000_000;

function describeError(err: unknown): string {
  if (!(err instanceof Error)) return String(err);
  const detail = (err as { detail?: string }).detail;
  return detail ? `${err.message} ${detail}` : err.message;
}

function clientConfig(config: ConnectionConfig): pg.ClientConfig {
  const tls = config.tls ?? {};
  const files = { ...(tls.ca ? { ca: tls.ca } : {}), ...(tls.cert ? { cert: tls.cert } : {}), ...(tls.key ? { key: tls.key } : {}) };
  // Through an SSH tunnel `host` is the local end: the certificate is still the server's, so its name is checked against that.
  const named = config.serverName ? { servername: config.serverName } : {};
  const ssl =
    config.ssl === 'verify' ? (Object.keys(files).length > 0 || config.serverName ? { rejectUnauthorized: true, ...files, ...named } : true) : config.ssl === 'no-verify' ? { rejectUnauthorized: false, ...files } : undefined;
  return {
    host: config.host,
    port: config.port,
    user: config.user,
    password: config.password,
    database: config.database,
    ssl,
    connectionTimeoutMillis: config.connectTimeoutMs ?? 15_000,
    keepAlive: true,
    // idle connections behind a NAT or a firewall are dropped after a few minutes; the system's default probe comes after two hours
    keepAliveInitialDelayMillis: 30_000,
    types: rawTypes,
  };
}

/** What the server said its version is when the connection was made: it comes in the start-up messages, no query is needed. */
const versions = new WeakMap<pg.Client, string>();

async function open(config: ConnectionConfig): Promise<pg.Client> {
  const client = new pg.Client(clientConfig(config));
  (client as unknown as { connection: { on(event: string, listener: (m: { parameterName: string; parameterValue: string }) => void): void } }).connection.on('parameterStatus', (m) => {
    if (m.parameterName === 'server_version') versions.set(client, m.parameterValue);
  });
  // A dropped idle connection emits 'error'; unhandled it would take the whole worker down.
  client.on('error', () => {});
  await client.connect();
  return client;
}

// pg queues a query sent while another is running, but warns that this will stop working: queue them here instead.
const tails = new WeakMap<pg.Client, Promise<unknown>>();
const query = (client: pg.Client, text: string, values: unknown[] = []) => {
  const result = (tails.get(client) ?? Promise.resolve()).then(() => client.query({ text, values, rowMode: 'array' }));
  tails.set(client, result.catch(() => {}));
  return result;
};
const quiet = (client: pg.Client) => client.end().catch(() => {});

/** Stops what a backend is running, from a connection of its own: any other may be busy with a statement that takes as long. */
async function cancelBackend(config: ConnectionConfig, pid: number): Promise<void> {
  const client = await open(config);
  try {
    await query(client, 'SELECT pg_cancel_backend($1)', [pid]);
  } finally {
    await quiet(client);
  }
}

/** A column as a file gets it: a bytea as hex (the way the viewer shows it). */
const exportExpr = (c: ColumnInfo): string => (c.type === 'bytea' ? `CASE WHEN ${quote(c.name)} IS NULL THEN NULL ELSE '\\x' || encode(${quote(c.name)}, 'hex') END AS ${quote(c.name)}` : quote(c.name));

/** Queued COPY data past which the socket is paused, and under which it is read again. */
const COPY_PAUSE_BYTES = 32 << 20;
const COPY_RESUME_BYTES = 8 << 20;
/** The size the rows are put together in before they are handed on. */
const COPY_PIECE_BYTES = 256 << 10;

/** What COPY ... TO STDOUT sends, taken as it arrives (pg has no COPY OUT of its own: a query that is handed to the client takes these calls). */
class CopyOut {
  readonly text: string;
  private connection: { stream: { pause(): void; resume(): void } } | undefined;
  /** Pieces ready to be taken (from `head`), and the one being filled. The messages are copied: pg reads the next ones into the buffer these came from. */
  private ready: Buffer[] = [];
  private head = 0;
  private batch: Buffer | undefined;
  private used = 0;
  private queued = 0;
  private paused = false;
  private ended = false;
  private failure: Error | undefined;
  private wake: (() => void) | undefined;

  constructor(text: string) {
    this.text = text;
  }

  submit(connection: { query(text: string): void; stream: { pause(): void; resume(): void } }): void {
    this.connection = connection;
    connection.query(this.text);
  }

  private seal(): void {
    if (this.batch && this.used > 0) this.ready.push(this.batch.subarray(0, this.used));
    this.batch = undefined;
    this.used = 0;
  }

  handleCopyData(message: { chunk: Buffer }): void {
    const chunk = message.chunk;
    // one message is one row: they are put together in pieces worth a write
    if (!this.batch || this.batch.length - this.used < chunk.length) {
      this.seal();
      this.batch = Buffer.allocUnsafe(Math.max(COPY_PIECE_BYTES, chunk.length));
    }
    chunk.copy(this.batch, this.used);
    this.used += chunk.length;
    this.queued += chunk.length;
    // the server sends as fast as it can: it is told to wait when the file is behind
    if (!this.paused && this.queued > COPY_PAUSE_BYTES) {
      this.paused = true;
      this.connection?.stream.pause();
    }
    this.wake?.();
  }

  handleError(err: Error): void {
    this.failure = err;
    this.ended = true;
    this.wake?.();
  }

  handleReadyForQuery(): void {
    this.ended = true;
    this.wake?.();
  }

  // (nothing else comes in a COPY OUT)
  handleRowDescription(): void {}
  handleDataRow(): void {}
  handleCommandComplete(): void {}
  handleEmptyQuery(): void {}
  handlePortalSuspended(): void {}

  async *pieces(): AsyncGenerator<Buffer> {
    for (;;) {
      // (what has not made a whole piece is taken when there is nothing else: the file never waits for it)
      if (this.head >= this.ready.length && this.used > 0) this.seal();
      const next = this.head < this.ready.length ? this.ready[this.head++] : undefined;
      if (next) {
        if (this.head > 256) {
          this.ready.splice(0, this.head);
          this.head = 0;
        }
        this.queued -= next.length;
        if (this.paused && this.queued < COPY_RESUME_BYTES) {
          this.paused = false;
          this.connection?.stream.resume();
        }
        yield next;
      } else if (this.ended) {
        if (this.failure) throw this.failure;
        return;
      } else await new Promise<void>((resolve) => (this.wake = resolve));
    }
  }
}

/**
 * The CSV of a table written by the server itself (COPY ... TO STDOUT WITH CSV), on a connection of its own. Booleans are cast to text
 * (`true`, not COPY's `t`) and a bytea is hex, as the rows are read; for the rest COPY writes what `csvField` would (a field is quoted
 * when it has the delimiter, a quote or a line break in it, and an empty text is `""` while NULL is nothing).
 */
async function pgCopyCsv(config: ConnectionConfig, infos: ColumnInfo[], from: string, delimiter: string, limit: number | undefined, signal: AbortSignal): Promise<{ pieces(): AsyncIterable<Buffer>; close(): Promise<void> }> {
  const list = infos.map((c) => (c.kind === 'boolean' ? `${quote(c.name)}::text AS ${quote(c.name)}` : exportExpr(c))).join(', ');
  const inner = `SELECT ${list} FROM ${from}${limit === undefined ? '' : ` LIMIT ${Math.floor(limit)}`}`;
  const delimiterText = delimiter === '\t' ? "E'\\t'" : `'${delimiter.replaceAll("'", "''")}'`;
  const client = await open(config);
  const copy = new CopyOut(`COPY (${inner}) TO STDOUT WITH (FORMAT csv, DELIMITER ${delimiterText})`);
  (client as unknown as { query(q: unknown): void }).query(copy);
  const pid = (client as unknown as { processID: number }).processID;
  let release: (() => void) | undefined;
  let cancelling = false;
  const cancel = (): void => {
    if (cancelling) return;
    cancelling = true;
    void cancelBackend(config, pid)
      .catch(() => {})
      .finally(() => (cancelling = false));
  };
  const stop = () => (release = insist(cancel));
  signal.addEventListener('abort', stop, { once: true });
  if (signal.aborted) stop();
  return {
    pieces: () => copy.pieces(),
    async close() {
      signal.removeEventListener('abort', stop);
      release?.();
      await quiet(client);
    },
  };
}

/**
 * Reads `from` (a table, with the WHERE and ORDER BY that follow it) whole on a connection of its own: the values as the server writes them
 * (the viewer's windows cut long ones). Closing the source ends the connection.
 */
async function pgRowSource(config: ConnectionConfig, infos: ColumnInfo[], from: string, signal: AbortSignal): Promise<RowSource> {
  const select = infos.map(exportExpr).join(', ');
  const client = await open(config);
  const cursor = client.query(new Cursor(`SELECT ${select} FROM ${from}`, [], { rowMode: 'array', types: rawTypes } as never));
  const pid = (client as unknown as { processID: number }).processID;
  // a statement that is still working out its first rows (a big sort) only stops if the server is told (and told again if it was not yet listening)
  let release: (() => void) | undefined;
  let cancelling = false;
  const cancel = (): void => {
    if (cancelling) return;
    cancelling = true;
    void cancelBackend(config, pid)
      .catch(() => {})
      .finally(() => (cancelling = false));
  };
  const stop = () => (release = insist(cancel));
  signal.addEventListener('abort', stop, { once: true });
  if (signal.aborted) stop();
  return {
    async *batches() {
      // as many rows at a time as are about 4 MB of text: few trips for small rows, and big values do not pile up
      const batch = new AdaptiveBatch(EXPORT_BATCH);
      for (;;) {
        const asked = batch.rows;
        const { rows } = await readCursor(cursor, asked);
        if (rows.length === 0) return;
        batch.saw(rows);
        yield rows;
        if (rows.length < asked) return;
      }
    },
    async close() {
      signal.removeEventListener('abort', stop);
      release?.();
      // the connection is the export's own: ending it frees the portal (cursor.close() after a cancelled statement waits for a reply that never comes)
      await quiet(client);
    },
  };
}

export async function connectPg(config: ConnectionConfig): Promise<DbConnection> {
  const meta = await open(config);
  let serverVersion = versions.get(meta) ?? '';
  try {
    if (serverVersion === '') serverVersion = String((await query(meta, 'SHOW server_version')).rows[0][0]);
  } catch (err) {
    await quiet(meta);
    throw err;
  }

  const rows: PgRun = async (text, values) => (await query(meta, text, values)).rows as (string | null)[][];

  async function columns(schema: string, object: string): Promise<ColumnInfo[]> {
    const res = await query(meta, COLUMNS, [`${quote(schema)}.${quote(object)}`]);
    return res.rows.map((r) => ({ name: r[0], type: r[1], nullable: r[2] === 't', isKey: r[3] === 't', kind: pgKind(r[1]) }));
  }

  return {
    serverVersion,
    async databases() {
      return (await query(meta, DATABASES)).rows.map((r) => r[0] as string);
    },
    async schemas(includeSystem) {
      const res = await query(meta, includeSystem ? ALL_SCHEMAS : USER_SCHEMAS);
      return res.rows.map((r) => ({ name: r[0] as string }));
    },
    async objects(schema): Promise<ObjectInfo[]> {
      const res = await query(meta, OBJECTS, [schema]);
      return res.rows.map((r) => {
        const rows = Number(r[2]);
        return { name: r[0] as string, kind: KINDS[r[1] as string] ?? 'table', estimatedRows: rows >= 0 ? rows : null };
      });
    },
    columns,
    async context() {
      const res = await query(meta, CONTEXT);
      return { database: String(res.rows[0]?.[0] ?? ''), searchPath: res.rows.map((r) => r[1] as string).filter((name) => !name.startsWith('pg_temp')) };
    },
    async functions(schema) {
      const res = await query(meta, FUNCTIONS, [schema]);
      return res.rows.map((r): FunctionInfo => ({ name: r[0], kind: FUNCTION_KINDS[r[1]] ?? 'function', args: r[2], returns: r[3], id: r[4], identity: r[5], ...(r[6] === 't' ? { trigger: true } : {}) }));
    },
    async triggers(schema) {
      return pgTriggers(rows, schema);
    },
    async tableDefinition(schema, object) {
      return pgTableDefinition(rows, schema, object);
    },
    async definition(schema, name, kind, id) {
      return pgDefinition(rows, schema, name, kind, id);
    },
    async applyDdl(statements): Promise<ApplyDdlResult> {
      // A connection of its own: the transaction must not share one with the catalog queries, and a failure must not leave it aborted.
      let client: pg.Client | undefined;
      let current = 0;
      try {
        client = await open(config);
        await client.query('BEGIN');
        await client.query(`SET LOCAL lock_timeout = '${writeLimits.lockTimeoutSeconds}s'`);
        for (; current < statements.length; current++) await client.query(statements[current]);
        await client.query('COMMIT');
        return { ok: true };
      } catch (err) {
        await client?.query('ROLLBACK').catch(() => {});
        return { ok: false, at: current, message: describeError(err) };
      } finally {
        if (client) await quiet(client);
      }
    },
    async foreignKeys(schema, object) {
      const res = await query(meta, FOREIGN_KEYS, [`${quote(schema)}.${quote(object)}`]);
      return res.rows.map((r): ForeignKeyInfo => ({
        name: r[0],
        schema: r[1],
        table: r[2],
        columns: String(r[3]).split('\u001f'),
        refSchema: r[4],
        refTable: r[5],
        refColumns: String(r[6]).split('\u001f'),
      }));
    },
    async openTable(schema, table, cap): Promise<TableSession> {
      const rel = `${quote(schema)}.${quote(table)}`;
      // Dedicated connections: window reads never queue behind catalog calls, and positioning data builds on its own.
      // They are opened while the catalog is read (these queries wait for each other on one connection, connecting takes as long).
      const opening = openPair(() => open(config), quiet);
      opening.catch(() => {});
      let base: Awaited<ReturnType<typeof columns>>;
      let relInfo, keyInfo, writeRows, privRows;
      try {
        base = await columns(schema, table);
        [relInfo, keyInfo, writeRows, privRows] = await Promise.all([
          query(meta, 'SELECT relkind, reltuples::bigint FROM pg_class WHERE oid = $1::regclass', [rel]),
          query(meta, KEY, [rel]),
          query(meta, WRITE_COLUMNS, [rel]),
          query(meta, PRIVILEGES, [rel]),
        ]);
      } catch (err) {
        await opening.then(([d, a]) => Promise.all([quiet(d), quiet(a)]), () => {});
        throw err;
      }
      const relkind = relInfo.rows[0][0] as string;
      const reltuples = Number(relInfo.rows[0][1]);
      const keyColumns = keyInfo.rows.map((r) => r[0] as string);
      const keyKind: KeyKind = keyColumns.length === 0 ? 'none' : keyInfo.rows[0][1] === 't' ? 'primary' : 'unique';
      const cols = base.map((c) => ({ ...c, isKey: keyColumns.includes(c.name) }));
      // Generated columns and "generated always" identities cannot be written; a default (or any identity) lets an INSERT leave the column out.
      const writeColumns = writeRows.rows.map((r): ColumnWrite => {
        const locked = r[0] !== '' || r[1] === 'a';
        return { insertable: !locked, updatable: !locked, hasDefault: r[2] === 't' || r[1] !== '' || r[0] !== '' };
      });
      const grant = (i: number) => privRows.rows[0][i] === 't' && privRows.rows[0][3] !== 't';
      const write: WriteInfo = { privileges: { insert: grant(0), update: grant(1), delete: grant(2) }, columns: writeColumns };
      const shape: WriteShape = { engine: 'pg', rel, columns: cols, write: writeColumns, keyColumns, cap };
      const list = cols.map((c) => pgSelectExpr(c, cap)).join(', ');
      const order = keyColumns.map(quote).join(', ');

      const [data, aux] = await opening;
      let side: Promise<pg.Client> | undefined;
      const sideClient = () => (side ??= open(config));
      // Writes get a connection of their own, opened by the first save: a transaction must not share one with window reads.
      let writer: Promise<pg.Client> | undefined;
      const writeClient = () => {
        writer ??= open(config).then(
          (client) => {
            client.once('end', () => (writer = undefined));
            return client;
          },
          (err: unknown) => {
            writer = undefined;
            throw err;
          },
        );
        return writer;
      };
      let applying: Promise<unknown> = Promise.resolve();
      const applyNow = async (ops: WriteOp[]): Promise<ApplyResult> => {
        let statements: Statement[];
        try {
          statements = buildStatements(shape, ops);
        } catch (err) {
          return { ok: false, at: err instanceof WriteError ? err.op : 0, kind: 'error', message: describeError(err) };
        }
        if (statements.length === 0) return { ok: true, affected: 0 };
        let current = 0;
        let client: pg.Client | undefined;
        try {
          client = await writeClient();
          await client.query('BEGIN');
          await client.query(`SET LOCAL lock_timeout = '${writeLimits.lockTimeoutSeconds}s'`);
          for (const statement of statements) {
            current = statement.op;
            const res = await client.query({ text: statement.sql, values: statement.params.map((p) => p.value) });
            if (res.rowCount !== 1) {
              await client.query('ROLLBACK');
              return { ok: false, at: statement.op, kind: 'conflict', message: conflictMessage(statement) };
            }
          }
          await client.query('COMMIT');
          return { ok: true, affected: statements.length };
        } catch (err) {
          await client?.query('ROLLBACK').catch(() => {});
          return { ok: false, at: current, kind: 'error', message: describeError(err) };
        }
      };

      let checkpoints: string[][] | null = null;
      let positioning: Positioning = 'unavailable';
      let ready: Promise<void> | undefined;
      if (keyColumns.length > 0 && keyColumns.length <= MAX_KEY_COLUMNS) {
        positioning = 'building';
        const keys = order;
        ready = query(aux, `SELECT ${keys} FROM (SELECT ${keys}, row_number() OVER (ORDER BY ${keys}) AS rn FROM ${rel}) s WHERE rn % $1 = 1`, [CHECKPOINT_STEP])
          .then((r) => {
            checkpoints = r.rows as string[][];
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
          const params = keyColumns.length;
          const res = await query(
            data,
            `SELECT ${list} FROM ${rel} WHERE ${pgKeyPredicate(keyColumns, 1)} ORDER BY ${order} OFFSET $${params + 1} LIMIT $${params + 2}`,
            [...ck[k], start - k * CHECKPOINT_STEP, n],
          );
          return { rows: res.rows as Cell[][], strategy: 'checkpoint', positioning, queryMs: performance.now() - t };
        }
        const res = await query(data, `SELECT ${list} FROM ${rel}${order ? ` ORDER BY ${order}` : ''} OFFSET $1 LIMIT $2`, [start, n]);
        return { rows: res.rows as Cell[][], strategy: 'offset', positioning, queryMs: performance.now() - t };
      };
      const plainCount = async (limit?: number): Promise<{ count: number; exact: boolean }> => {
        const client = await sideClient();
        if (limit === undefined) return { count: Number((await query(client, `SELECT count(*) FROM ${rel}`)).rows[0][0]), exact: true };
        const probed = Number((await query(client, `SELECT count(*) FROM (SELECT 1 FROM ${rel} LIMIT $1) s`, [limit + 1])).rows[0][0]);
        return probed > limit ? { count: limit, exact: false } : { count: probed, exact: true };
      };

      // The table sorted and filtered (view.ts decides what to do when; this is what each step says in SQL).
      const orderPart = (sql: ViewSql) => (sql.orderBy ? `ORDER BY ${sql.orderBy}` : '');
      // A temporary table on a connection of its own: the key of each row of the view and its place in the order.
      let viewClient: Promise<pg.Client> | undefined;
      const viewConnection = () => (viewClient ??= open(config));
      let building: Promise<void> | undefined;
      const keyAliases = keyColumns.map((_, i) => `_dbx_k${i}`);
      const viewEngine: ViewEngine = {
        async head(sql, limit) {
          return (await query(data, `SELECT ${list} FROM ${rel} ${sql.where} ${orderPart(sql)} LIMIT $1`, [limit])).rows as Cell[][];
        },
        async offsetWindow(sql, start, count) {
          return (await query(data, `SELECT ${list} FROM ${rel} ${sql.where} ${orderPart(sql)} OFFSET $1 LIMIT $2`, [start, count])).rows as Cell[][];
        },
        materialize(sql) {
          const run = (async () => {
            const client = await viewConnection();
            await query(client, 'DROP TABLE IF EXISTS pg_temp.dbx_view');
            await query(
              client,
              `CREATE TEMP TABLE dbx_view AS SELECT ${keyColumns.map((k, i) => `${quote(k)} AS ${keyAliases[i]}`).join(', ')}, row_number() OVER (ORDER BY ${sql.orderBy}) AS _dbx_pos FROM ${rel} ${sql.where}`,
            );
            await query(client, 'CREATE UNIQUE INDEX dbx_view_pos ON dbx_view (_dbx_pos)');
            await query(client, 'ANALYZE dbx_view');
            return Number((await query(client, 'SELECT count(*) FROM dbx_view')).rows[0][0]);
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
          const client = await viewConnection();
          const on = keyColumns.map((k, i) => `${rel}.${quote(k)} = v.${keyAliases[i]}`).join(' AND ');
          return (await query(client, `SELECT ${list} FROM dbx_view v JOIN ${rel} ON ${on} WHERE v._dbx_pos > $1 AND v._dbx_pos <= $2 ORDER BY v._dbx_pos`, [start, start + count])).rows as Cell[][];
        },
        async countRows(sql, limit) {
          const client = await sideClient();
          if (limit === undefined) return { count: Number((await query(client, `SELECT count(*) FROM ${rel} ${sql.where}`)).rows[0][0]), exact: true };
          const probed = Number((await query(client, `SELECT count(*) FROM (SELECT 1 FROM ${rel} ${sql.where} LIMIT $1) s`, [limit + 1])).rows[0][0]);
          return probed > limit ? { count: limit, exact: false } : { count: probed, exact: true };
        },
        async cancelBuild() {
          if (!viewClient) return;
          const client = await viewClient;
          if (building) {
            // the server stops the statement that is running on that connection; the build then ends with an error that is of no interest
            const pid = (client as unknown as { processID: number }).processID;
            await cancelBackend(config, pid).catch(() => {});
            await building;
          }
          await query(client, 'DROP TABLE IF EXISTS pg_temp.dbx_view').catch(() => {});
        },
        async close() {
          await viewClient?.then(quiet, () => {});
        },
      };
      const keyed = keyColumns.length > 0 && keyColumns.length <= MAX_KEY_COLUMNS;
      const views = new ViewController(
        { window: plainWindow, count: plainCount, positioning: () => positioning },
        viewEngine,
        // a table with no key is told apart by its place on disk
        { dialect: 'pg', columns: cols, tieBreakers: keyColumns.length > 0 ? keyColumns : relkind === 'r' || relkind === 'p' || relkind === 'm' ? ['ctid'] : [], canMaterialize: keyed, qualifier: rel },
      );

      const estimatedRows = relkind === 'v' || relkind === 'f' || reltuples < 0 ? null : reltuples;
      warmSide(estimatedRows, sideClient);
      return {
        objectKind: KINDS[relkind] ?? 'table',
        columns: cols,
        keyColumns,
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
          const source = await pgRowSource(config, infos, `${rel} ${sql.where} ${orderPart(sql)}`, signal);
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
          if (keyColumns.length === 0) throw new Error(tr('This table has no key to find the row by'));
          const q = quote(column);
          const expr = col.type === 'bytea' ? `'\\x' || encode(substring(${q} from 1 for ${FULL_CELL_CHARS / 2}), 'hex')` : col.kind === 'text' || col.kind === 'json' ? `left(${q}::text, ${FULL_CELL_CHARS})` : q;
          const client = await sideClient();
          const res = await query(client, `SELECT ${expr} FROM ${rel} WHERE ${pgKeyEquals(keyColumns, 1)}`, key);
          return (res.rows[0]?.[0] ?? null) as Cell;
        },
        apply(ops: WriteOp[]): Promise<ApplyResult> {
          // One transaction at a time on the writer's connection.
          const result = applying.then(() => applyNow(ops));
          applying = result;
          return result;
        },
        preview(ops: WriteOp[]): string {
          return previewSql('pg', buildStatements(shape, ops));
        },
        async close() {
          await Promise.all([quiet(data), quiet(aux), side?.then(quiet, () => {}), writer?.then(quiet, () => {}), views.close()]);
        },
      };
    },
    async range(schema, object, column) {
      const q = quote(column);
      const r = (await query(meta, `SELECT min(${q})::text, max(${q})::text FROM ${quote(schema)}.${quote(object)}`)).rows[0] as (string | null)[] | undefined;
      return r && r[0] !== null && r[1] !== null ? { min: r[0], max: r[1] } : undefined;
    },
    async openCsv(schema, object, wanted, options, limit, signal, where): Promise<CsvPieces | undefined> {
      const infos = pickColumns(await columns(schema, object), wanted, `${schema}.${object}`);
      // COPY quotes an empty text only when NULL is nothing, and a lone `\.` when there is one column: other options are read as rows
      if (options.nullText !== '' || infos.length < 2) return undefined;
      return { columns: infos, ...(await pgCopyCsv(config, infos, `${quote(schema)}.${quote(object)}` + (where ? ` WHERE ${where}` : ''), options.delimiter, limit, signal)) };
    },
    async openRows(schema, object, wanted, signal, where): Promise<TableRows> {
      const infos = pickColumns(await columns(schema, object), wanted, `${schema}.${object}`);
      return { columns: infos, ...(await pgRowSource(config, infos, `${quote(schema)}.${quote(object)}` + (where ? ` WHERE ${where}` : ''), signal)) };
    },
    openQuery(): Promise<QuerySession> {
      return openPgQuery({ open: () => open(config), meta: (sql, values) => query(meta, sql, values) });
    },
    async close() {
      await quiet(meta);
    },
  };
}
