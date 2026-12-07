// A SQL formatter. The statement is read with the tolerant tokenizer into clauses (SELECT, FROM, WHERE, ...), items (the
// columns of a list, the conditions joined by AND/OR, the JOINs) and parentheses (a subquery, a call, a list); that is laid
// out with a small pretty-printing algebra: a group stays on one line when it fits and otherwise breaks at its lines.
// Statements it does not understand (procedural code, most DDL) keep their layout: only whitespace at the ends of lines and,
// when asked, the case of keywords change. Whatever it does, the tokens that come out are the tokens that went in (the words
// compared without case): if they are not, the text is left alone. Pure: no VS Code.
import { goLines } from '../sql/split.ts';
import { tokenize, type Dialect } from '../sql/tokenize.ts';
import { CONTINUES, RESTART } from './analyze.ts';
import { FORMAT_KEYWORDS } from './vocab.ts';

export interface FormatOptions {
  dialect: Dialect;
  /** One level of indentation: spaces or a tab. */
  indent: string;
  keywordCase: 'preserve' | 'upper' | 'lower';
  /** Lists that do not fit in this many columns are broken, one item per line. */
  width: number;
}

// ---- tokens -------------------------------------------------------------------------------------------------------------------

type Kind = 'word' | 'number' | 'string' | 'quoted' | 'comment' | 'punct';

interface T {
  kind: Kind;
  text: string;
  /** Upper-case text of a word. */
  up: string;
  start: number;
  end: number;
  /** Line breaks in the text before it (in the source). */
  nl: number;
  /** Any space before it in the source. */
  ws: boolean;
  /** A `--` comment: it ends the line. */
  line: boolean;
}

const OPERATORS = ['<=>', '->>', '#>>', '!~*', '<>', '<=', '>=', '!=', '||', '::', '->', '#>', '@>', '<@', '&&', '~*', '!~', '=>', ':=', '<<', '>>', '**', '+=', '-=', '*=', '/=', '%=', '&=', '|=', '^='];

function lex(text: string, dialect: Dialect): T[] {
  const raw = tokenize(text, dialect);
  const out: T[] = [];
  let prevEnd = 0;
  for (let i = 0; i < raw.length; i++) {
    const r = raw[i];
    const gap = text.slice(prevEnd, r.start);
    let end = r.end;
    if (r.kind === 'punct') {
      const op = OPERATORS.find((o) => text.startsWith(o, r.start));
      if (op) {
        end = r.start + op.length;
        while (i + 1 < raw.length && raw[i + 1].end <= end) i++;
      }
    }
    const body = text.slice(r.start, end);
    out.push({
      kind: r.kind,
      text: body,
      up: r.kind === 'word' ? body.toUpperCase() : '',
      start: r.start,
      end,
      nl: (gap.match(/\n|\r(?!\n)/g) ?? []).length,
      ws: gap.length > 0,
      line: r.kind === 'comment' && body.startsWith('--'),
    });
    prevEnd = end;
  }
  return out;
}

const isWord = (t: T | undefined, ...words: string[]): boolean => t !== undefined && t.kind === 'word' && words.includes(t.up);
const isPunct = (t: T | undefined, text: string): boolean => t !== undefined && t.kind === 'punct' && t.text === text;
const significant = (ts: T[]): T[] => ts.filter((t) => t.kind !== 'comment');

// ---- the algebra ----------------------------------------------------------------------------------------------------------------

type Doc = string | Doc[] | { t: 'nest'; d: Doc } | { t: 'group'; d: Doc } | { t: 'line' | 'soft' | 'hard' };

const LINE: Doc = { t: 'line' };
const SOFT: Doc = { t: 'soft' };
const HARD: Doc = { t: 'hard' };
const nest = (d: Doc): Doc => ({ t: 'nest', d });
const group = (d: Doc): Doc => ({ t: 'group', d });
const join = (sep: Doc, docs: Doc[]): Doc => docs.flatMap((d, i) => (i === 0 ? [d] : [sep, d]));

interface Item {
  level: number;
  flat: boolean;
  doc: Doc;
}

const columns = (text: string): number => {
  const nl = text.lastIndexOf('\n');
  return nl < 0 ? text.length : text.length - nl - 1;
};

