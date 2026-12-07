// Reading what surrounds the cursor in a SQL text: which statement it is in, which word is being typed, what the tables of
// that statement are called, and what kind of thing is expected at that point. It works on half-typed SQL (the normal case
// while completing) with the tolerant tokenizer and a light structure of the statement: blocks (a statement, a subquery, a
// UNION branch), their clauses and the things in FROM. It never fails on text it cannot make sense of; it knows less.
// Pure: no VS Code, no database.
import { dialectInfo } from '../sql/dialect.ts';
import { foldUnquoted } from '../sql/names.ts';
import { goLines } from '../sql/split.ts';
import { tokenize, type Dialect, type Token } from '../sql/tokenize.ts';
import { FORMAT_KEYWORDS, RESERVED } from './vocab.ts';

export interface Name {
  text: string;
  quoted: boolean;
}

export interface Tok {
  kind: Token['kind'];
  start: number;
  end: number;
  /** Upper-case text of a word; '' for the rest. */
  up: string;
  /** The character of punctuation; '' for the rest. */
  ch: string;
  /** A line break lies between the previous token (comments included) and this one. */
  nl: boolean;
}

export type StatementKind = 'select' | 'insert' | 'update' | 'delete' | 'merge' | 'values' | 'create' | 'alter' | 'drop' | 'truncate' | 'other' | 'empty';

export type ClauseKind =
  | 'select' | 'from' | 'where' | 'group' | 'having' | 'window' | 'order' | 'limit' | 'tail'
  | 'insert' | 'into' | 'values' | 'update' | 'set' | 'delete' | 'merge' | 'using' | 'on' | 'when' | 'returning' | 'output' | 'conflict';

export interface Clause {
  kind: ClauseKind;
  /** Token index of the keyword, one past its last word, and one past the clause. */
  kw: number;
  kwEnd: number;
  to: number;
}

export interface SourceRef {
  kind: 'table' | 'subquery' | 'function';
  /** The name as written, split at the dots (for a table or a function). */
  path: Name[];
  alias?: Name;
  /** `AS t(a, b)`. */
  columnAliases?: Name[];
  /** What a subquery selects. */
  block?: Block;
  /** Token index where it is written. */
  at?: number;
}

export interface Cte {
  name: Name;
  columns?: Name[];
  body?: Block;
}

export interface Block {
  /** Token range of the content: `from` is the first token, `to` one past the last (the closing parenthesis, a set operator, the end). */
  from: number;
  to: number;
  /** Index of the `(` of a subquery; -1 for a statement. */
  open: number;
  kind: StatementKind;
  clauses: Clause[];
  children: Block[];
  /** The block that contains this one, wherever it is written. */
  lexParent?: Block;
  /** The block whose tables this one can see (a correlated subquery sees the query around it; a derived table does not). */
  outer?: Block;
  ctes: Cte[];
  /** This block is the body of that common table expression. */
  cteOwner?: { block: Block; index: number; recursive: boolean };
  /** The branch of a UNION this one follows. */
  prevBranch?: Block;
  /** The tokens before this one are a WITH list. */
  mainFrom: number;
}

export interface Output {
  name?: string;
  /** `*` or `alias.*`: the columns of every table (or of that one). */
  star?: Name[];
}

export type Slot =
  | 'statement' // start of a statement
  | 'table' // the name of a table or view (or a schema in front of one)
  | 'column' // an operand: columns, functions, values
  | 'value' // an operand where columns make no sense (VALUES, LIMIT)
  | 'after-operand' // after a complete operand or table: operators and the next clause
  | 'column-list' // a column of a table that was named just before
  | 'type' // a data type
  | 'routine' // a procedure or function to call
  | 'none';

export interface Parsed {
  text: string;
  dialect: Dialect;
  tokens: Tok[];
  roots: Block[];
}

export interface CallInfo {
  /** The function name as written. */
  path: Name[];
  /** Which argument the cursor is in, from 0. */
  arg: number;
  /** Token index of the `(`. */
  open: number;
}

export interface Analysis {
  dialect: Dialect;
  text: string;
  offset: number;
  /** `[start, end)` of the statement the cursor is in. */
  statement: { start: number; end: number };
  word: {
    start: number;
    end: number;
    /** What has been typed of it, before the cursor, without the quote. */
    prefix: string;
    /** The quote the word was opened with: `"` or `[`. */
    quote: '"' | '[' | '`' | '';
    /** There is a word at the cursor. */
    typing: boolean;
  };
  /** The dotted names in front of the word: `a.b.` is `[a, b]`. */
  qualifier: Name[];
  slot: Slot;
  clause: ClauseKind | undefined;
  stmt: StatementKind;
  parsed: Parsed;
  block: Block;
  /** Index (in `parsed.tokens`) of the first token at or after what is being typed. */
  k: number;
  /** The last tokens before what is being typed, newest last (at most four). */
  before: Tok[];
  /** The table a `column-list` slot lists the columns of. */
  listOf?: SourceRef;
  /** The `@variables` seen in the statement (SQL Server). */
  variables: string[];
  /** How many reserved words nearby are written in upper and in lower case. */
  upperWords: number;
  lowerWords: number;
}

// ---- small helpers ------------------------------------------------------------------------------------------------------

const isNameTok = (t: Tok | undefined): t is Tok => t !== undefined && (t.kind === 'word' || t.kind === 'quoted');
/** Like `isNameTok`, without narrowing the token when it is not a name. */
const hasName = (t: Tok | undefined): boolean => t !== undefined && (t.kind === 'word' || t.kind === 'quoted');

function unquote(raw: string): string {
  const open = raw[0];
  if (open === '"') return (raw.length > 1 && raw.endsWith('"') ? raw.slice(1, -1) : raw.slice(1)).replaceAll('""', '"');
  if (open === '`') return (raw.length > 1 && raw.endsWith('`') ? raw.slice(1, -1) : raw.slice(1)).replaceAll('``', '`');
  if (open === '[') return (raw.length > 1 && raw.endsWith(']') ? raw.slice(1, -1) : raw.slice(1)).replaceAll(']]', ']');
  return raw;
}

export function nameOf(text: string, t: Tok): Name {
  const raw = text.slice(t.start, t.end);
  return t.kind === 'quoted' ? { text: unquote(raw), quoted: true } : { text: raw, quoted: false };
}

