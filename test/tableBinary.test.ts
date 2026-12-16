import assert from 'node:assert/strict';
import { test } from 'node:test';
import { byteCount, decodeBinary, hexBytes } from '../src/webview/binary.ts';
import { peekContent } from '../src/webview/peek.ts';
import { columnView, makeFormatter, shownAsText } from '../src/webview/table/format.ts';
import { prettyXml, xmlSafe } from '../src/webview/xml.ts';
import type { ColumnInfo } from '../src/worker/protocol.ts';

const hex = (bytes: ArrayLike<number>, prefix = '0x'): string => prefix + [...Array.from(bytes)].map((b) => b.toString(16).padStart(2, '0')).join('').toUpperCase();
const utf8 = (text: string): Uint8Array => new Uint8Array(Buffer.from(text, 'utf8'));
const utf16le = (text: string, bom = false): Uint8Array => new Uint8Array(Buffer.concat([bom ? Buffer.from([0xff, 0xfe]) : Buffer.alloc(0), Buffer.from(text, 'utf16le')]));
const utf16be = (text: string): Uint8Array => new Uint8Array(Buffer.from(text, 'utf16le').swap16());
const XML = '<?xml version="1.0"?><root a="1"><item id="1">one</item><item id="2"/><empty></empty></root>';

const info = (over: Partial<ColumnInfo> = {}): ColumnInfo => ({ name: 'payload', type: 'varbinary(max)', nullable: false, isKey: false, kind: 'binary', ...over });

test('hex values turn back into bytes, from SQL Server and PostgreSQL', () => {
  assert.deepEqual([...hexBytes('0xCAFE')!], [0xca, 0xfe]);
  assert.deepEqual([...hexBytes('\\xcafe')!], [0xca, 0xfe]);
  assert.deepEqual([...hexBytes('0x')!], []);
  assert.deepEqual([...hexBytes('0xCAF')!], [0xca], 'half a byte at the end (a cut value) is dropped');
  assert.equal(hexBytes('CAFE'), undefined);
  assert.equal(hexBytes('0xZZ'), undefined);
  assert.equal(byteCount('0xCAFE'), 2);
  assert.equal(byteCount('0x'), 0);
});

test('text in every common encoding is read, with the encoding named', () => {
  assert.deepEqual(decodeBinary(hex(utf8(XML))), { text: XML, encoding: 'UTF-8', bytes: Buffer.byteLength(XML) });
  assert.equal(decodeBinary(hex(utf16le(XML, true)))?.text, XML, 'UTF-16LE with a byte order mark (what SQL Server gives for xml)');
  assert.equal(decodeBinary(hex(utf16le(XML, true)))?.encoding, 'UTF-16LE');
  assert.equal(decodeBinary(hex(utf16le(XML)))?.encoding, 'UTF-16LE', 'UTF-16LE of ASCII text without a mark');
  assert.equal(decodeBinary(hex(utf16be(XML)))?.encoding, 'UTF-16BE');
  assert.equal(decodeBinary(hex(utf16be(XML)))?.text, XML);
  assert.equal(decodeBinary(hex(new Uint8Array([0xef, 0xbb, 0xbf, ...utf8('<a>é</a>')])))?.text, '<a>é</a>', 'the UTF-8 mark is not part of the text');
  assert.equal(decodeBinary(hex(utf8('año 日本')))?.text, 'año 日本');
  assert.equal(decodeBinary(hex(utf8('ok'), '\\x'))?.text, 'ok');
});

test('a varchar cast to varbinary (a code page, not UTF-8) is read as Windows-1252', () => {
  const decoded = decodeBinary(hex(new Uint8Array([...Buffer.from('Peña de la Cruz, camión', 'latin1')])));
  assert.equal(decoded?.text, 'Peña de la Cruz, camión');
  assert.equal(decoded?.encoding, 'Windows-1252');
  assert.equal(decodeBinary('0x5065F1612C2063616D69F36E')?.text, 'Peña, camión', 'two accents in twelve bytes');
  assert.equal(decodeBinary('0xE9E8E7E6E5E4E3E2'), undefined, 'bytes that are all accents are not a sentence');
});

