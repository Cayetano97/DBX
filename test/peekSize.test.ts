import assert from 'node:assert/strict';
import { test } from 'node:test';
import { clampPeekHeight, PEEK_DEFAULT, PEEK_GRID_MIN, PEEK_KEY_STEP, PEEK_MIN, PEEK_PAGE_STEP, peekDragHeight, peekKeyHeight, peekMax } from '../src/shared/peekSize.ts';

test('the value panel opens at its usual height and leaves the grid room to be seen', () => {
  assert.equal(clampPeekHeight(PEEK_DEFAULT, 500), 190);
  assert.equal(clampPeekHeight(1000, 500), 500 - PEEK_GRID_MIN);
  assert.equal(clampPeekHeight(10, 500), PEEK_MIN, 'it cannot be lowered past its heading and a line');
  assert.equal(clampPeekHeight(PEEK_DEFAULT, 200), 200 - PEEK_GRID_MIN, 'a short window clamps the height');
  assert.equal(clampPeekHeight(200, 100), PEEK_MIN, 'when there is no room for both, the panel keeps its minimum');
  assert.equal(clampPeekHeight(Number.NaN, 500), PEEK_DEFAULT);
  assert.equal(clampPeekHeight(222.6, 500), 223, 'whole pixels');
  assert.equal(peekMax(500), 500 - PEEK_GRID_MIN);
  assert.equal(peekMax(20), PEEK_MIN);
});

test('dragging the top edge up raises the panel and dragging it down lowers it', () => {
  assert.equal(peekDragHeight(190, 300, 200, 500), 290, '100 px up adds 100 px');
  assert.equal(peekDragHeight(190, 300, 400, 500), 90, '100 px down takes 100 px away');
  assert.equal(peekDragHeight(190, 300, 0, 500), 500 - PEEK_GRID_MIN, 'not past the grid room');
  assert.equal(peekDragHeight(190, 300, 1000, 500), PEEK_MIN, 'not past the minimum');
});

test('the keyboard moves the edge in steps, to its ends, and leaves other keys alone', () => {
  assert.equal(peekKeyHeight(190, 'ArrowUp', 500), 190 + PEEK_KEY_STEP);
  assert.equal(peekKeyHeight(190, 'ArrowDown', 500), 190 - PEEK_KEY_STEP);
  assert.equal(peekKeyHeight(190, 'PageUp', 500), 190 + PEEK_PAGE_STEP);
  assert.equal(peekKeyHeight(190, 'PageDown', 500), 190 - PEEK_PAGE_STEP);
  assert.equal(peekKeyHeight(190, 'Home', 500), PEEK_MIN);
  assert.equal(peekKeyHeight(190, 'End', 500), 500 - PEEK_GRID_MIN);
  assert.equal(peekKeyHeight(PEEK_MIN, 'ArrowDown', 500), PEEK_MIN);
  assert.equal(peekKeyHeight(500 - PEEK_GRID_MIN, 'ArrowUp', 500), 500 - PEEK_GRID_MIN);
  assert.equal(peekKeyHeight(190, 'Enter', 500), undefined);
});
