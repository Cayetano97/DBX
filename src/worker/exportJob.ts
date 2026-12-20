import { tr } from '../shared/translate.ts';
// Exporting tables and views to files: a table, a schema or a whole database. Each table is read on a connection of its own through
// `openRows` (no table session: no key positioning to build, no view to set up), so a database of hundreds of tables costs what its rows
// cost. In a folder the tables are read side by side; in one file they follow each other. A file is written under another name and put
// in place when it is complete, so a stopped or failed export leaves no half-written file.
import { createReadStream, createWriteStream, promises as fs, type WriteStream } from 'node:fs';
import * as path from 'node:path';
import type { ColumnDef, DefinitionInfo, TableDef } from '../ddl/model.ts';
import { majorVersion } from '../ddl/script.ts';
import { commentLine, dialectInfo, quoteIdent, type Dialect } from '../sql/dialect.ts';
import { checkCsvOptions } from './csv.ts';
import { endLines } from './csvChunks.ts';
import type { DbConnection, TableRows } from './engine.ts';
import { makeFormatter, type RowFormatter, type SqlTableFacts } from './exportFormats.ts';
import { ExportThread, type ExportThreads } from './exportThreads.ts';
import { schemaStatements, tableStructure, viewStatement } from './exportStructure.ts';
import type { ColumnInfo, ExportedFile, ExportFormat, ExportItem, ExportJobResult, ExportJobSpec, ExportSlice } from './protocol.ts';

export interface JobProgress {
  rows: number;
  bytes: number;
  /** Tables finished, of all of them. */
  done: number;
  total: number;
  /** The tables being read now. */
  current: string;
}

const PROGRESS_MS = 150;
/** Text this long is written at once, even in the middle of a batch (a batch of a few huge values). */
const CHUNK_CHARS = 1 << 22;
const DEFAULT_PARALLEL = 4;
const MAX_PARALLEL = 8;

/** What a part of a table asks of the server: the rows whose key is in its range. */
function sliceWhere(dialect: Dialect, slice: ExportSlice): string | undefined {
  const q = quoteIdent(dialect, slice.column);
  const whole = (value: string): string => {
    if (!/^-?\d+$/.test(value)) throw new Error(tr('A part of a table is cut at whole numbers.'));
    return value;
  };
  const parts = [slice.from === null ? '' : `${q} >= ${whole(slice.from)}`, slice.to === null ? '' : `${q} < ${whole(slice.to)}`].filter((part) => part !== '');
  return parts.length === 0 ? undefined : parts.join(' AND ');
}

/** Formats a table can be put together from parts of (a JSON array and SQL have a start and an end that only the whole has). */
const SLICE_FORMATS = new Set<ExportFormat>(['csv', 'tsv', 'ndjson']);
const SLICE_MIN_SPAN = 300_000;

const EXTENSION: Record<ExportFormat, string> = { csv: 'csv', tsv: 'tsv', json: 'json', ndjson: 'ndjson', sql: 'sql' };

