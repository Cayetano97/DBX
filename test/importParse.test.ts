import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { CsvParser, detectDelimiter, looksLikeHeader, parseCsv } from '../src/import/csvParse.ts';
import { autoMap, columnName, convertValue, inferTable, makeConverter, type ConvertOptions, type TargetColumn } from '../src/import/convert.ts';
import { detectEncoding, formatOf, openRows, sniff, type SourceOptions } from '../src/import/source.ts';

const OPTS = { delimiter: ',', nullText: '' };

// ---- CSV ----

test('quotes, doubled quotes, delimiters and line breaks inside quotes', () => {
  const rows = parseCsv('a,"b, ""c""",d\r\n"line\nbreak",x,""\n', OPTS);
  assert.deepEqual(rows, [['a', 'b, "c"', 'd'], ['line\nbreak', 'x', '']]);
});

test('an unquoted empty field is NULL and a quoted one is the empty text', () => {
  assert.deepEqual(parseCsv('a,,"",d', OPTS), [['a', null, '', 'd']]);
  assert.deepEqual(parseCsv('a,NULL,c', { delimiter: ',', nullText: 'NULL' }), [['a', null, 'c']]);
  assert.deepEqual(parseCsv('a,"NULL",c', { delimiter: ',', nullText: 'NULL' }), [['a', 'NULL', 'c']], 'quoted, so it is the text');
});

test('line ends: CRLF, LF, a lone CR; blank lines are not rows; the last line needs no end', () => {
  assert.deepEqual(parseCsv('a,b\r\n1,2\r3,4\n\n\n5,6', OPTS), [['a', 'b'], ['1', '2'], ['3', '4'], ['5', '6']]);
  assert.deepEqual(parseCsv(',\n', OPTS), [[null, null]], 'a line of delimiters is a row');
  assert.deepEqual(parseCsv('', OPTS), []);
});

test('a byte order mark is dropped', () => {
  assert.deepEqual(parseCsv('﻿id,name\n1,x', OPTS), [['id', 'name'], ['1', 'x']]);
});

test('the same rows come out however the text is cut into chunks, even in the middle of a CRLF or of a doubled quote', () => {
  const text = 'id,note\r\n1,"he said ""hi"", twice"\r\n2,"a\r\nb"\r\n3,plain\r\n';
  const whole = parseCsv(text, OPTS);
  for (let size = 1; size <= 7; size++) {
    const parser = new CsvParser(OPTS);
    const rows = [];
    for (let i = 0; i < text.length; i += size) rows.push(...parser.push(text.slice(i, i + size)));
    rows.push(...parser.end());
    assert.deepEqual(rows, whole, `chunks of ${size}`);
  }
  assert.deepEqual(whole[1], ['1', 'he said "hi", twice']);
});

test('the delimiter is the one that splits the first lines the same way', () => {
  assert.equal(detectDelimiter('a;b;c\n1;2;3\n4;5;6'), ';');
  assert.equal(detectDelimiter('a\tb\n1\t2\n'), '\t');
  assert.equal(detectDelimiter('a|b|c\n1|2|3'), '|');
  assert.equal(detectDelimiter('id,name\n1,"x; y"\n2,"z; w"'), ',', 'a semicolon in quotes does not count');
  assert.equal(detectDelimiter('just one column\nof words'), ',');
});

test('a first row of names is a header; a first row of values is not', () => {
  assert.equal(looksLikeHeader([['id', 'name'], ['1', 'x']]), true);
  assert.equal(looksLikeHeader([['1', 'x'], ['2', 'y']]), false);
  assert.equal(looksLikeHeader([['name', 'name']]), false, 'names that repeat are not names');
  assert.equal(looksLikeHeader([['a', ''], ['1', '2']]), false);
  assert.equal(looksLikeHeader([['when', '2024-01-01']]), false);
});

// ---- files ----

