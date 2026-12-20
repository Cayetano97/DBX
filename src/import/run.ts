import { tr } from '../shared/translate.ts';
// Writing the rows of a file into a table. The rows are checked as they are read, turned into INSERT statements in the dialect of the engine (the ones an
// SQL export writes, so identity columns, sequences and binary values already work), and sent in groups on a connection of its own inside one
// transaction: either every row goes in, or none does. A value that does not fit stops the import before anything is kept (every problem the file
// has is collected, up to a limit, so it is fixed once), unless the person asked to skip such rows. Needs the few calls of `ImportDb`: no VS Code.
import type { ColumnDef, TableDef } from '../ddl/model.ts';
import type { Dialect } from '../sql/dialect.ts';
import type { QueryDb } from '../sql/queryRun.ts';
import { BEGIN, COMMIT, ROLLBACK } from '../sql/txControl.ts';
import { splitScript } from '../sql/split.ts';
import { makeFormatter, type SqlTableFacts } from '../worker/exportFormats.ts';
import { DEFAULT_CSV } from '../worker/csv.ts';
import type { ColumnInfo } from '../worker/protocol.ts';
import type { CsvRow } from './csvParse.ts';
import type { RowConverter, TargetColumn } from './convert.ts';

export interface ImportDb extends QueryDb {
  queryMode(query: number, autoCommit: boolean): Promise<void>;
}

export interface ImportProblem {
  /** The line of the file (1-based, the header is line 1 when there is one). */
  line: number;
  messages: string[];
}

export interface ImportJob {
  conn: string;
  engine: Dialect;
  schema: string;
  table: string;
  rows: AsyncIterable<CsvRow>;
  converter: RowConverter;
  facts?: SqlTableFacts;
  /** The line number of the first row of `rows` (2 when the file has a header). */
  firstLine: number;
  /** What to do with a row that does not fit: stop the import, or leave that row out. */
  onProblem: 'stop' | 'skip';
  maxProblems?: number;
  /** Polled between groups; the group that is on its way is stopped too. */
  isCancelled(): boolean;
  progress?(p: { read: number; inserted: number; skipped: number }): void;
}

export type ImportStatus = 'done' | 'cancelled' | 'invalid' | 'failed';

export interface ImportResult {
  status: ImportStatus;
  /** Rows kept (0 unless `done`). */
  inserted: number;
  /** Rows left out because they did not fit (`skip`), or the number of rows that did not fit when the import stopped. */
  skipped: number;
  problems: ImportProblem[];
  /** The server's message when it refused a group, and the lines of the file that group was made of. */
  error?: string;
  failedLines?: { from: number; to: number };
  read: number;
  ms: number;
}

/** Units sent in one call, and the most text in one. */
const UNITS_PER_CALL = 20;
const CHARS_PER_CALL = 4 * 1024 * 1024;
const LIMITS = { maxRows: 10, maxBytes: 1 << 20, maxCellChars: 1000 };

/** What the SQL writer needs to know about a table to write it back whole: identity columns (SQL Server, PostgreSQL) and the sequences to set. */
export function factsFor(engine: Dialect, def: TableDef, written: readonly string[]): SqlTableFacts {
  const writes = (c: ColumnDef): boolean => written.includes(c.name);
  const identity = def.columns.filter((c) => writes(c) && c.identity);
  return {
    identityInsert: engine === 'mssql' && identity.length > 0,
    overridingSystem: engine === 'pg' && identity.some((c) => c.identity?.mode === 'always'),
    sequences: engine === 'pg' ? def.columns.filter((c) => writes(c) && (c.identity || c.serial)).map((c) => c.name) : [],
  };
}

/** The columns of a table as the converter wants them: kind from what the catalog says of the column, the rest from the definition. */
export function targetColumns(def: TableDef, infos: readonly ColumnInfo[]): TargetColumn[] {
  return def.columns.map((c) => ({
    name: c.name,
    kind: infos.find((i) => i.name === c.name)?.kind ?? 'text',
    type: c.type,
    nullable: c.nullable,
    generated: c.generated !== undefined,
    identity: c.identity !== undefined || c.serial === true,
    hasDefault: c.default !== undefined || c.identity !== undefined || c.generated !== undefined || c.serial === true,
  }));
}

