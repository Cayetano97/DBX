// Cutting SQL text into the pieces that are sent to the server. Two cuts, because the engines differ:
//  - `splitScript`: the units a script runs as. PostgreSQL and SQLite run one statement at a time (cut at `;`); SQL Server runs
//    batches (cut at `GO` lines), because a batch is also the scope of its variables: DECLARE @x ... ; SELECT @x. MySQL cuts at `;`
//    or at what a `DELIMITER` line says, and Oracle at `;` except in PL/SQL units, which go on to the line with a lone `/`.
//  - `statementAt`: the statement under the cursor, for "run this one".
// Both are tolerant: text that is not valid SQL is still cut somewhere sensible. Pure.
import { dialectInfo } from './dialect.ts';
import { tokenize, upper, type Dialect, type Token } from './tokenize.ts';

export interface Unit {
  /** `[start, end)` in the source text, without the terminator and the whitespace around it. */
  start: number;
  end: number;
  text: string;
  /** Offset just past the terminator (`;`) when there is one; what the cursor may rest on and still mean this unit. */
  reach: number;
}

const significant = (tokens: Token[]): boolean => tokens.some((t) => t.kind !== 'comment');

function makeUnit(text: string, tokens: Token[], reach: number): Unit | undefined {
  if (!significant(tokens)) return undefined;
  const start = tokens[0].start;
  const end = tokens[tokens.length - 1].end;
  return { start, end, text: text.slice(start, end), reach: Math.max(reach, end) };
}

export interface GoLine {
  /** Where the line starts, and where it ends (before the line break). */
  lineStart: number;
  lineEnd: number;
}

/** Lines that hold only `GO` (with an optional repeat count and a trailing comment): where SQL Server batches end. Keyed by token index. */
export function goLines(text: string, tokens: Token[]): Map<number, GoLine> {
  const found = new Map<number, GoLine>();
  tokens.forEach((token, index) => {
    if (token.kind !== 'word' || token.end - token.start !== 2 || upper(text, token) !== 'GO') return;
    let lineStart = token.start;
    while (lineStart > 0 && text.charCodeAt(lineStart - 1) !== 10 && text.charCodeAt(lineStart - 1) !== 13) lineStart--;
    if (text.slice(lineStart, token.start).trim() !== '') return;
    let lineEnd = token.end;
    while (lineEnd < text.length && text.charCodeAt(lineEnd) !== 10 && text.charCodeAt(lineEnd) !== 13) lineEnd++;
    if (!/^[ \t]*(\d+[ \t]*)?(--.*)?$/.test(text.slice(token.end, lineEnd))) return;
    found.set(index, { lineStart, lineEnd });
  });
  return found;
}

/** The first word after `index`, upper-cased, or '' when something else (or nothing) comes next. */
function nextWord(text: string, tokens: Token[], index: number): string {
  for (let i = index + 1; i < tokens.length; i++) {
    if (tokens[i].kind === 'comment') continue;
    return tokens[i].kind === 'word' ? upper(text, tokens[i]) : '';
  }
  return '';
}

/** The next token that is not a comment, or undefined at the end. */
function nextToken(tokens: Token[], index: number): Token | undefined {
  for (let i = index + 1; i < tokens.length; i++) if (tokens[i].kind !== 'comment') return tokens[i];
  return undefined;
}

/** Whether the BEGIN at `index` opens a block (BEGIN TRANSACTION does not: it has no END). */
function opensBlock(text: string, tokens: Token[], index: number, dialect: Dialect): boolean {
  const word = nextWord(text, tokens, index);
  if (dialect === 'pg') return word === 'ATOMIC';
  if (dialect === 'mysql' || dialect === 'sqlite') {
    // BEGIN alone, or BEGIN WORK / TRANSACTION / DEFERRED..., starts a transaction; a trigger or a stored program has a statement after it
    const next = nextToken(tokens, index);
    if (!next || next.kind === 'punct') return false;
    return !['WORK', 'TRANSACTION', 'DEFERRED', 'IMMEDIATE', 'EXCLUSIVE'].includes(word);
  }
  return !['TRAN', 'TRANSACTION', 'DISTRIBUTED', 'DIALOG', 'CONVERSATION'].includes(word);
}

/**
 * Cuts the tokens at `;` that are not inside parentheses or a BEGIN ... END block. In SQL Server `GO` lines cut too (and
 * are not part of any unit).
 */
