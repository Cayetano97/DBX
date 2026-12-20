import { tr } from '../shared/translate.ts';
import { accessSync, constants, statSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { basename } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Cell } from '../shared/codec.ts';
import { checkCsvOptions, writeCsv, type RowSource } from './csv.ts';
import { CHECKPOINT_STEP, MAX_KEY_COLUMNS, MAX_WINDOW, OFFSET_LIMIT, openPair, warmSide, pickColumns, writeLimits, type DbConnection, type QuerySession, type TableRows, type TableSession, type WindowResult } from './engine.ts';
import type { ApplyDdlResult, ApplyResult, ColumnWrite, ConnectionConfig, CsvResult, KeyKind, Positioning, WriteInfo, WriteOp } from './protocol.ts';
import { sqliteColumnInfo, sqliteDefinition, sqliteEstimate, sqliteForeignKeys, sqliteObjectKind, sqliteObjects, sqliteTableDefinition, sqliteTableInfo, sqliteTriggers, sqliteUniqueIndexes, type SqliteRun } from './sqliteDdl.ts';
import { SqliteHandle } from './sqliteHandle.ts';
import { openSqliteQuery } from './sqliteQuery.ts';
import { isGenerated, isRowidAlias, keyCandidates, keyProblem, normalizeBooleans, sqliteKeyEquals, sqliteKeyPredicate, sqliteSelectExpr, sqliteValueExpr } from './sqliteSql.ts';
import { quoteSqlite as quote } from './sql.ts';
import { ViewController, type ViewEngine, type ViewSql } from './view.ts';
import { buildStatements, conflictMessage, previewSql, WriteError, type Statement, type WriteShape } from './writeSql.ts';

/** How long a read waits for a lock held by a write (and a write for a read) before it gives up. */
const BUSY_MS = 5000;

/** Rows read from the file at a time when a table is written to a CSV file. */
const EXPORT_BATCH = 5000;

// Far past any cell the viewer would ever show; this only bounds what a single "full value" request can pull.
const FULL_CELL_CHARS = 16_000_000;

interface Location {
  /** What node:sqlite opens: a path or a `file:` URI. */
  location: string;
  readOnly: boolean;
  /** What the tree calls the database. */
  label: string;
}

/**
 * Where the database is. A file that is not there is an error (a path with a typo would otherwise make an empty database); one that cannot
 * be written is opened for reading. `:memory:` is a database all the handles of the connection share, which is what the tests use.
 */
export function resolveLocation(config: ConnectionConfig): Location {
  const text = config.database.trim();
  if (text === '') throw new Error(tr('No SQLite file was given.'));
  if (text === ':memory:') return { location: `file:dbx-memory-${randomUUID()}?mode=memory&cache=shared`, readOnly: false, label: ':memory:' };
  if (/^file:/i.test(text)) {
    const memory = /[?&]mode=memory\b/.test(text);
    const path = text.startsWith('file://') ? fileURLToPath(text.split('?')[0]) : decodeURIComponent(text.slice(5).split('?')[0]);
    if (!memory) checkFile(path);
    return { location: text, readOnly: /[?&](mode=ro|immutable=1)\b/.test(text), label: basename(path) };
  }
  checkFile(text);
  let readOnly = false;
  try {
    accessSync(text, constants.W_OK);
  } catch {
    readOnly = true;
  }
  return { location: text, readOnly, label: basename(text) };
}

function checkFile(path: string): void {
  let stats;
  try {
    stats = statSync(path);
  } catch {
    throw new Error(tr('unable to open database file: {0} does not exist', path));
  }
  if (!stats.isFile()) throw new Error(tr('unable to open database file: {0} is not a file', path));
}