function render(doc: Doc, indent: string, width: number): string {
  const unit = indent === '\t' ? 4 : indent.length;
  const out: string[] = [];
  let col = 0;
  let empty = true; // nothing but indentation on the line so far
  const stack: Item[] = [{ level: 0, flat: false, doc }];

  const fits = (first: Item, remaining: number): boolean => {
    const work: Item[] = [first];
    let rest = stack.length - 1;
    while (remaining >= 0) {
      let item = work.pop();
      if (!item) {
        if (rest < 0) return true;
        item = stack[rest--];
      }
      const d = item.doc;
      if (typeof d === 'string') {
        const nl = d.indexOf('\n');
        if (nl >= 0) return remaining - nl >= 0;
        remaining -= d.length;
      } else if (Array.isArray(d)) for (let i = d.length - 1; i >= 0; i--) work.push({ level: item.level, flat: item.flat, doc: d[i] });
      else if (d.t === 'nest') work.push({ level: item.level + 1, flat: item.flat, doc: d.d });
      else if (d.t === 'group') work.push({ level: item.level, flat: item.flat, doc: d.d });
      else if (d.t === 'line') {
        if (!item.flat) return true;
        remaining -= 1;
      } else if (d.t === 'soft') {
        if (!item.flat) return true;
      } else return !item.flat;
    }
    return false;
  };

  const newline = (level: number): void => {
    const pad = indent.repeat(level);
    if (empty) {
      if (out.length > 0) out[out.length - 1] = `\n${pad}`; // a line break right after another: one, at the new level
    } else {
      while (out.length > 0 && out[out.length - 1] === ' ') out.pop(); // a space left before the break (after a block comment, say)
      out.push(`\n${pad}`);
    }
    col = level * unit;
    empty = true;
  };

  while (stack.length > 0) {
    const item = stack.pop()!;
    const d = item.doc;
    if (typeof d === 'string') {
      if (d === '') continue;
      out.push(d);
      col = d.includes('\n') ? columns(d) : col + d.length;
      empty = false;
    } else if (Array.isArray(d)) for (let i = d.length - 1; i >= 0; i--) stack.push({ level: item.level, flat: item.flat, doc: d[i] });
    else if (d.t === 'nest') stack.push({ level: item.level + 1, flat: item.flat, doc: d.d });
    else if (d.t === 'group') {
      if (item.flat) stack.push({ level: item.level, flat: true, doc: d.d });
      else {
        const flat: Item = { level: item.level, flat: true, doc: d.d };
        stack.push(fits(flat, width - col) ? flat : { level: item.level, flat: false, doc: d.d });
      }
    } else if (d.t === 'hard') newline(item.level);
    else if (d.t === 'line') {
      if (item.flat) {
        out.push(' ');
        col++;
        empty = false;
      } else newline(item.level);
    } else if (!item.flat) newline(item.level);
  }
  return out.join('');
}

// ---- reading the pieces of a statement ----------------------------------------------------------------------------------

/** The index of the `)` that closes the `(` at `open`; `ts.length` when it is not closed. */
function matching(ts: T[], open: number): number {
  let depth = 0;
  for (let i = open; i < ts.length; i++) {
    if (ts[i].kind !== 'punct') continue;
    if (ts[i].text === '(') depth++;
    else if (ts[i].text === ')' && --depth === 0) return i;
  }
  return ts.length;
}

/** The index of the END that closes the CASE at `open`; `ts.length` when there is none. */
function matchingCase(ts: T[], open: number): number {
  let depth = 0;
  for (let i = open; i < ts.length; i++) {
    if (isWord(ts[i], 'CASE')) depth++;
    else if (isWord(ts[i], 'END') && --depth === 0) return i;
  }
  return ts.length;
}

interface Piece {
  tokens: T[];
  /** Comments that follow the comma on the same line. */
  after: T[];
}

/** Splits at the commas that are not inside parentheses; a comment on the line of a comma stays with the item before it. */
function splitCommas(ts: T[]): Piece[] {
  const out: Piece[] = [];
  let current: T[] = [];
  let depth = 0;
  for (let i = 0; i < ts.length; i++) {
    const t = ts[i];
    if (t.kind === 'punct') {
      if (t.text === '(' || t.text === '[') depth++;
      else if (t.text === ')' || t.text === ']') depth = Math.max(0, depth - 1);
      else if (t.text === ',' && depth === 0) {
        const after: T[] = [];
        while (i + 1 < ts.length && ts[i + 1].kind === 'comment' && ts[i + 1].nl === 0) after.push(ts[++i]);
        out.push({ tokens: current, after });
        current = [];
        continue;
      }
    }
    current.push(t);
  }
  out.push({ tokens: current, after: [] });
  return out;
}

const startsQuery = (ts: T[]): boolean => isWord(significant(ts)[0], 'SELECT', 'WITH', 'VALUES');

// ---- expressions ----------------------------------------------------------------------------------------------------------------

// Keywords that stand before a parenthesis with a space, whatever the source says; other names keep what the author wrote
// (count(*) and LEFT(s, 2) stay tight, INSERT INTO t (a) keeps its space).
const SPACED_BEFORE_PAREN = new Set([
  'IN', 'AND', 'OR', 'NOT', 'ON', 'USING', 'VALUES', 'FROM', 'JOIN', 'WHERE', 'SELECT', 'SET', 'AS', 'BETWEEN', 'EXISTS', 'ANY', 'ALL', 'SOME', 'WHEN', 'THEN', 'ELSE',
  'CASE', 'OVER', 'FILTER', 'WITHIN', 'LIKE', 'BY', 'HAVING', 'RETURNING', 'INTO', 'TABLE', 'UNION', 'INTERSECT', 'EXCEPT', 'LATERAL', 'DISTINCT', 'IS', 'WITH',
]);
const OPERAND_WORDS = new Set(['NULL', 'TRUE', 'FALSE', 'END', 'CURRENT_DATE', 'CURRENT_TIME', 'CURRENT_TIMESTAMP', 'CURRENT_USER', 'SESSION_USER', 'LOCALTIME', 'LOCALTIMESTAMP', 'DEFAULT']);
const BINARY = new Set(['=', '<>', '!=', '<', '>', '<=', '>=', '+', '-', '*', '/', '%', '||', '&', '|', '^', '~', '->', '->>', '#>', '#>>', '@>', '<@', '&&', '~*', '!~', '!~*', '=>', ':=', '<<', '>>', '**', '+=', '-=', '*=', '/=', '%=', '&=', '|=', '^=', '<=>']);

interface Atom {
  doc: Doc;
  head: T;
  tail: T;
  kind: 'token' | 'paren' | 'case' | 'comment';
}