async function inTemp<T>(work: (dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), 'dbx-import-'));
  try {
    return await work(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const all = async (rows: AsyncGenerator<unknown>): Promise<unknown[]> => {
  const out: unknown[] = [];
  for await (const r of rows) out.push(r);
  return out;
};

test('sniffing a file: delimiter, header, columns and the first rows', async () => {
  await inTemp(async (dir) => {
    const file = join(dir, 'people.csv');
    await writeFile(file, 'id;name;city\n1;Ana;Madrid\n2;Luis;Sevilla\n');
    const s = await sniff(file);
    assert.deepEqual([s.options.delimiter, s.options.header, s.options.format, s.options.encoding], [';', true, 'csv', 'utf-8']);
    assert.deepEqual(s.columns, ['id', 'name', 'city']);
    assert.deepEqual(s.rows, [['1', 'Ana', 'Madrid'], ['2', 'Luis', 'Sevilla']]);
    const headless = join(dir, 'numbers.txt');
    await writeFile(headless, '1,2,3\n4,5,6\n');
    const h = await sniff(headless);
    assert.deepEqual([h.options.header, h.columns], [false, ['column1', 'column2', 'column3']]);
    assert.equal(h.rows.length, 2);
  });
});

test('encodings: UTF-8 with a mark, UTF-16 and what Excel writes in Spanish (Windows-1252)', async () => {
  await inTemp(async (dir) => {
    const cp = join(dir, 'cp.csv');
    await writeFile(cp, Buffer.from([0x6e, 0x6f, 0x6d, 0x62, 0x72, 0x65, 0x0a, 0x4a, 0x6f, 0x73, 0xe9, 0x0a, 0x4e, 0x75, 0xf1, 0x6f, 0x0a])); // nombre / José / Ño... (é, ñ as single bytes)
    const s = await sniff(cp);
    assert.equal(s.options.encoding, 'windows-1252');
    assert.deepEqual(s.rows, [['José'], ['Nuño']]);
    const u16 = join(dir, 'u16.csv');
    await writeFile(u16, Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('id,name\n1,Ana\n', 'utf16le')]));
    assert.equal(detectEncoding(Buffer.from([0xff, 0xfe, 0x69, 0x00])), 'utf-16le');
    const t = await sniff(u16);
    assert.deepEqual([t.options.encoding, t.columns, t.rows], ['utf-16le', ['id', 'name'], [['1', 'Ana']]]);
    const bom = join(dir, 'bom.csv');
    await writeFile(bom, '﻿id,name\n1,Ñu\n');
    assert.deepEqual((await sniff(bom)).rows, [['1', 'Ñu']]);
  });
});

test('a big CSV streams: every row once, in order, with the header taken off', async () => {
  await inTemp(async (dir) => {
    const file = join(dir, 'big.csv');
    const lines = ['id,note'];
    for (let i = 0; i < 60_000; i++) lines.push(`${i},"note ${i}, with a comma"`);
    await writeFile(file, lines.join('\r\n'));
    const opened = await openRows(file, { format: 'csv', delimiter: ',', header: true, nullText: '', encoding: 'utf-8' });
    assert.deepEqual(opened.columns, ['id', 'note']);
    let n = 0;
    let last: unknown;
    for await (const row of opened.rows) {
      if (row[0] !== String(n)) assert.fail(`row ${n} was ${row[0]}`);
      n++;
      last = row;
    }
    assert.equal(n, 60_000);
    assert.deepEqual(last, ['59999', 'note 59999, with a comma']);
    assert.equal(opened.bytesRead(), opened.size);
  });
});

test('JSON: an array of objects (keys from all of them), nested values as JSON text, nulls kept', async () => {
  await inTemp(async (dir) => {
    const file = join(dir, 'a.json');
    await writeFile(file, JSON.stringify([{ id: 1, name: 'Ana', tags: ['a', 'b'] }, { id: 2, extra: true, name: null }]));
    const opened = await openRows(file, { format: 'json', delimiter: ',', header: true, nullText: '', encoding: 'utf-8' });
    assert.deepEqual(opened.columns, ['id', 'name', 'tags', 'extra']);
    assert.deepEqual(await all(opened.rows), [['1', 'Ana', '["a","b"]', null], ['2', null, null, 'true']]);
    const one = join(dir, 'one.json');
    await writeFile(one, '{"a": 1}');
    assert.deepEqual(await all((await openRows(one, { format: 'json', delimiter: ',', header: true, nullText: '', encoding: 'utf-8' })).rows), [['1']], 'a single object is one row');
    const bad = join(dir, 'bad.json');
    await writeFile(bad, '[1, 2]');
    await assert.rejects(openRows(bad, { format: 'json', delimiter: ',', header: true, nullText: '', encoding: 'utf-8' }), /no objects/);
    await writeFile(bad, '{nope');
    await assert.rejects(openRows(bad, { format: 'json', delimiter: ',', header: true, nullText: '', encoding: 'utf-8' }), /not valid JSON/);
  });
});

test('JSON Lines: one object a line, blank lines skipped, a bad line is named', async () => {
  await inTemp(async (dir) => {
    const file = join(dir, 'a.jsonl');
    await writeFile(file, '{"id":1,"name":"Ana"}\n\n{"id":2,"name":"Luis"}\r\n{"id":3}');
    const opts: SourceOptions = { format: 'jsonl', delimiter: ',', header: true, nullText: '', encoding: 'utf-8' };
    const opened = await openRows(file, opts);
    assert.deepEqual(opened.columns, ['id', 'name']);
    assert.deepEqual(await all(opened.rows), [['1', 'Ana'], ['2', 'Luis'], ['3', null]]);
    await writeFile(file, '{"id":1}\nnot json\n');
    await assert.rejects(async () => all((await openRows(file, opts)).rows), /Line 2 is not valid JSON/);
  });
});