/** How a name is compared: PostgreSQL folds unquoted names to lower case and Oracle to upper case; the other engines ignore case. */
export function fold(dialect: Dialect, name: Name): string {
  const info = dialectInfo(dialect);
  if (!info.caseSensitiveQuoted) return name.text.toLowerCase();
  return name.quoted ? name.text : foldUnquoted(dialect, name.text);
}

/** Whether a token is closed: a cursor right after the closing quote is outside it, one at the end of a comment that has no end is not. */
function isTerminated(text: string, t: Token): boolean {
  if (t.kind === 'comment') return text.charCodeAt(t.start + 1) === 42 && t.end - t.start >= 4 && text.endsWith('*/', t.end);
  const first = text.charCodeAt(t.start);
  if (first === 36) {
    const tag = text.slice(t.start, text.indexOf('$', t.start + 1) + 1);
    return t.end - t.start >= tag.length * 2 && text.endsWith(tag, t.end);
  }
  const backslash = first === 69 || first === 101;
  const open = backslash ? t.start + 1 : t.start;
  const close = text.charCodeAt(open) === 91 ? 93 : text.charCodeAt(open);
  let i = open + 1;
  while (i < t.end) {
    const c = text.charCodeAt(i);
    if (backslash && c === 92) {
      i += 2;
      continue;
    }
    if (c === close) {
      if (i + 1 < t.end && text.charCodeAt(i + 1) === close) {
        i += 2;
        continue;
      }
      return true;
    }
    i++;
  }
  return false;
}

// ---- cutting the text into statements -------------------------------------------------------------------------------------

interface Region {
  /** Raw tokens (comments included) of the statement. */
  tokens: Token[];
  start: number;
  end: number;
  /** Where the SQL Server batch the statement is in begins (variables live that long). */
  batchStart: number;
}

/**
 * The statement the offset is in. Unlike running a script, editing is cut at every `;` (a missing parenthesis must not
 * glue the next statement to this one) and `BEGIN ... END` is not a unit: the statements inside are the ones typed.
 * A cursor right after a `;` is in the next statement.
 */
function regionAt(text: string, tokens: Token[], offset: number, dialect: Dialect): Region | undefined {
  const go = dialect === 'mssql' ? goLines(text, tokens) : new Map<number, { lineStart: number; lineEnd: number }>();
  const cuts: { start: number; end: number; first: number; go: boolean }[] = [];
  tokens.forEach((token, i) => {
    const separator = go.get(i);
    if (separator) cuts.push({ start: separator.lineStart, end: separator.lineEnd, first: i, go: true });
    else if (token.kind === 'punct' && text.charCodeAt(token.start) === 59) cuts.push({ start: token.start, end: token.end, first: i, go: false });
  });
  let lo = 0;
  let loToken = 0;
  let batchStart = 0;
  for (const cut of cuts) {
    if (offset <= cut.start) return { tokens: tokens.slice(loToken, cut.first), start: lo, end: cut.start, batchStart };
    if (offset < cut.end) return undefined; // on the terminator itself
    lo = cut.end;
    if (cut.go) batchStart = cut.end;
    loToken = cut.first + 1;
    while (loToken < tokens.length && tokens[loToken].start < cut.end) loToken++; // the rest of a GO line
  }
  return { tokens: tokens.slice(loToken), start: lo, end: text.length, batchStart };
}

function makeTokens(text: string, raw: Token[], skip: Token | undefined): Tok[] {
  const out: Tok[] = [];
  let prevEnd = -1;
  for (const token of raw) {
    if (token.kind === 'comment' || token === skip) continue;
    out.push({
      kind: token.kind,
      start: token.start,
      end: token.end,
      up: token.kind === 'word' ? text.slice(token.start, token.end).toUpperCase() : '',
      ch: token.kind === 'punct' ? text[token.start] : '',
      nl: prevEnd >= 0 && /[\r\n]/.test(text.slice(prevEnd, token.start)),
    });
    prevEnd = token.end;
  }
  return out;
}

// ---- parsing the statement --------------------------------------------------------------------------------------------------

const SET_OPS = new Set(['UNION', 'INTERSECT', 'EXCEPT']);
const JOINERS = new Set(['JOIN', 'INNER', 'LEFT', 'RIGHT', 'FULL', 'CROSS', 'NATURAL', 'OUTER', 'APPLY']);
const ALIAS_STOP = new Set([
  ...JOINERS, 'ON', 'USING', 'WHERE', 'GROUP', 'ORDER', 'HAVING', 'LIMIT', 'OFFSET', 'FETCH', 'FOR', 'UNION', 'INTERSECT', 'EXCEPT', 'WINDOW', 'SET',
  'RETURNING', 'OUTPUT', 'VALUES', 'WHEN', 'TABLESAMPLE', 'WITH', 'PIVOT', 'UNPIVOT', 'SELECT', 'INTO', 'FROM', 'LATERAL', 'ONLY',
]);
// Words that expect an operand after them: a name that follows one of these is not an alias.
const OPERATOR_WORDS = new Set(['AND', 'OR', 'NOT', 'IN', 'IS', 'LIKE', 'ILIKE', 'BETWEEN', 'THEN', 'ELSE', 'WHEN', 'CASE', 'DISTINCT', 'ALL', 'ANY', 'SOME', 'SIMILAR', 'ESCAPE']);

// SQL Server does not need a `;`: a statement keyword that starts a line, after something that is complete, begins a statement.
export const RESTART = new Set([
  'SELECT', 'INSERT', 'UPDATE', 'DELETE', 'MERGE', 'WITH', 'CREATE', 'ALTER', 'DROP', 'TRUNCATE', 'EXEC', 'EXECUTE', 'DECLARE', 'SET', 'PRINT', 'RETURN', 'IF',
  'WHILE', 'BEGIN', 'END', 'USE', 'GRANT', 'REVOKE', 'COMMIT', 'ROLLBACK', 'RAISERROR', 'THROW',
]);
// Words after which a statement is not complete yet.
export const CONTINUES = new Set([
  'SELECT', 'FROM', 'JOIN', 'INNER', 'LEFT', 'RIGHT', 'FULL', 'CROSS', 'OUTER', 'NATURAL', 'ON', 'USING', 'WHERE', 'AND', 'OR', 'NOT', 'IN', 'IS', 'LIKE', 'BETWEEN',
  'AS', 'BY', 'GROUP', 'ORDER', 'HAVING', 'UNION', 'ALL', 'INTERSECT', 'EXCEPT', 'INTO', 'VALUES', 'SET', 'THEN', 'ELSE', 'WHEN', 'CASE', 'DISTINCT', 'TOP', 'EXISTS',
  'ANY', 'SOME', 'OVER', 'WITH', 'UPDATE', 'DELETE', 'INSERT', 'TABLE', 'VIEW', 'INDEX', 'ALTER', 'CREATE', 'DROP', 'TRUNCATE', 'EXEC', 'EXECUTE', 'DECLARE', 'IF',
  'WHILE', 'OFFSET', 'FETCH', 'NEXT', 'FOR', 'APPLY', 'RETURN', 'PRINT', 'BEGIN', 'MERGE', 'USE',
]);

