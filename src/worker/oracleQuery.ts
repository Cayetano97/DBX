import { tr } from '../shared/translate.ts';
// Ad-hoc SQL on Oracle: a connection of its own, one statement at a time, rows read from a result set in batches (the first of them show
// at once and a limit can stop the statement), messages worded as SQL*Plus words them, DBMS_OUTPUT and implicit results shown, the errors of
// a stored program that does not compile, and Cancel as a break that the server answers with ORA-01013.
import oracledb, { type ResultSet } from 'oracledb';
import type { Cell } from '../shared/codec.ts';
import type { QuerySession } from './engine.ts';
import type { Serial } from './oracleConnection.ts';
import { compileTarget, describeStatement, isCancelled, oracleFormatter, oracleQueryColumn, prepareUnit, toOracleQueryError } from './oracleSql.ts';
import type { RunSummary } from './protocol.ts';
import type { QueryRecorder } from './results.ts';

/** Rows asked of the server at a time: big enough to be quick, small enough to show progress and to stop on a limit. */
const BATCH_ROWS = 1000;
/** How long a statement has to end by itself after a break before its connection is given up on. */
const GRACE_MS = 1000;
/** The most lines of DBMS_OUTPUT one statement may leave behind that are read back. */
const OUTPUT_LINES = 10_000;
/** How many of them are asked for at once. */
const OUTPUT_BATCH = 500;

export interface OracleQueryDeps {
  /** A fresh connection that belongs to the session, with the settings every connection of the engine has. */
  open(): Promise<Serial>;
}

/** What a driver value looks like as a cell, when the type is not known (a column of a result set has its own formatter). */
const plain = (v: unknown): Cell => (v === null || v === undefined ? null : typeof v === 'string' ? v : Buffer.isBuffer(v) ? `0x${v.toString('hex').toUpperCase()}` : String(v));