function cutAtSemicolons(text: string, tokens: Token[], dialect: Dialect): Unit[] {
  const go = dialectInfo(dialect).scriptMode === 'batches' ? goLines(text, tokens) : new Map<number, GoLine>();
  const units: Unit[] = [];
  let current: Token[] = [];
  let parens = 0;
  let blocks = 0;
  let cases = 0;
  let skipUntil = 0;
  // the CASE after END (MySQL's END CASE) closes a statement, it does not open one
  let skipCase = false;
  const flush = (reach: number): void => {
    const unit = makeUnit(text, current, reach);
    if (unit) units.push(unit);
    current = [];
    parens = 0;
    blocks = 0;
    cases = 0;
    skipCase = false;
  };
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (token.start < skipUntil) continue; // the rest of a GO line
    const separator = go.get(i);
    if (separator) {
      flush(separator.lineStart);
      skipUntil = separator.lineEnd;
      continue;
    }
    if (token.kind === 'punct') {
      const c = text.charCodeAt(token.start);
      if (c === 40) parens++;
      else if (c === 41 && parens > 0) parens--;
      else if (c === 59 && parens === 0 && blocks === 0) {
        flush(token.end);
        continue;
      }
    } else if (token.kind === 'word') {
      const word = upper(text, token);
      if (word === 'BEGIN' && opensBlock(text, tokens, i, dialect)) blocks++;
      else if (word === 'CASE' && skipCase) skipCase = false;
      else if (word === 'CASE' && blocks > 0) cases++;
      else if (word === 'END' && blocks > 0) {
        const after = nextWord(text, tokens, i);
        if (dialect === 'mysql' && ['IF', 'LOOP', 'WHILE', 'REPEAT'].includes(after)) {
          // END IF, END LOOP... close an IF or a loop of a stored program, not its BEGIN
        } else if (cases > 0) {
          cases--;
          skipCase = after === 'CASE';
        } else blocks--;
      }
    }
    current.push(token);
  }
  flush(text.length);
  return units;
}

/** SQL Server: the text between `GO` lines. */
function cutAtGo(text: string, tokens: Token[]): Unit[] {
  const go = goLines(text, tokens);
  const units: Unit[] = [];
  let current: Token[] = [];
  let skipUntil = 0;
  const flush = (reach: number): void => {
    const unit = makeUnit(text, current, reach);
    if (unit) units.push(unit);
    current = [];
  };
  tokens.forEach((token, i) => {
    if (token.start < skipUntil) return;
    const separator = go.get(i);
    if (separator) {
      flush(separator.lineStart);
      skipUntil = separator.lineEnd;
    } else current.push(token);
  });
  flush(text.length);
  return units;
}

// ---- MySQL: DELIMITER ----------------------------------------------------------------------------------------------------------

/** A `DELIMITER xx` line (a command of the mysql client, not of the server): where it starts and ends, and what it sets. */
interface DelimiterLine {
  lineStart: number;
  lineEnd: number;
  delimiter: string;
}

function delimiterLines(text: string, tokens: Token[]): DelimiterLine[] {
  const found: DelimiterLine[] = [];
  const pattern = /^[ \t]*delimiter[ \t]+(\S+)[ \t]*$/gim;
  for (let m = pattern.exec(text); m; m = pattern.exec(text)) {
    const lineStart = m.index;
    // a line inside a string or a comment is not a command
    if (tokens.some((t) => (t.kind === 'string' || t.kind === 'comment' || t.kind === 'quoted') && t.start < lineStart && lineStart < t.end)) continue;
    found.push({ lineStart, lineEnd: lineStart + m[0].length, delimiter: m[1] });
  }
  return found;
}

/**
 * MySQL: cut at `;`, or at the delimiter a `DELIMITER` line has set (a stored program has `;` inside and is cut at its own delimiter,
 * `$$` or `//`). The `DELIMITER` lines are commands for the client and go no further.
 */