const SUBQUERY_START = new Set(['SELECT', 'WITH', 'VALUES']);

const FIRST_WORD_KIND: Record<string, StatementKind> = {
  SELECT: 'select', INSERT: 'insert', UPDATE: 'update', DELETE: 'delete', MERGE: 'merge', VALUES: 'values', CREATE: 'create', ALTER: 'alter', DROP: 'drop', TRUNCATE: 'truncate',
};

const isAliasWord = (p: Parsed, t: Tok | undefined): t is Tok =>
  isNameTok(t) && !(t.kind === 'word' && (RESERVED[p.dialect].has(t.up) || ALIAS_STOP.has(t.up)));

class Scanner {
  readonly p: Parsed;

  constructor(p: Parsed) {
    this.p = p;
  }

  private get tokens(): Tok[] {
    return this.p.tokens;
  }

  /** The index of the `)` that closes the `(` at `open`, or `to` when it is not closed. */
  matchParen(open: number, to: number): number {
    let depth = 0;
    for (let i = open; i < to; i++) {
      const ch = this.tokens[i].ch;
      if (ch === '(') depth++;
      else if (ch === ')' && --depth === 0) return i;
    }
    return to;
  }

  private startsSubquery(open: number, to: number): boolean {
    const next = this.tokens[open + 1];
    return open + 1 < to && next !== undefined && next.kind === 'word' && SUBQUERY_START.has(next.up);
  }

  parseSegments(from: number, to: number, ctx: { lexParent?: Block; outer?: Block; open: number; cteOwner?: Block['cteOwner']; root: boolean }): Block[] {
    const blocks: Block[] = [];
    let i = from;
    let prev: Block | undefined;
    for (;;) {
      const block: Block = { from: i, to, open: ctx.open, kind: 'empty', clauses: [], children: [], lexParent: ctx.lexParent, outer: ctx.outer, ctes: [], cteOwner: ctx.cteOwner, prevBranch: prev, mainFrom: i };
      const stop = this.scan(block, i, to, ctx.root);
      block.to = stop.at;
      block.clauses.forEach((clause, index) => {
        clause.to = index + 1 < block.clauses.length ? block.clauses[index + 1].kw : block.to;
      });
      blocks.push(block);
      if (stop.why === 'end') break;
      if (stop.why === 'setop') {
        i = stop.at + 1;
        const after = this.tokens[i];
        if (i < to && after.kind === 'word' && (after.up === 'ALL' || after.up === 'DISTINCT')) i++;
        prev = block;
      } else {
        i = stop.at;
        prev = undefined;
      }
    }
    return blocks;
  }

  private scan(block: Block, from: number, to: number, root: boolean): { why: 'end' | 'setop' | 'restart'; at: number } {
    const tokens = this.tokens;
    let i = from;
    let plain = 0;
    let cases = 0;
    if (i < to && tokens[i].up === 'WITH') {
      i = this.parseCtes(block, i, to);
      block.mainFrom = i;
    }
    const first = tokens[i];
    if (i < to && first.kind === 'word') block.kind = FIRST_WORD_KIND[first.up] ?? 'other';
    else if (i < to) block.kind = 'other';
    while (i < to) {
      const t = tokens[i];
      if (t.ch === '(') {
        if (this.startsSubquery(i, to)) {
          const close = this.matchParen(i, to);
          const clause = block.clauses[block.clauses.length - 1];
          const derived = clause !== undefined && (clause.kind === 'from' || clause.kind === 'using');
          const lateral = derived && (tokens[i - 1]?.up === 'LATERAL' || tokens[i - 1]?.up === 'APPLY');
          block.children.push(...this.parseSegments(i + 1, close, { lexParent: block, outer: derived && !lateral ? undefined : block, open: i, root: false }));
          i = close + 1;
          continue;
        }
        plain++;
      } else if (t.ch === ')') {
        if (plain > 0) plain--;
      } else if (t.kind === 'word' && !(tokens[i - 1]?.ch === '.' && tokens[i - 1].end === t.start && hasName(tokens[i - 2]))) {
        // (a word right after `name.` is a name, whatever it looks like: t.order)
        if (t.up === 'CASE') cases++;
        else if (t.up === 'END' && cases > 0) cases--;
        if (plain === 0) {
          if (SET_OPS.has(t.up) && block.clauses.length > 0) return { why: 'setop', at: i };
          if (this.p.dialect === 'mssql' && root && i > block.mainFrom && cases === 0 && this.restartsAt(i)) return { why: 'restart', at: i };
          const clause = this.clauseAt(block, i, to);
          if (clause) {
            block.clauses.push(clause);
            if (block.kind === 'other') block.kind = FIRST_WORD_KIND[clause.kind.toUpperCase()] ?? block.kind; // EXPLAIN SELECT ...
            i = clause.kwEnd;
            continue;
          }
        }
      }
      i++;
    }
    return { why: 'end', at: to };
  }

  private restartsAt(i: number): boolean {
    const t = this.tokens[i];
    const prev = this.tokens[i - 1];
    if (!t.nl || !RESTART.has(t.up) || !prev) return false;
    if (prev.kind === 'punct') return prev.ch === ')' || prev.ch === '*';
    if (prev.kind === 'word') return !CONTINUES.has(prev.up);
    return true;
  }