test('formats by extension', () => {
  assert.deepEqual(['a.CSV', 'a.tsv', 'a.json', 'a.ndjson', 'a.jsonl', 'a.sql', 'a.xlsx'].map(formatOf), ['csv', 'csv', 'json', 'jsonl', 'jsonl', 'sql', undefined]);
});

// ---- values and mapping ----

const col = (name: string, kind: TargetColumn['kind'], extra: Partial<TargetColumn> = {}): TargetColumn => ({ name, kind, type: kind, nullable: true, ...extra });
const ISO: ConvertOptions = { dateOrder: 'iso', decimalComma: false };

test('columns of the file go to the columns of the table by name, ignoring case and punctuation; computed columns are never written', () => {
  const table = [col('Id', 'number', { identity: true, nullable: false }), col('first_name', 'text'), col('Total Amount', 'number'), col('total_x2', 'number', { generated: true })];
  const m = autoMap(['ID', 'First Name', 'total-amount', 'total_x2', 'extra'], table, true);
  assert.deepEqual(m.targets, ['Id', 'first_name', 'Total Amount', null, null]);
  assert.ok(m.notes.some((n) => n.includes('"extra"')));
});

test('without a header the columns go by position, skipping the identity column', () => {
  const table = [col('id', 'number', { identity: true, nullable: false }), col('a', 'text'), col('b', 'text')];
  assert.deepEqual(autoMap(['column1', 'column2'], table, false).targets, ['a', 'b']);
});

test('a column that cannot be NULL and gets nothing is said', () => {
  const m = autoMap(['a'], [col('a', 'text'), col('b', 'text', { nullable: false })], true);
  assert.ok(m.notes.some((n) => n.includes('"b" cannot be NULL')));
  assert.equal(autoMap(['a'], [col('a', 'text'), col('b', 'text', { nullable: false, hasDefault: true })], true).notes.length, 0);
});

test('numbers, yes/no, dates, UUIDs, JSON and hex: what fits is converted, what does not is named', () => {
  assert.deepEqual(convertValue('number', ' 12.5 ', ISO), { value: '12.5' });
  assert.deepEqual(convertValue('number', '1.234,56', { ...ISO, decimalComma: true }), { value: '1234.56' });
  assert.deepEqual(convertValue('number', '1,5', ISO), { problem: '"1,5" is not a number' });
  assert.deepEqual(convertValue('boolean', 'Sí', ISO), { value: 'true' });
  assert.deepEqual(convertValue('boolean', 'NO', ISO), { value: 'false' });
  assert.ok('problem' in convertValue('boolean', 'maybe', ISO), 'a word that is neither is not turned into false');
  assert.deepEqual(convertValue('datetime', '2024-03-31 12:30:00', ISO), { value: '2024-03-31 12:30:00' });
  assert.deepEqual(convertValue('datetime', '31/03/2024', { ...ISO, dateOrder: 'dmy' }), { value: '2024-03-31' });
  assert.deepEqual(convertValue('datetime', '03/31/2024 9:05', { ...ISO, dateOrder: 'mdy' }), { value: '2024-03-31 09:05' });
  assert.ok('problem' in convertValue('datetime', '31/13/2024', { ...ISO, dateOrder: 'dmy' }), 'month 13');
  assert.ok('problem' in convertValue('datetime', '31/03/2024', ISO), 'day first needs saying');
  assert.ok('problem' in convertValue('datetime', '2024-02-30x', ISO));
  assert.deepEqual(convertValue('uuid', '{123E4567-E89B-12D3-A456-426614174000}', ISO), { value: '123E4567-E89B-12D3-A456-426614174000' });
  assert.ok('problem' in convertValue('uuid', 'nope', ISO));
  assert.deepEqual(convertValue('json', '{"a":1}', ISO), { value: '{"a":1}' });
  assert.ok('problem' in convertValue('json', '{a:1}', ISO));
  assert.deepEqual(convertValue('binary', '0xDEADbeef', ISO), { value: 'DEADbeef' });
  assert.ok('problem' in convertValue('binary', 'abc', ISO), 'odd number of digits');
  assert.deepEqual(convertValue('text', ' keeps  spaces ', ISO), { value: ' keeps  spaces ' });
});

