// Parameters in the text of a query: `:name` (PostgreSQL, MySQL, SQLite, Oracle) and `@name` (SQL Server), asked for when the query runs and
// written into it as literals. They are found with the tokenizer, so a marker inside a string, a comment or a quoted name is not one, and `::`
// casts, `:=` assignments, T-SQL variables the batch declares and a trigger's `:new` and `:old` are left alone. Pure.
import { literal } from '../ddl/script.ts';
import { tokenize, type Dialect } from './tokenize.ts';

export interface ParamUse {
  name: string;
  /** Offsets of the marker and the name: `[start, end)` of `:name` or `@name`. */
  start: number;
  end: number;
}

/** Words that start a statement that a T-SQL variable is declared in or that has parameters of its own. */
const DECLARING = /^(declare|create|alter)$/i;
/** Words that end what a `DECLARE` lists. */
const ENDS_DECLARE = /^(set|select|insert|update|delete|merge|if|while|begin|exec|execute|print|return|with|open|fetch|close|deallocate|use|drop|truncate|raiserror|throw|goto)$/i;

/** The parameters the text asks for, in the order they appear (a name used twice is two uses). */
export function findParameters(text: string, dialect: Dialect): ParamUse[] {
  const tokens = tokenize(text, dialect);
  const uses: ParamUse[] = [];
  if (dialect === 'mssql') {
    // A procedure or function being created has parameters of its own, and DECLARE makes variables: neither is asked for
    const first = tokens.find((t) => t.kind !== 'comment');
    if (first && first.kind === 'word' && /^(create|alter)$/i.test(text.slice(first.start, first.end))) return [];
    const declared = new Set<string>();
    for (let i = 0; i < tokens.length; i++) {
      const t = tokens[i];
      if (t.kind !== 'word' || !DECLARING.test(text.slice(t.start, t.end)) || !/^declare$/i.test(text.slice(t.start, t.end))) continue;
      for (let j = i + 1; j < tokens.length; j++) {
        const u = tokens[j];
        const word = u.kind === 'word' ? text.slice(u.start, u.end) : '';
        if ((u.kind === 'punct' && text[u.start] === ';') || ENDS_DECLARE.test(word) || /^declare$/i.test(word)) break;
        if (word.startsWith('@')) declared.add(word.toLowerCase());
      }
    }
    for (const t of tokens) {
      if (t.kind !== 'word') continue;
      const word = text.slice(t.start, t.end);
      if (word.length < 2 || word[0] !== '@' || word[1] === '@' || declared.has(word.toLowerCase())) continue;
      uses.push({ name: word.slice(1), start: t.start, end: t.end });
    }
    return uses;
  }
  for (let i = 0; i < tokens.length - 1; i++) {
    const colon = tokens[i];
    const name = tokens[i + 1];
    if (colon.kind !== 'punct' || text[colon.start] !== ':' || colon.end - colon.start !== 1) continue;
    if (name.kind !== 'word' || name.start !== colon.end) continue;
    const before = tokens[i - 1];
    // `x::int`, `x:=1`, `a:b`: a colon next to a word or another colon is not a marker
    if (before && before.end === colon.start && (before.kind === 'word' || before.kind === 'number' || before.kind === 'quoted' || (before.kind === 'punct' && text[before.start] === ':'))) continue;
    const word = text.slice(name.start, name.end);
    if (/^\d/.test(word)) continue;
    if (dialect === 'oracle' && /^(new|old|parent)$/i.test(word)) continue;
    uses.push({ name: word, start: colon.start, end: name.end });
  }
  return uses;
}

/** The names, each once, in the order they first appear. */
export const parameterNames = (uses: readonly ParamUse[]): string[] => [...new Set(uses.map((u) => u.name))];

const NUMBER = /^[+-]?(\d+(\.\d*)?|\.\d+)([eE][+-]?\d+)?$/;

/**
 * What a typed value becomes in the SQL: a number as a number, `null` as NULL, `true` and `false` as the engine's booleans, anything else
 * as text. A value that starts with `=` is SQL itself (`=now()`, `=(select max(id) from t)`), for what a literal cannot say.
 */
export function parameterLiteral(dialect: Dialect, raw: string): string {
  if (raw.startsWith('=')) return raw.slice(1).trim() === '' ? 'NULL' : raw.slice(1).trim();
  const text = raw.trim();
  if (/^null$/i.test(text)) return 'NULL';
  if (NUMBER.test(text)) return text;
  if (/^(true|false)$/i.test(text)) {
    const yes = /^true$/i.test(text);
    return dialect === 'mssql' || dialect === 'oracle' ? (yes ? '1' : '0') : yes ? 'TRUE' : 'FALSE';
  }
  return literal(dialect, raw);
}

/** The text with every use replaced by the literal of the value given for its name. */
export function substituteParameters(text: string, uses: readonly ParamUse[], dialect: Dialect, values: ReadonlyMap<string, string>): string {
  let out = text;
  for (const use of [...uses].sort((a, b) => b.start - a.start)) {
    const value = values.get(use.name);
    if (value === undefined) continue;
    out = out.slice(0, use.start) + parameterLiteral(dialect, value) + out.slice(use.end);
  }
  return out;
}