  private clauseAt(block: Block, i: number, to: number): Clause | undefined {
    const tokens = this.tokens;
    const t = tokens[i];
    const next = tokens[i + 1];
    const make = (kind: ClauseKind, width = 1): Clause => ({ kind, kw: i, kwEnd: i + width, to });
    const isKind = (...kinds: StatementKind[]) => kinds.includes(block.kind);
    switch (t.up) {
      case 'SELECT':
        return make('select');
      case 'FROM': {
        if (tokens[i - 1]?.up === 'DISTINCT' && (tokens[i - 2]?.up === 'IS' || tokens[i - 2]?.up === 'NOT')) return undefined;
        return make('from');
      }
      case 'WHERE':
        return make('where');
      case 'HAVING':
        return make('having');
      case 'WINDOW':
        return this.p.dialect === 'mssql' || this.p.dialect === 'oracle' ? undefined : make('window');
      case 'GROUP':
        return make('group', next?.up === 'BY' && i + 1 < to ? 2 : 1);
      case 'ORDER':
        return make('order', next?.up === 'BY' && i + 1 < to ? 2 : 1);
      case 'LIMIT':
      case 'OFFSET':
      case 'FETCH':
        return make('limit');
      case 'FOR':
        return block.clauses.length > 0 ? make('tail') : undefined;
      case 'RETURNING':
        return isKind('insert', 'update', 'delete', 'merge') ? make('returning') : undefined;
      case 'OUTPUT':
        return isKind('insert', 'update', 'delete', 'merge') ? make('output') : undefined;
      case 'INSERT':
        return block.clauses.length === 0 ? make('insert') : undefined;
      case 'UPDATE':
        return block.clauses.length === 0 ? make('update') : undefined;
      case 'DELETE':
        return block.clauses.length === 0 ? make('delete') : undefined;
      case 'MERGE':
        return block.clauses.length === 0 ? make('merge') : undefined;
      case 'INTO':
        return isKind('insert', 'merge', 'select') ? make('into') : undefined;
      case 'VALUES':
        return make('values');
      case 'SET':
        return isKind('update') ? make('set') : undefined;
      case 'USING':
        return isKind('delete', 'merge') ? make('using') : undefined;
      case 'ON':
        if (next?.up === 'CONFLICT' && isKind('insert')) return make('conflict', 2);
        return isKind('merge', 'create') ? make('on') : undefined;
      case 'WHEN':
        return isKind('merge') ? make('when') : undefined;
      default:
        return undefined;
    }
  }

  private parseCtes(block: Block, at: number, to: number): number {
    const tokens = this.tokens;
    let i = at + 1;
    const recursive = tokens[i]?.up === 'RECURSIVE';
    if (recursive) i++;
    while (i < to) {
      const nameTok = tokens[i];
      if (!isAliasWord(this.p, nameTok)) break;
      const cte: Cte = { name: nameOf(this.p.text, nameTok) };
      block.ctes.push(cte);
      i++;
      if (tokens[i]?.ch === '(' && i < to) {
        const close = this.matchParen(i, to);
        cte.columns = tokens.slice(i + 1, close).filter(isNameTok).map((t) => nameOf(this.p.text, t));
        i = close + 1;
      }
      if (i >= to || tokens[i].up !== 'AS') break;
      i++;
      if (tokens[i]?.up === 'NOT') i++;
      if (tokens[i]?.up === 'MATERIALIZED') i++;
      if (i >= to || tokens[i].ch !== '(') break;
      const close = this.matchParen(i, to);
      const bodies = this.parseSegments(i + 1, close, { lexParent: block, open: i, cteOwner: { block, index: block.ctes.length - 1, recursive }, root: false });
      cte.body = bodies[0];
      block.children.push(...bodies);
      i = close + 1;
      if (tokens[i]?.ch === ',') i++;
      else break;
    }
    return i;
  }
}

// ---- what is in a block -----------------------------------------------------------------------------------------------------

interface Memo {
  items?: SourceRef[];
  target?: SourceRef | null;
  outputs?: Output[];
}
const memos = new WeakMap<Block, Memo>();
const memo = (block: Block): Memo => {
  let m = memos.get(block);
  if (!m) memos.set(block, (m = {}));
  return m;
};

function readPath(p: Parsed, i: number, to: number): { path: Name[]; next: number } {
  const path: Name[] = [];
  let j = i;
  while (j < to && isNameTok(p.tokens[j])) {
    path.push(nameOf(p.text, p.tokens[j]));
    j++;
    if (p.tokens[j]?.ch === '.' && j + 1 < to && isNameTok(p.tokens[j + 1])) j++;
    else break;
  }
  return { path, next: j };
}

function readAlias(p: Parsed, i: number, to: number): { alias?: Name; columnAliases?: Name[]; next: number } {
  let j = i;
  if (p.tokens[j]?.up === 'AS') j++;
  const t = p.tokens[j];
  if (j >= to || !isAliasWord(p, t)) return { next: i };
  const alias = nameOf(p.text, t);
  j++;
  let columnAliases: Name[] | undefined;
  if (p.tokens[j]?.ch === '(' && j < to) {
    const close = new Scanner(p).matchParen(j, to);
    columnAliases = p.tokens.slice(j + 1, close).filter(isNameTok).map((x) => nameOf(p.text, x));
    j = close + 1;
  }
  return { alias, columnAliases, next: j };
}

/** The tables, subqueries and functions listed in `[from, to)` of a FROM-like clause. */
function parseItems(p: Parsed, block: Block, from: number, to: number): SourceRef[] {
  const scan = new Scanner(p);
  const tokens = p.tokens;
  const items: SourceRef[] = [];
  let i = from;
  let expect = true;
  while (i < to) {
    const t = tokens[i];
    if (t.kind === 'word' && JOINERS.has(t.up)) {
      expect = true;
      i++;
      continue;
    }
    if (t.kind === 'word' && (t.up === 'ON' || t.up === 'USING')) {
      // the condition goes up to the next join or comma; parentheses are skipped whole
      i++;
      while (i < to) {
        const u = tokens[i];
        if (u.ch === '(') i = scan.matchParen(i, to) + 1;
        else if (u.ch === ',' || (u.kind === 'word' && JOINERS.has(u.up))) break;
        else i++;
      }
      expect = false;
      continue;
    }
    if (t.ch === ',') {
      expect = true;
      i++;
      continue;
    }
    if (!expect) {
      i++;
      continue;
    }
    while (i < to && tokens[i].kind === 'word' && (tokens[i].up === 'ONLY' || tokens[i].up === 'LATERAL')) i++;
    const head = tokens[i];
    if (i >= to || !head) break;
    const at = i;
    let source: SourceRef | undefined;
    if (head.ch === '(') {
      const open = i;
      const close = scan.matchParen(open, to);
      const child = block.children.find((c) => c.open === open);
      if (child) source = { kind: 'subquery', path: [], block: child };
      else items.push(...parseItems(p, block, open + 1, close)); // (a JOIN b ...): what is inside counts as written here
      i = close + 1;
    } else if (isNameTok(head)) {
      const { path, next } = readPath(p, i, to);
      i = next;
      if (tokens[i]?.ch === '(') {
        source = { kind: 'function', path };
        i = scan.matchParen(i, to) + 1;
      } else source = { kind: 'table', path };
    } else {
      i++;
      continue;
    }
    if (source) {
      source.at = at;
      if (tokens[i]?.up === 'WITH' && tokens[i + 1]?.ch === '(') i = scan.matchParen(i + 1, to) + 1; // WITH (NOLOCK)
      const { alias, columnAliases, next } = readAlias(p, i, to);
      i = next;
      if (tokens[i]?.up === 'WITH' && tokens[i + 1]?.ch === '(') i = scan.matchParen(i + 1, to) + 1;
      if (alias) source.alias = alias;
      if (columnAliases) source.columnAliases = columnAliases;
      items.push(source);
      expect = false;
    }
  }
  return items;
}