test('a row is converted into the cells of the written columns, in the table order of the mapping, with every problem named', () => {
  const table = [col('id', 'number', { nullable: false }), col('name', 'text', { nullable: false }), col('born', 'datetime')];
  const c = makeConverter(['Born', 'name', 'id', 'junk'], ['born', 'name', 'id', null], table, { ...ISO, dateOrder: 'dmy' });
  assert.deepEqual(c.columns.map((x) => x.name), ['born', 'name', 'id']);
  assert.deepEqual(c.convert(['31/03/2024', 'Ana', '7', 'x']), { cells: ['2024-03-31', 'Ana', '7'] });
  assert.deepEqual(c.convert([null, null, '8']), { cells: [null, '', '8'] }, 'an empty text for a name that cannot be NULL is the empty text');
  const bad = c.convert(['yesterday', 'Ana', null]) as { problems: string[] };
  assert.equal(bad.problems.length, 2);
  assert.match(bad.problems[0], /born: "yesterday" is not a date/);
  assert.match(bad.problems[1], /"id" cannot be NULL/);
  assert.match((c.convert(['2024-01-01', 'a', '1', 'x', 'extra field']) as { problems: string[] }).problems[0], /has 5 fields/);
});

// ---- a table for a file ----

test('column names are made safe and different', () => {
  const taken = new Set<string>();
  const names = ['Id', 'First Name', 'ÁÉÍ ñandú', '2024 total', '', 'id', 'First-Name'].map((n) => {
    const name = columnName(n, taken);
    taken.add(name.toLowerCase());
    return name;
  });
  assert.deepEqual(names, ['id', 'first_name', 'aei_nandu', 'c_2024_total', 'column', 'id_2', 'first_name_2']);
});

test('a table is guessed from the rows: the narrowest type that fits every value, per engine', () => {
  const header = ['id', 'big', 'price', 'ok', 'born', 'seen', 'code', 'name', 'uid'];
  const rows = [
    ['1', '5000000000', '12.50', 'yes', '2020-01-02', '2020-01-02 10:00:00', '007', 'Ana', '123e4567-e89b-12d3-a456-426614174000'],
    ['2', '6', '3', 'no', '2021-05-06', '2021-05-06 11:30:00', '010', 'Luis', '123e4567-e89b-12d3-a456-426614174001'],
    ['3', null, '', 'yes', null, null, '123', 'x'.repeat(120), null],
  ];
  const pg = inferTable('pg', header, rows, ISO, 'public', 'people').table.columns.map((c) => `${c.name}:${c.type}`);
  assert.deepEqual(pg, ['id:integer', 'big:bigint', 'price:numeric(6,2)', 'ok:boolean', 'born:date', 'seen:timestamp without time zone', 'code:text', 'name:text', 'uid:uuid']);
  const ms = inferTable('mssql', header, rows, ISO, 'dbo', 'people').table.columns.map((c) => c.type);
  assert.deepEqual(ms, ['int', 'bigint', 'decimal(6,2)', 'bit', 'date', 'datetime2', 'nvarchar(100)', 'nvarchar(255)', 'uniqueidentifier']);
  assert.equal(inferTable('mysql', header, rows, ISO, 'db', 't').table.columns[7].type, 'varchar(255)');
  assert.equal(inferTable('oracle', header, rows, ISO, 'U', 't').table.columns[7].type, 'varchar2(255)');
  assert.equal(inferTable('sqlite', header, rows, ISO, 'main', 't').table.columns[4].type, 'text');
});

test('a column of codes with leading zeros, or of numbers too long for Excel-like precision, is not made a number', () => {
  const t = inferTable('pg', ['zip', 'ref'], [['01234', '12345678901234567890'], ['00501', '1']], ISO, 'public', 't').table.columns.map((c) => c.type);
  assert.equal(t[0], 'text');
  assert.equal(t[1], 'numeric(20,0)');
});

test('day-first dates are guessed as dates when the order is said', () => {
  const day = inferTable('pg', ['d'], [['31/03/2024'], ['01/04/2024']], { ...ISO, dateOrder: 'dmy' }, 'public', 't').table.columns[0].type;
  assert.equal(day, 'date');
  assert.equal(inferTable('pg', ['d'], [['31/03/2024']], ISO, 'public', 't').table.columns[0].type, 'text');
  assert.equal(inferTable('pg', ['n'], [['1.234,5'], ['2,5']], { ...ISO, decimalComma: true }, 'public', 't').table.columns[0].type, 'numeric(7,1)');
});

test('how dates and decimals are written is guessed from the rows', async () => {
  const { guessConvertOptions } = await import('../src/import/convert.ts');
  assert.deepEqual(guessConvertOptions([['31/03/2024', '1.234,56'], ['01/04/2024', '2,5']]), { dateOrder: 'dmy', decimalComma: true });
  assert.deepEqual(guessConvertOptions([['03/31/2024', '1234.56']]), { dateOrder: 'mdy', decimalComma: false });
  assert.deepEqual(guessConvertOptions([['01/02/2024', '1.5'], ['x', null]]), { dateOrder: 'dmy', decimalComma: false }, 'ambiguous dates are day first');
  assert.equal(guessConvertOptions([['1,5'], ['2.5']]).decimalComma, false, 'both marks: not a comma file');
});