export async function openOracleQuery(deps: OracleQueryDeps): Promise<QuerySession> {
  let link = await deps.open();
  let running = false;
  let cancelled = false;
  /** Each statement is committed as it ends (what the other engines do), unless the editor asked to commit by hand. */
  let autoCommit = true;
  /** Ends the wait for a statement that was given up on (see `cancel`). */
  let giveUp: (() => void) | undefined;
  // the output buffer: what PL/SQL prints (DBMS_OUTPUT.PUT_LINE) is read after each statement
  const enableOutput = (): Promise<unknown> => link.connection.execute('BEGIN DBMS_OUTPUT.ENABLE(NULL); END;').catch(() => undefined);
  await enableOutput();

  // The lines are read many at a time (GET_LINES): one at a time (GET_LINE) was a trip to the server for each, ten thousand of
  // them for a block that prints that much.
  async function drainOutput(rec: QueryRecorder): Promise<void> {
    for (let read = 0; read < OUTPUT_LINES; ) {
      const res = await link.connection.execute('BEGIN DBMS_OUTPUT.GET_LINES(:lines, :n); END;', {
        lines: { dir: oracledb.BIND_OUT, type: oracledb.DB_TYPE_VARCHAR, maxSize: 32767, maxArraySize: OUTPUT_BATCH },
        n: { dir: oracledb.BIND_INOUT, type: oracledb.DB_TYPE_NUMBER, val: Math.min(OUTPUT_BATCH, OUTPUT_LINES - read) },
      });
      const out = res.outBinds as { lines: (string | null)[] | null; n: number };
      const got = Math.min(out.n ?? 0, out.lines?.length ?? 0);
      for (let i = 0; i < got; i++) rec.message(out.lines![i] ?? '');
      read += got;
      if (got < OUTPUT_BATCH) return;
    }
  }

  /** What the server said was wrong with a stored program that was created anyway (the driver reports that as a warning). */
  async function compileErrors(sql: string): Promise<string[]> {
    const target = compileTarget(sql);
    if (!target) return [];
    const rows = await link.rows(
      `SELECT line, position, text FROM all_errors WHERE owner = ${target.owner ? ':o' : "SYS_CONTEXT('USERENV', 'CURRENT_SCHEMA')"} AND name = :n AND type = :t AND attribute = 'ERROR' ORDER BY sequence`,
      target.owner ? { o: target.owner, n: target.name, t: target.type } : { n: target.name, t: target.type },
    );
    return rows.map((r) => `${target.type} ${target.name}: line ${r[0]}, column ${r[1]}: ${r[2]}`);
  }

  /** Reads a result set to its end (or to the recorder's limit) into a new set of the recorder. */
  async function readSet(rs: ResultSet, rec: QueryRecorder): Promise<void> {
    const columns = rs.metaData.map((m) => oracleQueryColumn({ name: m.name, dbTypeName: m.dbTypeName, byteSize: m.byteSize, precision: m.precision, scale: m.scale, nullable: m.nullable }));
    const formats = rs.metaData.map((m) => oracleFormatter(m.dbTypeName, m.scale ?? 6));
    const set = rec.beginSet(columns);
    try {
      for (;;) {
        const rows = await rs.getRows(BATCH_ROWS);
        if (rows.length === 0) break;
        let full = false;
        for (const row of rows) {
          const cells = new Array<Cell>(formats.length);
          for (let c = 0; c < formats.length; c++) cells[c] = formats[c](row[c]);
          if (!rec.addRow(set, cells)) {
            full = true;
            break;
          }
        }
        if (full || cancelled) break;
      }
    } finally {
      await rs.close().catch(() => undefined);
    }
  }

  async function runOne(sql: string, rec: QueryRecorder): Promise<void> {
    const text = prepareUnit(sql);
    const info = describeStatement(text);
    const result = await link.queryExecute(text, info.query, autoCommit);
    let affected: number | undefined;
    if (result.resultSet) await readSet(result.resultSet, rec);
    else if (result.rowsAffected !== undefined && !info.plsql && info.verb !== 'SELECT') affected = result.rowsAffected;
    // PL/SQL can hand result sets back (DBMS_SQL.RETURN_RESULT): each is a set of its own
    for (const implicit of result.implicitResults ?? []) await readSet(implicit, rec);
    if (info.plsql) await drainOutput(rec);
    const warnings = result.warning ? await compileErrors(text) : [];
    if (warnings.length > 0) {
      const failure = Object.assign(new Error(tr('Created with compilation errors:') + '\n' + warnings.join('\n')), { code: 'PLS-00000' });
      throw failure;
    }
    const message = info.message(affected);
    if (message && !result.resultSet) rec.message(message);
    rec.endStatement({ command: info.command, affected });
  }

  return {
    setAutoCommit(on) {
      autoCommit = on;
    },
    async run(units, rec): Promise<RunSummary> {
      if (running) throw new Error(tr('A query is already running in this editor.'));
      running = true;
      cancelled = false;
      const started = performance.now();
      const ms = () => performance.now() - started;
      try {
        // a statement that was given up on took its connection with it: the session goes on with a new one (what it held, a transaction or a variable, is gone)
        if (!link.alive) {
          link = await deps.open();
          await enableOutput();
        }
        for (let i = 0; i < units.length; i++) {
          if (cancelled) return { status: 'cancelled', ms: ms() };
          rec.beginStatement(i, units[i]);
          try {
            const gone = new Promise<never>((_, reject) => (giveUp = () => reject(Object.assign(new Error(tr('ORA-01013: user requested cancel of current operation')), { errorNum: 1013 }))));
            gone.catch(() => undefined);
            await Promise.race([runOne(units[i], rec), gone]);
          } catch (err) {
            rec.endStatement();
            if (cancelled || isCancelled(err)) return { status: 'cancelled', ms: ms() };
            const error = toOracleQueryError(err);
            rec.message(error.message, 'error');
            return { status: 'failed', ms: ms(), error: { ...error, statement: i } };
          }
        }
        return { status: cancelled ? 'cancelled' : 'done', ms: ms() };
      } finally {
        running = false;
      }
    },
    async cancel() {
      cancelled = true;
      if (!running) return;
      // the break travels on the connection that is running the statement and the server then ends it with ORA-01013, but the thin driver's
      // break is only heard between the calls the server reads from: a statement that is busy (a sleep, a lock, a long sort) does not hear it.
      // After a moment the connection is given up on, and the server ends the statement when it can.
      const target = link;
      void target.cancel();
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          if (running && link === target) {
            target.abandon();
            giveUp?.();
          }
          resolve();
        }, GRACE_MS);
        timer.unref?.();
      });
    },
    async close() {
      await link.close();
    },
  };
}