/** Runs a SELECT on a handle of its own (its own thread) and hands its rows over as the file takes them. Closing the source closes the handle. */
async function sqliteRowSource(open: () => Promise<SqliteHandle>, text: string, signal: AbortSignal): Promise<RowSource> {
  const handle = await open();
  // the file is written at its own pace: a batch is not asked for until the one before it was taken
  const waiting: Cell[][][] = [];
  let wake: (() => void) | undefined;
  let release: (() => void) | undefined;
  let finished = false;
  let failure: Error | undefined;
  const reading = handle
    .stream(text, [], {
      rows(batch) {
        waiting.push(batch);
        wake?.();
        return waiting.length >= 2 ? new Promise<void>((resolve) => (release = resolve)) : undefined;
      },
    }, EXPORT_BATCH)
    .then(
      () => undefined,
      (err: unknown) => {
        failure = err instanceof Error ? err : new Error(String(err));
      },
    )
    .finally(() => {
      finished = true;
      wake?.();
    });
  const stop = () => handle.cancel();
  signal.addEventListener('abort', stop, { once: true });
  return {
    async *batches() {
      for (;;) {
        const batch = waiting.shift();
        if (batch) {
          release?.();
          release = undefined;
          yield batch;
        } else if (finished) {
          if (failure && !signal.aborted) throw failure;
          return;
        } else await new Promise<void>((resolve) => (wake = resolve));
      }
    },
    async close() {
      signal.removeEventListener('abort', stop);
      handle.cancel();
      release?.();
      await reading;
      await handle.close();
    },
  };
}