function cutMysql(text: string, dialect: Dialect): Unit[] {
  const lines = delimiterLines(text, tokenize(text, dialect));
  if (lines.length === 0) return cutAtSemicolons(text, tokenize(text, dialect), dialect);
  const units: Unit[] = [];
  let from = 0;
  let delimiter = ';';
  const segment = (to: number): void => {
    const piece = text.slice(from, to);
    const shift = (unit: Unit): Unit => ({ ...unit, start: unit.start + from, end: unit.end + from, reach: unit.reach + from });
    const tokens = tokenize(piece, dialect);
    if (delimiter === ';') {
      units.push(...cutAtSemicolons(piece, tokens, dialect).map(shift));
      return;
    }
    // a delimiter of its own: found as text, outside strings, names and comments
    let current: Token[] = [];
    let skipUntil = 0;
    const flush = (reach: number): void => {
      const unit = makeUnit(piece, current, reach);
      if (unit) units.push(shift(unit));
      current = [];
    };
    for (const token of tokens) {
      if (token.start < skipUntil) continue;
      if (token.kind !== 'punct' && token.kind !== 'word') {
        current.push(token);
        continue;
      }
      // the delimiter may stand inside what the tokenizer took for one word (`END$$`)
      let at = token.start;
      for (let found = piece.indexOf(delimiter, at); found !== -1 && found < token.end; found = piece.indexOf(delimiter, at)) {
        if (found > at) current.push({ kind: token.kind, start: at, end: found });
        flush(found + delimiter.length);
        at = found + delimiter.length;
      }
      if (at < token.end) current.push({ kind: token.kind, start: at, end: token.end });
      skipUntil = Math.max(skipUntil, at);
    }
    flush(piece.length);
  };
  for (const line of lines) {
    segment(line.lineStart);
    delimiter = line.delimiter;
    from = line.lineEnd;
  }
  segment(text.length);
  return units;
}

// ---- Oracle: PL/SQL ------------------------------------------------------------------------------------------------------------

/** Lines that hold only `/`: where SQL*Plus ends a PL/SQL unit. Keyed by token index. */
function slashLines(text: string, tokens: Token[]): Map<number, GoLine> {
  const found = new Map<number, GoLine>();
  tokens.forEach((token, index) => {
    if (token.kind !== 'punct' || token.end - token.start !== 1 || text.charCodeAt(token.start) !== 47) return;
    let lineStart = token.start;
    while (lineStart > 0 && text.charCodeAt(lineStart - 1) !== 10 && text.charCodeAt(lineStart - 1) !== 13) lineStart--;
    if (text.slice(lineStart, token.start).trim() !== '') return;
    let lineEnd = token.end;
    while (lineEnd < text.length && text.charCodeAt(lineEnd) !== 10 && text.charCodeAt(lineEnd) !== 13) lineEnd++;
    if (text.slice(token.end, lineEnd).trim() !== '') return;
    found.set(index, { lineStart, lineEnd });
  });
  return found;
}

/** What starts a PL/SQL unit: a block, or the creation of something that has a body. `tokens` start at the first token of the unit. */
function startsPlsql(text: string, tokens: Token[]): boolean {
  const words: string[] = [];
  for (const token of tokens) {
    if (token.kind === 'comment') continue;
    if (token.kind !== 'word') break;
    words.push(upper(text, token));
    if (words.length === 8) break;
  }
  if (words[0] === 'BEGIN' || words[0] === 'DECLARE') return true;
  if (words[0] !== 'CREATE') return false;
  let i = 1;
  if (words[i] === 'OR' && words[i + 1] === 'REPLACE') i += 2;
  if (words[i] === 'EDITIONABLE' || words[i] === 'NONEDITIONABLE') i++;
  const kind = words[i];
  if (kind === 'PROCEDURE' || kind === 'FUNCTION' || kind === 'PACKAGE' || kind === 'TRIGGER') return true;
  if (kind === 'TYPE') return words[i + 1] === 'BODY' || words.slice(i, i + 6).includes('OBJECT');
  return false;
}

/**
 * Oracle: statements are cut at `;` (which is not sent: Oracle refuses it on a plain statement). A PL/SQL unit keeps its own `;`
 * (`END;` needs it) and ends when its blocks are closed, or at a line with only `/`, which also ends any statement.
 */
