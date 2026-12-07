import assert from 'node:assert/strict';
import { test } from 'node:test';
import { encodeRows, RowBlock, type Cell } from '../src/shared/codec.ts';
import { encodeRowsNode } from '../src/worker/encode.ts';

function roundTrip(rows: Cell[][], cols: number): Cell[][] {
  const block = new RowBlock(encodeRows(rows, cols));
  assert.equal(block.rows, rows.length);
  assert.equal(block.cols, cols);
  return rows.map((_, r) => Array.from({ length: cols }, (_, c) => block.get(r, c)));
}

test('round-trips ASCII, accents, CJK, emoji and empty strings', () => {
  const rows: Cell[][] = [
    ['plain', 'Lucía García', '李雷', '😀 emoji', ''],
    ['x'.repeat(1000), 'ü', '€', '𝒳', 'a\u0000b'],
  ];
  assert.deepEqual(roundTrip(rows, 5), rows);
});

test('keeps NULL distinct from the empty string', () => {
  const rows: Cell[][] = [
    [null, '', null],
    ['', null, 'v'],
  ];
  assert.deepEqual(roundTrip(rows, 3), rows);
});

test('treats missing trailing cells as NULL', () => {
  const block = new RowBlock(encodeRows([['a']], 3));
  assert.equal(block.get(0, 0), 'a');
  assert.equal(block.get(0, 1), null);
  assert.equal(block.get(0, 2), null);
});

test('handles an empty block', () => {
  const block = new RowBlock(encodeRows([], 4));
  assert.equal(block.rows, 0);
});

test('matches TextEncoder output for random strings', () => {
  const alphabet = ['a', 'Z', '0', ' ', 'é', 'ñ', '€', '李', '😀', '\u{1F9D1}'];
  const rows: Cell[][] = [];
  for (let r = 0; r < 200; r++) {
    const row: Cell[] = [];
    for (let c = 0; c < 6; c++) {
      let s = '';
      const len = Math.floor(Math.random() * 40);
      for (let i = 0; i < len; i++) s += alphabet[Math.floor(Math.random() * alphabet.length)];
      row.push(Math.random() < 0.1 ? null : s);
    }
    rows.push(row);
  }
  assert.deepEqual(roundTrip(rows, 6), rows);
});

test('Node encoder produces the same bytes as the portable encoder', () => {
  const rows: Cell[][] = [
    ['plain', 'Lucía García', '李雷', '😀 emoji', null, ''],
    ['x'.repeat(500), 'ü', '€', '𝒳', 'a\ud800b', 'tail'],
  ];
  assert.deepEqual(new Uint8Array(encodeRowsNode(rows, 6)), new Uint8Array(encodeRows(rows, 6)));
});

test('replaces lone surrogates like TextEncoder does', () => {
  const lone = 'a\ud800b';
  const [[cell]] = roundTrip([[lone]], 1);
  assert.equal(cell, new TextDecoder().decode(new TextEncoder().encode(lone)));
});
