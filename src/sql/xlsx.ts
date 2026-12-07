// A minimal .xlsx writer: one sheet, a bold frozen header row with a filter, numbers as numbers and everything else as text. A .xlsx is a ZIP
// of a few XML files; the sheet is written as the rows come (compressed on the fly, with the sizes after the data), so a result of a million
// rows takes the memory of a batch. Only node:zlib is used. Pure apart from the Writable it is given.
import { createDeflateRaw } from 'node:zlib';
import type { Writable } from 'node:stream';
import { once } from 'node:events';
import type { Cell } from '../shared/codec.ts';
import type { TypeKind } from '../worker/protocol.ts';

/** Excel's limits: rows in a sheet (the header counts) and characters in a cell. */
export const XLSX_MAX_ROWS = 1_048_576;
export const XLSX_MAX_CELL = 32_767;

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(crc: number, data: Uint8Array): number {
  let c = ~crc >>> 0;
  for (let i = 0; i < data.length; i++) c = CRC_TABLE[(c ^ data[i]) & 0xff] ^ (c >>> 8);
  return ~c >>> 0;
}

/** Column letters: 0 is A, 25 is Z, 26 is AA. */
export function columnLetters(index: number): string {
  let n = index;
  let out = '';
  do {
    out = String.fromCharCode(65 + (n % 26)) + out;
    n = Math.floor(n / 26) - 1;
  } while (n >= 0);
  return out;
}

