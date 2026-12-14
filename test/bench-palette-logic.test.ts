import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

// Every bench/ui-*.mjs suite drives the Command Palette through its own palette() copy. The logic that
// turns a typed command into the row to click (the match set and the typed-query rotation) is extracted
// here from one copy and checked directly, so a future edit that breaks the renamed-view matching fails
// in the unit run instead of only in the ui job. Current VS Code renamed "View: Show X" to
// "<view>: Focus on <view> View", and a view's name is not always its container's title (the view
// "Results" lives in the container "DBX Results"), which is what broke ui-theme in CI.

const root = join(import.meta.dirname, '..');
const read = (name: string) => readFileSync(join(root, 'bench', name), 'utf8');
const smoke = read('ui-smoke.mjs');
const seg = smoke.slice(smoke.indexOf('const showView'), smoke.indexOf('for (let attempt = 0; attempt < 10; attempt++)'));
type Built = { wanted: string[]; wantedPattern: RegExp; queries: string[] };
const build = (command: string): Built => new Function('command', `${seg}return { wanted, wantedPattern, queries };`)(command) as Built;

test('palette match set covers the current VS Code focus labels for a renamed view', () => {
  const b = build('View: Show DBX Results');
  assert.ok(b.wantedPattern.test('Results: Focus on Results View'));
  assert.ok(b.wantedPattern.test('View: Show DBX Results'));
  assert.ok(!b.wantedPattern.test('DBX: Show Results Panel'));
  assert.deepEqual(b.queries, ['View: Show DBX Results', 'View: Show DBX Results', 'Focus on Results View', 'Results', 'View: Show DBX Results']);
});

test('palette match set escapes regex metacharacters in commands', () => {
  const b = build('DBX: Foo (Bar) [v1] +x?');
  assert.ok(b.wantedPattern.test('DBX: Foo (Bar) [v1] +x?'));
  assert.ok(!b.wantedPattern.test('DBX: Foo Bar v1 x'));
});

test('every UI suite carries the palette matching logic (no stale focusLabel copy)', () => {
  const suites = readdirSync(join(root, 'bench')).filter((n) => /^ui-.*\.mjs$/.test(n));
  assert.equal(suites.length, 13);
  for (const name of suites) {
    const src = read(name);
    assert.ok(src.includes('const wantedPattern'), `${name} is missing the palette match set`);
    assert.ok(!src.includes('focusLabel'), `${name} still has the old guessed focus label`);
  }
});