test('padding zeros of binary(n) are not part of the text', () => {
  assert.equal(decodeBinary(hex(new Uint8Array([...utf8('abc'), 0, 0, 0, 0])))?.text, 'abc');
  assert.equal(decodeBinary(hex(new Uint8Array([...utf16le('abc'), 0, 0, 0, 0])))?.text, 'abc');
});

test('binary that is not text stays hexadecimal', () => {
  assert.equal(decodeBinary('0xDEADBEEF'), undefined);
  assert.equal(decodeBinary('0xCAFE'), undefined);
  assert.equal(decodeBinary('0xDEAD'), undefined, 'two bytes that are a valid letter in UTF-8 are not trusted as text');
  assert.equal(decodeBinary('0x4142')?.text, 'AB', 'short ASCII is');
  assert.equal(decodeBinary('0x'), undefined, 'empty');
  assert.equal(decodeBinary('0x0000000000000000'), undefined, 'all zeros');
  assert.equal(decodeBinary('0x00000000000007D1'), undefined, 'a rowversion');
  assert.equal(decodeBinary(hex(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))), undefined, 'a PNG header');
  assert.equal(decodeBinary(hex(new Uint8Array([0xa0, 0xee, 0xbc, 0x99, 0x9c, 0x0b, 0x4e, 0xf8, 0xbb, 0x6d, 0x6b, 0xb9, 0xbd, 0x38, 0x0a, 0x11]))), undefined, 'a guid');
  assert.equal(decodeBinary('0xZZ'), undefined, 'not even hex');
});

test('a value cut in the middle of a character still reads', () => {
  const bytes = utf8('héllo wörld');
  assert.equal(decodeBinary(hex(bytes.subarray(0, 2)))?.text, 'h', 'UTF-8 cut inside é');
  assert.equal(decodeBinary(hex(utf16le('hello', true).subarray(0, 7)))?.text, 'he', 'UTF-16 cut inside a unit');
});

test('XML gets one tag per line, short elements stay on one line', () => {
  assert.equal(prettyXml(XML), ['<?xml version="1.0"?>', '<root a="1">', '  <item id="1">one</item>', '  <item id="2"/>', '  <empty></empty>', '</root>'].join('\n'));
  assert.equal(prettyXml('<a>\n  <b>x</b>\n</a>'), '<a>\n  <b>x</b>\n</a>', 'already indented stays as it is');
  assert.equal(prettyXml('<a b=">" c=\'d\'><!-- note --><![CDATA[<x>]]></a>'), '<a b=">" c=\'d\'>\n  <!-- note -->\n  <![CDATA[<x>]]>\n</a>');
  assert.equal(prettyXml('<a><b>cut'), '<a>\n  <b>\n    cut', 'a value cut short is indented as far as it goes');
  assert.equal(prettyXml('plain text'), 'plain text');
  assert.equal(prettyXml('<a> < b'), '<a> < b', 'text with a stray < comes back untouched');
  assert.equal(prettyXml('</a></b>'), '</a>\n</b>', 'closing tags never go below the left edge');
});

test('xmlSafe drops what XML 1.0 cannot carry, and leaves the rest alone', () => {
  assert.equal(xmlSafe('a\u0000b\u0007c\u001Fd'), 'abcd', 'control characters would make the file unparseable');
  assert.equal(xmlSafe('a\uFFFEb\uFFFFc'), 'abc', 'the two non-characters are not XML either');
  assert.equal(xmlSafe('a\tb\nc\rd'), 'a\tb\nc\rd', 'tab, line feed and carriage return are legal XML');
  assert.equal(xmlSafe('<g data-from="main\u0000orders">héllo</g>'), '<g data-from="mainorders">héllo</g>', 'markup and text pass through: escaping is the serializer\'s job');
});