class Printer {
  readonly o: FormatOptions;
  /** How many words the keyword of a clause has (GROUP BY: two). */
  private readonly widths = new WeakMap<Clause, number>();
  constructor(o: FormatOptions) {
    this.o = o;
  }

  word(t: T, afterDot = false): string {
    if (t.kind !== 'word' || afterDot || this.o.keywordCase === 'preserve' || !FORMAT_KEYWORDS[this.o.dialect].has(t.up)) return t.text;
    return this.o.keywordCase === 'upper' ? t.up : t.text.toLowerCase();
  }

  kw(...ts: T[]): string {
    return ts.map((t) => this.word(t)).join(' ');
  }

  // -- expressions

  /** A comment; after it comes a line break (a `--` comment) or, in an expression, the space that separates it from what follows. */
  private comment(t: T, leading = true): Doc {
    if (t.nl > 0) return [HARD, t.text, t.line ? HARD : ''];
    return [leading ? ' ' : '', t.text, t.line ? HARD : ''];
  }

  private atoms(ts: T[]): Atom[] {
    const out: Atom[] = [];
    for (let i = 0; i < ts.length; ) {
      const t = ts[i];
      if (t.kind === 'comment') {
        out.push({ doc: this.comment(t, out.length > 0), head: t, tail: t, kind: 'comment' });
        i++;
      } else if (isPunct(t, '(')) {
        const close = matching(ts, i);
        out.push({ doc: this.paren(ts.slice(i + 1, close), close < ts.length), head: t, tail: ts[close] ?? t, kind: 'paren' });
        i = close + 1;
      } else if (isWord(t, 'CASE')) {
        const end = matchingCase(ts, i);
        out.push({ doc: this.caseDoc(ts.slice(i, end + 1)), head: t, tail: ts[Math.min(end, ts.length - 1)], kind: 'case' });
        i = end + 1;
      } else {
        out.push({ doc: this.word(t, isPunct(ts[i - 1], '.')), head: t, tail: t, kind: 'token' });
        i++;
      }
    }
    return out;
  }

  private operandEnds(a: Atom | undefined): boolean {
    if (!a) return false;
    if (a.kind === 'paren' || a.kind === 'case') return true;
    const t = a.tail;
    if (t.kind === 'number' || t.kind === 'string' || t.kind === 'quoted') return true;
    if (t.kind === 'word') return !FORMAT_KEYWORDS[this.o.dialect].has(t.up) || OPERAND_WORDS.has(t.up);
    return isPunct(t, ']');
  }

  /** The tokens of an expression on one line, spaced the way SQL is written. */
  expr(ts: T[]): Doc {
    const atoms = this.atoms(ts);
    const out: Doc[] = [];
    let unary = false;
    atoms.forEach((a, i) => {
      const prev = atoms[i - 1];
      if (prev && a.kind !== 'comment') {
        // after a block comment: a space; after a `--` comment the line has ended
        if (prev.kind === 'comment') {
          if (!prev.head.line) out.push(' ');
        } else if (this.space(prev, a, unary)) out.push(' ');
      }
      out.push(a.doc);
      unary = false;
      if (a.kind === 'token' && a.head.kind === 'punct' && (a.head.text === '-' || a.head.text === '+' || a.head.text === '~') && !this.operandEnds(prev)) unary = true;
    });
    return out;
  }

  private space(prev: Atom, next: Atom, afterUnary: boolean): boolean {
    const a = prev.tail;
    const b = next.head;
    if (afterUnary) return false;
    if (isPunct(b, ',') || isPunct(b, ';') || isPunct(b, '.') || isPunct(a, '.')) return false;
    if (isPunct(a, ',')) return true;
    if (isPunct(b, '::') || isPunct(a, '::')) return false;
    if (isPunct(a, '[') || isPunct(b, ']')) return false;
    if (isPunct(b, '[')) return b.ws;
    if (next.kind === 'paren') {
      if (prev.kind === 'paren' || prev.kind === 'case') return b.ws;
      if (a.kind === 'word') return SPACED_BEFORE_PAREN.has(a.up) || b.ws;
      return b.ws || a.kind === 'punct' && BINARY.has(a.text);
    }
    const binary = (t: T): boolean => t.kind === 'punct' && BINARY.has(t.text);
    if (binary(a) || binary(b)) return true;
    if (a.kind === 'punct' && !isPunct(a, ')') && !isPunct(a, ']')) return b.ws;
    if (b.kind === 'punct' && !isPunct(b, '(')) return b.ws;
    return true;
  }

  private paren(inner: T[], closed: boolean): Doc {
    const close = closed ? ')' : '';
    if (significant(inner).length === 0 && inner.length === 0) return `(${close}`;
    if (startsQuery(inner)) return ['(', nest([HARD, this.query(inner)]), HARD, close];
    const pieces = splitCommas(inner);
    if (pieces.length > 1) {
      return group(['(', nest([SOFT, this.list(pieces)]), SOFT, close]);
    }
    return group(['(', nest([SOFT, this.cond(inner, LINE, false)]), SOFT, close]);
  }

  /** Items joined by commas: one line when it fits, else one item per line. */
  list(pieces: Piece[]): Doc {
    return join(LINE, pieces.map((p, i) => [this.expr(p.tokens), i < pieces.length - 1 ? ',' : '', ...p.after.map((c) => this.comment(c))]));
  }