/** The sources listed in the FROM and USING clauses of a block (a write's target is among them only for `DELETE FROM`). */
export function itemsOf(p: Parsed, block: Block): SourceRef[] {
  const m = memo(block);
  if (m.items) return m.items;
  const items: SourceRef[] = [];
  for (const clause of block.clauses) if (clause.kind === 'from' || clause.kind === 'using') items.push(...parseItems(p, block, clause.kwEnd, clause.to));
  m.items = items;
  return items;
}

/** The table an INSERT, UPDATE, DELETE or MERGE writes to. */
export function targetOf(p: Parsed, block: Block): SourceRef | undefined {
  const m = memo(block);
  if (m.target !== undefined) return m.target ?? undefined;
  let target: SourceRef | undefined;
  const clause = (kind: ClauseKind) => block.clauses.find((c) => c.kind === kind);
  const skip = (i: number, to: number): number => {
    while (i < to && p.tokens[i].kind === 'word' && ['ONLY', 'INTO', 'OVERWRITE'].includes(p.tokens[i].up)) i++;
    if (p.tokens[i]?.up === 'TOP' && p.tokens[i + 1]?.ch === '(') i = new Scanner(p).matchParen(i + 1, to) + 1;
    return i;
  };
  const tableAt = (from: number, to: number): SourceRef | undefined => {
    const i = skip(from, to);
    if (i >= to || !isNameTok(p.tokens[i])) return undefined;
    const { path, next } = readPath(p, i, to);
    const { alias } = readAlias(p, next, to);
    return { kind: 'table', path, alias };
  };
  switch (block.kind) {
    case 'insert': {
      const into = clause('into') ?? clause('insert');
      if (into) target = tableAt(into.kwEnd, into.to);
      break;
    }
    case 'update': {
      const c = clause('update');
      if (c) target = tableAt(c.kwEnd, c.to);
      break;
    }
    case 'merge': {
      const c = clause('into') ?? clause('merge');
      if (c) target = tableAt(c.kwEnd, c.to);
      break;
    }
    case 'delete': {
      const del = clause('delete');
      if (!del) break;
      const i = skip(del.kwEnd, del.to);
      if (i >= del.to) target = itemsOf(p, block).find((s) => s.kind === 'table'); // DELETE FROM t
      else if (isNameTok(p.tokens[i])) target = { kind: 'table', path: readPath(p, i, del.to).path }; // DELETE alias FROM t alias ...
      break;
    }
  }
  m.target = target ?? null;
  return target;
}

/** What a SELECT lists: names, and the stars that stand for columns found elsewhere. */
export function outputsOf(p: Parsed, block: Block): Output[] {
  const m = memo(block);
  if (m.outputs) return m.outputs;
  const out: Output[] = [];
  const clause = block.clauses.find((c) => c.kind === 'select');
  if (clause) {
    const scan = new Scanner(p);
    const tokens = p.tokens;
    const end = clause.to;
    let i = clause.kwEnd;
    // DISTINCT [ON (...)], ALL, TOP (n) [PERCENT] [WITH TIES]
    for (;;) {
      const t = tokens[i];
      if (i >= end || !t) break;
      if (t.up === 'DISTINCT' || t.up === 'ALL') {
        i++;
        if (tokens[i]?.up === 'ON' && tokens[i + 1]?.ch === '(') i = scan.matchParen(i + 1, end) + 1;
      } else if (t.up === 'TOP') {
        i++;
        if (tokens[i]?.ch === '(') i = scan.matchParen(i, end) + 1;
        else i++;
        if (tokens[i]?.up === 'PERCENT') i++;
        if (tokens[i]?.up === 'WITH' && tokens[i + 1]?.up === 'TIES') i += 2;
      } else break;
    }
    let itemStart = i;
    while (i <= end) {
      const t = tokens[i];
      if (i === end || t.ch === ',') {
        if (i > itemStart) out.push(outputOf(p, itemStart, i));
        itemStart = i + 1;
        i++;
      } else if (t.ch === '(') i = scan.matchParen(i, end) + 1;
      else i++;
    }
  }
  m.outputs = out;
  return out;
}

function outputOf(p: Parsed, from: number, to: number): Output {
  const slice = p.tokens.slice(from, to);
  const last = slice[slice.length - 1];
  const prev = slice[slice.length - 2];
  if (slice.length === 1 && last.ch === '*') return { star: [] };
  if (last.ch === '*' && prev?.ch === '.') return { star: readPath(p, from, to - 2).path };
  const named = (t: Tok): Output => ({ name: nameOf(p.text, t).text });
  if (p.dialect === 'mssql' && slice.length >= 3 && isNameTok(slice[0]) && slice[1].ch === '=') return named(slice[0]); // alias = expression
  if (isNameTok(last) && prev?.up === 'AS') return named(last);
  if (isNameTok(last) && (slice.length === 1 || prev?.ch === '.')) return named(last); // a column
  const completes = prev && (hasName(prev) || prev.kind === 'number' || prev.kind === 'string' || prev.ch === ')') && !(prev.kind === 'word' && OPERATOR_WORDS.has(prev.up));
  if (isAliasWord(p, last) && completes) return named(last); // expression alias
  // PostgreSQL names a bare function call after the function
  if (p.dialect === 'pg' && isNameTok(slice[0]) && slice[1]?.ch === '(' && new Scanner(p).matchParen(from + 1, to) === to - 1) return named(slice[0]);
  return {};
}

