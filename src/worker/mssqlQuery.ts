import { tr } from '../shared/translate.ts';
// Ad-hoc SQL on SQL Server: a connection of its own, one batch at a time (a batch is the scope of its variables), rows
// streamed as tedious parses them, a limit that stops the query, and Cancel as an attention signal.
import type { Cell } from '../shared/codec.ts';
import type { QuerySession } from './engine.ts';
import type { Serial } from './mssqlConnection.ts';
import type { QueryError, RunSummary } from './protocol.ts';
import { mssqlColumn, mssqlFormatter, mssqlTypeName, type TediousColumn } from './queryTypes.ts';
import type { QueryRecorder } from './results.ts';

export interface MssqlQueryDeps {
  /** A fresh connection that belongs to the session. */
  open(): Promise<Serial>;
}

interface TediousError extends Error {
  number?: number;
  lineNumber?: number;
  code?: string;
}

export function toMssqlQueryError(err: unknown): QueryError {
  const e = err as TediousError;
  return { message: e instanceof Error ? e.message : String(err), code: e.number !== undefined ? String(e.number) : e.code, line: e.lineNumber };
}

const isCancel = (err: unknown): boolean => (err as TediousError).code === 'ECANCEL';

/**
 * tedious parses whatever the server has already sent in one go, and with a fast server that is megabytes: the worker would
 * not answer a window request for a second. Every this many rows the stream is paused for a turn of the event loop.
 */
const YIELD_ROWS = 2000;

export async function openMssqlQuery(deps: MssqlQueryDeps): Promise<QuerySession> {
  const conn = await deps.open();
  let recorder: QueryRecorder | undefined;
  let running = false;
  let cancelled = false;
  /** Errors the server reported as they happened: the failure that ends the batch is usually one of them. */
  let reported = new Set<string>();

  conn.connection.on('infoMessage', (info) => recorder?.message(info.message));
  conn.connection.on('errorMessage', (info) => {
    reported.add(info.message);
    recorder?.message(info.message, 'error');
  });

  async function runBatch(sql: string, rec: QueryRecorder): Promise<void> {
    let set: number | undefined;
    let formats: ((value: unknown) => Cell)[] = [];
    let capped = false;
    let sinceYield = 0;
    const closeSet = (): void => {
      if (set !== undefined) rec.endSet(set);
      set = undefined;
    };
    const statementDone = (rowCount: number | undefined): void => {
      if (set !== undefined) closeSet();
      else if (rowCount !== undefined) rec.message(`(${rowCount} ${rowCount === 1 ? 'row' : 'rows'} affected)`);
    };
    try {
      await conn.stream(sql, (request) => {
        request.on('columnMetadata', (columns) => {
          closeSet();
          const list = (Array.isArray(columns) ? columns : Object.values(columns)) as TediousColumn[];
          formats = list.map((c) => mssqlFormatter(mssqlTypeName(c), c.scale ?? 0));
          set = rec.beginSet(list.map(mssqlColumn));
        });
        request.on('row', (columns: { value: unknown }[]) => {
          if (set === undefined || capped) return;
          const row = new Array<Cell>(columns.length);
          for (let c = 0; c < columns.length; c++) row[c] = formats[c](columns[c].value);
          if (!rec.addRow(set, row)) {
            // The set is full: tell the server to stop sending, and ignore what is already on its way.
            capped = true;
            conn.cancel();
          } else if (++sinceYield >= YIELD_ROWS) {
            sinceYield = 0;
            request.pause();
            setImmediate(() => request.resume());
          }
        });
        request.on('done', (rowCount) => statementDone(rowCount));
        request.on('doneInProc', (rowCount) => statementDone(rowCount));
      });
    } catch (err) {
      closeSet();
      // Stopping because a set was full ends the batch with "cancelled": that is not a failure.
      if (!(capped && isCancel(err))) throw err;
    }
    closeSet();
    rec.endStatement();
  }

  return {
    async run(units, rec): Promise<RunSummary> {
      if (running) throw new Error(tr('A query is already running in this editor.'));
      running = true;
      cancelled = false;
      recorder = rec;
      reported = new Set();
      const started = performance.now();
      const ms = () => performance.now() - started;
      try {
        for (let i = 0; i < units.length; i++) {
          if (cancelled) return { status: 'cancelled', ms: ms() };
          rec.beginStatement(i, units[i]);
          try {
            await runBatch(units[i], rec);
          } catch (err) {
            rec.endStatement();
            if (cancelled && isCancel(err)) return { status: 'cancelled', ms: ms() };
            const error = toMssqlQueryError(err);
            if (!reported.has(error.message)) rec.message(error.message, 'error');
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
      if (running) conn.cancel();
    },
    async close() {
      await conn.close();
    },
  };
}