  /** Conditions joined by AND and OR, each on its own line after the first. */
  cond(ts: T[], sep: Doc, nested: boolean): Doc {
    const parts: { op?: T; tokens: T[] }[] = [{ tokens: [] }];
    let depth = 0;
    let between = false;
    for (let i = 0; i < ts.length; i++) {
      const t = ts[i];
      if (isPunct(t, '(')) depth++;
      else if (isPunct(t, ')')) depth = Math.max(0, depth - 1);
      else if (isWord(t, 'CASE')) {
        const end = matchingCase(ts, i);
        parts[parts.length - 1].tokens.push(...ts.slice(i, end + 1));
        i = end;
        continue;
      } else if (depth === 0 && isWord(t, 'BETWEEN')) between = true;
      else if (depth === 0 && isWord(t, 'AND', 'OR')) {
        if (between && t.up === 'AND') between = false;
        else if (parts[parts.length - 1].tokens.length > 0) {
          parts.push({ op: t, tokens: [] });
          continue;
        }
      }
      parts[parts.length - 1].tokens.push(t);
    }
    if (parts.length === 1) return this.expr(ts);
    const rest = parts.slice(1).map((p) => [sep, this.kw(p.op!), ' ', this.expr(p.tokens)]);
    return [this.expr(parts[0].tokens), nested ? nest(rest) : rest];
  }

  caseDoc(ts: T[]): Doc {
    const closed = isWord(ts[ts.length - 1], 'END') && ts.length > 1;
    const inner = ts.slice(1, closed ? -1 : undefined);
    const sections: { word: T; tokens: T[] }[] = [];
    let operand: T[] = [];
    let depth = 0;
    let nestedCase = 0;
    for (let i = 0; i < inner.length; i++) {
      const t = inner[i];
      if (isPunct(t, '(')) depth++;
      else if (isPunct(t, ')')) depth = Math.max(0, depth - 1);
      else if (isWord(t, 'CASE')) nestedCase++;
      else if (isWord(t, 'END') && nestedCase > 0) nestedCase--;
      else if (depth === 0 && nestedCase === 0 && isWord(t, 'WHEN', 'ELSE')) {
        sections.push({ word: t, tokens: [] });
        continue;
      }
      (sections.length > 0 ? sections[sections.length - 1].tokens : operand).push(t);
    }
    const docs = sections.map((s) => {
      if (s.word.up === 'ELSE') return [this.kw(s.word), ' ', this.expr(s.tokens)];
      let cut = -1;
      let d = 0;
      let c = 0;
      for (let i = 0; i < s.tokens.length; i++) {
        const t = s.tokens[i];
        if (isPunct(t, '(')) d++;
        else if (isPunct(t, ')')) d = Math.max(0, d - 1);
        else if (isWord(t, 'CASE')) c++;
        else if (isWord(t, 'END') && c > 0) c--;
        else if (d === 0 && c === 0 && isWord(t, 'THEN')) {
          cut = i;
          break;
        }
      }
      if (cut < 0) return [this.kw(s.word), ' ', this.expr(s.tokens)];
      return [this.kw(s.word), ' ', this.cond(s.tokens.slice(0, cut), LINE, false), ' ', this.kw(s.tokens[cut]), ' ', this.expr(s.tokens.slice(cut + 1))];
    });
    return group([this.kw(ts[0]), operand.length > 0 ? [' ', this.expr(operand)] : '', nest(docs.map((d) => [LINE, d])), closed ? [LINE, this.kw(ts[ts.length - 1])] : '']);
  }

  // -- queries and statements

  /** A statement the layout is known for: SELECT (with WITH and set operations), INSERT, UPDATE, DELETE, MERGE, VALUES. */
  query(ts: T[]): Doc {
    const first = significant(ts)[0];
    if (isWord(first, 'WITH')) return this.withQuery(ts);
    const branches = this.splitSetOperations(ts);
    return branches.flatMap((b, i) => {
      const body = this.block(b.tokens);
      if (i === 0) return [body];
      return [HARD, this.kw(...b.operator), HARD, body];
    });
  }

  private splitSetOperations(ts: T[]): { operator: T[]; tokens: T[] }[] {
    const out: { operator: T[]; tokens: T[] }[] = [{ operator: [], tokens: [] }];
    let depth = 0;
    for (let i = 0; i < ts.length; i++) {
      const t = ts[i];
      if (isPunct(t, '(')) depth++;
      else if (isPunct(t, ')')) depth = Math.max(0, depth - 1);
      else if (depth === 0 && isWord(t, 'UNION', 'INTERSECT', 'EXCEPT') && out[out.length - 1].tokens.length > 0) {
        const operator = [t];
        if (isWord(ts[i + 1], 'ALL', 'DISTINCT')) operator.push(ts[++i]);
        out.push({ operator, tokens: [] });
        continue;
      }
      out[out.length - 1].tokens.push(t);
    }
    return out;
  }

  private withQuery(ts: T[]): Doc {
    let i = 1;
    const recursive = isWord(ts[i], 'RECURSIVE');
    if (recursive) i++;
    const ctes: Doc[] = [];
    while (i < ts.length) {
      const nameStart = i;
      if (ts[i].kind !== 'word' && ts[i].kind !== 'quoted') break;
      i++;
      if (isPunct(ts[i], '(')) i = matching(ts, i) + 1;
      if (!isWord(ts[i], 'AS')) {
        i = nameStart;
        break;
      }
      i++;
      while (isWord(ts[i], 'NOT', 'MATERIALIZED')) i++;
      if (!isPunct(ts[i], '(')) {
        i = nameStart;
        break;
      }
      const close = matching(ts, i);
      const head = ts.slice(nameStart, i);
      ctes.push([this.expr(head), ' ', '(', nest([HARD, this.query(ts.slice(i + 1, close))]), HARD, close < ts.length ? ')' : '']);
      i = close + 1;
      if (isPunct(ts[i], ',')) i++;
      else break;
    }
    const main = ts.slice(i);
    return [this.kw(ts[0]), recursive ? [' ', this.kw(ts[1])] : '', ' ', join([',', HARD], ctes), main.length > 0 ? [HARD, this.query(main)] : ''];
  }

