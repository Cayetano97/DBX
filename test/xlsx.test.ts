import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { inflateRawSync } from 'node:zlib';
import { XLSX_MAX_CELL, XlsxWriter, columnLetters, isExcelNumber, type XlsxColumn } from '../src/sql/xlsx.ts';

async function build(columns: XlsxColumn[], rows: (string | null)[][]): Promise<Buffer> {
  const sink = new PassThrough();
  const chunks: Buffer[] = [];
  sink.on('data', (c: Buffer) => chunks.push(c));
  const writer = new XlsxWriter(sink, columns);
  await writer.begin();
  for (const row of rows) assert.equal(await writer.row(row), true);
  await writer.finish();
  sink.end();
  return Buffer.concat(chunks);
}

// A reader of what the writer makes, written from the ZIP specification: it goes by the central directory, as every reader does.
function unzip(zip: Buffer): Map<string, string> {
  const end = zip.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  assert.ok(end >= 0, 'end of central directory');
  const count = zip.readUInt16LE(end + 10);
  let at = zip.readUInt32LE(end + 16);
  const files = new Map<string, string>();
  for (let i = 0; i < count; i++) {
    assert.equal(zip.readUInt32LE(at), 0x02014b50);
    const crc = zip.readUInt32LE(at + 16);
    const csize = zip.readUInt32LE(at + 20);
    const usize = zip.readUInt32LE(at + 24);
    const nameLength = zip.readUInt16LE(at + 28);
    const local = zip.readUInt32LE(at + 42);
    const name = zip.subarray(at + 46, at + 46 + nameLength).toString('utf8');
    assert.equal(zip.readUInt32LE(local), 0x04034b50);
    const dataStart = local + 30 + zip.readUInt16LE(local + 26) + zip.readUInt16LE(local + 28);
    const data = inflateRawSync(zip.subarray(dataStart, dataStart + csize));
    assert.equal(data.length, usize, `${name}: size`);
    // the descriptor after the data repeats what the directory says
    assert.equal(zip.readUInt32LE(dataStart + csize), 0x08074b50);
    assert.equal(zip.readUInt32LE(dataStart + csize + 4), crc);
    files.set(name, data.toString('utf8'));
    at += 46 + nameLength;
  }
  return files;
}

const COLUMNS: XlsxColumn[] = [
  { name: 'id', kind: 'number' },
  { name: 'name', kind: 'text' },
  { name: 'ok', kind: 'boolean' },
];

test('the package holds the parts of a workbook, and the sheet has the header, numbers, text and booleans', async () => {
  const files = unzip(await build(COLUMNS, [['1', 'Ana & <Co>', 't'], ['2.5', null, 'false']]));
  assert.deepEqual([...files.keys()].sort(), ['[Content_Types].xml', '_rels/.rels', 'xl/_rels/workbook.xml.rels', 'xl/styles.xml', 'xl/workbook.xml', 'xl/worksheets/sheet1.xml']);
  const sheet = files.get('xl/worksheets/sheet1.xml')!;
  assert.match(sheet, /<c r="A1" t="inlineStr" s="1"><is><t xml:space="preserve">id<\/t>/);
  assert.match(sheet, /<c r="A2"><v>1<\/v><\/c>/);
  assert.match(sheet, /<c r="B2" t="inlineStr"><is><t xml:space="preserve">Ana &amp; &lt;Co&gt;<\/t>/);
  assert.match(sheet, /<c r="C2" t="b"><v>1<\/v><\/c>/);
  assert.match(sheet, /<c r="A3"><v>2\.5<\/v><\/c>/);
  assert.doesNotMatch(sheet, /r="B3"/, 'a NULL has no cell');
  assert.match(sheet, /<c r="C3" t="b"><v>0<\/v><\/c>/);
  assert.match(sheet, /<autoFilter ref="A1:C3"\/>/);
  assert.match(sheet, /state="frozen"/);
});

test('every part is well formed XML: tags nest and close', async () => {
  const files = unzip(await build(COLUMNS, [['1', 'x', 't']]));
  for (const [name, xml] of files) {
    const stack: string[] = [];
    for (const m of xml.replace(/<\?xml[^>]*\?>/, '').matchAll(/<(\/?)([A-Za-z0-9:]+)[^>]*?(\/?)>/g)) {
      if (m[3] === '/') continue;
      if (m[1] === '/') assert.equal(stack.pop(), m[2], `${name}: </${m[2]}>`);
      else stack.push(m[2]);
    }
    assert.deepEqual(stack, [], `${name}: unclosed tags`);
  }
});

test('digits Excel would round, codes with leading zeros and big numbers stay text', () => {
  for (const ok of ['0', '-1', '12.50', '1e10', '123456789012345', '0.000001']) assert.equal(isExcelNumber(ok), true, ok);
  for (const no of ['007', '1234567890123456', '12345678901234567890', 'abc', '1,5', '', '+1', '0x10']) assert.equal(isExcelNumber(no), false, no);
});

test('text Excel cannot hold is cleaned: control characters go and long text is cut', async () => {
  const long = 'x'.repeat(XLSX_MAX_CELL + 100);
  const files = unzip(await build([{ name: 'a', kind: 'text' }, { name: 'b', kind: 'text' }], [['a\u0000b\u0007c', long]]));
  const sheet = files.get('xl/worksheets/sheet1.xml')!;
  assert.match(sheet, />abc<\/t>/);
  assert.match(sheet, new RegExp(`>x{${XLSX_MAX_CELL}}</t>`));
});

test('column letters go on past Z', () => {
  assert.deepEqual([0, 25, 26, 27, 51, 52, 701, 702].map(columnLetters), ['A', 'Z', 'AA', 'AB', 'AZ', 'BA', 'ZZ', 'AAA']);
});

test('many rows stream through and come back whole', async () => {
  const rows = Array.from({ length: 20_000 }, (_, i) => [String(i), `row ${i}`, i % 2 ? 't' : 'f']);
  const files = unzip(await build(COLUMNS, rows));
  const sheet = files.get('xl/worksheets/sheet1.xml')!;
  assert.equal(sheet.match(/<row /g)!.length, 20_001);
  assert.match(sheet, /<c r="B20001" t="inlineStr"><is><t xml:space="preserve">row 19999<\/t>/);
  assert.match(sheet, /<autoFilter ref="A1:C20001"\/>/);
});

test('a header-only workbook (no rows) is still a workbook', async () => {
  const files = unzip(await build(COLUMNS, []));
  assert.match(files.get('xl/worksheets/sheet1.xml')!, /<autoFilter ref="A1:C1"\/>/);
});