// Characters XML 1.0 cannot carry (control characters, the two non-characters) are dropped; the rest of the text is escaped.
// eslint-disable-next-line no-control-regex
const ILLEGAL = /[\u0000-\u0008\u000B\u000C\u000E-\u001F￾￿]/g;
export const xmlText = (text: string): string => text.replace(ILLEGAL, '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

const NUMBER = /^-?(0|[1-9]\d*)(\.\d+)?([eE][+-]?\d+)?$/;

/** A value Excel can hold as a number without changing it: up to 15 significant digits (it keeps no more), and not a code with leading zeros. */
export function isExcelNumber(text: string): boolean {
  const t = text.trim();
  if (!NUMBER.test(t)) return false;
  const digits = t.replace(/^-/, '').replace(/[eE].*$/, '').replace('.', '').replace(/^0+(?=\d)/, '');
  return digits.length <= 15;
}

export interface XlsxColumn {
  name: string;
  kind: TypeKind;
}

const DOCUMENT = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n';
const NS = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';

export class XlsxWriter {
  private readonly out: Writable;
  private readonly columns: XlsxColumn[];
  private readonly sheetName: string;
  private offset = 0;
  private readonly central: { name: Buffer; crc: number; csize: number; usize: number; offset: number }[] = [];
  private rows = 0;
  private entry: { deflate: ReturnType<typeof createDeflateRaw>; crc: number; usize: number; csize: number; name: Buffer; offset: number; finished: Promise<void> } | undefined;
  private pending = '';

  constructor(out: Writable, columns: XlsxColumn[], sheetName = 'Results') {
    this.out = out;
    this.columns = columns;
    this.sheetName = xmlText(sheetName.replace(/[\\/?*[\]:]/g, ' ').slice(0, 31)) || 'Results';
  }

  /** Data rows written so far (the header is not counted). */
  get written(): number {
    return Math.max(0, this.rows - 1);
  }

  /** True while another row fits on the sheet. */
  get hasRoom(): boolean {
    return this.rows < XLSX_MAX_ROWS;
  }

  async begin(): Promise<void> {
    await this.small('[Content_Types].xml', `${DOCUMENT}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/></Types>`);
    await this.small('_rels/.rels', `${DOCUMENT}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>`);
    await this.small('xl/workbook.xml', `${DOCUMENT}<workbook xmlns="${NS}" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="${this.sheetName}" sheetId="1" r:id="rId1"/></sheets></workbook>`);
    await this.small('xl/_rels/workbook.xml.rels', `${DOCUMENT}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>`);
    await this.small('xl/styles.xml', `${DOCUMENT}<styleSheet xmlns="${NS}"><fonts count="2"><font><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="11"/><name val="Calibri"/></font></fonts><fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills><borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders><cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs><cellXfs count="2"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/><xf numFmtId="0" fontId="1" fillId="0" borderId="0" xfId="0" applyFont="1"/></cellXfs></styleSheet>`);
    await this.open('xl/worksheets/sheet1.xml');
    this.pending = `${DOCUMENT}<worksheet xmlns="${NS}"><sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews><sheetFormatPr defaultRowHeight="15"/><sheetData>`;
    this.pending += this.rowXml(this.columns.map((c) => c.name), true);
    this.rows = 1;
  }

  /** Adds a row; false when the sheet is full (Excel's limit), and the row is not written. */
  async row(cells: readonly Cell[]): Promise<boolean> {
    if (!this.hasRoom) return false;
    this.rows++;
    this.pending += this.rowXml(cells, false);
    if (this.pending.length >= 1 << 16) await this.flush();
    return true;
  }

  async finish(): Promise<void> {
    const last = `${columnLetters(Math.max(0, this.columns.length - 1))}${this.rows}`;
    this.pending += `</sheetData><autoFilter ref="A1:${last}"/></worksheet>`;
    await this.flush();
    await this.close();
    const start = this.offset;
    for (const e of this.central) {
      const header = Buffer.alloc(46);
      header.writeUInt32LE(0x02014b50, 0);
      header.writeUInt16LE(20, 4);
      header.writeUInt16LE(20, 6);
      header.writeUInt16LE(0x0808, 8);
      header.writeUInt16LE(8, 10);
      header.writeUInt16LE(0, 12);
      header.writeUInt16LE(0x21, 14); // 1980-01-01
      header.writeUInt32LE(e.crc, 16);
      header.writeUInt32LE(e.csize, 20);
      header.writeUInt32LE(e.usize, 24);
      header.writeUInt16LE(e.name.length, 28);
      header.writeUInt32LE(e.offset, 42);
      await this.write(Buffer.concat([header, e.name]));
    }
    const size = this.offset - start;
    const end = Buffer.alloc(22);
    end.writeUInt32LE(0x06054b50, 0);
    end.writeUInt16LE(this.central.length, 8);
    end.writeUInt16LE(this.central.length, 10);
    end.writeUInt32LE(size, 12);
    end.writeUInt32LE(start, 16);
    await this.write(end);
  }

  private rowXml(cells: readonly Cell[], header: boolean): string {
    let xml = `<row r="${this.rows + (header ? 1 : 0)}">`;
    const r = this.rows + (header ? 1 : 0);
    for (let c = 0; c < this.columns.length; c++) {
      const value = cells[c];
      if (value === null || value === undefined) continue;
      const ref = `${columnLetters(c)}${r}`;
      const kind = this.columns[c].kind;
      if (!header && kind === 'number' && isExcelNumber(value)) xml += `<c r="${ref}"><v>${value.trim()}</v></c>`;
      else if (!header && kind === 'boolean' && /^(t|f|1|0|true|false)$/i.test(value)) xml += `<c r="${ref}" t="b"><v>${/^(t|1|true)$/i.test(value) ? 1 : 0}</v></c>`;
      else {
        const text = value.length > XLSX_MAX_CELL ? value.slice(0, XLSX_MAX_CELL) : value;
        xml += `<c r="${ref}" t="inlineStr"${header ? ' s="1"' : ''}><is><t xml:space="preserve">${xmlText(text)}</t></is></c>`;
      }
    }
    return `${xml}</row>`;
  }

  // ---- the ZIP ----

  private async write(buffer: Buffer): Promise<void> {
    this.offset += buffer.length;
    if (!this.out.write(buffer)) await once(this.out, 'drain');
  }

  private async small(name: string, text: string): Promise<void> {
    await this.open(name);
    this.pending = text;
    await this.flush();
    await this.close();
  }

  private async open(name: string): Promise<void> {
    const nameBytes = Buffer.from(name, 'utf8');
    const header = Buffer.alloc(30);
    header.writeUInt32LE(0x04034b50, 0);
    header.writeUInt16LE(20, 4);
    header.writeUInt16LE(0x0808, 6); // sizes follow the data; names are UTF-8
    header.writeUInt16LE(8, 8);
    header.writeUInt16LE(0x21, 12);
    header.writeUInt16LE(nameBytes.length, 26);
    const offset = this.offset;
    await this.write(Buffer.concat([header, nameBytes]));
    const deflate = createDeflateRaw({ level: 6 });
    const entry = { deflate, crc: 0, usize: 0, csize: 0, name: nameBytes, offset, finished: Promise.resolve() };
    deflate.on('data', (chunk: Buffer) => {
      entry.csize += chunk.length;
      this.offset += chunk.length;
      this.out.write(chunk);
    });
    entry.finished = once(deflate, 'end').then(() => undefined);
    this.entry = entry;
  }

  private async flush(): Promise<void> {
    const entry = this.entry;
    if (!entry || this.pending === '') return;
    const data = Buffer.from(this.pending, 'utf8');
    this.pending = '';
    entry.crc = crc32(entry.crc, data);
    entry.usize += data.length;
    if (!entry.deflate.write(data)) await once(entry.deflate, 'drain');
  }

  private async close(): Promise<void> {
    const entry = this.entry;
    if (!entry) return;
    this.entry = undefined;
    entry.deflate.end();
    await entry.finished;
    const descriptor = Buffer.alloc(16);
    descriptor.writeUInt32LE(0x08074b50, 0);
    descriptor.writeUInt32LE(entry.crc, 4);
    descriptor.writeUInt32LE(entry.csize, 8);
    descriptor.writeUInt32LE(entry.usize, 12);
    await this.write(descriptor);
    this.central.push({ name: entry.name, crc: entry.crc, csize: entry.csize, usize: entry.usize, offset: entry.offset });
  }
}
