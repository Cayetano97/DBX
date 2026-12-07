// IntelliSense on text that is half written, or not SQL at all, with the cursor at every position: it must answer
// (with less, when it knows less), never throw, and never take long.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { analyze } from '../src/intellisense/analyze.ts';
import { complete } from '../src/intellisense/complete.ts';
import { hoverAt } from '../src/intellisense/hover.ts';
import { signatureAt } from '../src/intellisense/signature.ts';
import type { Dialect } from '../src/sql/tokenize.ts';
import { fakeCatalog, random, randomStatement } from './intelli.ts';

/** How many texts each property tries (DBX_FUZZ=2000 for a long run). */
const TEXTS = Math.max(20, Math.floor(Number(process.env.DBX_FUZZ ?? 400) / 8));

/** CPU time of the process, in milliseconds: what the code costs, not how long it waited for a machine busy with the other test files. */
const cpuMs = (): number => {
  const usage = process.cpuUsage();
  return (usage.user + usage.system) / 1000;
};

/** The most one analysis may cost. The first run of a code path also pays for V8 compiling it (or for a garbage collection),
 * which is not the analysis: a call over the budget is given a second chance, and only the best of the two counts. A real
 * regression is slow both times. */
const BUDGET = 25;

async function everywhere(text: string, dialect: Dialect, step = 1): Promise<number> {
  const cat = fakeCatalog(dialect);
  let slowest = 0;
  for (let offset = 0; offset <= text.length; offset += step) {
    let started = cpuMs();
    let a = analyze(text, offset, dialect);
    let ms = cpuMs() - started;
    if (ms > BUDGET) {
      started = cpuMs();
      a = analyze(text, offset, dialect);
      ms = Math.min(ms, cpuMs() - started);
    }
    slowest = Math.max(slowest, ms);
    await complete(a, cat, { keywordCase: 'auto' });
    await complete(analyze(text, offset, dialect, { keepWord: true }), cat, { keywordCase: 'upper' });
    await hoverAt(text, offset + 1, dialect, cat);
    await signatureAt(text, offset, dialect, cat);
  }
  return slowest;
}

test('property: statements, with the cursor at every position', async () => {
  const rand = random(4242);
  for (let i = 0; i < TEXTS; i++) {
    const dialect: Dialect = (['pg', 'mssql', 'mysql', 'sqlite', 'oracle'] as const)[i % 5];
    const sql = `${randomStatement(rand)}${rand() < 0.5 ? ';' : ''}${rand() < 0.3 ? `\n${randomStatement(rand)}` : ''}`;
    let slowest = 0;
    try {
      slowest = await everywhere(sql, dialect);
    } catch (err) {
      assert.fail(`${dialect}: ${JSON.stringify(sql)}\n${err instanceof Error ? err.stack : String(err)}`);
    }
    assert.ok(slowest < BUDGET, `analysis took ${slowest.toFixed(1)} ms on ${JSON.stringify(sql)}`);
  }
});

test('property: text that is not SQL, with the cursor at every position', async () => {
  const rand = random(99);
  const words = ['select', 'from', 'where', 'and', 'or', '(', ')', ',', ';', "'", '"', '--', '/*', '*/', '$$', 'case', 'when', 'end', 'join', 'on', 'union', 'with', 'as', 'x', 'u.', '1', '::', '->', '[', ']', '\n', ' ', 'GO', 'begin', '@v', '#t', '.', '*', 'insert into', 'values', 'update', 'set', 'returning', 'order by', 'over', 'cast(', 'in (', 'exists'];
  for (let i = 0; i < TEXTS; i++) {
    const sql = Array.from({ length: 1 + Math.floor(rand() * 20) }, () => words[Math.floor(rand() * words.length)]).join(rand() < 0.5 ? ' ' : '');
    for (const dialect of ['pg', 'mssql', 'mysql', 'sqlite', 'oracle'] as const) {
      try {
        await everywhere(sql, dialect);
      } catch (err) {
        assert.fail(`${dialect}: ${JSON.stringify(sql)}\n${err instanceof Error ? err.stack : String(err)}`);
      }
    }
  }
});

test('a long statement is analysed at every position without noticeable cost', async () => {
  const columns = Array.from({ length: 300 }, (_, i) => `coalesce(t.c${i}, 0) as v${i}`).join(',\n  ');
  const sql = `select ${columns}\nfrom t\njoin u on u.id = t.id\nwhere t.x in (select y from w where z = 1)\norder by 1`;
  const slowest = await everywhere(sql, 'pg', 37);
  assert.ok(slowest < BUDGET, `${slowest.toFixed(1)} ms`);
});