  /** One SELECT (or INSERT, UPDATE, DELETE, ...): its clauses, each on its own line. */
  private block(ts: T[]): Doc {
    const first = significant(ts)[0];
    if (isPunct(first, '(')) return this.expr(ts);
    const clauses = this.clauses(ts);
    // something other than comments before the first keyword: not a layout we know
    if (clauses.length === 0 || ts[clauses[0].start] !== first) return this.expr(ts);
    clauses[0].start = 0; // the comments before it go with it
    return join(HARD, clauses.map((c) => this.clause(c, ts)));
  }

  private clauses(ts: T[]): Clause[] {
    const out: Clause[] = [];
    let depth = 0;
    let cases = 0;
    const kind0 = significant(ts)[0]?.up ?? '';
    for (let i = 0; i < ts.length; i++) {
      const t = ts[i];
      if (t.kind === 'comment') continue;
      if (isPunct(t, '(')) depth++;
      else if (isPunct(t, ')')) depth = Math.max(0, depth - 1);
      else if (isWord(t, 'CASE')) cases++;
      else if (isWord(t, 'END') && cases > 0) cases--;
      else if (t.kind === 'word' && depth === 0 && cases === 0 && !(isPunct(ts[i - 1], '.') && ts[i - 1].end === t.start)) {
        const c = this.clauseAt(ts, i, kind0, out.length > 0);
        if (c) {
          if (out.length > 0) out[out.length - 1].to = i;
          const clause: Clause = { kind: c.kind, start: i, kwEnd: i + c.width, to: ts.length };
          this.widths.set(clause, c.width);
          out.push(clause);
          i += c.width - 1;
        }
      }
    }
    return out;
  }

  private clauseAt(ts: T[], i: number, kind0: string, have: boolean): { kind: string; width: number } | undefined {
    const t = ts[i];
    const next = significant(ts.slice(i + 1, i + 3))[0];
    switch (t.up) {
      case 'SELECT':
        return { kind: 'select', width: 1 };
      case 'FROM':
        if (isWord(ts[i - 1], 'DISTINCT') && isWord(ts[i - 2], 'IS', 'NOT')) return undefined;
        return { kind: 'from', width: 1 };
      case 'WHERE':
        return { kind: 'where', width: 1 };
      case 'HAVING':
        return { kind: 'having', width: 1 };
      case 'WINDOW':
        return this.o.dialect === 'pg' ? { kind: 'list', width: 1 } : undefined;
      case 'GROUP':
      case 'ORDER':
        return { kind: 'list', width: isWord(next, 'BY') ? 2 : 1 };
      case 'LIMIT':
      case 'OFFSET':
      case 'FETCH':
        return { kind: 'tail', width: 1 };
      case 'FOR':
        return have ? { kind: 'tail', width: 1 } : undefined;
      case 'RETURNING':
        return ['INSERT', 'UPDATE', 'DELETE', 'MERGE'].includes(kind0) ? { kind: 'list', width: 1 } : undefined;
      case 'OUTPUT':
        return ['INSERT', 'UPDATE', 'DELETE', 'MERGE'].includes(kind0) ? { kind: 'list', width: 1 } : undefined;
      case 'INSERT':
        return !have ? { kind: 'head', width: isWord(next, 'INTO', 'OVERWRITE') ? 2 : 1 } : undefined;
      case 'UPDATE':
        return !have ? { kind: 'head', width: 1 } : undefined;
      case 'DELETE':
        return !have ? { kind: 'head', width: isWord(next, 'FROM') ? 2 : 1 } : undefined;
      case 'MERGE':
        return !have ? { kind: 'head', width: isWord(next, 'INTO') ? 2 : 1 } : undefined;
      case 'INTO':
        return kind0 === 'SELECT' ? { kind: 'tail', width: 1 } : undefined;
      case 'VALUES':
        return { kind: 'values', width: 1 };
      case 'SET':
        return kind0 === 'UPDATE' ? { kind: 'list', width: 1 } : undefined;
      case 'USING':
        return kind0 === 'DELETE' || kind0 === 'MERGE' ? { kind: 'tail', width: 1 } : undefined;
      case 'ON':
        if (isWord(next, 'CONFLICT') && kind0 === 'INSERT') return { kind: 'tail', width: 2 };
        return kind0 === 'MERGE' ? { kind: 'tail', width: 1 } : undefined;
      case 'WHEN':
        return kind0 === 'MERGE' ? { kind: 'tail', width: 1 } : undefined;
      default:
        return undefined;
    }
  }

