// Cost of moving row windows between threads: JSON vs structured clone vs the binary RowBlock.
import { Worker } from 'node:worker_threads';
import { encodeRows, RowBlock } from '../src/shared/codec.ts';
import { COLUMN_COUNT, makeRows } from './data.ts';
import { measure, ms, writeResult, type Stats } from './util.ts';

const ECHO = `
const { parentPort } = require('node:worker_threads');
parentPort.on('message', (m) => parentPort.postMessage(m, m instanceof ArrayBuffer ? [m] : []));
`;

const worker = new Worker(ECHO, { eval: true });
const roundTrip = (message: unknown, transfer: ArrayBuffer[] = []) =>
  new Promise<void>((resolve) => {
    worker.once('message', () => resolve());
    worker.postMessage(message, transfer);
  });

// Same layout as src/shared/codec.ts but writing through Node's native Buffer UTF-8 routines.
function encodeRowsNative(rows: (string | null)[][], cols: number): ArrayBuffer {
  const count = rows.length * cols;
  const nullBytes = (Math.ceil(count / 8) + 3) & ~3;
  let total = 0;
  for (const row of rows) for (let c = 0; c < cols; c++) if (row[c] != null) total += Buffer.byteLength(row[c]!);
  const nullsStart = 16 + (count + 1) * 4;
  const buffer = new ArrayBuffer(nullsStart + nullBytes + total);
  const offsets = new Uint32Array(buffer, 16, count + 1);
  const nulls = new Uint8Array(buffer, nullsStart, nullBytes);
  const payload = Buffer.from(buffer, nullsStart + nullBytes, total);
  let pos = 0;
  let i = 0;
  for (const row of rows) {
    for (let c = 0; c < cols; c++, i++) {
      offsets[i] = pos;
      const v = row[c];
      if (v == null) nulls[i >> 3] |= 1 << (i & 7);
      else pos += payload.write(v, pos);
    }
  }
  offsets[count] = pos;
  return buffer;
}

const textDecoder = new TextDecoder();

const sizes = [
  { label: 'window 200 rows', rows: 200 },
  { label: 'window 1k rows', rows: 1_000 },
  { label: 'batch 50k rows', rows: 50_000 },
];

const results: Record<string, Record<string, Stats | number>> = {};

for (const { label, rows: count } of sizes) {
  const rows = makeRows(count);
  const json = JSON.stringify(rows);
  const block = encodeRows(rows, COLUMN_COUNT);
  const jsonBuffer = Buffer.from(json);
  const visibleRows = Math.min(40, count);
  const runs = count >= 50_000 ? 8 : 25;

  const decode = (rowsToRead: number) => () => {
    const b = new RowBlock(block);
    let n = 0;
    for (let r = 0; r < rowsToRead; r++) for (let c = 0; c < COLUMN_COUNT; c++) n += b.get(r, c)?.length ?? 0;
    return n;
  };

  results[label] = {
    jsonBytes: Buffer.byteLength(json),
    blockBytes: block.byteLength,
    'json stringify': await measure(() => JSON.stringify(rows), { runs }),
    'json parse': await measure(() => JSON.parse(json), { runs }),
    'json->utf8 buffer encode': await measure(() => Buffer.from(JSON.stringify(rows)), { runs }),
    'utf8 buffer->json decode': await measure(() => JSON.parse(textDecoder.decode(jsonBuffer)), { runs }),
    'block encode (js loop)': await measure(() => encodeRows(rows, COLUMN_COUNT), { runs }),
    'block encode (Buffer.write)': await measure(() => encodeRowsNative(rows, COLUMN_COUNT), { runs }),
    'block decode visible (40 rows)': await measure(decode(visibleRows), { runs }),
    'block decode all': await measure(decode(count), { runs }),
    'structuredClone rows': await measure(() => structuredClone(rows), { runs }),
    'worker rtt json string': await measure(() => roundTrip(json), { runs }),
    'worker rtt rows (clone)': await measure(() => roundTrip(rows), { runs }),
    'worker rtt block (copy)': await measure(() => roundTrip(block.slice(0)), { runs }),
    'worker rtt json utf8 (transfer)': await (async () => {
      const spare = Array.from({ length: runs + 3 }, () => jsonBuffer.buffer.slice(jsonBuffer.byteOffset, jsonBuffer.byteOffset + jsonBuffer.byteLength) as ArrayBuffer);
      return measure(() => {
        const b = spare.pop()!;
        return roundTrip(b, [b]);
      }, { runs });
    })(),
    'worker rtt block (transfer)': await (async () => {
      const spare = Array.from({ length: runs + 3 }, () => block.slice(0));
      return measure(() => {
        const b = spare.pop()!;
        return roundTrip(b, [b]);
      }, { runs });
    })(),
  };
}

await worker.terminate();

for (const [label, r] of Object.entries(results)) {
  console.log(`\n${label}  (json ${(r.jsonBytes as number / 1024).toFixed(0)} KB, block ${(r.blockBytes as number / 1024).toFixed(0)} KB)`);
  for (const [name, v] of Object.entries(r)) {
    if (typeof v === 'number') continue;
    console.log(`  ${name.padEnd(34)} median ${ms(v.median).padStart(7)} ms   p95 ${ms(v.p95).padStart(7)} ms`);
  }
}
console.log(`\nwritten ${writeResult('transport', { node: process.version, results })}`);