/** A file name made of what a table is called: no character a file system objects to. */
export const safeFileName = (name: string): string => name.replace(/[\\/:*?"<>|\0-\x1f]+/g, '_').replace(/[. ]+$/, '') || '_';

interface Counter {
  rows: number;
  bytes: number;
}

/** A file being written under another name until it is complete. */
class FileSink {
  rows = 0;
  bytes = 0;
  private failure: Error | undefined;
  private closed = false;
  private readonly target: string;
  private readonly out: WriteStream;
  private readonly total: Counter;

  private constructor(target: string, out: WriteStream, total: Counter) {
    this.target = target;
    this.out = out;
    this.total = total;
    out.on('error', (err) => (this.failure ??= err));
    out.on('close', () => (this.closed = true));
  }

  static async open(target: string, total: Counter): Promise<FileSink> {
    await fs.mkdir(path.dirname(target), { recursive: true });
    const out = createWriteStream(`${target}.dbx-part`, { highWaterMark: 1 << 20 });
    await new Promise<void>((resolve, reject) => {
      out.once('open', () => resolve());
      out.once('error', reject);
    });
    return new FileSink(target, out, total);
  }

  async write(text: string): Promise<void> {
    if (text === '') return;
    if (this.failure) throw this.failure;
    const size = Buffer.byteLength(text);
    this.bytes += size;
    this.total.bytes += size;
    if (this.out.write(text)) return;
    await new Promise<void>((resolve, reject) => {
      const failed = (err: Error): void => reject(err);
      this.out.once('error', failed);
      this.out.once('drain', () => {
        this.out.off('error', failed);
        resolve();
      });
    });
  }

  /** Bytes as they are (what a server wrote), with the same wait for the disk. */
  async writeBytes(bytes: Buffer): Promise<void> {
    if (bytes.length === 0) return;
    if (this.failure) throw this.failure;
    this.bytes += bytes.length;
    this.total.bytes += bytes.length;
    if (this.out.write(bytes)) return;
    await new Promise<void>((resolve, reject) => {
      const failed = (err: Error): void => reject(err);
      this.out.once('error', failed);
      this.out.once('drain', () => {
        this.out.off('error', failed);
        resolve();
      });
    });
  }

  /** The file is complete: it takes its name. */
  async commit(): Promise<ExportedFile> {
    await new Promise<void>((resolve) => this.out.end(() => resolve()));
    if (this.failure) {
      await this.abort();
      throw this.failure;
    }
    await fs.rename(`${this.target}.dbx-part`, this.target);
    return { path: this.target, bytes: this.bytes, rows: this.rows };
  }

  /** The file was not completed: nothing is left of it. */
  async abort(): Promise<void> {
    if (!this.closed) {
      await new Promise<void>((resolve) => {
        this.out.once('close', () => resolve());
        this.out.destroy();
      });
    }
    await fs.rm(`${this.target}.dbx-part`, { force: true });
  }
}

/** A table or view, looked at before anything is written. */
interface Prepared {
  item: ExportItem;
  label: string;
  /** The columns to write. */
  columns: ColumnInfo[];
  table?: TableDef;
  facts?: SqlTableFacts;
  /** Whether rows are written for it (a view has none in SQL: its definition is what is written). */
  rows: boolean;
}

/** Columns a SQL INSERT may not name: what the server computes, and what it refuses to be told. */
function unwritable(dialect: Dialect, column: ColumnDef): boolean {
  if (column.generated) return true;
  if (dialect === 'mssql') return column.type === 'rowversion' || column.type === 'timestamp';
  // an Oracle identity that is ALWAYS cannot be given a value
  if (dialect === 'oracle') return column.identity?.mode === 'always';
  return false;
}

const asError = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/**
 * `threads`, when given, lets the tables of a folder be written on more than one core (a thread of its own for each, up to `spec.parallel`):
 * without it they are read side by side on this thread, which is as fast as this thread can decode them.
 */
export async function runExportJob(conn: DbConnection, dialect: Dialect, spec: ExportJobSpec, report: (progress: JobProgress) => void, signal: AbortSignal, threads?: ExportThreads): Promise<ExportJobResult> {
  const started = performance.now();
  const total: Counter = { rows: 0, bytes: 0 };
  const files: ExportedFile[] = [];
  const errors: { table: string; message: string }[] = [];
  const notes: string[] = [];
  const failed = (message: string): never => {
    throw new Error(message);
  };

  if (spec.items.length === 0) failed(tr('Nothing was chosen to export.'));
  if (!spec.data && !spec.structure) failed(tr('Choose the data, the structure or both.'));
  if (spec.path.trim() === '') failed(tr('Say where to write the export.'));
  // what is written as SQL: the statements, with the rows when asked for; without rows there is nothing else to write
  const sql = spec.format === 'sql' || !spec.data;
  if (spec.data && (spec.format === 'csv' || spec.format === 'tsv')) {
    const refusal = checkCsvOptions(spec.csv);
    if (refusal) failed(refusal);
  }
  if (spec.layout === 'file' && spec.structure && spec.data && !sql) failed(tr('The structure goes in SQL: choose SQL, or a folder.'));

  const dateText = new Date().toISOString().slice(0, 19).replace('T', ' ');
  const header = (): string => `${commentLine(`DBX export · ${dialectInfo(dialect).label} ${conn.serverVersion.split(/[\s(]/)[0]} · ${dateText} UTC`)}\n`;
  const major = majorVersion(conn.serverVersion);
  const schemas = [...new Set(spec.items.map((i) => i.schema))];
  const prefixed = schemas.length > 1;

  // ---- look at each table first: what it has, which columns go, what a statement may name
  const prepared: Prepared[] = [];
  const label = (item: ExportItem): string => (prefixed || dialect === 'pg' || dialect === 'mssql' ? `${item.schema}.${item.name}` : item.name);
  for (const item of spec.items) {
    if (signal.aborted) break;
    try {
      const base = await conn.columns(item.schema, item.name);
      if (base.length === 0) failed(tr('{0}.{1} has no columns, or does not exist.', item.schema, item.name));
      const wanted = item.columns && item.columns.length > 0 ? new Set(item.columns) : undefined;
      if (wanted) for (const name of wanted) if (!base.some((c) => c.name === name)) failed(tr('{0}.{1} has no column named {2}.', item.schema, item.name, name));
      let columns = wanted ? base.filter((c) => wanted.has(c.name)) : base;
      let table: TableDef | undefined;
      let facts: SqlTableFacts | undefined;
      let rows = spec.data;
      if (sql && item.kind === 'foreign') {
        notes.push(tr('{0}.{1} is a foreign table: it is not in the SQL.', item.schema, item.name));
        continue;
      }
      if (sql && item.kind !== 'table') {
        // a view holds no rows of its own: its definition is written, not its rows
        rows = false;
        if (spec.data) notes.push(tr('{0}.{1} is a view: {2}.', item.schema, item.name, spec.structure ? tr('its definition is written, not its rows') : tr("its rows are not written as SQL (only a table's are)")));
      }
      if (item.kind === 'table' && sql) {
        table = await conn.tableDefinition(item.schema, item.name);
        if (rows) {
          const defs = new Map(table.columns.map((c) => [c.name, c]));
          const left = columns.filter((c) => !(defs.get(c.name) && unwritable(dialect, defs.get(c.name)!)));
          if (left.length < columns.length) notes.push(tr('{0}.{1}: {2} not in the rows.', item.schema, item.name, columns.length - left.length === 1 ? tr('a column that the server computes or does not let be written is') : tr('columns that the server computes or does not let be written are')));
          columns = left;
          const given = columns.map((c) => defs.get(c.name)).filter((c): c is ColumnDef => c !== undefined);
          facts = {
            identityInsert: dialect === 'mssql' && given.some((c) => c.identity),
            overridingSystem: dialect === 'pg' && given.some((c) => c.identity?.mode === 'always'),
            sequences: dialect === 'pg' ? given.filter((c) => c.identity || c.serial).map((c) => c.name) : [],
          };
        }
      }
      if (rows && columns.length === 0) failed(tr('No column of {0}.{1} can be written.', item.schema, item.name));
      prepared.push({ item, label: label(item), columns, table, facts, rows });
    } catch (err) {
      errors.push({ table: `${item.schema}.${item.name}`, message: asError(err) });
      // one file holds all of it: a table that is missing would leave the rest of it unable to load
      if (spec.layout === 'file' && sql) failed(tr('Could not read {0}.{1}: {2}', item.schema, item.name, asError(err)));
    }
  }
  const stopped = (): ExportJobResult => ({ files, rows: total.rows, bytes: total.bytes, ms: performance.now() - started, cancelled: true, errors, notes });
  if (signal.aborted) return stopped();
  if (spec.layout === 'file' && !sql && prepared.length !== 1) failed(errors[0]?.message ?? tr('One file holds one table: choose a folder to export several.'));

  let finished = 0;
  const running = new Set<string>();
  let lastReport = 0;
  const progress = (force = false): void => {
    const now = performance.now();
    if (!force && now - lastReport < PROGRESS_MS) return;
    lastReport = now;
    report({ rows: total.rows, bytes: total.bytes, done: finished, total: prepared.filter((p) => p.rows).length, current: [...running].join(', ') });
  };

  // ---- the statements that make the tables, and the ones that come after the rows
  const wantsStructure = spec.structure;
  const creates: string[] = [];
  const afters: string[] = [];
  if (wantsStructure) {
    creates.push(...schemaStatements(dialect, schemas));
    for (const p of prepared) {
      if (p.item.kind === 'table') {
        const table = p.table ?? (await conn.tableDefinition(p.item.schema, p.item.name));
        const parts = tableStructure(table, dialect);
        creates.push(parts.create);
        afters.push(...parts.after);
      }
    }
    for (const p of prepared) {
      if (p.item.kind !== 'view' && p.item.kind !== 'matview') continue;
      try {
        const info: DefinitionInfo = await conn.definition(p.item.schema, p.item.name, p.item.kind);
        afters.push(viewStatement(dialect, p.item.kind, p.item.schema, p.item.name, info, major));
      } catch (err) {
        errors.push({ table: `${p.item.schema}.${p.item.name}`, message: tr('its definition could not be read: {0}', asError(err)) });
      }
    }
    if (prepared.some((p) => p.item.kind === 'foreign')) notes.push(tr('Foreign tables are not in the structure.'));
  }
  const pragma = dialect === 'sqlite' && wantsStructure;

  // ---- writing the rows of one table to a sink
  const formatFor = (p: Prepared): RowFormatter =>
    makeFormatter({ format: sql ? 'sql' : spec.format, csv: spec.csv, dialect, schema: p.item.schema, table: p.item.name, columns: p.columns, facts: p.facts });

  /** Reads the table and writes it; true when it was written to the end (false when the export was stopped). */
  async function writeRows(p: Prepared, sink: FileSink): Promise<boolean> {
    const formatter = formatFor(p);
    const limit = spec.rowLimit !== undefined && spec.rowLimit > 0 ? spec.rowLimit : undefined;
    const where = spec.slice ? sliceWhere(dialect, spec.slice) : undefined;
    // (a part of a table that is not the first has no start of the file)
    const first = !spec.slice || spec.slice.index === 0;
    // the way that never reads the rows as values: the server writes the CSV and it goes to the file as it comes
    if (!sql && (spec.format === 'csv' || spec.format === 'tsv') && conn.openCsv && !spec.noFastPath) {
      const csv = await conn.openCsv(p.item.schema, p.item.name, p.columns.map((c) => c.name), { delimiter: spec.csv.delimiter, nullText: spec.csv.nullText }, limit, signal, where);
      if (csv) {
        try {
          if (first) await sink.write(formatter.head());
          const state = { inQuote: false };
          for await (const piece of csv.pieces()) {
            if (signal.aborted) return false;
            const { out, lines } = endLines(state, piece, spec.csv.newline === '\r\n');
            await sink.writeBytes(out);
            sink.rows += lines;
            total.rows += lines;
            progress();
          }
          return !signal.aborted;
        } finally {
          await csv.close().catch(() => {});
        }
      }
    }
    let source: TableRows | undefined;
    try {
      source = await conn.openRows(p.item.schema, p.item.name, p.columns.map((c) => c.name), signal, where);
      if (first) await sink.write(formatter.head());
      let text = '';
      let limited = false;
      outer: for await (const batch of source.batches()) {
        if (signal.aborted) break;
        for (const row of batch) {
          if (limit !== undefined && sink.rows >= limit) {
            limited = true;
            break;
          }
          text += formatter.row(row);
          sink.rows++;
          total.rows++;
          if (text.length > CHUNK_CHARS) {
            await sink.write(text);
            text = '';
            if (signal.aborted) break outer;
          }
        }
        if (text) await sink.write(text);
        text = '';
        progress();
        if (limited) break;
      }
      if (signal.aborted) return false;
      await sink.write(text);
      await sink.write(formatter.tail());
      return true;
    } finally {
      await source?.close().catch(() => {});
    }
  }

  // ---- a big table cut in parts that are read at once, each on a thread of its own
  const parallelSize = Math.max(1, Math.min(spec.parallel ?? DEFAULT_PARALLEL, MAX_PARALLEL));
  /** The parts a table is cut in (by the range of a primary key of one whole number), or nothing when it is not worth it or cannot be. */
  async function planSlices(p: Prepared): Promise<ExportSlice[] | undefined> {
    // (a server that writes the CSV itself, PostgreSQL, is limited by what the connection carries, not by decoding: parts gain nothing there)
    if (!threads || parallelSize < 2 || spec.slice || spec.rowLimit || sql || !SLICE_FORMATS.has(spec.format) || p.item.kind !== 'table' || !conn.range || conn.openCsv) return undefined;
    const table = p.table ?? (await conn.tableDefinition(p.item.schema, p.item.name));
    const key = table.primaryKey?.columns;
    if (!key || key.length !== 1) return undefined;
    const column = (await conn.columns(p.item.schema, p.item.name)).find((c) => c.name === key[0].name);
    if (!column || column.kind !== 'number') return undefined;
    const found = await conn.range(p.item.schema, p.item.name, column.name);
    if (!found) return undefined;
    let low: bigint;
    let high: bigint;
    try {
      low = BigInt(found.min.trim().split('.')[0]);
      high = BigInt(found.max.trim().split('.')[0]);
    } catch {
      return undefined;
    }
    const span = high - low + 1n;
    if (span < BigInt(spec.sliceAbove ?? SLICE_MIN_SPAN)) return undefined;
    const count = parallelSize;
    const cuts = Array.from({ length: count - 1 }, (_, i) => String(low + (span * BigInt(i + 1)) / BigInt(count)));
    return Array.from({ length: count }, (_, i) => ({ column: column.name, from: i === 0 ? null : cuts[i - 1], to: i === count - 1 ? null : cuts[i], index: i, count }));
  }

  /** The table written by its parts at once and put together in order; nothing when the export was stopped. */
  async function writeSliced(p: Prepared, slices: ExportSlice[], target: string): Promise<ExportedFile | undefined> {
    const parts = slices.map((_, i) => `${target}.dbx-slice-${i}`);
    const open: ExportThread[] = [];
    running.add(p.label);
    progress(true);
    try {
      const results = await Promise.all(
        slices.map(async (slice, i) => {
          const thread = new ExportThread(threads!);
          open.push(thread);
          let seen = { rows: 0, bytes: 0 };
          const result = await thread.run(
            { ...spec, items: [p.item], data: true, structure: false, layout: 'file', path: parts[i], slice, parallel: 1 },
            (rows, bytes) => {
              total.rows += rows - seen.rows;
              total.bytes += bytes - seen.bytes;
              seen = { rows, bytes };
              progress();
            },
            signal,
          );
          total.rows += result.rows - seen.rows;
          total.bytes += result.bytes - seen.bytes;
          if (result.errors.length > 0) throw new Error(result.errors[0].message);
          return result;
        }),
      );
      if (signal.aborted || results.some((r) => r.cancelled)) return undefined;
      const out = await FileSink.open(target, { rows: 0, bytes: 0 });
      try {
        for (const part of parts) for await (const chunk of createReadStream(part)) await out.writeBytes(chunk as Buffer);
        out.rows = results.reduce((n, r) => n + r.rows, 0);
        return await out.commit();
      } catch (err) {
        await out.abort();
        throw err;
      }
    } finally {
      await Promise.all(open.map((thread) => thread.close().catch(() => undefined)));
      await Promise.all(parts.map((file) => fs.rm(file, { force: true }).catch(() => undefined)));
      running.delete(p.label);
      finished++;
      progress(true);
    }
  }

  // ---- one file
  if (spec.layout === 'file') {
    if (!sql && prepared.length === 1) {
      const slices = await planSlices(prepared[0]);
      if (slices) {
        try {
          const file = await writeSliced(prepared[0], slices, spec.path);
          if (!file) return stopped();
          files.push(file);
          return { files, rows: total.rows, bytes: total.bytes, ms: performance.now() - started, cancelled: false, errors, notes };
        } catch (err) {
          if (signal.aborted) return stopped();
          throw err;
        }
      }
    }
    const sink = await FileSink.open(spec.path, total);
    try {
      if (sql) {
        await sink.write(header());
        if (pragma) await sink.write('PRAGMA foreign_keys = OFF;\n');
        if (creates.length > 0) await sink.write(`\n${creates.join('\n\n')}\n`);
        let complete = true;
        for (const p of prepared) {
          if (!p.rows) continue;
          running.add(p.label);
          progress(true);
          await sink.write(`\n${commentLine(`${p.item.schema}.${p.item.name}`)}\n`);
          complete = await writeRows(p, sink);
          running.delete(p.label);
          finished++;
          if (!complete) break;
        }
        if (complete && afters.length > 0) await sink.write(`\n${afters.join('\n')}\n`);
        if (complete && pragma) await sink.write('PRAGMA foreign_keys = ON;\n');
        if (!complete) {
          await sink.abort();
          return stopped();
        }
      } else {
        const p = prepared[0];
        running.add(p.label);
        progress(true);
        if (!(await writeRows(p, sink))) {
          await sink.abort();
          return stopped();
        }
        finished++;
      }
      files.push(await sink.commit());
    } catch (err) {
      await sink.abort();
      if (signal.aborted) return stopped();
      throw err;
    }
    progress(true);
    return { files, rows: total.rows, bytes: total.bytes, ms: performance.now() - started, cancelled: false, errors, notes };
  }

  // ---- a folder: the structure first, a file for each table, what comes after the rows last
  await fs.mkdir(spec.path, { recursive: true });
  const names = new Set<string>(['00_structure.sql', '99_constraints.sql']);
  const nameOf = (p: Prepared): string => {
    const stem = safeFileName(prefixed ? `${p.item.schema}.${p.item.name}` : p.item.name);
    let name = `${stem}.${EXTENSION[sql ? 'sql' : spec.format]}`;
    for (let n = 2; names.has(name.toLowerCase()) || names.has(name); n++) name = `${stem}_${n}.${EXTENSION[sql ? 'sql' : spec.format]}`;
    names.add(name);
    names.add(name.toLowerCase());
    return name;
  };
  const writeText = async (name: string, text: string): Promise<void> => {
    const sink = await FileSink.open(path.join(spec.path, name), total);
    try {
      await sink.write(text);
      files.push(await sink.commit());
    } catch (err) {
      await sink.abort();
      throw err;
    }
  };
  if (wantsStructure && (creates.length > 0 || pragma)) await writeText('00_structure.sql', `${header()}${pragma ? 'PRAGMA foreign_keys = OFF;\n' : ''}\n${creates.join('\n\n')}\n`);

  const jobs = prepared.filter((p) => p.rows);
  progress(true);
  const exportOne = async (p: Prepared): Promise<void> => {
    if (signal.aborted) return;
    running.add(p.label);
    progress(true);
    let sink: FileSink | undefined;
    try {
      sink = await FileSink.open(path.join(spec.path, nameOf(p)), total);
      if (sql) await sink.write(header());
      if (await writeRows(p, sink)) files.push(await sink.commit());
      else await sink.abort();
    } catch (err) {
      await sink?.abort();
      if (!signal.aborted) errors.push({ table: `${p.item.schema}.${p.item.name}`, message: asError(err) });
    } finally {
      running.delete(p.label);
      finished++;
      progress(true);
    }
  };
  let next = 0;
  const size = Math.max(1, Math.min(spec.parallel ?? DEFAULT_PARALLEL, MAX_PARALLEL, jobs.length));
  // one table only: it is cut in parts, not left to one reader
  let cut = false;
  if (jobs.length === 1) {
    const slices = await planSlices(jobs[0]);
    if (slices) {
      cut = true;
      try {
        const file = await writeSliced(jobs[0], slices, path.join(spec.path, nameOf(jobs[0])));
        if (file) files.push(file);
      } catch (err) {
        if (!signal.aborted) errors.push({ table: `${jobs[0].item.schema}.${jobs[0].item.name}`, message: asError(err) });
      }
    }
  }
  // a thread (a copy of the data worker with its own connection) for each of the tables that go side by side
  const exportInThread = async (thread: ExportThread, p: Prepared): Promise<void> => {
    running.add(p.label);
    progress(true);
    let seen = { rows: 0, bytes: 0 };
    try {
      const one: ExportJobSpec = { ...spec, items: [p.item], data: true, structure: false, layout: 'file', path: path.join(spec.path, nameOf(p)), parallel: 1 };
      const result = await thread.run(
        one,
        (rows, bytes) => {
          total.rows += rows - seen.rows;
          total.bytes += bytes - seen.bytes;
          seen = { rows, bytes };
          progress();
        },
        signal,
      );
      total.rows += result.rows - seen.rows;
      total.bytes += result.bytes - seen.bytes;
      files.push(...result.files);
      errors.push(...result.errors);
    } catch (err) {
      if (!signal.aborted) errors.push({ table: `${p.item.schema}.${p.item.name}`, message: asError(err) });
    } finally {
      running.delete(p.label);
      finished++;
      progress(true);
    }
  };
  const withThreads = threads !== undefined && size > 1 && jobs.length > 1;
  await Promise.all(
    Array.from({ length: jobs.length === 0 || cut ? 0 : size }, async () => {
      if (!withThreads) {
        while (!signal.aborted && next < jobs.length) await exportOne(jobs[next++]);
        return;
      }
      const thread = new ExportThread(threads);
      try {
        while (!signal.aborted && next < jobs.length) await exportInThread(thread, jobs[next++]);
      } finally {
        await thread.close();
      }
    }),
  );
  if (!signal.aborted && afters.length > 0) await writeText('99_constraints.sql', `${header()}\n${afters.join('\n')}\n${pragma ? 'PRAGMA foreign_keys = ON;\n' : ''}`);
  progress(true);
  // (what a stopped export wrote and finished is left; what it was writing is gone)
  files.sort((a, b) => a.path.localeCompare(b.path));
  return { files, rows: total.rows, bytes: total.bytes, ms: performance.now() - started, cancelled: signal.aborted, errors, notes };
}