  private clause(c: Clause, all: T[]): Doc {
    const ts = all.slice(c.start, c.to);
    const width = this.widths.get(c) ?? 1;
    const kwTokens = significant(ts).slice(0, width);
    const body = ts.slice(ts.indexOf(kwTokens[kwTokens.length - 1]) + 1);
    const lead = ts.slice(0, ts.indexOf(kwTokens[0])).map((t): Doc => [t.text, HARD]);
    const kw = this.kw(...kwTokens);
    const withLead = (d: Doc): Doc => (lead.length > 0 ? [lead, d] : d);
    const inline = (): Doc => withLead(significant(body).length > 0 ? [kw, ' ', this.expr(body)] : kw);
    switch (c.kind) {
      case 'select': {
        // DISTINCT [ON (...)], ALL, TOP n [PERCENT] [WITH TIES] stay on the SELECT line
        let i = 0;
        const mods: T[] = [];
        for (;;) {
          const t = body[i];
          if (!t || t.kind === 'comment') break;
          if (isWord(t, 'DISTINCT', 'ALL')) {
            mods.push(t);
            i++;
            if (isWord(body[i], 'ON') && isPunct(body[i + 1], '(')) {
              const close = matching(body, i + 1);
              mods.push(...body.slice(i, close + 1));
              i = close + 1;
            }
          } else if (isWord(t, 'TOP')) {
            mods.push(t);
            i++;
            if (isPunct(body[i], '(')) {
              const close = matching(body, i);
              mods.push(...body.slice(i, close + 1));
              i = close + 1;
            } else if (body[i]) mods.push(body[i++]);
            while (isWord(body[i], 'PERCENT')) mods.push(body[i++]);
            if (isWord(body[i], 'WITH') && isWord(body[i + 1], 'TIES')) mods.push(body[i++], body[i++]);
          } else break;
        }
        const items = body.slice(i);
        const head = mods.length > 0 ? [kw, ' ', this.expr(mods)] : [kw];
        if (significant(items).length === 0) return withLead(head);
        return withLead(group([head, nest([LINE, this.list(splitCommas(items))])]));
      }
      case 'from':
        return withLead(this.from(kw, body));
      case 'where':
      case 'having':
        return withLead(significant(body).length > 0 ? [kw, ' ', this.cond(body, HARD, true)] : kw);
      case 'list':
      case 'values':
        return withLead(significant(body).length > 0 ? group([kw, nest([LINE, this.list(splitCommas(body))])]) : kw);
      default:
        return inline();
    }
  }

  private from(kw: string, body: T[]): Doc {
    // the tables up to the first JOIN, then each JOIN on a line of its own
    const pieces: T[][] = [[]];
    let depth = 0;
    for (let i = 0; i < body.length; i++) {
      const t = body[i];
      if (isPunct(t, '(')) depth++;
      else if (isPunct(t, ')')) depth = Math.max(0, depth - 1);
      else if (depth === 0 && t.kind === 'word' && this.startsJoin(body, i)) {
        pieces.push([]);
      }
      pieces[pieces.length - 1].push(t);
    }
    const [first, ...joins] = pieces;
    const tables = splitCommas(first);
    const head: Doc = tables.length > 1 ? group([kw, nest([LINE, this.list(tables)])]) : significant(first).length > 0 ? [kw, ' ', this.expr(first)] : kw;
    return [head, ...joins.map((j) => [HARD, this.join(j)])];
  }

  private startsJoin(ts: T[], i: number): boolean {
    const t = ts[i];
    if (isWord(ts[i - 1], 'NATURAL', 'INNER', 'LEFT', 'RIGHT', 'FULL', 'CROSS', 'OUTER')) return false; // the middle of one
    if (isWord(t, 'JOIN')) return true;
    if (isWord(t, 'NATURAL', 'INNER', 'LEFT', 'RIGHT', 'FULL', 'CROSS', 'OUTER')) {
      for (let j = i; j < Math.min(ts.length, i + 4); j++) if (isWord(ts[j], 'JOIN', 'APPLY')) return true;
    }
    return false;
  }

  private join(ts: T[]): Doc {
    let depth = 0;
    let on = -1;
    for (let i = 0; i < ts.length; i++) {
      if (isPunct(ts[i], '(')) depth++;
      else if (isPunct(ts[i], ')')) depth = Math.max(0, depth - 1);
      else if (depth === 0 && isWord(ts[i], 'ON', 'USING')) {
        on = i;
        break;
      }
    }
    if (on < 0) return this.expr(ts);
    const condition = ts.slice(on + 1);
    return group([this.expr(ts.slice(0, on)), nest([LINE, this.kw(ts[on]), ' ', this.cond(condition, LINE, false)])]);
  }

  /** CREATE TABLE name (definitions): one definition per line. */
  createTable(ts: T[]): Doc | undefined {
    const sig = significant(ts);
    let i = 0;
    while (i < ts.length && !isPunct(ts[i], '(')) i++;
    if (i >= ts.length || !sig.some((t) => isWord(t, 'TABLE')) || ts.slice(0, i).some((t) => isWord(t, 'AS'))) return undefined;
    const close = matching(ts, i);
    if (close >= ts.length) return undefined;
    const defs = splitCommas(ts.slice(i + 1, close));
    const items = defs.map((d, n) => [this.expr(d.tokens), n < defs.length - 1 ? ',' : '', ...d.after.map((c) => this.comment(c))]);
    const tail = ts.slice(close + 1);
    return [this.expr(ts.slice(0, i)), ' (', nest([HARD, join(HARD, items)]), HARD, ')', significant(tail).length > 0 ? [' ', this.expr(tail)] : ''];
  }

  statement(ts: T[]): Doc | undefined {
    const first = significant(ts)[0];
    if (!first) return undefined;
    if (first.kind === 'punct' && first.text === '(' && startsQuery(ts.slice(1))) return this.query(ts);
    if (isWord(first, 'SELECT', 'WITH', 'INSERT', 'UPDATE', 'DELETE', 'MERGE', 'VALUES')) return this.query(ts);
    if (isWord(first, 'CREATE')) return this.createTable(ts);
    return undefined;
  }
}

