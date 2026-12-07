// Reading CSV (RFC 4180 and what Excel and the databases really write): quotes with doubled quotes inside, the delimiter and line breaks inside quotes,
// CRLF, LF or a lone CR, a byte order mark. It works on text as it arrives in chunks, so a file is never held whole. A field that is empty and not
// quoted is NULL (when NULL is written as nothing, which is what most exports do), and `""` is the empty text. Pure.

export interface CsvReadOptions {
  delimiter: string;
  /** The text of an unquoted field that means NULL (empty by default). */
  nullText: string;
}

export type CsvRow = (string | null)[];

export class CsvParser {
  private readonly delimiter: string;
  private readonly nullText: string;
  private field = '';
  private row: CsvRow = [];
  private quoted = false;
  /** Inside quotes. */
  private inQuotes = false;
  /** A quote closed the field and the field has not ended yet (text after it is kept as it comes). */
  private afterQuote = false;
  /** The last character was a CR: a LF right after it belongs to the same line break. */
  private cr = false;
  private started = false;
  private fieldStarted = false;

  constructor(options: CsvReadOptions) {
    this.delimiter = options.delimiter;
    this.nullText = options.nullText;
  }

  /** Feeds text; returns the rows it completed. */
  push(chunk: string): CsvRow[] {
    const rows: CsvRow[] = [];
    let text = chunk;
    if (!this.started) {
      this.started = true;
      if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
    }
    for (let i = 0; i < text.length; i++) {
      const c = text[i];
      if (this.inQuotes) {
        if (c === '"') {
          if (text[i + 1] === '"') {
            this.field += '"';
            i++;
          } else if (i + 1 === text.length) {
            // a quote at the end of a chunk: the next chunk says whether it was doubled
            this.pendingQuote = true;
            this.inQuotes = false;
            this.afterQuote = true;
          } else {
            this.inQuotes = false;
            this.afterQuote = true;
          }
        } else this.field += c;
        continue;
      }
      if (this.pendingQuote) {
        this.pendingQuote = false;
        if (c === '"') {
          // it was a doubled quote after all
          this.field += '"';
          this.inQuotes = true;
          this.afterQuote = false;
          continue;
        }
      }
      if (this.cr) {
        this.cr = false;
        if (c === '\n') continue;
      }
      if (c === '"' && !this.afterQuote && this.field === '' && !this.fieldStarted) {
        this.inQuotes = true;
        this.quoted = true;
        this.fieldStarted = true;
      } else if (c === this.delimiter) this.endField();
      else if (c === '\n' || c === '\r') {
        this.cr = c === '\r';
        // a line with nothing on it (no field, nothing quoted) is not a row
        const blank = this.row.length === 0 && !this.quoted && this.field === '';
        this.endField();
        if (blank) this.row = [];
        else this.endRow(rows);
      } else {
        this.field += c;
        this.fieldStarted = true;
      }
    }
    return rows;
  }

  private pendingQuote = false;

  /** The end of the text: the row that was being read, if any. */
  end(): CsvRow[] {
    const rows: CsvRow[] = [];
    this.pendingQuote = false;
    if (this.fieldStarted || this.field !== '' || this.row.length > 0 || this.quoted) {
      this.endField();
      this.endRow(rows);
    }
    return rows;
  }

  private endField(): void {
    const value = !this.quoted && this.field === this.nullText ? null : this.field;
    this.row.push(value);
    this.field = '';
    this.quoted = false;
    this.afterQuote = false;
    this.fieldStarted = false;
  }

  private endRow(rows: CsvRow[]): void {
    const row = this.row;
    this.row = [];
    rows.push(row);
  }
}

/** Reads a whole text (for the sample of a file, and for tests). */
export function parseCsv(text: string, options: CsvReadOptions): CsvRow[] {
  const parser = new CsvParser(options);
  return [...parser.push(text), ...parser.end()];
}

const CANDIDATES = [',', ';', '\t', '|'];

/** The delimiter a text uses: the one that splits the first lines into the same number of fields, more than one. */
export function detectDelimiter(sample: string): string {
  const lines = sample.replace(/^﻿/, '').split(/\r\n|\n|\r/).filter((l) => l.trim() !== '').slice(0, 20);
  let best = ',';
  let bestScore = 0;
  for (const delimiter of CANDIDATES) {
    const counts = lines.map((l) => parseCsv(l, { delimiter, nullText: '' })[0]?.length ?? 1);
    if (counts.length === 0) continue;
    const first = counts[0];
    if (first < 2) continue;
    const agree = counts.filter((n) => n === first).length / counts.length;
    const score = agree * 1000 + first;
    if (agree >= 0.8 && score > bestScore) {
      best = delimiter;
      bestScore = score;
    }
  }
  return best;
}

const NUMBERISH = /^[+-]?(\d+([.,]\d*)?|[.,]\d+)([eE][+-]?\d+)?$/;
const DATEISH = /^\d{1,4}[-/.]\d{1,2}[-/.]\d{1,4}([ T]\d{1,2}:\d{2}.*)?$/;

/** Whether the first row names the columns: no field in it looks like a value (a number, a date), none is empty, and the names are different. */
export function looksLikeHeader(rows: readonly CsvRow[]): boolean {
  const first = rows[0];
  if (!first || first.length === 0) return false;
  if (first.some((v) => v === null || v.trim() === '' || NUMBERISH.test(v.trim()) || DATEISH.test(v.trim()))) return false;
  return new Set(first.map((v) => (v ?? '').trim().toLowerCase())).size === first.length;
}
