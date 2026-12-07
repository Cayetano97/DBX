import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { Cell } from '../src/shared/codec.ts';
import { checkCsvOptions, csvField, csvLine, DEFAULT_CSV, writeCsv, type RowSource } from '../src/worker/csv.ts';
import type { CsvOptions, TypeKind } from '../src/worker/protocol.ts';

const opts = (over: Partial<CsvOptions> = {}): CsvOptions => ({ ...DEFAULT_CSV, ...over });

test('a field is quoted when it has to be', () => {
  const o = opts();
  assert.equal(csvField('plain', o), 'plain');
  assert.equal(csvField('a,b', o), '"a,b"');
  assert.equal(csvField('say "hi"', o), '"say ""hi"""');
  assert.equal(csvField('two\nlines', o), '"two\nlines"');
  assert.equal(csvField('cr\rhere', o), '"cr\rhere"');
  assert.equal(csvField(' spaces ', o), ' spaces ');
  assert.equal(csvField('tab\there', o), 'tab\there', 'a tab is not special when the delimiter is a comma');
  assert.equal(csvField('tab\there', opts({ delimiter: '\t' })), '"tab\there"');
  assert.equal(csvField('a;b', opts({ delimiter: ';' })), '"a;b"');
  assert.equal(csvField('a,b', opts({ delimiter: ';' })), 'a,b');
});

test('NULL and the empty string stay apart', () => {
  // NULL written as nothing: the empty string is the one that is quoted (as in PostgreSQL's COPY ... CSV)
  assert.equal(csvField(null, opts()), '');
  assert.equal(csvField('', opts()), '""');
  // NULL written as a word: that word, as text, is quoted
  const word = opts({ nullText: 'NULL' });
  assert.equal(csvField(null, word), 'NULL');
  assert.equal(csvField('NULL', word), '"NULL"');
  assert.equal(csvField('null', word), 'null');
  assert.equal(csvField('', word), '""');
  assert.equal(csvLine(['a', null, '', 'NULL'], word), 'a,NULL,"","NULL"\r\n');
});

test('a line ends the way it was asked to', () => {
  assert.equal(csvLine(['a', 'b'], opts()), 'a,b\r\n');
  assert.equal(csvLine(['a', 'b'], opts({ newline: '\n' })), 'a,b\n');
  assert.equal(csvLine(['x'], opts({ delimiter: '|' })), 'x\r\n');
  assert.equal(csvLine(['a', 'b', 'c'], opts({ delimiter: '|' })), 'a|b|c\r\n');
});

test('options that cannot be written are refused', () => {
  assert.equal(checkCsvOptions(opts()), undefined);
  assert.equal(checkCsvOptions(opts({ delimiter: '\t' })), undefined);
  assert.match(checkCsvOptions(opts({ delimiter: ',,' })) ?? '', /one character/);
  assert.match(checkCsvOptions(opts({ delimiter: '' })) ?? '', /one character/);
  assert.match(checkCsvOptions(opts({ delimiter: '"' })) ?? '', /quote or a line break/);
  assert.match(checkCsvOptions(opts({ delimiter: '\n' })) ?? '', /quote or a line break/);
  assert.match(checkCsvOptions(opts({ nullText: 'a,b' })) ?? '', /NULL/);
  assert.match(checkCsvOptions(opts({ nullText: 'a"b' })) ?? '', /NULL/);
});

// ---- files ----

const folder = mkdtempSync(join(tmpdir(), 'dbx-csv-'));
let counter = 0;
const target = (): string => join(folder, `out-${++counter}.csv`);
const never = new AbortController().signal;

function source(batches: Cell[][][], hooks: { after?: (n: number) => void; closed?: () => void; fail?: Error } = {}): RowSource {
  return {
    async *batches() {
      for (let i = 0; i < batches.length; i++) {
        yield batches[i].map((row) => [...row]);
        hooks.after?.(i);
        if (hooks.fail && i === 0) throw hooks.fail;
      }
    },
    async close() {
      hooks.closed?.();
    },
  };
}

const read = (path: string): string => readFileSync(path, 'utf8');
const job = (path: string, over: Partial<CsvOptions> = {}, columns = ['id', 'name']) => ({ path, columns, options: opts(over) });

test('a file with a header, the rows of every batch, and nothing left over', async () => {
  const path = target();
  const progress: [number, number][] = [];
  let closed = 0;
  const result = await writeCsv(job(path), ['number', 'text'], source([[['1', 'one'], ['2', null]], [['3', 'a,b'], ['4', '']]], { closed: () => closed++ }), (rows, bytes) => progress.push([rows, bytes]), never);
  assert.equal(read(path), 'id,name\r\n1,one\r\n2,\r\n3,"a,b"\r\n4,""\r\n');
  assert.deepEqual({ rows: result.rows, cancelled: result.cancelled, bytes: result.bytes }, { rows: 4, cancelled: false, bytes: Buffer.byteLength(read(path)) });
  assert.equal(closed, 1);
  assert.deepEqual(progress.at(-1), [4, result.bytes], 'the last progress is the end');
  assert.deepEqual(readdirSync(folder).filter((f) => f.endsWith('.dbx-part')), []);
});