export async function connectSqlite(config: ConnectionConfig): Promise<DbConnection> {
  const where = resolveLocation(config);
  const open = (busyMs = BUSY_MS): Promise<SqliteHandle> => SqliteHandle.open({ location: where.location, readOnly: where.readOnly, busyMs });
  const meta = await open();
  const serverVersion = (meta as SqliteHandle & { version: string }).version;
  try {
    // a file that is not a database says so here, not at the first thing the tree asks
    await meta.rows('SELECT count(*) FROM sqlite_schema');
  } catch (err) {
    await meta.close();
    throw err;
  }
  const rows: SqliteRun = (sql, params) => meta.rows(sql, params);

  return {
    serverVersion,
    async databases() {
      return [where.label];
    },
    async schemas(includeSystem) {
      // (attached databases are per connection, and DBX uses several for each one it shows: they are not listed)
      return (includeSystem ? ['main', 'temp'] : ['main']).map((name) => ({ name }));
    },
    objects(schema) {
      return sqliteObjects(rows, schema);
    },
    async columns(schema, object) {
      const info = await sqliteTableInfo(rows, schema, object);
      if (!info) throw new Error(tr('no such table: {0}.{1}', schema, object));
      return info.columns.map((c) => sqliteColumnInfo(c, info.columns, info.withoutRowid, c.pk > 0));
    },
    async context() {
      return { database: where.label, searchPath: ['main'] };
    },
    async functions() {
      return [];
    },
    foreignKeys(schema, object) {
      return sqliteForeignKeys(rows, schema, object);
    },
    triggers(schema) {
      return sqliteTriggers(rows, schema);
    },
    tableDefinition(schema, object) {
      return sqliteTableDefinition(rows, schema, object);
    },
    definition(schema, name, kind, id) {
      return sqliteDefinition(rows, schema, name, kind, id);
    },
    async applyDdl(statements): Promise<ApplyDdlResult> {
      // A handle of its own: the transaction must not share one with the catalog queries.
      let handle: SqliteHandle | undefined;
      let current = 0;
      try {
        handle = await open(writeLimits.lockTimeoutSeconds * 1000);
        await handle.run('BEGIN IMMEDIATE');
        for (; current < statements.length; current++) await handle.run(statements[current]);
        await handle.run('COMMIT');
        return { ok: true };
      } catch (err) {
        await handle?.run('ROLLBACK').catch(() => {});
        return { ok: false, at: current, message: err instanceof Error ? err.message : String(err) };
      } finally {
        await handle?.close();
      }
    },
    async openTable(schema, table, cap): Promise<TableSession> {
      // Dedicated handles: window reads never queue behind catalog calls, and positioning data builds on its own.
      // They are opened while the catalog is read: starting a thread takes as long as a query.
      const opening = openPair(() => open(), (h) => h.close());
      opening.catch(() => {});
      const failed = async (err: unknown): Promise<never> => {
        await opening.then(([d, a]) => Promise.all([d.close().catch(() => {}), a.close().catch(() => {})]), () => {});
        throw err;
      };
      const info = await sqliteTableInfo(rows, schema, table).catch(failed);
      if (!info) return failed(new Error(tr('no such table: {0}.{1}', schema, table)));
      const rel = `${quote(schema)}.${quote(table)}`;
      const isView = info.type === 'view';

      const [data, aux] = await opening;
      const closeAll = async (...handles: (SqliteHandle | undefined)[]): Promise<void> => {
        await Promise.all(handles.map((h) => h?.close().catch(() => {})));
      };
      let side: Promise<SqliteHandle> | undefined;
      const sideHandle = () => (side ??= open());
      // Writes get a handle of their own, opened by the first save: a transaction must not share one with window reads.
      let writer: Promise<SqliteHandle> | undefined;
      const writeHandle = () => (writer ??= open().catch((err: unknown) => {
        writer = undefined;
        throw err;
      }));
      let viewHandle: Promise<SqliteHandle> | undefined;
      const viewConnection = () => (viewHandle ??= open());

      let keyNames: string[] = [];
      let keyKind: KeyKind = 'none';
      let estimate: number | null;
      try {
        estimate = isView ? null : await sqliteEstimate(rows, schema, table);
        if (!isView) {
          const uniques = await sqliteUniqueIndexes(rows, schema, table);
          for (const candidate of keyCandidates(info.columns, uniques, info.withoutRowid)) {
            // a PRIMARY KEY that may hold NULL (SQLite allows it) is a key if no row does: a NULL cannot be looked up
            if (candidate.nullable && (!candidate.primary || (await aux.rows(`SELECT 1 FROM ${rel} WHERE ${candidate.columns.map((c) => `${quote(c)} IS NULL`).join(' OR ')} LIMIT 1`)).length > 0)) continue;
            keyNames = candidate.columns;
            keyKind = candidate.primary ? 'primary' : 'unique';
            break;
          }
        }
      } catch (err) {
        await closeAll(data, aux);
        throw err;
      }
      const cols = info.columns.map((c) => sqliteColumnInfo(c, info.columns, info.withoutRowid, keyNames.includes(c.name)));
      const keyed = keyNames.length > 0 && keyNames.length <= MAX_KEY_COLUMNS;
      const problem = keyProblem(info.columns.filter((c) => keyNames.includes(c.name)));

      // Generated columns are the database's; the rowid (INTEGER PRIMARY KEY) and columns with a default can be left out of an INSERT.
      const writeColumns = info.columns.map((c): ColumnWrite => {
        if (isView) return { insertable: false, updatable: false, hasDefault: false };
        if (isGenerated(c)) return { insertable: false, updatable: false, hasDefault: true };
        return { insertable: true, updatable: true, hasDefault: c.dflt !== null || isRowidAlias(c, info.columns, info.withoutRowid) };
      });
      const canWrite = !where.readOnly && !isView;
      const write: WriteInfo = {
        privileges: { insert: canWrite, update: canWrite, delete: canWrite },
        columns: writeColumns,
        blocked: isView ? undefined : keyNames.length === 0 ? tr('This table has no primary key and no unique index without NULLs, so its rows cannot be told apart.') : problem,
      };
      const shape: WriteShape = { engine: 'sqlite', rel, columns: cols, write: writeColumns, keyColumns: keyNames, cap, valueExpr: (c) => sqliteValueExpr(c, cap) };
      const list = cols.map((c) => sqliteSelectExpr(c, cap)).join(', ');
      const order = keyNames.map(quote).join(', ');
      // an ORDER BY says a column by the table: a bare name is first read as the select list's column of that name, which may be the text the value was written as
      const orderBy = keyNames.map((k) => `${rel}.${quote(k)}`).join(', ');
      // a table with no key is told apart by its place in the file
      const rowIdOrder = !isView && !info.withoutRowid && info.type === 'table';
      const tieBreakers = keyNames.length > 0 ? keyNames : rowIdOrder ? ['rowid'] : [];

      let applying: Promise<unknown> = Promise.resolve();
      const applyNow = async (ops: WriteOp[]): Promise<ApplyResult> => {
        let statements: Statement[];
        try {
          statements = buildStatements(shape, normalizeBooleans(cols, ops));
        } catch (err) {
          return { ok: false, at: err instanceof WriteError ? err.op : 0, kind: 'error', message: err instanceof Error ? err.message : String(err) };
        }
        if (statements.length === 0) return { ok: true, affected: 0 };
        let current = 0;
        let handle: SqliteHandle | undefined;
        try {
          handle = await writeHandle();
          await handle.run(`PRAGMA busy_timeout = ${writeLimits.lockTimeoutSeconds * 1000}`);
          // the write lock is taken at once: a lock someone else holds shows now, not at the first change
          await handle.run('BEGIN IMMEDIATE');
          for (const statement of statements) {
            current = statement.op;
            const changed = await handle.run(statement.sql, statement.params.map((p) => p.value));
            if (changed !== 1) {
              await handle.run('ROLLBACK');
              return { ok: false, at: statement.op, kind: 'conflict', message: conflictMessage(statement) };
            }
          }
          await handle.run('COMMIT');
          return { ok: true, affected: statements.length };
        } catch (err) {
          await handle?.run('ROLLBACK').catch(() => {});
          return { ok: false, at: current, kind: 'error', message: err instanceof Error ? err.message : String(err) };
        }
      };

      let checkpoints: SqliteKeys[] | null = null;
      let positioning: Positioning = 'unavailable';
      let ready: Promise<void> | undefined;
      if (keyed) {
        positioning = 'building';
        ready = aux
          .rawRows(`SELECT ${order} FROM (SELECT ${order}, ROW_NUMBER() OVER (ORDER BY ${order}) AS rn FROM ${rel}) WHERE rn % ? = 1`, [CHECKPOINT_STEP])
          .then((r) => {
            // the keys as the driver read them: bound back exactly, whatever they are (a REAL is not sent through its text)
            checkpoints = r as SqliteKeys[];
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
        // a deep OFFSET would hog the data handle for seconds; the checkpoints are only moments away
        if (positioning === 'building' && start >= OFFSET_LIMIT && ready) await ready;
        const t = performance.now();
        const ck = checkpoints;
        if (ck && ck.length > 0) {
          const k = Math.min(Math.floor(start / CHECKPOINT_STEP), ck.length - 1);
          const res = await data.rows(`SELECT ${list} FROM ${rel} WHERE ${sqliteKeyPredicate(keyNames)} ORDER BY ${orderBy} LIMIT ? OFFSET ?`, [...ck[k], n, start - k * CHECKPOINT_STEP]);
          return { rows: res, strategy: 'checkpoint', positioning, queryMs: performance.now() - t };
        }
        const by = orderBy || (rowIdOrder ? `${rel}.${quote('rowid')}` : '');
        const res = await data.rows(`SELECT ${list} FROM ${rel}${by ? ` ORDER BY ${by}` : ''} LIMIT ? OFFSET ?`, [n, start]);
        return { rows: res, strategy: 'offset', positioning, queryMs: performance.now() - t };
      };
      const counted = async (where_: string, limit?: number): Promise<{ count: number; exact: boolean }> => {
        const handle = await sideHandle();
        if (limit === undefined) return { count: Number((await handle.rows(`SELECT count(*) FROM ${rel} ${where_}`))[0][0]), exact: true };
        const probed = Number((await handle.rows(`SELECT count(*) FROM (SELECT 1 FROM ${rel} ${where_} LIMIT ?)`, [limit + 1]))[0][0]);
        return probed > limit ? { count: limit, exact: false } : { count: probed, exact: true };
      };

      // The table sorted and filtered (view.ts decides what to do when; this is what each step says in SQL).
      const orderPart = (sql: ViewSql) => (sql.orderBy ? `ORDER BY ${sql.orderBy}` : '');
      let building: Promise<void> | undefined;
      const keyAliases = keyNames.map((_, i) => `_dbx_k${i}`);
      const viewEngine: ViewEngine = {
        async head(sql, limit) {
          return data.rows(`SELECT ${list} FROM ${rel} ${sql.where} ${orderPart(sql)} LIMIT ?`, [limit]);
        },
        async offsetWindow(sql, start, count) {
          return data.rows(`SELECT ${list} FROM ${rel} ${sql.where} ${orderPart(sql)} LIMIT ? OFFSET ?`, [count, start]);
        },
        materialize(sql) {
          // a temporary table on a handle of its own: the key of each row of the view and its place in the order
          const run = (async () => {
            const handle = await viewConnection();
            await handle.run('DROP TABLE IF EXISTS temp.dbx_view');
            await handle.run(`CREATE TEMP TABLE dbx_view AS SELECT ${keyNames.map((k, i) => `${quote(k)} AS ${keyAliases[i]}`).join(', ')}, ROW_NUMBER() OVER (ORDER BY ${sql.orderBy}) AS _dbx_pos FROM ${rel} ${sql.where}`);
            await handle.run('CREATE UNIQUE INDEX temp.dbx_view_pos ON dbx_view (_dbx_pos)');
            return Number((await handle.rows('SELECT count(*) FROM temp.dbx_view'))[0][0]);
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
          const handle = await viewConnection();
          const on = keyNames.map((k, i) => `${rel}.${quote(k)} = v.${keyAliases[i]}`).join(' AND ');
          return handle.rows(`SELECT ${list} FROM temp.dbx_view v JOIN ${rel} ON ${on} WHERE v._dbx_pos > ? AND v._dbx_pos <= ? ORDER BY v._dbx_pos`, [start, start + count]);
        },
        countRows(sql, limit) {
          return counted(sql.where, limit);
        },
        async cancelBuild() {
          if (!viewHandle) return;
          const handle = await viewHandle;
          if (building) {
            // SQLite cannot stop a statement: the thread is given up (the temporary table goes with it) and the build ends with an error that is of no interest
            handle.interrupt();
            await building;
            return;
          }
          await handle.run('DROP TABLE IF EXISTS temp.dbx_view').catch(() => {});
        },
        async close() {
          await viewHandle?.then((h) => h.close(), () => {});
        },
      };
      const views = new ViewController({ window: plainWindow, count: (limit) => counted('', limit), positioning: () => positioning }, viewEngine, {
        dialect: 'sqlite',
        columns: cols,
        tieBreakers,
        canMaterialize: keyed,
        qualifier: rel,
      });

      const estimatedRows = estimate;
      warmSide(estimatedRows, sideHandle);
      return {
        objectKind: sqliteObjectKind(info.type),
        columns: cols,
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
            const found = cols.find((c) => c.name === name);
            if (!found) throw new Error(tr('No column named {0}', name));
            return found;
          });
          const sql = views.currentSql();
          // the values as they are, whole (the viewer's windows cut long ones)
          const text = `SELECT ${infos.map((c) => quote(c.name)).join(', ')} FROM ${rel} ${sql.where} ${orderPart(sql)}`;
          const source = await sqliteRowSource(open, text, signal);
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
          if (keyNames.length === 0) throw new Error(tr('This table has no key to find the row by'));
          if (problem) throw new Error(problem);
          const handle = await sideHandle();
          const res = await handle.rows(`SELECT ${sqliteValueExpr(col, FULL_CELL_CHARS)} FROM ${rel} WHERE ${sqliteKeyEquals(keyNames)}`, key);
          return res[0]?.[0] ?? null;
        },
        apply(ops: WriteOp[]): Promise<ApplyResult> {
          // One transaction at a time on the writer's handle.
          const result = applying.then(() => applyNow(ops));
          applying = result;
          return result;
        },
        preview(ops: WriteOp[]): string {
          return previewSql('sqlite', buildStatements(shape, normalizeBooleans(cols, ops)));
        },
        async close() {
          await Promise.all([closeAll(data, aux), side?.then((h) => h.close(), () => {}), writer?.then((h) => h.close(), () => {}), views.close()]);
        },
      };
    },
    async range(schema, object, column) {
      const q = quote(column);
      const r = (await rows(`SELECT min(${q}), max(${q}) FROM ${quote(schema)}.${quote(object)}`))[0];
      return r && r[0] !== null && r[1] !== null ? { min: String(r[0]), max: String(r[1]) } : undefined;
    },
    async openRows(schema, object, wanted, signal, where): Promise<TableRows> {
      const info = await sqliteTableInfo(rows, schema, object);
      if (!info) throw new Error(tr('no such table: {0}.{1}', schema, object));
      const found = pickColumns(info.columns.map((c) => sqliteColumnInfo(c, info.columns, info.withoutRowid, c.pk > 0)), wanted, `${schema}.${object}`);
      const source = await sqliteRowSource(open, `SELECT ${found.map((c) => quote(c.name)).join(', ')} FROM ${quote(schema)}.${quote(object)}${where ? ` WHERE ${where}` : ''}`, signal);
      return { columns: found, ...source };
    },
    openQuery(): Promise<QuerySession> {
      return openSqliteQuery({ open: () => open() });
    },
    async close() {
      await meta.close();
    },
  };
}

type SqliteKeys = (string | number | bigint | Uint8Array | null)[];
