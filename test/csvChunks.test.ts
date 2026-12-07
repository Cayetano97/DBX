// CSV the server wrote, taken in pieces: the lines it ends, and the CRLF a file may be asked to have, against what the CSV writer itself makes.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Cell } from '../src/shared/codec.ts';
import { csvLine, DEFAULT_CSV } from '../src/worker/csv.ts';
import { endLines, type ChunkState } from '../src/worker/csvChunks.ts';

const LF = { ...DEFAULT_CSV, newline: '\n' as const };
const CRLF = DEFAULT_CSV;

/** All the pieces through `endLines`: the file it makes and the lines it counted. */
function run(pieces: Buffer[], crlf: boolean): { text: string; lines: number } {
  const state: ChunkState = { inQuote: false };
  let lines = 0;
  const out: Buffer[] = [];
  for (const piece of pieces) {
    const r = endLines(state, piece, crlf);
    out.push(r.out);
    lines += r.lines;
  }
  return { text: Buffer.concat(out).toString('utf8'), lines };
}

/** The same bytes cut at the given places. */
const cut = (buffer: Buffer, sizes: number[]): Buffer[] => {
  const out: Buffer[] = [];
  let at = 0;
  for (let i = 0; at < buffer.length; i++) {
    const size = sizes[i % sizes.length];
    out.push(buffer.subarray(at, at + size));
    at += size;
  }
  return out;
};

test('lines end with CRLF, and a line break inside a quoted field stays as it is', () => {
  const rows: Cell[][] = [['1', 'plain', null], ['2', 'two\nlines', ''], ['3', 'say "hi"\nand "bye"', 'x'], ['4', 'cr\r\nlf', 'y']];
  const lf = rows.map((r) => csvLine(r, LF)).join('');
  const expected = rows.map((r) => csvLine(r, CRLF)).join('');
  const made = run([Buffer.from(lf)], true);
  assert.equal(made.text, expected);
  assert.equal(made.lines, 4);
  const kept = run([Buffer.from(lf)], false);
  assert.equal(kept.text, lf, 'a file that wants LF is left as the server wrote it');
  assert.equal(kept.lines, 4);
});

test('the pieces can be cut anywhere: inside a field, between two quotes, between the CR and the LF', () => {
  const rows: Cell[][] = [];
  for (let i = 0; i < 200; i++) rows.push([String(i), i % 3 === 0 ? `multi\nline "${i}"\n\n` : `v${i}`, i % 5 === 0 ? null : i % 7 === 0 ? '' : `a,b;c "q" ${i}`, '""', 'ñandú ✓']);
  const lf = Buffer.from(rows.map((r) => csvLine(r, LF)).join(''));
  const expected = rows.map((r) => csvLine(r, CRLF)).join('');
  for (const sizes of [[1], [2], [3], [7], [13, 5, 1], [64], [1000], [lf.length]]) {
    const made = run(cut(lf, sizes), true);
    assert.equal(made.text, expected, `cut in ${sizes.join(',')}`);
    assert.equal(made.lines, rows.length, `lines, cut in ${sizes.join(',')}`);
  }
});

test('a value that is only a quote, or ends in one, does not confuse the lines', () => {
  const rows: Cell[][] = [['"', '"'], ['""', 'a"'], ['"x', '\n'], ['end', '"\n"']];
  const lf = Buffer.from(rows.map((r) => csvLine(r, LF)).join(''));
  const made = run(cut(lf, [1, 2, 3]), true);
  assert.equal(made.text, rows.map((r) => csvLine(r, CRLF)).join(''));
  assert.equal(made.lines, rows.length);
});

test('a piece with no line in it is passed on as it is', () => {
  const state: ChunkState = { inQuote: false };
  const piece = Buffer.from('abc,def');
  const r = endLines(state, piece, true);
  assert.equal(r.out, piece);
  assert.equal(r.lines, 0);
  assert.equal(state.inQuote, false);
  endLines(state, Buffer.from('"open'), true);
  assert.equal(state.inQuote, true, 'a field left open is carried to the next piece');
});
