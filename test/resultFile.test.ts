import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { DEFAULT_CSV } from '../src/worker/csv.ts';
import type { ColumnInfo } from '../src/worker/protocol.ts';
import { writeResult, type ResultFormat } from '../src/sql/resultFile.ts';

const COLUMNS: ColumnInfo[] = [
  { name: 'id', type: 'integer', nullable: false, isKey: false, kind: 'number' },
  { name: 'name', type: 'text', nullable: true, isKey: false, kind: 'text' },
  { name: 'ok', type: 'boolean', nullable: true, isKey: false, kind: 'boolean' },
  { name: 'meta', type: 'jsonb', nullable: true, isKey: false, kind: 'json' },
];
const ROWS: (string | null)[][] = [
  ['1', 'Ana, "the" boss', 't', '{"a":1}'],
  ['2', null, 'f', null],
  ['3', 'línea\ndos', null, '[1,2]'],
];

async function run(format: ResultFormat, options: { rows?: (string | null)[][]; cancelAfter?: number } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'dbx-result-'));
  const path = join(dir, `out.${format}`);
  const rows = options.rows ?? ROWS;
  let reads = 0;
  try {
    const outcome = await writeResult({
      path,
      format,
      columns: COLUMNS,
      total: rows.length,
      read: async (start, count) => (reads++, rows.slice(start, start + count)),
      csv: DEFAULT_CSV,
      dialect: 'pg',
      table: 'result',
      isCancelled: () => options.cancelAfter !== undefined && reads >= options.cancelAfter,
    });
    const files = await readdir(dir);
    const text = files.includes(`out.${format}`) ? await readFile(path) : undefined;
    return { outcome, files, text };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test('CSV quotes what has to be quoted and writes the header', async () => {
  const { text, outcome } = await run('csv');
  assert.equal(text!.toString('utf8'), 'id,name,ok,meta\r\n1,"Ana, ""the"" boss",true,"{""a"":1}"\r\n2,,false,\r\n3,"línea\ndos",,"[1,2]"\r\n');
  assert.equal(outcome.rows, 3);
});

test('CSV for Excel uses semicolons and a byte order mark', async () => {
  const { text } = await run('csv-excel');
  assert.equal(text!.subarray(0, 3).toString('hex'), 'efbbbf');
  assert.match(text!.toString('utf8'), /^﻿id;name;ok;meta\r\n1;"Ana, ""the"" boss";true;/);
});

test('TSV, JSON and JSON Lines keep types', async () => {
  assert.match((await run('tsv')).text!.toString(), /^id\tname\tok\tmeta\r\n1\t"Ana, ""the"" boss"\ttrue\t/);
  const json = JSON.parse((await run('json')).text!.toString()) as Record<string, unknown>[];
  assert.deepEqual(json[0], { id: 1, name: 'Ana, "the" boss', ok: true, meta: { a: 1 } });
  assert.deepEqual(json[1], { id: 2, name: null, ok: false, meta: null });
  const lines = (await run('ndjson')).text!.toString().trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(lines.length, 3);
  assert.deepEqual(lines[2], { id: 3, name: 'línea\ndos', ok: null, meta: [1, 2] });
});

test('SQL INSERT names the table alone', async () => {
  const sql = (await run('sql')).text!.toString();
  assert.match(sql, /^INSERT INTO result \(id, name, ok, meta\) VALUES\n\(1, 'Ana, "the" boss', true, '\{"a":1\}'\),\n\(2, NULL, false, NULL\),/);
});

test('an .xlsx is written, and a file cancelled half way leaves nothing', async () => {
  const done = await run('xlsx');
  assert.equal(done.text!.subarray(0, 2).toString(), 'PK');
  assert.equal(done.outcome.rows, 3);
  const many = Array.from({ length: 5000 }, (_, i) => [String(i), `n${i}`, 't', null]);
  const stopped = await run('csv', { rows: many, cancelAfter: 1 });
  assert.equal(stopped.outcome.cancelled, true);
  assert.deepEqual(stopped.files, [], 'no partial file is left');
  const stoppedXlsx = await run('xlsx', { rows: many, cancelAfter: 1 });
  assert.equal(stoppedXlsx.outcome.cancelled, true);
  assert.deepEqual(stoppedXlsx.files, []);
});

test('rows are read in batches, whatever their number', async () => {
  const many = Array.from({ length: 4500 }, (_, i) => [String(i), 'x', 't', null]);
  const { outcome } = await run('csv', { rows: many });
  assert.equal(outcome.rows, 4500);
});
