import { tr } from '../shared/translate.ts';
// Writing rows as CSV (RFC 4180): what a field looks like, and a file written from batches of rows as they arrive, with the
// memory of one batch, a limit on how fast it is produced (the disk's), a way to stop it and no half-written file left behind.
import { createWriteStream, promises as fs } from 'node:fs';
import type { Cell } from '../shared/codec.ts';
import type { CsvExport, CsvOptions, CsvResult, TypeKind } from './protocol.ts';

export const DEFAULT_CSV: CsvOptions = { delimiter: ',', header: true, nullText: '', bom: false, newline: '\r\n' };

/** Why these options cannot be written, or undefined when they can. */
export function checkCsvOptions(o: CsvOptions): string | undefined {
  if (o.delimiter.length !== 1) return tr('The delimiter is one character.');
  if (o.delimiter === '"' || o.delimiter === '\r' || o.delimiter === '\n') return tr('The delimiter cannot be a quote or a line break.');
  if (o.nullText.includes(o.delimiter) || /["\r\n]/.test(o.nullText)) return tr('What NULL is written as cannot have the delimiter, quotes or line breaks in it.');
  return undefined;
}

/**
 * One field. A field is quoted when it has to be (the delimiter, a quote or a line break in it) and when it would otherwise be
 * taken for NULL: with NULL written as nothing, an empty string is `""`; with NULL written as `NULL`, the text NULL is `"NULL"`.
 */
/** What makes a field need quotes, by delimiter: one pass over the text with a pattern, not one search for each of the four marks. */
const QUOTED = new Map<string, RegExp>();
const needsQuotes = (delimiter: string): RegExp => {
  let pattern = QUOTED.get(delimiter);
  if (!pattern) {
    pattern = new RegExp(`["\r\n${delimiter.replace(/[\]\\^-]/g, '\\$&')}]`);
    QUOTED.set(delimiter, pattern);
  }
  return pattern;
};

export function csvField(value: Cell, o: CsvOptions): string {
  if (value === null) return o.nullText;
  if (value === '' || value === o.nullText || needsQuotes(o.delimiter).test(value)) {
    return `"${value.replaceAll('"', '""')}"`;
  }
  return value;
}

export function csvLine(values: readonly Cell[], o: CsvOptions): string {
  let line = '';
  for (let i = 0; i < values.length; i++) {
    if (i > 0) line += o.delimiter;
    line += csvField(values[i], o);
  }
  return line + o.newline;
}

/** `t`, `1`, `true`: how the engines say yes, written the same way for both. */
export const truth = (raw: Cell): Cell => (raw === null ? null : raw === 't' || raw === '1' || raw.toLowerCase() === 'true' ? 'true' : 'false');

/**
 * Says to stop now, and again every `every` ms until the function that is returned is called: a request to stop that reaches a server
 * before the statement it is meant for has started is lost, and one that is lost must not leave the export running.
 */
export function insist(stop: () => void, every = 250): () => void {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let done = false;
  const tick = (): void => {
    if (done) return;
    stop();
    timer = setTimeout(tick, every);
  };
  tick();
  return () => {
    done = true;
    clearTimeout(timer);
  };
}

/** Rows read in batches; `close` runs when the file is done, however it ended. */
export interface RowSource {
  batches(): AsyncIterable<Cell[][]>;
  close(): Promise<void>;
}

const PROGRESS_MS = 150;

/**
 * Writes the rows of a source to `job.path`. The file is written under another name and put in place when it is complete, so a
 * stopped or failed export leaves the file that was there (or none) and not a part of the rows.
 */
export async function writeCsv(job: CsvExport, kinds: readonly TypeKind[], source: RowSource, onProgress: (rows: number, bytes: number) => void, signal: AbortSignal): Promise<CsvResult> {
  try {
    return await writeFile(job, kinds, source, onProgress, signal);
  } finally {
    // however it ended, even before the first row: the source holds a connection
    await source.close().catch(() => {});
  }
}

async function writeFile(job: CsvExport, kinds: readonly TypeKind[], source: RowSource, onProgress: (rows: number, bytes: number) => void, signal: AbortSignal): Promise<CsvResult> {
  const started = performance.now();
  const refusal = checkCsvOptions(job.options);
  if (refusal) throw new Error(refusal);
  const { options } = job;
  const partial = `${job.path}.dbx-part`;
  const out = createWriteStream(partial, { highWaterMark: 1 << 20 });
  let failure: Error | undefined;
  out.on('error', (err) => (failure ??= err));
  await new Promise<void>((resolve, reject) => {
    out.once('open', () => resolve());
    out.once('error', reject);
  });
  const written = { rows: 0, bytes: 0 };
  let lastProgress = 0;
  const write = async (text: string): Promise<void> => {
    if (failure) throw failure;
    written.bytes += Buffer.byteLength(text);
    if (!out.write(text)) await new Promise<void>((resolve) => out.once('drain', resolve));
  };
  const booleans = kinds.map((k) => k === 'boolean');
  let cancelled = false;
  try {
    if (options.bom) await write('﻿');
    if (options.header) await write(csvLine(job.columns, options));
    outer: for await (const batch of source.batches()) {
      if (signal.aborted) {
        cancelled = true;
        break;
      }
      let text = '';
      for (const row of batch) {
        for (let c = 0; c < row.length; c++) if (booleans[c]) row[c] = truth(row[c]);
        text += csvLine(row, options);
        written.rows++;
        // a batch of thousands of rows is one string, which is fine; a batch of a few huge values is cut up here
        if (text.length > 1 << 22) {
          await write(text);
          text = '';
          if (signal.aborted) {
            cancelled = true;
            break outer;
          }
        }
      }
      if (text) await write(text);
      const now = performance.now();
      if (now - lastProgress >= PROGRESS_MS) {
        lastProgress = now;
        onProgress(written.rows, written.bytes);
      }
    }
    if (signal.aborted) cancelled = true;
  } catch (err) {
    out.destroy();
    await fs.rm(partial, { force: true });
    throw err;
  }
  await new Promise<void>((resolve) => out.end(() => resolve()));
  if (failure) {
    await fs.rm(partial, { force: true });
    throw failure;
  }
  if (cancelled) {
    await fs.rm(partial, { force: true });
    return { rows: written.rows, bytes: written.bytes, ms: performance.now() - started, cancelled: true };
  }
  await fs.rename(partial, job.path);
  onProgress(written.rows, written.bytes);
  return { rows: written.rows, bytes: written.bytes, ms: performance.now() - started, cancelled: false };
}