// ---- scope ------------------------------------------------------------------------------------------------------------------

export interface ScopeEntry {
  source: SourceRef;
  /** How many blocks out: 0 is the block of the cursor. */
  depth: number;
}

/** Whether a name written in DELETE/UPDATE stands for one of the listed sources (`DELETE a FROM t a`). */
function refersTo(dialect: Dialect, items: SourceRef[], target: SourceRef): boolean {
  if (target.path.length !== 1) return false;
  const wanted = fold(dialect, target.path[0]);
  return items.some((item) => (item.alias ? fold(dialect, item.alias) === wanted : item.path.length > 0 && fold(dialect, item.path[item.path.length - 1]) === wanted));
}

/** The sources a clause of a block can refer to. */
export function sourcesFor(p: Parsed, block: Block, clause: ClauseKind | undefined): SourceRef[] {
  const items = itemsOf(p, block);
  const target = block.kind === 'insert' || block.kind === 'update' || block.kind === 'delete' || block.kind === 'merge' ? targetOf(p, block) : undefined;
  switch (block.kind) {
    case 'insert': {
      const select = block.clauses.findIndex((c) => c.kind === 'select');
      const here = block.clauses.findIndex((c) => c.kind === clause);
      if (select >= 0 && here >= select) return items;
      if (clause === 'values') return [];
      return target ? [target] : [];
    }
    case 'update':
    case 'delete':
      return !target || items.includes(target) || refersTo(p.dialect, items, target) ? items : [target, ...items];
    case 'merge':
      return target ? [target, ...items] : items;
    default:
      return items;
  }
}

/** The first branch of a UNION that a block belongs to (the branches share the WITH list). */
function head(block: Block): Block {
  let b = block;
  while (b.prevBranch) b = b.prevBranch;
  return b;
}

/** Every source the cursor's block can see, innermost block first. */
export function scopeOf(a: Pick<Analysis, 'parsed' | 'block' | 'clause'>): ScopeEntry[] {
  const out: ScopeEntry[] = [];
  let block: Block | undefined = a.block;
  let inner: Block | undefined;
  let depth = 0;
  let clause = a.clause;
  while (block) {
    for (const source of sourcesFor(a.parsed, block, clause)) {
      // a derived table does not see itself
      if (depth > 0 && source.block !== undefined && source.block === head(inner!)) continue;
      out.push({ source, depth });
    }
    inner = block;
    block = block.outer;
    clause = undefined;
    depth++;
  }
  return out;
}

/** The common table expressions a block can use, closest first. */
export function ctesOf(block: Block): Cte[] {
  const out: Cte[] = [];
  let came: Block | undefined;
  for (let b: Block | undefined = block; b; b = b.lexParent) {
    const owner = head(b);
    const via = came?.cteOwner;
    if (via && head(via.block) === owner) {
      // we come out of the body of one of them: it sees the ones before it (and itself when recursive)
      for (let i = owner.ctes.length - 1; i >= 0; i--) if (i < via.index || (via.recursive && i === via.index)) out.push(owner.ctes[i]);
    } else for (let i = owner.ctes.length - 1; i >= 0; i--) out.push(owner.ctes[i]);
    came = b;
  }
  return out;
}

// ---- the cursor ---------------------------------------------------------------------------------------------------------------

const TABLE_KEYWORDS = new Set(['FROM', 'JOIN', 'APPLY', 'LATERAL', 'ONLY']);
const OPERAND_KEYWORDS = new Set([
  'SELECT', 'DISTINCT', 'ALL', 'WHERE', 'AND', 'OR', 'NOT', 'HAVING', 'BY', 'WHEN', 'THEN', 'ELSE', 'CASE', 'IN', 'ANY', 'SOME', 'EXISTS', 'BETWEEN', 'LIKE', 'ILIKE', 'IS',
  'RETURNING', 'OUTPUT', 'OVER', 'ESCAPE', 'SIMILAR', 'ISNULL', 'NOTNULL',
]);
const VALUE_KEYWORDS = new Set(['LIMIT', 'OFFSET', 'TOP', 'FETCH', 'VALUES']);

/** The innermost block that holds token boundary `k`; two statements that meet there: the later one, unless the cursor still sits right after the earlier. */
function blockAt(roots: Block[], k: number, offset: number, p: Parsed): Block {
  let candidates = roots.filter((b) => b.from <= k && k <= b.to);
  if (candidates.length === 0) candidates = [roots[roots.length - 1]];
  let current = candidates[candidates.length - 1];
  if (candidates.length > 1) {
    const last = p.tokens[k - 1];
    if (last && !/[\r\n]/.test(p.text.slice(last.end, offset))) current = candidates[candidates.length - 2];
  }
  for (;;) {
    const inner: Block | undefined = [...current.children].reverse().find((c) => c.from <= k && k <= c.to);
    if (!inner) return current;
    current = inner;
  }
}

/** The unclosed plain parentheses before token `k` in the block (subqueries are blocks of their own and are skipped whole). */
function openParens(p: Parsed, block: Block, k: number): number[] {
  const stack: number[] = [];
  const closes = new Map<number, number>();
  for (const child of block.children) if (child.open >= 0) closes.set(child.open, Math.max(closes.get(child.open) ?? -1, child.to));
  for (let i = block.from; i < k; i++) {
    const close = closes.get(i);
    if (close !== undefined) {
      i = close; // the subquery and its closing parenthesis
      continue;
    }
    const ch = p.tokens[i].ch;
    if (ch === '(') stack.push(i);
    else if (ch === ')') stack.pop();
  }
  return stack;
}

interface Context {
  slot: Slot;
  listOf?: SourceRef;
}