interface Clause {
  kind: string;
  start: number;
  kwEnd: number;
  to: number;
}

// ---- the document -----------------------------------------------------------------------------------------------------------

interface Unit {
  /** Offsets of the whole unit in the text, comments and terminator included. */
  start: number;
  end: number;
  tokens: T[];
  terminator?: T;
  /** Comments on the line of the terminator, after it. */
  after: T[];
  /** A GO line, kept as it is. */
  go?: string;
  /** Line breaks before its first token. */
  nl: number;
}

/** Whether a token starts a new statement in SQL Server, where a `;` is not needed. */
function restarts(ts: T[], i: number): boolean {
  const t = ts[i];
  if (t.kind !== 'word' || t.nl === 0 || !RESTART.has(t.up)) return false;
  let p = i - 1;
  while (p >= 0 && ts[p].kind === 'comment') p--;
  const prev = ts[p];
  if (!prev) return false;
  if (prev.kind === 'punct') return prev.text === ')' || prev.text === '*';
  if (prev.kind === 'word') return !CONTINUES.has(prev.up);
  return true;
}

function units(text: string, tokens: T[], dialect: Dialect): Unit[] {
  const raw = dialect === 'mssql' ? goLines(text, tokenize(text, dialect)) : new Map<number, { lineStart: number; lineEnd: number }>();
  const lines = [...raw.values()].sort((a, b) => a.lineStart - b.lineStart);
  let li = 0;
  const out: Unit[] = [];
  let current: T[] = [];
  const flush = (terminator?: T): void => {
    if (current.length === 0 && !terminator) return;
    const all = terminator ? [...current, terminator] : current;
    out.push({ start: all[0].start, end: all[all.length - 1].end, tokens: current, terminator, after: [], nl: all[0].nl });
    current = [];
  };
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    while (li < lines.length && lines[li].lineEnd <= t.start) li++;
    const go = li < lines.length && t.start >= lines[li].lineStart ? lines[li] : undefined;
    if (go) {
      flush();
      out.push({ start: go.lineStart, end: go.lineEnd, tokens: [], after: [], go: text.slice(go.lineStart, go.lineEnd).trimEnd(), nl: t.nl });
      while (i + 1 < tokens.length && tokens[i + 1].start < go.lineEnd) i++;
      continue;
    }
    if (isPunct(t, ';')) {
      flush(t);
      // comments on the line of the `;` stay with it
      const unit = out[out.length - 1];
      while (i + 1 < tokens.length && tokens[i + 1].kind === 'comment' && tokens[i + 1].nl === 0 && !(unit.after.length > 0 && unit.after[unit.after.length - 1].line)) {
        unit.after.push(tokens[++i]);
        unit.end = tokens[i].end;
      }
      continue;
    }
    current.push(t);
  }
  flush();
  return out;
}

/** The text of a unit, formatted. */
function formatUnit(text: string, unit: Unit, printer: Printer, o: FormatOptions): string {
  if (unit.go !== undefined) return unit.go;
  const ts = unit.tokens;
  // comments before and after the statement itself
  let first = 0;
  while (first < ts.length && ts[first].kind === 'comment') first++;
  let last = ts.length;
  while (last > first && ts[last - 1].kind === 'comment') last--;
  const lead = ts.slice(0, first);
  const core = ts.slice(first, last);
  const trail = ts.slice(last);
  const commentLines = (list: T[], previousNl = 0): string => {
    const lines: string[] = [];
    list.forEach((c, i) => {
      if (i > 0 && c.nl > 1) lines.push('');
      else if (i === 0 && previousNl > 1) lines.push('');
      lines.push(c.text.trimEnd());
    });
    return lines.join('\n');
  };
  let body = '';
  if (core.length > 0) {
    // SQL Server: several statements without semicolons are several statements
    const subs: T[][] = [[]];
    if (o.dialect === 'mssql') {
      let depth = 0;
      let cases = 0;
      core.forEach((t, i) => {
        if (isPunct(t, '(')) depth++;
        else if (isPunct(t, ')')) depth = Math.max(0, depth - 1);
        else if (isWord(t, 'CASE')) cases++;
        else if (isWord(t, 'END') && cases > 0) cases--;
        else if (depth === 0 && cases === 0 && subs[subs.length - 1].length > 0 && restarts(core, i)) subs.push([]);
        subs[subs.length - 1].push(t);
      });
    } else subs[0] = core;
    body = subs
      .map((sub, n) => {
        const doc = printer.statement(sub);
        const rendered = doc === undefined ? conservative(text, sub, printer) : render(doc, o.indent, o.width).trimEnd();
        return (n > 0 ? (sub[0].nl > 1 ? '\n\n' : '\n') : '') + rendered;
      })
      .join('');
  }
  // comments after the statement: a block comment before the `;` stays there; the others go after it, the first on its line
  const inline: T[] = [];
  const rest: T[] = [];
  for (const c of trail) (rest.length === 0 && core.length > 0 && c.nl === 0 && !c.line ? inline : rest).push(c);
  body += inline.map((c) => ` ${c.text.trimEnd()}`).join('') + (unit.terminator ? ';' : '');
  let open = true; // the last thing written is on a line that no `--` comment has ended
  const post = [...rest.map((c, i) => ({ c, same: i === 0 && core.length > 0 && c.nl === 0 })), ...unit.after.map((c) => ({ c, same: true }))];
  for (const { c, same } of post) {
    body += same && open ? ` ${c.text.trimEnd()}` : `${c.nl > 1 ? '\n\n' : '\n'}${c.text.trimEnd()}`;
    open = !c.line;
  }
  if (lead.length === 0) return body;
  const head = commentLines(lead);
  if (body === '') return head;
  // a block comment on the line of the statement stays on it
  if (core.length > 0 && core[0].nl === 0 && !lead[lead.length - 1].line) return `${head} ${body}`;
  return `${head}${core.length > 0 && core[0].nl > 1 ? '\n\n' : '\n'}${body}`;
}