test('no header, a byte order mark, LF line ends and a delimiter of its own', async () => {
  const path = target();
  await writeCsv(job(path, { header: false, bom: true, newline: '\n', delimiter: ';' }), ['number', 'text'], source([[['1', 'a;b'], ['2', 'ñandú ✓']]]), () => {}, never);
  const bytes = readFileSync(path);
  assert.deepEqual([...bytes.subarray(0, 3)], [0xef, 0xbb, 0xbf], 'EF BB BF');
  assert.equal(bytes.subarray(3).toString('utf8'), '1;"a;b"\n2;ñandú ✓\n');
});

test('booleans are written alike whatever the engine called them', async () => {
  const path = target();
  await writeCsv(job(path, {}, ['a', 'b', 'c']), ['boolean', 'boolean', 'text'], source([[['t', 'f', 't'], ['1', '0', 'false'], ['true', 'FALSE', null], [null, null, 'x']]]), () => {}, never);
  assert.equal(read(path), 'a,b,c\r\ntrue,false,t\r\ntrue,false,false\r\ntrue,false,\r\n,,x\r\n');
});

test('the header names are quoted like any field', async () => {
  const path = target();
  await writeCsv(job(path, {}, ['we,ird', 'q"uote']), ['text', 'text'], source([[['1', '2']]]), () => {}, never);
  assert.equal(read(path), '"we,ird","q""uote"\r\n1,2\r\n');
});

test('a stopped export leaves nothing, and the file that was there stays', async () => {
  const path = target();
  writeFileSync(path, 'the old file');
  const controller = new AbortController();
  const rows = Array.from({ length: 1000 }, (_, i) => [String(i), 'x']);
  const result = await writeCsv(job(path), ['number', 'text'], source([rows, rows, rows], { after: (n) => n === 0 && controller.abort() }), () => {}, controller.signal);
  assert.equal(result.cancelled, true);
  assert.equal(read(path), 'the old file');
  assert.deepEqual(readdirSync(folder).filter((f) => f.endsWith('.dbx-part')), []);
  const fresh = target();
  const again = new AbortController();
  again.abort();
  assert.equal((await writeCsv(job(fresh), ['number', 'text'], source([rows]), () => {}, again.signal)).cancelled, true);
  assert.equal(existsSync(fresh), false);
});

test('a failure while reading ends the export, closes the source and leaves nothing', async () => {
  const path = target();
  let closed = 0;
  await assert.rejects(() => writeCsv(job(path), ['number', 'text'], source([[['1', 'a']], [['2', 'b']]], { fail: new Error('the server went away'), closed: () => closed++ }), () => {}, never), /the server went away/);
  assert.equal(closed, 1);
  assert.equal(existsSync(path), false);
  assert.deepEqual(readdirSync(folder).filter((f) => f.endsWith('.dbx-part')), []);
});

test('a file that cannot be made says so, and the source (which holds a connection) is closed all the same', async () => {
  let closed = 0;
  await assert.rejects(() => writeCsv(job(join(folder, 'no', 'such', 'folder', 'x.csv')), ['number', 'text'], source([[['1', 'a']]], { closed: () => closed++ }), () => {}, never), /ENOENT/);
  assert.equal(closed, 1);
  await assert.rejects(() => writeCsv(job(target(), { delimiter: ',,' }), ['number', 'text'], source([[['1', 'a']]], { closed: () => closed++ }), () => {}, never), /one character/);
  assert.equal(closed, 2);
});

test('an existing file is replaced as a whole', async () => {
  const path = target();
  writeFileSync(path, 'old, longer than the new one, by far\n'.repeat(10));
  await writeCsv(job(path), ['number', 'text'], source([[['1', 'a']]]), () => {}, never);
  assert.equal(read(path), 'id,name\r\n1,a\r\n');
});

test('many rows, a value bigger than a batch and an empty result', async () => {
  const path = target();
  const big = 'x'.repeat(5_000_000);
  const batches = Array.from({ length: 20 }, (_, b) => Array.from({ length: 5000 }, (_, i) => [String(b * 5000 + i), `row ${i}`] as Cell[]));
  batches.push([['big', big]]);
  const result = await writeCsv(job(path), ['number', 'text'], source(batches), () => {}, never);
  assert.equal(result.rows, 100_001);
  const text = read(path);
  assert.ok(text.startsWith('id,name\r\n0,row 0\r\n1,row 1\r\n'));
  assert.ok(text.includes('\r\n99999,row 4999\r\nbig,'));
  assert.ok(text.endsWith(`big,${big}\r\n`));
  assert.equal(text.split('\r\n').length - 1, 100_002, 'a line for the header and one for each row');
  const empty = target();
  const none = await writeCsv(job(empty), ['number', 'text'], source([]), () => {}, never);
  assert.equal(none.rows, 0);
  assert.equal(read(empty), 'id,name\r\n');
});