function cutOracle(text: string, tokens: Token[]): Unit[] {
  const slashes = slashLines(text, tokens);
  const units: Unit[] = [];
  let current: Token[] = [];
  let skipUntil = 0;
  // inside a PL/SQL unit
  let plsql = false;
  let parens = 0;
  // BEGIN ... END blocks open, and packages or compound triggers (they end with an END too)
  let stack = 0;
  // subprograms (and a DECLARE section) that have said IS or AS and have not yet got to their BEGIN
  let pending = 0;
  let sawSub = false;
  let sawPackage = false;
  let cases = 0;
  let skipCase = false;
  let started = false;
  const reset = (): void => {
    current = [];
    started = false;
    plsql = false;
    parens = 0;
    stack = 0;
    pending = 0;
    sawSub = false;
    sawPackage = false;
    cases = 0;
    skipCase = false;
  };
  const flush = (reach: number): void => {
    const unit = makeUnit(text, current, reach);
    if (unit) units.push(unit);
    reset();
  };
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (token.start < skipUntil) continue;
    const slash = slashes.get(i);
    if (slash) {
      flush(slash.lineStart);
      skipUntil = slash.lineEnd;
      continue;
    }
    if (!started && token.kind !== 'comment') {
      started = true;
      plsql = startsPlsql(text, tokens.slice(i));
      if (plsql && upper(text, token) === 'DECLARE') pending = 1;
    }
    if (token.kind === 'punct') {
      const c = text.charCodeAt(token.start);
      if (c === 40) parens++;
      else if (c === 41 && parens > 0) parens--;
      else if (c === 59 && parens === 0) {
        if (!plsql) {
          flush(token.end);
          continue;
        }
        sawSub = false;
        current.push(token);
        if (stack === 0 && pending === 0) flush(token.end);
        continue;
      }
    } else if (token.kind === 'word' && plsql) {
      const word = upper(text, token);
      const after = nextWord(text, tokens, i);
      if (word === 'PROCEDURE' || word === 'FUNCTION') sawSub = true;
      else if ((word === 'PACKAGE' || (word === 'TYPE' && after === 'BODY')) && current.length < 8) sawPackage = true;
      else if ((word === 'IS' || word === 'AS') && sawSub) {
        sawSub = false;
        pending++;
      } else if ((word === 'IS' || word === 'AS') && sawPackage) {
        sawPackage = false;
        stack++;
      } else if (word === 'COMPOUND' && after === 'TRIGGER') stack++;
      else if (word === 'BEGIN') {
        stack++;
        if (pending > 0) pending--;
      } else if (word === 'CASE' && skipCase) skipCase = false;
      else if (word === 'CASE') cases++;
      else if (word === 'END' && stack > 0) {
        if (after === 'IF' || after === 'LOOP') {
          // closes an IF or a loop: nothing a BEGIN opened
        } else if (cases > 0) {
          cases--;
          skipCase = after === 'CASE';
        } else stack--;
      }
    }
    current.push(token);
  }
  flush(text.length);
  return units;
}

/** The units a script is run as, in order: statements, or batches for SQL Server. Empty ones (only comments) are left out. */
export function splitScript(text: string, dialect: Dialect): Unit[] {
  switch (dialectInfo(dialect).scriptMode) {
    case 'batches':
      return cutAtGo(text, tokenize(text, dialect));
    case 'delimiter':
      return cutMysql(text, dialect);
    case 'plsql':
      return cutOracle(text, tokenize(text, dialect));
    default:
      return cutAtSemicolons(text, tokenize(text, dialect), dialect);
  }
}

/** The statement the cursor is in (or just after, or closest to): cut at `;` (and, in SQL Server, at `GO`). */
export function statementAt(text: string, offset: number, dialect: Dialect): Unit | undefined {
  const units = dialectInfo(dialect).scriptMode === 'batches' ? cutAtSemicolons(text, tokenize(text, dialect), dialect) : splitScript(text, dialect);
  if (units.length === 0) return undefined;
  const inside = units.find((u) => offset >= u.start && offset <= u.reach);
  if (inside) return inside;
  const before = [...units].reverse().find((u) => u.reach <= offset);
  return before ?? units[0];
}

/** One line of what a unit says, for lists and messages. */
export function summarize(sql: string, max = 80): string {
  const line = sql
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find((l) => l !== '' && !l.startsWith('--'));
  const text = (line ?? sql.trim()).replace(/\s+/g, ' ');
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

/** Statements that change what the catalog lists (tables, views, columns, ...). */
const SCHEMA_WORDS = new Set(['CREATE', 'ALTER', 'DROP', 'TRUNCATE', 'RENAME', 'COMMENT']);

/** Whether running this statement may leave the object tree out of date. */
export function changesSchema(text: string, dialect: Dialect): boolean {
  const tokens = tokenize(text, dialect);
  const first = tokens.find((t) => t.kind !== 'comment');
  if (!first || first.kind !== 'word') return false;
  const word = upper(text, first);
  if (SCHEMA_WORDS.has(word)) return true;
  // SELECT ... INTO makes a table.
  return word === 'SELECT' && tokens.some((t) => t.kind === 'word' && upper(text, t) === 'INTO');
}