/** A statement whose layout is not known: the text as it is, with the case of its keywords and without trailing spaces. */
function conservative(text: string, ts: T[], printer: Printer): string {
  if (ts.length === 0) return '';
  let out = '';
  let prevEnd = ts[0].start;
  for (let i = 0; i < ts.length; i++) {
    const t = ts[i];
    out += text.slice(prevEnd, t.start).replace(/[ \t]+(?=\r?\n)/g, '') + (t.kind === 'word' ? printer.word(t, isPunct(ts[i - 1], '.') && ts[i - 1].end === t.start) : t.text);
    prevEnd = t.end;
  }
  return out;
}

/**
 * What the check at the end compares: the tokens (words without case) and, apart from them, the comments. A comment may
 * move (before a `;` it goes after it, or a `--` would swallow the `;`), its text and its order may not change.
 */
function signature(text: string, dialect: Dialect): string[][] {
  const tokens: string[] = [];
  const comments: string[] = [];
  for (const t of tokenize(text, dialect)) {
    const s = text.slice(t.start, t.end);
    if (t.kind === 'comment') comments.push(s.replace(/\s+$/g, ''));
    else tokens.push(t.kind === 'word' ? s.toLowerCase() : s);
  }
  return [tokens, comments];
}

const same = (a: string[][], b: string[][]): boolean => a.every((list, k) => list.length === b[k].length && list.every((s, i) => s === b[k][i]));

export interface Edit {
  start: number;
  end: number;
  text: string;
}

export interface FormatReport {
  edits: Edit[];
  /** What came out did not have the tokens of what went in (or something failed): the text was left alone. */
  rejected: boolean;
}

/** The edits that format a text, without the check at the end. */
export function buildEdits(text: string, options: FormatOptions, range?: { start: number; end: number }): Edit[] {
  const tokens = lex(text, options.dialect);
  if (tokens.length === 0) return [];
  const printer = new Printer(options);
  const list = units(text, tokens, options.dialect);
  const edits: Edit[] = [];
  if (range) {
    for (const unit of list) {
      if (unit.end < range.start || unit.start > range.end) continue;
      const formatted = formatUnit(text, unit, printer, options);
      if (formatted !== text.slice(unit.start, unit.end)) edits.push({ start: unit.start, end: unit.end, text: formatted });
    }
  } else {
    let out = '';
    list.forEach((unit, i) => {
      if (i > 0) out += unit.nl > 1 ? '\n\n' : '\n';
      out += formatUnit(text, unit, printer, options);
    });
    if (/\n\s*$/.test(text)) out += '\n';
    if (out !== text) edits.push({ start: 0, end: text.length, text: out });
  }
  return edits;
}

/**
 * The edits that format a text; with a range, only the statements that touch it. No edits when the text is already
 * formatted, and none when what came out does not have the same tokens as what went in.
 */
export function formatReport(text: string, options: FormatOptions, range?: { start: number; end: number }): FormatReport {
  try {
    const edits = buildEdits(text, options, range);
    // what comes out must say what went in
    let result = text;
    for (const edit of [...edits].sort((a, b) => b.start - a.start)) result = result.slice(0, edit.start) + edit.text + result.slice(edit.end);
    if (!same(signature(text, options.dialect), signature(result, options.dialect))) return { edits: [], rejected: true };
    // a line that was not a GO must not become one (or the other way round): that changes what the batches are
    if (options.dialect === 'mssql' && goLines(text, tokenize(text, 'mssql')).size !== goLines(result, tokenize(result, 'mssql')).size) return { edits: [], rejected: true };
    return { edits, rejected: false };
  } catch {
    return { edits: [], rejected: true };
  }
}

export const formatEdits = (text: string, options: FormatOptions, range?: { start: number; end: number }): Edit[] => formatReport(text, options, range).edits;

/** Which engine a script is written for, when nothing says so: the words that only one of them has. */
export function guessDialect(text: string): Dialect {
  const mssql = [/^\s*go\s*(\d+\s*)?$/im, /(^|[^@\w])@[a-z_]\w*/i, /\bnolock\b|\bnvarchar\b|\bgetdate\s*\(|\bidentity\s*\(|\bselect\s+top\b|\bdbo\.|\bsp_\w+|\bdeclare\s+@/i, /\[[^\]\n]+\]\s*\./];
  const pg = [/::/, /\$\$|\$\w*\$/, /\breturning\b|\bilike\b|\blimit\s+\d|\bserial\b|\bpublic\.|\bbigserial\b|\bjsonb\b/i];
  const score = (patterns: RegExp[]): number => patterns.filter((p) => p.test(text)).length;
  return score(mssql) > score(pg) ? 'mssql' : 'pg';
}

/** The formatted text (for tests and tools); the text itself when nothing can be done. */
export function formatSql(text: string, options: FormatOptions): string {
  const edits = formatEdits(text, options);
  return edits.length === 0 ? text : edits[0].text;
}
