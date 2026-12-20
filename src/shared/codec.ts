import { tr } from '../shared/translate.ts';
// RowBlock v1: little-endian flat layout, row-major cells, shared by the data worker and the webview.
//   u32 magic | u32 rows | u32 cols | u32 payloadBytes
//   u32 offsets[rows * cols + 1]            byte offsets into the payload
//   u8  nulls[ceil(rows * cols / 8)]        padded to 4 bytes, bit set = NULL
//   u8  payload[payloadBytes]               UTF-8, cells back to back
export type Cell = string | null;

export const MAGIC = 0x31584244; // "DBX1"
export const HEADER_BYTES = 16;

function utf8Length(s: string): number {
  let n = s.length;
  for (let i = 0, len = s.length; i < len; i++) {
    const c = s.charCodeAt(i);
    if (c < 0x80) continue;
    if (c < 0x800) n += 1;
    else {
      n += 2;
      if ((c & 0xfc00) === 0xd800 && i + 1 < len && (s.charCodeAt(i + 1) & 0xfc00) === 0xdc00) i++;
    }
  }
  return n;
}

function writeUtf8(s: string, out: Uint8Array, pos: number): number {
  for (let i = 0, len = s.length; i < len; i++) {
    let c = s.charCodeAt(i);
    if (c < 0x80) {
      out[pos++] = c;
    } else if (c < 0x800) {
      out[pos++] = 0xc0 | (c >> 6);
      out[pos++] = 0x80 | (c & 0x3f);
    } else if ((c & 0xfc00) === 0xd800 && i + 1 < len && (s.charCodeAt(i + 1) & 0xfc00) === 0xdc00) {
      c = 0x10000 + ((c & 0x3ff) << 10) + (s.charCodeAt(++i) & 0x3ff);
      out[pos++] = 0xf0 | (c >> 18);
      out[pos++] = 0x80 | ((c >> 12) & 0x3f);
      out[pos++] = 0x80 | ((c >> 6) & 0x3f);
      out[pos++] = 0x80 | (c & 0x3f);
    } else {
      if ((c & 0xf800) === 0xd800) c = 0xfffd; // lone surrogate
      out[pos++] = 0xe0 | (c >> 12);
      out[pos++] = 0x80 | ((c >> 6) & 0x3f);
      out[pos++] = 0x80 | (c & 0x3f);
    }
  }
  return pos;
}

export function encodeRows(rows: readonly (readonly (Cell | undefined)[])[], cols: number): ArrayBuffer {
  const count = rows.length * cols;
  const nullBytes = (Math.ceil(count / 8) + 3) & ~3;
  let total = 0;
  for (const row of rows) {
    for (let c = 0; c < cols; c++) {
      const v = row[c];
      if (v != null) total += utf8Length(v);
    }
  }
  const nullsStart = HEADER_BYTES + (count + 1) * 4;
  const buffer = new ArrayBuffer(nullsStart + nullBytes + total);
  const header = new Uint32Array(buffer, 0, 4);
  header[0] = MAGIC;
  header[1] = rows.length;
  header[2] = cols;
  header[3] = total;
  const offsets = new Uint32Array(buffer, HEADER_BYTES, count + 1);
  const nulls = new Uint8Array(buffer, nullsStart, nullBytes);
  const payload = new Uint8Array(buffer, nullsStart + nullBytes, total);
  let pos = 0;
  let i = 0;
  for (const row of rows) {
    for (let c = 0; c < cols; c++, i++) {
      offsets[i] = pos;
      const v = row[c];
      if (v == null) nulls[i >> 3] |= 1 << (i & 7);
      else pos = writeUtf8(v, payload, pos);
    }
  }
  offsets[count] = pos;
  return buffer;
}

const decoder = new TextDecoder();

export class RowBlock {
  readonly rows: number;
  readonly cols: number;
  readonly byteLength: number;
  private readonly offsets: Uint32Array;
  private readonly nulls: Uint8Array;
  private readonly payload: Uint8Array;

  constructor(buffer: ArrayBuffer) {
    const header = new Uint32Array(buffer, 0, 4);
    if (header[0] !== MAGIC) throw new Error(tr('Not a RowBlock buffer'));
    this.rows = header[1];
    this.cols = header[2];
    this.byteLength = buffer.byteLength;
    const count = this.rows * this.cols;
    const nullsStart = HEADER_BYTES + (count + 1) * 4;
    const nullBytes = (Math.ceil(count / 8) + 3) & ~3;
    this.offsets = new Uint32Array(buffer, HEADER_BYTES, count + 1);
    this.nulls = new Uint8Array(buffer, nullsStart, nullBytes);
    this.payload = new Uint8Array(buffer, nullsStart + nullBytes, header[3]);
  }

  get(row: number, col: number): Cell {
    const i = row * this.cols + col;
    if (this.nulls[i >> 3] & (1 << (i & 7))) return null;
    return decoder.decode(this.payload.subarray(this.offsets[i], this.offsets[i + 1]));
  }
}
