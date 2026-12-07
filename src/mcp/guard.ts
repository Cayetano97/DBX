// What the MCP server lets through to a database. It is the first of three layers (the others are a read-only transaction where the engine has one and
// a rollback whatever happens): one statement, and one that starts like a query. It reads the first words, not the whole grammar, and when in doubt it
// refuses: a refusal costs the model one more try, a missed write costs a table. Pure.
import { isReadOnlyStatement } from '../sql/readOnly.ts';
import { cleanStatement } from '../sql/plan.ts';
import { splitScript } from '../sql/split.ts';
import type { EngineKind } from '../worker/protocol.ts';

export type Checked = { ok: true; statement: string } | { ok: false; reason: string };

/** The statements that only read, by their first word. `SET` and `USE` are left out on purpose: they change what the session is, not what it reads. */
const QUERY_WORDS = new Set(['select', 'with', 'values', 'table', 'show', 'describe', 'desc', 'explain']);

const FIRST_WORD = /^[(\s]*([a-z_]+)/i;

export function checkQuery(engine: EngineKind, sql: string): Checked {
  const text = sql.trim();
  if (text === '') return { ok: false, reason: 'The query is empty.' };
  if (text.length > 100_000) return { ok: false, reason: 'The query is longer than 100,000 characters.' };
  const units = splitScript(text, engine).filter((u) => cleanStatement(u.text) !== '');
  if (units.length !== 1) return { ok: false, reason: 'Send one statement at a time.' };
  const statement = cleanStatement(units[0].text);
  const stripped = statement.replace(/^(\s|--[^\n]*(\n|$)|\/\*[\s\S]*?\*\/)+/, '');
  const word = FIRST_WORD.exec(stripped)?.[1].toLowerCase();
  if (!word || !QUERY_WORDS.has(word)) return { ok: false, reason: 'Only queries are allowed: a statement that starts with SELECT, WITH, VALUES, TABLE, SHOW, DESCRIBE or EXPLAIN.' };
  if (!isReadOnlyStatement(statement)) return { ok: false, reason: 'This statement can change data or structure (or looks like it can), and this connection is read-only.' };
  return { ok: true, statement };
}

/**
 * What is sent for a query that has passed `checkQuery`: inside a transaction that cannot write where the engine has one, and rolled back at the end
 * (SQL Server cannot say "read only", so there the rollback is what undoes a write that got past the words). `pick` is the statement that is the query.
 */
export function readOnlyUnits(engine: EngineKind, statement: string): { units: string[]; pick: number } {
  switch (engine) {
    case 'pg':
      return { units: ['BEGIN READ ONLY', statement, 'ROLLBACK'], pick: 1 };
    case 'mysql':
      return { units: ['START TRANSACTION READ ONLY', statement, 'ROLLBACK'], pick: 1 };
    case 'mssql':
      return { units: ['BEGIN TRANSACTION', statement, 'ROLLBACK TRANSACTION'], pick: 1 };
    case 'oracle':
      return { units: ['SET TRANSACTION READ ONLY', statement, 'ROLLBACK'], pick: 1 };
    case 'sqlite':
      return { units: ['PRAGMA query_only = ON', statement], pick: 1 };
  }
}

/** Names the model gave for a schema or a table: refused when they are not plain names (they are looked up in the catalog, never put in SQL, but a clear error beats an empty answer). */
export const plainName = (name: unknown): name is string => typeof name === 'string' && name.length > 0 && name.length <= 256 && !/[\u0000-\u001F]/.test(name);