/** What the cursor expects, from the words before it. */
function classify(p: Parsed, block: Block, clause: Clause | undefined, k: number, before: Tok[], paren: number[]): Context {
  const tokens = p.tokens;
  const p1 = before[before.length - 1];
  const p2 = before[before.length - 2];
  const dialect = p.dialect;
  const stmt = block.kind;
  const opener = paren.length > 0 ? tokens[paren[paren.length - 1]] : undefined;
  const openerPrev = paren.length > 0 ? tokens[paren[paren.length - 1] - 1] : undefined;
  const clauseKind = clause?.kind;

  if (!p1 || k <= block.mainFrom || stmt === 'empty') return { slot: 'statement' };

  // inside parentheses that are not a subquery
  if (opener && openerPrev) {
    const ow = openerPrev.kind === 'word' ? openerPrev.up : '';
    const atOpen = p1 === opener;
    const listing = atOpen || p1.ch === ',';
    if (stmt === 'insert' && (clauseKind === 'into' || clauseKind === 'insert') && paren.length === 1) {
      const target = targetOf(p, block);
      return target && listing ? { slot: 'column-list', listOf: target } : { slot: 'none' };
    }
    if (clauseKind === 'conflict' && paren.length === 1) {
      const target = targetOf(p, block);
      return target && listing ? { slot: 'column-list', listOf: target } : { slot: 'after-operand' };
    }
    if (stmt === 'create') {
      const isTable = tokens[block.mainFrom]?.up === 'CREATE' && (tokens[block.mainFrom + 1]?.up === 'TABLE' || tokens[block.mainFrom + 2]?.up === 'TABLE');
      if (clauseKind === 'on' && paren.length === 1) {
        // CREATE INDEX name ON table (columns)
        const { path } = readPath(p, clause!.kwEnd, k);
        return path.length > 0 && listing ? { slot: 'column-list', listOf: { kind: 'table', path } } : { slot: 'none' };
      }
      if (isTable && paren.length === 1) {
        if (listing) return { slot: 'none' };
        if (hasName(p1) && p1.up !== 'CONSTRAINT' && (hasName(p2) || p2?.ch === '(' || p2?.ch === ',')) return { slot: 'type' };
        return { slot: 'none' };
      }
    }
    if (ow === 'VALUES' || (clauseKind === 'values' && listing)) return { slot: 'value' };
    if ((ow === 'CONVERT' || ow === 'TRY_CONVERT') && dialect === 'mssql' && atOpen) return { slot: 'type' };
    if (p1.up === 'AS' && (ow === 'CAST' || ow === 'TRY_CAST')) return { slot: 'type' };
    if (clauseKind === 'limit' && listing) return { slot: 'value' };
  }

  if (p1.kind === 'punct') {
    switch (p1.ch) {
      case '(': {
        const callee = tokens[k - 2];
        const isCall = isNameTok(callee) && !(callee.kind === 'word' && (JOINERS.has(callee.up) || TABLE_KEYWORDS.has(callee.up)));
        return clauseKind === 'from' && !isCall ? { slot: 'table' } : { slot: 'column' };
      }
      case ',':
        if (!opener) {
          if (clauseKind === 'from' || clauseKind === 'using') return { slot: 'table' };
          if (clauseKind === 'values' || clauseKind === 'limit') return { slot: 'value' };
          if (clauseKind === 'into' && stmt === 'select') return { slot: 'none' };
        }
        return { slot: 'column' };
      case ')':
        return { slot: 'after-operand' };
      case ':':
        return p2?.ch === ':' && p2.end === p1.start ? { slot: 'type' } : { slot: 'column' };
      case '*':
        if (p2 === undefined || p2.ch === ',' || p2.ch === '(' || p2.ch === '.' || p2.up === 'SELECT' || p2.up === 'DISTINCT' || p2.up === 'ALL') return { slot: 'after-operand' };
        return { slot: 'column' };
      case ';':
        return { slot: 'statement' };
      default:
        return { slot: 'column' };
    }
  }

  if (p1.kind === 'word') {
    const up = p1.up;
    if (TABLE_KEYWORDS.has(up)) return { slot: 'table' };
    switch (up) {
      case 'INTO':
        return stmt === 'insert' || stmt === 'merge' ? { slot: 'table' } : { slot: 'none' };
      case 'UPDATE':
        return k - block.mainFrom === 1 || p2?.up === 'ONLY' ? { slot: 'table' } : { slot: 'after-operand' };
      case 'TABLE':
      case 'VIEW': {
        const verb = p2?.up;
        const comment = verb === 'ON' && tokens[k - 3]?.up === 'COMMENT';
        return verb === 'DROP' || verb === 'ALTER' || verb === 'TRUNCATE' || verb === 'LOCK' || verb === 'REFRESH' || verb === 'MATERIALIZED' || comment ? { slot: 'table' } : { slot: 'none' };
      }
      case 'TRUNCATE':
        return stmt === 'truncate' ? { slot: 'table' } : { slot: 'after-operand' };
      case 'EXISTS':
        // DROP TABLE IF EXISTS name: a table; CREATE TABLE IF NOT EXISTS name: a new one
        if (p2?.up === 'IF') return stmt === 'drop' || stmt === 'alter' ? { slot: 'table' } : { slot: 'none' };
        if (p2?.up === 'NOT' && tokens[k - 3]?.up === 'IF') return { slot: 'none' };
        return { slot: 'column' };
      case 'REFERENCES':
        return { slot: 'table' };
      case 'ON':
        if (stmt === 'create') return { slot: 'table' };
        return clauseKind === 'conflict' ? { slot: 'after-operand' } : { slot: 'column' };
      case 'USING':
        return clauseKind === 'using' ? { slot: 'table' } : { slot: 'none' };
      case 'SET':
        return stmt === 'update' ? { slot: 'column' } : { slot: 'none' };
      case 'AS':
        if (opener && (openerPrev?.up === 'CAST' || openerPrev?.up === 'TRY_CAST')) return { slot: 'type' };
        if (dialect === 'mssql' && tokens[block.mainFrom]?.up === 'DECLARE') return { slot: 'type' };
        return { slot: 'none' };
      case 'RETURNS':
        return { slot: 'type' };
      case 'EXEC':
      case 'EXECUTE':
      case 'CALL':
        return { slot: 'routine' };
      case 'DECLARE':
        return { slot: 'none' };
      default:
        break;
    }
    if (VALUE_KEYWORDS.has(up)) return { slot: 'value' };
    if (OPERAND_KEYWORDS.has(up)) return { slot: 'column' };
    if (dialect === 'mssql' && p.text.charCodeAt(p1.start) === 64 && tokens[block.mainFrom]?.up === 'DECLARE') return { slot: 'type' };
  }
  return { slot: 'after-operand' };
}

/** The function call whose parentheses the token boundary `k` is inside, if any. */
export function callAt(p: Parsed, k: number): CallInfo | undefined {
  const tokens = p.tokens;
  let depth = 0;
  let commas = 0;
  for (let j = Math.min(k, tokens.length) - 1; j >= 0; j--) {
    const t = tokens[j];
    if (t.ch === ')') depth++;
    else if (t.ch === '(') {
      if (depth > 0) {
        depth--;
        continue;
      }
      const name = tokens[j - 1];
      if (!isNameTok(name) || (name.kind === 'word' && NOT_CALLS.has(name.up))) return undefined;
      return { path: readPathBack(p, j - 1), arg: commas, open: j };
    } else if (t.ch === ',' && depth === 0) commas++;
  }
  return undefined;
}