test('the grid shows the text of binary columns on one line, hex where there is no text', () => {
  const text = makeFormatter('binary', 100, 'text');
  assert.equal(text(hex(utf8('line1\nline2\ttab'))), 'line1↵line2⇥tab');
  assert.equal(text('0xDEADBEEF'), '0xDEADBEEF');
  assert.equal(makeFormatter('binary', 100, 'hex')(hex(utf8('abc'))), '0x616263');
  assert.equal(makeFormatter('binary', 100)(hex(utf8('abc'))), '0x616263', 'hexadecimal unless asked');
  const cut = text(hex(utf8('x'.repeat(300))).slice(0, 101));
  assert.equal(cut.endsWith('…'), true, 'a cell cut by the server says so');
  assert.equal(text(hex(utf8('y'.repeat(150)))).length, 101, 'text longer than the limit is cut too');
});

test('a binary column starts as text and switches to hex and back; other columns have no such mode', () => {
  const view = columnView(info(), 4096);
  const raw = hex(utf8('<a>1</a>'));
  assert.equal(view.binaryMode, 'text');
  assert.equal(view.format(raw), '<a>1</a>');
  assert.equal(view.plain(raw), '<a>1</a>');
  view.setBinaryMode('hex');
  assert.equal(view.binaryMode, 'hex');
  assert.equal(view.format(raw), raw);
  assert.equal(view.plain(raw), raw, 'copying gives the hex too');
  view.setBinaryMode('text');
  assert.equal(view.format(raw), '<a>1</a>');

  const other = columnView(info({ kind: 'text', type: 'varchar(10)' }), 4096);
  assert.equal(other.binaryMode, undefined);
  other.setBinaryMode('hex');
  assert.equal(other.binaryMode, undefined);
  assert.equal(other.plain('0x41'), '0x41');
});

test('binary text is shown as text, not as the hex inline editing would be given', () => {
  const view = columnView(info(), 4096);
  const raw = hex(utf8('<order><line/></order>'));
  assert.equal(shownAsText(view, raw), true);
  assert.equal(shownAsText(view, null), false, 'NULL is edited as an empty cell');
  assert.equal(shownAsText(view, '0xDEADBEEF'), false, 'bytes that hold no text already read as hex');
  view.setBinaryMode('hex');
  assert.equal(shownAsText(view, raw), false, 'hexadecimal is what editing shows');
  view.setBinaryMode('text');
  assert.equal(shownAsText(columnView(info({ kind: 'text', type: 'varchar(20)' }), 4096), raw), false);
});

test('the value panel shows indented XML read from the bytes, and says what it read', () => {
  const view = columnView(info(), 4096);
  const xml = peekContent(hex(utf16le(XML, true)), view);
  assert.equal(xml.text, prettyXml(XML));
  assert.equal(xml.note, `${Buffer.byteLength(XML, 'utf16le') + 2} bytes · UTF-16LE`);
  assert.equal(peekContent(hex(utf8('{"a":[1,2]}')), view).text, '{\n  "a": [\n    1,\n    2\n  ]\n}');
  assert.equal(peekContent(hex(utf8('just words')), view).text, 'just words');
  assert.deepEqual(peekContent('0xDEADBEEF', view), { text: '0xDEADBEEF', note: '4 bytes · not text, shown as hexadecimal' });
  view.setBinaryMode('hex');
  assert.deepEqual(peekContent(hex(utf8('abc')), view), { text: '0x616263', note: '3 bytes' });
});

test('the value panel indents JSON and XML columns, and counts characters of the others', () => {
  assert.equal(peekContent('{"a":1}', columnView(info({ kind: 'json', type: 'jsonb' }), 4096)).text, '{\n  "a": 1\n}');
  const xml = columnView(info({ kind: 'text', type: 'xml' }), 4096);
  assert.equal(peekContent('<a><b>1</b></a>', xml).text, '<a>\n  <b>1</b>\n</a>');
  assert.equal(peekContent('<a><b>1</b></a>', columnView(info({ kind: 'text', type: 'varchar(50)' }), 4096)).text, '<a><b>1</b></a>', 'text columns are left alone');
  assert.equal(peekContent('hello', columnView(info({ kind: 'text', type: 'text' }), 4096)).note, '5 characters');
});
