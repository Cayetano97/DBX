import { tr } from '../shared/translate.ts';
// The rows of a file to import: CSV and TSV (any delimiter, the encodings Excel writes), JSON (an array of objects) and JSON Lines. A file is read in
// chunks and its rows come out one at a time, so the size of a file is not a limit (a JSON array is the exception: it is parsed whole). The first rows
// are read separately, for a preview and for guessing the settings. Node only (files); no VS Code.
import { createReadStream, promises as fs } from 'node:fs';
import { CsvParser, detectDelimiter, looksLikeHeader, parseCsv, type CsvRow } from './csvParse.ts';

export type ImportFormat = 'csv' | 'json' | 'jsonl';
export type Encoding = 'utf-8' | 'utf-16le' | 'utf-16be' | 'windows-1252';

export interface SourceOptions {
  format: ImportFormat;
  /** CSV: the delimiter and whether the first row names the columns. */
  delimiter: string;
  header: boolean;
  nullText: string;
  encoding: Encoding;
}

/** The most a JSON array file may be: it is parsed whole. */
export const MAX_JSON_BYTES = 256 * 1024 * 1024;

export const formatOf = (file: string): ImportFormat | 'sql' | undefined => {
  const ext = /\.([a-z0-9]+)$/i.exec(file)?.[1].toLowerCase();
  if (ext === 'csv' || ext === 'tsv' || ext === 'txt' || ext === 'tab') return 'csv';
  if (ext === 'json') return 'json';
  if (ext === 'jsonl' || ext === 'ndjson') return 'jsonl';
  if (ext === 'sql') return 'sql';
  return undefined;
};

/** The encoding of a file: by its byte order mark, else UTF-8 when the start is valid UTF-8 and Windows-1252 (what Excel writes in Western Europe) when it is not. */
export function detectEncoding(head: Buffer): Encoding {
  if (head[0] === 0xff && head[1] === 0xfe) return 'utf-16le';
  if (head[0] === 0xfe && head[1] === 0xff) return 'utf-16be';
  if (head[0] === 0xef && head[1] === 0xbb && head[2] === 0xbf) return 'utf-8';
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(head, { stream: true });
    return 'utf-8';
  } catch {
    return 'windows-1252';
  }
}

export interface Sniffed {
  options: SourceOptions;
  columns: string[];
  /** The first rows, as the options read them (the header row is not among them when there is one). */
  rows: CsvRow[];
  size: number;
}

async function readHead(file: string, bytes: number): Promise<Buffer> {
  const handle = await fs.open(file, 'r');
  try {
    const buffer = Buffer.alloc(bytes);
    const { bytesRead } = await handle.read(buffer, 0, bytes, 0);
    return buffer.subarray(0, bytesRead);
  } finally {
    await handle.close();
  }
}

const decode = (buffer: Buffer, encoding: Encoding): string => new TextDecoder(encoding).decode(buffer);

export const generatedNames = (count: number): string[] => Array.from({ length: count }, (_, i) => `column${i + 1}`);

/** Looks at the start of a file: what format, delimiter, header and encoding it seems to have, and its first rows. */
export async function sniff(file: string, rowCount = 20, override: Partial<SourceOptions> = {}): Promise<Sniffed> {
  const size = (await fs.stat(file)).size;
  const head = await readHead(file, 256 * 1024);
  const guessed = formatOf(file);
  const format: ImportFormat = override.format ?? (guessed === undefined || guessed === 'sql' ? 'csv' : guessed);
  const encoding = override.encoding ?? detectEncoding(head);
  const text = decode(head, encoding);
  const base: SourceOptions = { format, delimiter: override.delimiter ?? (/\.tsv$/i.test(file) ? '\t' : detectDelimiter(text)), header: true, nullText: override.nullText ?? '', encoding };
  if (format === 'csv') {
    // the last line of a cut sample may be half a row: it is left out unless it is all there is
    const all = parseCsv(text, { delimiter: base.delimiter, nullText: base.nullText });
    const complete = head.length < size && all.length > 1 ? all.slice(0, -1) : all;
    const header = override.header ?? looksLikeHeader(complete);
    const columns = header ? (complete[0] ?? []).map((v, i) => (v ?? '').trim() || `column${i + 1}`) : generatedNames(Math.max(0, ...complete.slice(0, 50).map((r) => r.length)));
    return { options: { ...base, header }, columns, rows: complete.slice(header ? 1 : 0, (header ? 1 : 0) + rowCount), size };
  }
  const opened = await openRows(file, { ...base, header: true });
  const rows: CsvRow[] = [];
  try {
    for await (const row of opened.rows) {
      rows.push(row);
      if (rows.length >= rowCount) break;
    }
  } finally {
    opened.close();
  }
  return { options: base, columns: opened.columns, rows, size };
}

export interface OpenedRows {
  columns: string[];
  rows: AsyncGenerator<CsvRow>;
  /** Bytes of the file read so far, and its size: for a progress bar. */
  bytesRead(): number;
  size: number;
  close(): void;
}

const jsonCell = (value: unknown): string | null => (value === null || value === undefined ? null : typeof value === 'string' ? value : typeof value === 'object' ? JSON.stringify(value) : String(value));