const NOT_CALLS = new Set([
  'IN', 'VALUES', 'AS', 'ON', 'USING', 'OVER', 'FILTER', 'ANY', 'ALL', 'EXISTS', 'SOME', 'AND', 'OR', 'NOT', 'SELECT', 'WHERE', 'BY', 'FROM', 'JOIN', 'INTO', 'WHEN', 'THEN',
  'ELSE', 'CASE', 'TABLE', 'UPDATE', 'SET', 'WITH', 'HAVING', 'UNION', 'INTERSECT', 'EXCEPT', 'LIKE', 'BETWEEN', 'IS', 'DISTINCT', 'RETURNING', 'PARTITION', 'ORDER', 'GROUP',
]);

/** A dotted name that ends at token `end`, read backwards: `a.b.f` is `[a, b, f]`. */
function readPathBack(p: Parsed, end: number): Name[] {
  const path: Name[] = [];
  let j = end;
  for (;;) {
    const t = p.tokens[j];
    if (!isNameTok(t)) break;
    path.unshift(nameOf(p.text, t));
    if (p.tokens[j - 1]?.ch === '.' && isNameTok(p.tokens[j - 2])) j -= 2;
    else break;
  }
  return path;
}

export interface AnalyzeOptions {
  /** Keep the word under the cursor in the statement (hover looks at it; completion replaces it). */
  keepWord?: boolean;
}

function nothing(text: string, offset: number, dialect: Dialect, region: Region | undefined): Analysis {
  const block: Block = { from: 0, to: 0, open: -1, kind: 'empty', clauses: [], children: [], ctes: [], mainFrom: 0 };
  const parsed: Parsed = { text, dialect, tokens: [], roots: [block] };
  return {
    dialect, text, offset, statement: { start: region?.start ?? offset, end: region?.end ?? offset },
    word: { start: offset, end: offset, prefix: '', quote: '', typing: false }, qualifier: [], slot: 'none', clause: undefined, stmt: 'empty', parsed, block, k: 0, before: [],
    variables: [], upperWords: 0, lowerWords: 0,
  };
}

/** What is at `offset` in `text`. Never throws. */
export function analyze(text: string, offset: number, dialect: Dialect, options: AnalyzeOptions = {}): Analysis {
  const raw = tokenize(text, dialect);
  const region = regionAt(text, raw, offset, dialect);
  if (!region) return nothing(text, offset, dialect, undefined);

  // a cursor inside a comment, a string or a number has nothing to complete
  let wordToken: Token | undefined;
  for (const t of region.tokens) {
    if (t.start >= offset || offset > t.end) continue;
    const open = offset < t.end || !isTerminated(text, t);
    if (t.kind === 'comment' || t.kind === 'string') {
      if (open) return nothing(text, offset, dialect, region);
    } else if (t.kind === 'number') return nothing(text, offset, dialect, region);
    else if (t.kind === 'word' || (t.kind === 'quoted' && open)) wordToken = t;
    break;
  }

  const tokens = makeTokens(text, region.tokens, options.keepWord ? undefined : wordToken);
  const parsed: Parsed = { text, dialect, tokens, roots: [] };
  parsed.roots = new Scanner(parsed).parseSegments(0, tokens.length, { open: -1, root: true });

  // the dotted names in front of the word
  let k = wordToken && options.keepWord ? tokens.findIndex((t) => t.start === wordToken.start) : tokens.findIndex((t) => t.start >= (wordToken ? wordToken.start : offset));
  if (k < 0) k = tokens.length;
  const qualifier: Name[] = [];
  while (k >= 2 && tokens[k - 1].ch === '.' && isNameTok(tokens[k - 2])) {
    qualifier.unshift(nameOf(text, tokens[k - 2]));
    k -= 2;
  }
  if (k >= 1 && tokens[k - 1].ch === '.') k -= 1; // a dot with no name before it

  const block = blockAt(parsed.roots, k, offset, parsed);
  const clause = [...block.clauses].reverse().find((c) => c.kw < k);
  const before = tokens.slice(Math.max(block.mainFrom, k - 4), k);
  const context = classify(parsed, block, clause, k, before, openParens(parsed, block, k));

  const prefixRaw = wordToken ? text.slice(wordToken.start, Math.min(offset, wordToken.end)) : '';
  const quote = prefixRaw[0] === '"' ? '"' : prefixRaw[0] === '[' && dialectInfo(dialect).bracketQuoted ? '[' : prefixRaw[0] === '`' && dialectInfo(dialect).backtickQuoted ? '`' : '';
  const variables = new Set<string>();
  if (dialect === 'mssql') {
    for (const t of raw) {
      if (t.start >= offset) break;
      if (t.kind === 'word' && t !== wordToken && t.start >= region.batchStart && text.charCodeAt(t.start) === 64 && text.charCodeAt(t.start + 1) !== 64) variables.add(text.slice(t.start, t.end));
    }
  }
  // the case reserved words are written in, near the cursor
  let upperWords = 0;
  let lowerWords = 0;
  let near = raw.findIndex((t) => t.start >= offset);
  if (near < 0) near = raw.length;
  for (let i = Math.max(0, near - 200); i < Math.min(raw.length, near + 100); i++) {
    const t = raw[i];
    if (t === wordToken || t.kind !== 'word' || t.end - t.start < 2) continue;
    const w = text.slice(t.start, t.end);
    if (!FORMAT_KEYWORDS[dialect].has(w.toUpperCase())) continue;
    if (w === w.toUpperCase()) upperWords++;
    else if (w === w.toLowerCase()) lowerWords++;
  }

  return {
    dialect, text, offset,
    statement: { start: region.start, end: region.end },
    word: { start: wordToken ? wordToken.start : offset, end: wordToken ? wordToken.end : offset, prefix: quote ? unquote(prefixRaw) : prefixRaw, quote, typing: wordToken !== undefined },
    qualifier,
    slot: context.slot,
    clause: clause?.kind,
    stmt: block.kind,
    parsed,
    block,
    k,
    before,
    listOf: context.listOf,
    variables: [...variables],
    upperWords,
    lowerWords,
  };
}
