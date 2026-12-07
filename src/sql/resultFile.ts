// Writes a result set of a query to a file: CSV (for Excel too) and TSV, JSON, JSON Lines, SQL INSERTs and .xlsx. The rows are read in
// turns (never held whole), the file is written under another name and put in place when it is complete, and a stop leaves nothing behind.
import { createWriteStream, promises as fs } from 'node:fs';
import { once } from 'node:events';
import type { Cell } from '../shared/codec.ts';
import { makeFormatter } from '../worker/exportFormats.ts';
import type { ColumnInfo, CsvOptions } from '../worker/protocol.ts';
import type { Dialect } from './dialect.ts';
import { XlsxWriter } from './xlsx.ts';

export type ResultFormat = 'csv' | 'csv-excel' | 'tsv' | 'json' | 'ndjson' | 'sql' | 'xlsx';

export const RESULT_FORMATS: { value: ResultFormat; label: string; description: string; extension: string }[] = [
  { value: 'csv', label: 'CSV', description: 'Comma separated, UTF-8', extension: 'csv' },
  { value: 'csv-excel', label: 'CSV for Excel', description: 'Semicolons and a byte order mark: opens in columns in Excel in Spanish and other languages that write 1,5', extension: 'csv' },
  { value: 'xlsx', label: 'Excel workbook (.xlsx)', description: 'Numbers stay numbers; the header is bold and frozen', extension: 'xlsx' },
  { value: 'json', label: 'JSON', description: 'An array of objects: numbers, booleans and JSON columns keep their type', extension: 'json' },
  { value: 'ndjson', label: 'JSON Lines', description: 'One object per line', extension: 'jsonl' },
  { value: 'tsv', label: 'TSV', description: 'Tab separated', extension: 'tsv' },
  { value: 'sql', label: 'SQL INSERT statements', description: 'In the dialect of the connection', extension: 'sql' },
];

export interface ResultJob {
  path: string;
  format: ResultFormat;
  columns: ColumnInfo[];
  /** Rows the result has. */
  total: number;
  /** Reads rows `start..start+count-1` with their whole values. */
  read(start: number, count: number): Promise<Cell[][]>;
  csv: CsvOptions;
  dialect: Dialect;
  /** The table name the INSERT statements are for. */
  table: string;
  isCancelled(): boolean;
  /** Called after each batch with the rows written. */
  progress?(rows: number): void;
}

export interface ResultOutcome {
  rows: number;
  bytes: number;
  cancelled: boolean;
  /** The sheet is full (Excel's row limit) and the rest was left out. */
  clipped: boolean;
}

const BATCH = 2000;

export function csvOptionsFor(format: ResultFormat, base: CsvOptions): CsvOptions {
  if (format === 'tsv') return { ...base, delimiter: '\t', bom: false };
  if (format === 'csv-excel') return { ...base, delimiter: ';', bom: true };
  return { ...base, bom: false };
}

export async function writeResult(job: ResultJob): Promise<ResultOutcome> {
  const temp = `${job.path}.dbx-partial`;
  const out = createWriteStream(temp);
  let failure: Error | undefined;
  out.on('error', (err) => (failure = err));
  let rows = 0;
  let clipped = false;
  let cancelled = false;
  try {
    const writeText = async (text: string): Promise<void> => {
      if (text !== '' && !out.write(text)) await once(out, 'drain');
    };
    if (job.format === 'xlsx') {
      const sheet = new XlsxWriter(out, job.columns.map((c) => ({ name: c.name, kind: c.kind })));
      await sheet.begin();
      for (let start = 0; start < job.total && !cancelled; start += BATCH) {
        if (job.isCancelled()) cancelled = true;
        else {
          for (const row of await job.read(start, BATCH)) {
            if (!(await sheet.row(row))) {
              clipped = true;
              break;
            }
            rows++;
          }
          job.progress?.(rows);
          if (clipped) break;
        }
      }
      if (!cancelled) await sheet.finish();
    } else {
      const formatter = makeFormatter({ format: job.format === 'csv-excel' ? 'csv' : job.format, csv: csvOptionsFor(job.format, job.csv), dialect: job.dialect, schema: '', table: job.table, columns: job.columns });
      await writeText(formatter.head());
      for (let start = 0; start < job.total && !cancelled; start += BATCH) {
        if (job.isCancelled()) {
          cancelled = true;
          break;
        }
        let text = '';
        for (const row of await job.read(start, BATCH)) {
          text += formatter.row(row);
          rows++;
        }
        await writeText(text);
        job.progress?.(rows);
      }
      if (!cancelled) await writeText(formatter.tail());
    }
    out.end();
    await once(out, 'close');
    if (failure) throw failure;
    if (cancelled) {
      await fs.rm(temp, { force: true });
      return { rows, bytes: 0, cancelled: true, clipped };
    }
    const bytes = (await fs.stat(temp)).size;
    await fs.rename(temp, job.path);
    return { rows, bytes, cancelled: false, clipped };
  } catch (err) {
    out.destroy();
    await fs.rm(temp, { force: true });
    throw err;
  }
}
