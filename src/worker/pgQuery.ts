import { tr } from '../shared/translate.ts';
// Ad-hoc SQL on PostgreSQL: a connection of its own, one statement at a time, rows read from a cursor in batches so the
// first of them show at once, a limit can stop the query, and Cancel reaches the server.
import type pg from 'pg';
import Cursor from 'pg-cursor';
import type { QuerySession } from './engine.ts';
import type { QueryError, RunSummary } from './protocol.ts';
import { pgColumns, unknownPgTypes } from './queryTypes.ts';
import type { QueryRecorder } from './results.ts';

const rawTypes = { getTypeParser: () => (v: string) => v } as never;

/** Rows asked of the server at a time: big enough to be quick, small enough to show progress and to stop on a limit. */
const BATCH_ROWS = 2000;
/** SQLSTATE of a query that was cancelled. */
const CANCELLED = '57014';

export interface PgQueryDeps {
  /** A fresh connection that belongs to the session. */
  open(): Promise<pg.Client>;
  /** A query on the shared catalog connection (cancelling a backend, looking up type names). */
  meta(sql: string, values?: unknown[]): Promise<{ rows: unknown[][] }>;
}

interface PgError extends Error {
  code?: string;
  position?: string;
  detail?: string;
  hint?: string;
}

export function toPgQueryError(err: unknown): QueryError {
  const e = err as PgError;
  const position = e.position ? Number(e.position) : undefined;
  return {
    message: e instanceof Error ? e.message : String(err),
    code: e.code,
    position: Number.isFinite(position) ? position : undefined,
    detail: e.detail,
    hint: e.hint,
  };
}

/** COPY to or from the client needs a data stream the cursor does not carry: running it would hang the connection. */
const LEADING = /^(?:\s+|--[^\n]*(?:\n|$)|\/\*[\s\S]*?\*\/)*/;
export const isClientCopy = (sql: string): boolean => /^copy\b[\s\S]*?\b(?:from|to)\s+(?:stdin|stdout)\b/i.test(sql.replace(LEADING, ''));

/** The next rows of a cursor (an empty batch when there are no more). */
export const readCursor = (cursor: Cursor, rows: number): Promise<{ rows: string[][]; result: pg.QueryResult }> =>
  new Promise((resolve, reject) => {
    (cursor as unknown as { read(n: number, cb: (err: Error | undefined, rows: string[][], result: pg.QueryResult) => void): void }).read(rows, (err, batch, result) =>
      err ? reject(err) : resolve({ rows: batch, result }),
    );
  });

export async function openPgQuery(deps: PgQueryDeps): Promise<QuerySession> {
  const client = await deps.open();
  const typeNames = new Map<number, string>();
  let recorder: QueryRecorder | undefined;
  let running = false;
  let cancelled = false;

  client.on('notice', (notice) => {
    recorder?.message(`${notice.severity ?? 'NOTICE'}: ${notice.message ?? ''}${notice.detail ? `\n${notice.detail}` : ''}`);
  });

  // PostgreSQL says after every statement whether the connection is in a transaction (T), in one that failed (E) or in none (I)
  let ready = 'I';
  (client as unknown as { connection: { on(event: 'readyForQuery', listener: (message: { status?: string }) => void): void } }).connection.on('readyForQuery', (message) => {
    ready = message.status ?? ready;
  });

  // pg reduces the command tag to its first word; the whole of it ("CREATE TABLE", "INSERT 0 3") is what psql shows.
  let tag = '';
  (client as unknown as { connection: { on(event: 'commandComplete', listener: (message: { text?: string }) => void): void } }).connection.on('commandComplete', (message) => {
    tag = message.text ?? '';
  });

  function resolveTypes(set: number, fields: pg.FieldDef[], rec: QueryRecorder): void {
    const unknown = unknownPgTypes(fields, typeNames);
    if (unknown.length === 0) return;
    void deps
      .meta('SELECT oid::int, format_type(oid, NULL) FROM pg_type WHERE oid = ANY($1::oid[])', [unknown])
      .then((res) => {
        for (const row of res.rows) typeNames.set(Number(row[0]), String(row[1]));
        rec.setTypes(set, pgColumns(fields, typeNames));
      })
      .catch(() => {});
  }

  async function runOne(sql: string, rec: QueryRecorder): Promise<void> {
    if (isClientCopy(sql)) throw Object.assign(new Error(tr('COPY to or from the client is not supported here. Use COPY with a file on the server, or the table viewer.')), { code: 'DBX01' });
    tag = '';
    const cursor = client.query(new Cursor(sql, [], { rowMode: 'array', types: rawTypes } as never));
    let set: number | undefined;
    let last: pg.QueryResult | undefined;
    for (;;) {
      const { rows, result } = await readCursor(cursor, BATCH_ROWS);
      last = result;
      if (set === undefined && result.fields.length > 0) {
        set = rec.beginSet(pgColumns(result.fields, typeNames));
        resolveTypes(set, result.fields, rec);
      }
      let full = false;
      if (set !== undefined) {
        for (const row of rows) {
          if (!rec.addRow(set, row)) {
            full = true;
            break;
          }
        }
      }
      if (full || cancelled) {
        await cursor.close();
        break;
      }
      if (rows.length < BATCH_ROWS || (cursor as unknown as { state: string }).state === 'done') break;
    }
    if (set === undefined && last) {
      const affected = last.rowCount ?? undefined;
      rec.message(tag || last.command);
      rec.endStatement({ command: last.command, affected: affected === undefined || Number.isNaN(affected) ? undefined : affected });
    } else rec.endStatement({ command: last?.command });
  }

  return {
    transactionState: () => (ready === 'T' ? 'open' : ready === 'E' ? 'failed' : 'none'),
    async run(units, rec): Promise<RunSummary> {
      if (running) throw new Error(tr('A query is already running in this editor.'));
      running = true;
      cancelled = false;
      recorder = rec;
      const started = performance.now();
      const ms = () => performance.now() - started;
      try {
        for (let i = 0; i < units.length; i++) {
          if (cancelled) return { status: 'cancelled', ms: ms() };
          rec.beginStatement(i, units[i]);
          try {
            await runOne(units[i], rec);
          } catch (err) {
            rec.endStatement();
            if (cancelled || (err as PgError).code === CANCELLED) return { status: 'cancelled', ms: ms() };
            const error = toPgQueryError(err);
            rec.message(error.message, 'error');
            return { status: 'failed', ms: ms(), error: { ...error, statement: i } };
          }
        }
        return { status: cancelled ? 'cancelled' : 'done', ms: ms() };
      } finally {
        running = false;
        recorder = undefined;
      }
    },
    async cancel() {
      cancelled = true;
      const pid = (client as unknown as { processID?: number | null }).processID;
      if (!running || !pid) return;
      // A second connection tells the backend to stop what it is doing; the read in flight then fails with SQLSTATE 57014.
      await deps.meta('SELECT pg_cancel_backend($1)', [pid]).catch(() => {});
    },
    async close() {
      await client.end().catch(() => {});
    },
  };
}