export async function runImport(db: ImportDb, job: ImportJob): Promise<ImportResult> {
  const started = performance.now();
  const maxProblems = job.maxProblems ?? 50;
  const problems: ImportProblem[] = [];
  let read = 0;
  let inserted = 0;
  let skipped = 0;
  let invalid = false;
  let line = job.firstLine - 1;

  const infos: ColumnInfo[] = job.converter.columns.map((c) => ({ name: c.name, type: c.type, nullable: c.nullable, isKey: false, kind: c.kind }));
  const formatter = makeFormatter({ format: 'sql', csv: DEFAULT_CSV, dialect: job.engine, schema: job.schema, table: job.table, columns: infos, facts: job.facts });

  const query = await db.openQuery(job.conn);
  let cancelWatch: ReturnType<typeof setInterval> | undefined;
  /** What is waiting to be sent, and for each unit the rows it holds and the lines of the file they came from (none for BEGIN and the like). */
  let units: string[] = [];
  let meta: ({ rows: number; from: number; to: number } | undefined)[] = [];
  let chars = 0;
  /** The rows the formatter holds for the statement it is filling, and the line the first of them came from. */
  let buffered = 0;
  let bufferFrom = 0;
  let run = 0;

  const result = (status: ImportStatus, extra: Partial<ImportResult> = {}): ImportResult => ({ status, inserted: status === 'done' ? inserted : 0, skipped, problems, read, ms: performance.now() - started, ...extra });
  const send = async (list: string[]): Promise<{ ok: boolean; failedUnit?: number; message?: string; cancelled?: boolean }> => {
    const summary = await db.runQuery(query, ++run + 3_000_000, list, LIMITS);
    if (summary.status === 'failed') return { ok: false, failedUnit: summary.error?.statement, message: summary.error?.message };
    return { ok: summary.status === 'done', cancelled: summary.status === 'cancelled' };
  };
  const unitsOf = (text: string): string[] => (text.trim() === '' ? [] : splitScript(text, job.engine).map((u) => u.text).filter((t) => t.trim() !== ''));
  const rollback = async (): Promise<void> => {
    await send([ROLLBACK[job.engine]]).catch(() => undefined);
  };
  const add = (unit: string, rows?: { rows: number; from: number; to: number }): void => {
    units.push(unit);
    meta.push(rows);
    chars += unit.length;
  };

  /** Sends what is waiting. Undefined when it went; otherwise the result the import ends with. */
  const flush = async (): Promise<ImportResult | undefined> => {
    if (units.length === 0) return undefined;
    if (job.isCancelled()) return result('cancelled');
    const outcome = await send(units);
    if (outcome.cancelled || (!outcome.ok && job.isCancelled())) return result('cancelled');
    if (!outcome.ok) {
      const bad = meta[outcome.failedUnit ?? -1];
      return result('failed', { error: outcome.message ?? tr('The server refused the rows.'), ...(bad ? { failedLines: { from: bad.from, to: bad.to } } : {}) });
    }
    for (const m of meta) inserted += m?.rows ?? 0;
    units = [];
    meta = [];
    chars = 0;
    job.progress?.({ read, inserted, skipped });
    return undefined;
  };

  try {
    // Oracle commits only when told to; the others begin a transaction
    if (job.engine === 'oracle') await db.queryMode(query, false);
    cancelWatch = setInterval(() => job.isCancelled() && void db.cancelQuery(query), 150);
    const begin = BEGIN[job.engine];
    if (begin) add(begin);
    for (const u of unitsOf(formatter.head())) add(u);

    for await (const row of job.rows) {
      line++;
      read++;
      if (job.isCancelled()) {
        await rollback();
        return result('cancelled');
      }
      const converted = job.converter.convert(row);
      if ('problems' in converted) {
        if (problems.length < maxProblems) problems.push({ line, messages: converted.problems });
        skipped++;
        if (job.onProblem === 'stop') {
          invalid = true;
          // the rest of the file is only read, to say every problem it has (up to the limit)
          if (problems.length >= maxProblems) break;
        }
        continue;
      }
      if (invalid) continue;
      if (buffered === 0) bufferFrom = line;
      buffered++;
      const text = formatter.row(converted.cells);
      if (text === '') continue;
      const emitted = unitsOf(text);
      emitted.forEach((u, i) => add(u, i === emitted.length - 1 ? { rows: buffered, from: bufferFrom, to: line } : undefined));
      buffered = 0;
      if (units.length >= UNITS_PER_CALL || chars >= CHARS_PER_CALL) {
        const ended = await flush();
        if (ended) {
          await rollback();
          return ended;
        }
      }
    }

    if (invalid) {
      await rollback();
      return result('invalid');
    }
    // the statement still being filled, the end of the file (sequences, identity off) and the end of the transaction
    const tail = unitsOf(formatter.tail());
    tail.forEach((u, i) => add(u, i === 0 && buffered > 0 ? { rows: buffered, from: bufferFrom, to: line } : undefined));
    add(COMMIT[job.engine]);
    const ended = await flush();
    if (ended) {
      await rollback();
      return ended;
    }
    return result('done');
  } catch (err) {
    await rollback();
    return result('failed', { error: err instanceof Error ? err.message : String(err) });
  } finally {
    if (cancelWatch) clearInterval(cancelWatch);
    // closing the connection undoes whatever is still open
    await db.closeQuery(query);
  }
}
