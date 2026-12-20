import { tr } from '../shared/translate.ts';
// Ad-hoc SQL on MySQL and MariaDB: a connection of its own, one statement at a time, rows streamed as the driver parses them (the first of
// them show at once and a limit can stop the statement), and Cancel as KILL QUERY from another connection.
import type { Cell } from '../shared/codec.ts';
import type { QuerySession } from './engine.ts';
import type { Link, Outcome } from './mysqlConnection.ts';
import { mysqlFieldColumn, type MysqlField } from './mysqlSql.ts';
import type { QueryError, RunSummary } from './protocol.ts';
import type { QueryRecorder } from './results.ts';

export interface MysqlQueryDeps {
  /** A fresh connection that belongs to the session, with the server's own settings. */
  open(): Promise<Link>;
  /** Stops the statement that a thread is running, from a connection of its own. */
  kill(threadId: number): Promise<void>;
}

interface MysqlError extends Error {
  code?: string;
  errno?: number;
  sqlState?: string;
}

/** The statement was stopped (ER_QUERY_INTERRUPTED), by us or by someone else. */
const isInterrupted = (err: unknown): boolean => (err as MysqlError).errno === 1317 || (err as MysqlError).code === 'ER_QUERY_INTERRUPTED';

/**
 * Where a syntax error is. The server says which line, and quotes what follows the error (`near 'from' at line 1`): when that is the end of
 * the statement (the usual case: it quotes up to 80 characters) the place is exact. 1-based; undefined when the message does not say.
 */
export function syntaxPosition(message: string, sql: string): { line: number; position: number | undefined } | undefined {
  const match = /near '([\s\S]*)' at line (\d+)/.exec(message);
  if (!match) return undefined;
  const line = Number(match[2]);
  const rest = match[1];
  const text = sql.trimEnd().replace(/;$/, '');
  const at = text.endsWith(rest) ? text.length - rest.length : text.indexOf(rest);
  return { line, position: rest === '' || at < 0 ? undefined : at + 1 };
}

export function toMysqlQueryError(err: unknown, sql = ''): QueryError {
  const e = err as MysqlError;
  const message = e instanceof Error ? e.message : String(err);
  const syntax = syntaxPosition(message, sql);
  return {
    message,
    code: e.code,
    position: syntax?.position,
    line: syntax?.line,
    detail: e.errno !== undefined ? `Error ${e.errno}${e.sqlState ? `, SQLSTATE ${e.sqlState}` : ''}` : undefined,
  };
}

/** What the statement's first word says it is (`UPDATE`, `CREATE`): the editor shows it with the number of rows. */
const commandOf = (sql: string): string | undefined => /^(?:\s|--[^\n]*\n|#[^\n]*\n|\/\*[\s\S]*?\*\/)*([a-z]+)/i.exec(sql)?.[1]?.toUpperCase();

const plural = (n: number): string => `${n} ${n === 1 ? 'row' : 'rows'}`;

/** The server's own account of a statement that returned no rows, as the mysql client prints it. */
export function outcomeText(outcome: Outcome): string {
  const first = `Query OK, ${plural(outcome.affectedRows)} affected`;
  return outcome.info ? `${first}\n${outcome.info}` : first;
}

const MAX_WARNINGS = 50;

export async function openMysqlQuery(deps: MysqlQueryDeps): Promise<QuerySession> {
  const link = await deps.open();
  let running = false;
  let cancelled = false;
  /** The kill that a full result set (or Cancel) sent: the next statement must not start before it has been dealt with, or it would be the one that is killed. */
  let killing: Promise<void> | undefined;

  const stopStatement = (): Promise<void> => (killing ??= deps.kill(link.threadId).catch(() => {}).finally(() => (killing = undefined)));

  async function runOne(sql: string, rec: QueryRecorder): Promise<void> {
    let set: number | undefined;
    let capped = false;
    let outcome: Outcome | undefined;
    const closeSet = (): void => {
      if (set !== undefined) rec.endSet(set);
      set = undefined;
    };
    try {
      await link.stream(sql, {
        fields(fields) {
          closeSet();
          set = rec.beginSet((fields as unknown as MysqlField[]).map(mysqlFieldColumn));
        },
        row(row: Cell[]) {
          if (set === undefined || capped) return;
          if (!rec.addRow(set, row)) {
            // The set is full: stop reading, and have the server stop sending (the statement then ends with "interrupted", which is not a failure).
            capped = true;
            link.connection.pause();
            void stopStatement().finally(() => link.connection.resume());
          }
        },
        outcome(result) {
          outcome = result;
        },
      });
    } catch (err) {
      closeSet();
      if (!(capped && isInterrupted(err))) throw err;
    }
    closeSet();
    await killing;
    if (outcome) {
      rec.message(outcomeText(outcome));
      if (outcome.warningStatus > 0) await showWarnings(rec);
    }
    rec.endStatement({ command: commandOf(sql), affected: outcome?.affectedRows });
  }

  /** What the server noted about the last statement (a value cut to fit, a conversion): SHOW WARNINGS, which the mysql client prints too. */
  async function showWarnings(rec: QueryRecorder): Promise<void> {
    const warnings = await link.rows('SHOW WARNINGS').catch(() => [] as Cell[][]);
    for (const [level, code, text] of warnings.slice(0, MAX_WARNINGS)) rec.message(`${level} ${code}: ${text}`, level === 'Error' ? 'error' : 'info');
    if (warnings.length > MAX_WARNINGS) rec.message(`(${warnings.length - MAX_WARNINGS} more warnings)`);
  }

  return {
    async run(units, rec): Promise<RunSummary> {
      if (running) throw new Error(tr('A query is already running in this editor.'));
      running = true;
      cancelled = false;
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
            await killing;
            if (cancelled || isInterrupted(err)) return { status: 'cancelled', ms: ms() };
            const error = toMysqlQueryError(err, units[i]);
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
      if (running) await stopStatement();
    },
    async close() {
      await link.close();
    },
  };
}