function objectColumns(objects: Iterable<unknown>, limit = Infinity): string[] {
  const names = new Set<string>();
  let n = 0;
  for (const o of objects) {
    if (n++ >= limit) break;
    if (typeof o === 'object' && o !== null && !Array.isArray(o)) for (const k of Object.keys(o)) names.add(k);
  }
  return [...names];
}

/** Opens a file for reading its rows (without the header row, when the options say it has one). */
export async function openRows(file: string, options: SourceOptions): Promise<OpenedRows> {
  const size = (await fs.stat(file)).size;
  let read = 0;
  let stream: ReturnType<typeof createReadStream> | undefined;

  if (options.format === 'json') {
    if (size > MAX_JSON_BYTES) throw new Error(tr('A JSON file of {0} MB is too big to read whole (the limit is {1} MB). Write it as JSON Lines (one object a line) and it is read in a stream.', (size / 1_048_576).toFixed(0), MAX_JSON_BYTES / 1_048_576));
    const text = decode(await fs.readFile(file), options.encoding).replace(/^﻿/, '');
    read = size;
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch (err) {
      throw new Error(tr('The file is not valid JSON: {0}', err instanceof Error ? err.message : String(err)));
    }
    const objects = Array.isArray(parsed) ? parsed : [parsed];
    const columns = objectColumns(objects);
    if (columns.length === 0) throw new Error(tr('The JSON has no objects to read: expected an array of objects like [{"a": 1}, {"a": 2}].'));
    async function* rows(): AsyncGenerator<CsvRow> {
      for (const o of objects) yield columns.map((k) => (typeof o === 'object' && o !== null ? jsonCell((o as Record<string, unknown>)[k]) : null));
    }
    return { columns, rows: rows(), bytesRead: () => read, size, close: () => undefined };
  }

  const decoder = new TextDecoder(options.encoding);
  stream = createReadStream(file, { highWaterMark: 1 << 20 });
  const chunks = (async function* (): AsyncGenerator<string> {
    for await (const chunk of stream as AsyncIterable<Buffer>) {
      read += chunk.length;
      yield decoder.decode(chunk, { stream: true });
    }
    const rest = decoder.decode();
    if (rest) yield rest;
  })();
  const close = (): void => void stream?.destroy();

  if (options.format === 'jsonl') {
    const lines = (async function* (): AsyncGenerator<unknown> {
      let tail = '';
      let first = true;
      let n = 0;
      const one = (line: string): unknown | undefined => {
        n++;
        const t = line.trim();
        if (t === '') return undefined;
        try {
          return JSON.parse(t);
        } catch (err) {
          throw new Error(tr('Line {0} is not valid JSON: {1}', n, err instanceof Error ? err.message : String(err)));
        }
      };
      for await (const chunk of chunks) {
        const text = tail + (first ? chunk.replace(/^﻿/, '') : chunk);
        first = false;
        const parts = text.split(/\r?\n/);
        tail = parts.pop() ?? '';
        for (const line of parts) {
          const v = one(line);
          if (v !== undefined) yield v;
        }
      }
      const v = one(tail);
      if (v !== undefined) yield v;
    })();
    // the columns come from the first rows; what a later row has beyond them is not read
    const buffered: unknown[] = [];
    for await (const o of lines) {
      buffered.push(o);
      if (buffered.length >= 1000) break;
    }
    const columns = objectColumns(buffered);
    if (columns.length === 0) {
      close();
      throw new Error(tr('The file has no JSON objects: expected one object a line, like {"a": 1}.'));
    }
    const toRow = (o: unknown): CsvRow => columns.map((k) => (typeof o === 'object' && o !== null ? jsonCell((o as Record<string, unknown>)[k]) : null));
    async function* rows(): AsyncGenerator<CsvRow> {
      for (const o of buffered) yield toRow(o);
      for await (const o of lines) yield toRow(o);
    }
    return { columns, rows: rows(), bytesRead: () => read, size, close };
  }

  // CSV
  const parser = new CsvParser({ delimiter: options.delimiter, nullText: options.nullText });
  let header: CsvRow | undefined;
  const pending: CsvRow[] = [];
  const pump = async (): Promise<boolean> => {
    const next = await chunks.next();
    if (next.done) {
      pending.push(...parser.end());
      return false;
    }
    pending.push(...parser.push(next.value));
    return true;
  };
  if (options.header) {
    while (pending.length === 0 && (await pump()));
    header = pending.shift();
  }
  // without a header the width of the first rows names the columns
  while (!options.header && pending.length < 50 && (await pump()));
  const columns = options.header ? (header ?? []).map((v, i) => (v ?? '').trim() || `column${i + 1}`) : generatedNames(Math.max(0, ...pending.map((r) => r.length)));
  async function* rows(): AsyncGenerator<CsvRow> {
    for (;;) {
      // a whole chunk's rows at once: shifting one at a time from a long array is quadratic
      for (const row of pending.splice(0)) yield row;
      if (!(await pump())) break;
    }
    for (const row of pending.splice(0)) yield row;
  }
  return { columns, rows: rows(), bytesRead: () => read, size, close };
}
