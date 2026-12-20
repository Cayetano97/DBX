import { tr } from '../shared/translate.ts';
// Ad-hoc SQL on SQLite: a handle of its own (so a transaction, a temporary table or a PRAGMA lasts until the session closes), one
// statement at a time, rows read in batches so the first of them show at once and a limit can stop the query, and Cancel that stops
// the reading (see sqliteHandle.ts for what it cannot do).
import type { QuerySession } from './engine.ts';
import type { ColumnInfo, QueryError, RunSummary } from './protocol.ts';
import { isStopped, type SqliteHandle } from './sqliteHandle.ts';
import { affectedText, commandTag, kindOfClass, sqliteKind, sqliteTypeDisplay, statementKind } from './sqliteSql.ts';
import type { QueryRecorder } from './results.ts';

export interface SqliteQueryDeps {
  /** A fresh handle that belongs to the session. */
  open(): Promise<SqliteHandle>;
}

export function toSqliteQueryError(err: unknown): QueryError {
  const e = err as { message?: string; code?: string; errcode?: number };
  return { message: e instanceof Error ? e.message : String(err), code: e.errcode !== undefined ? String(e.errcode) : e.code };
}

const resetNotice = (): string =>
  tr('The connection was opened again because a statement had to be abandoned: temporary tables, PRAGMA settings and an open transaction of this editor are gone.');

export async function openSqliteQuery(deps: SqliteQueryDeps): Promise<QuerySession> {
  const handle = await deps.open();
  let running = false;
  let cancelled = false;
  /** How many times the handle had been reset when the last run started. */
  let seenResets = handle.resets;

  async function runOne(sql: string, rec: QueryRecorder): Promise<void> {
    let set: number | undefined;
    let columns: ColumnInfo[] = [];
    let declared: (string | null)[] = [];
    let capped = false;
    const result = await handle.stream(sql, [], {
      columns(list) {
        declared = list.map((c) => c.declared);
        // a column of a table has the type it was declared with; an expression has none until a value shows what it is
        columns = list.map((c) => ({ name: c.name, type: c.declared === null ? '' : sqliteTypeDisplay(c.declared), nullable: true, isKey: false, kind: c.declared === null ? 'text' : sqliteKind(c.declared) }));
        set = rec.beginSet(columns);
      },
      rows(rows, classes) {
        if (classes && set !== undefined) {
          let changed = false;
          columns = columns.map((c, i) => {
            if (declared[i] !== null || classes[i] === null) return c;
            changed = true;
            return { ...c, type: classes[i]!.toUpperCase(), kind: kindOfClass(classes[i]) };
          });
          if (changed) rec.setTypes(set, columns);
        }
        for (const row of rows) {
          if (!rec.addRow(set!, row)) {
            // the set is full: the rest is not wanted
            capped = true;
            return false;
          }
        }
        return undefined;
      },
    });
    const kind = statementKind(sql);
    const dml = kind === 'insert' || kind === 'update' || kind === 'delete';
    if (result.columns) {
      // INSERT ... RETURNING gives a row for each row it changed
      rec.endStatement({ command: commandTag(sql), affected: dml && !capped && !result.cancelled ? result.rows : undefined });
      return;
    }
    const affected = dml ? result.changes : undefined;
    rec.message(affected === undefined ? commandTag(sql) : affectedText(affected));
    rec.endStatement({ command: commandTag(sql), affected });
  }

  return {
    async run(units, rec): Promise<RunSummary> {
      if (running) throw new Error(tr('A query is already running in this editor.'));
      running = true;
      cancelled = false;
      const started = performance.now();
      const ms = () => performance.now() - started;
      const reset = handle.resets !== seenResets;
      seenResets = handle.resets;
      try {
        for (let i = 0; i < units.length; i++) {
          if (cancelled) return { status: 'cancelled', ms: ms() };
          rec.beginStatement(i, units[i]);
          if (i === 0 && reset) rec.message(resetNotice());
          try {
            await runOne(units[i], rec);
          } catch (err) {
            rec.endStatement();
            if (cancelled || isStopped(err)) return { status: 'cancelled', ms: ms() };
            const error = toSqliteQueryError(err);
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
      if (running) handle.cancel();
    },
    async close() {
      await handle.close();
    },
  };
}
